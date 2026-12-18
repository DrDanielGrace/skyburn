/* SkyBurn server — zero-framework node:http, <80MB RSS.
   Serves the built Vite SPA at /openui/skyburn, live telemetry APIs, the SSE
   OpenUI Lang 1.0 stream (LLM gateway → live-data synthesizer), the
   server-enforced 4-gate dispatch protocol, and the TLE pack download. */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateSystemPrompt } from "@openuidev/lang-core";
import { fetchTlesForPack, getTelemetry, getSector } from "./aerospace.js";
import { detectIntent, detectSector, streamProgram, synthesize, INTENTS, type Intent } from "./synthesizer.js";
import { dispatch, protocolLedger } from "./protocol.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/* Lightweight .env autoloader: parses KEY=VALUE lines without
   overwriting vars already set in the environment. */
(function loadDotEnv() {
  for (const dir of [process.cwd(), path.join(here, ".."), path.join(here, "..", "..")]) {
    const file = path.join(dir, ".env");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      const key = t.slice(0, eq).trim();
      let val = t.slice(eq + 1).trim();
      if (
        val.length > 1 &&
        ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
      ) {
        val = val.slice(1, -1);
      }
      if (key && !(key in process.env)) process.env[key] = val;
    }
    break;
  }
})();

const PORT = Number(process.env.PORT ?? 3850);
const HOST = process.env.HOST ?? "127.0.0.1";
const STARTED = Date.now();

const VIEWS_DIR = [path.join(here, "views"), path.join(here, "../../server/views")].find((d) =>
  existsSync(path.join(d, "cg-shell.css")),
);
const CLIENT_DIR = [path.join(here, "../client"), path.join(here, "../../dist/client")].find((d) =>
  existsSync(path.join(d, "index.html")),
);
const SPEC_PATH = [
  path.join(here, "../src/lib/openui.spec.json"),
  path.join(here, "../../src/lib/openui.spec.json"),
].find((p) => existsSync(p));

/* ------------------------------------------------------------------ */
/* Rate limiting (in-memory sliding window) + SSE concurrency cap       */
/* ------------------------------------------------------------------ */

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 40;
const SSE_MAX_PER_IP = 4;
const rateBuckets = new Map<string, number[]>();
const sseActive = new Map<string, number>();

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = Array.isArray(fwd) ? fwd[0] : fwd;
  return (first?.split(",")[0].trim() || req.socket.remoteAddress || "unknown").toString();
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (rateBuckets.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX) {
    rateBuckets.set(ip, hits);
    return true;
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  return false;
}

/* ------------------------------------------------------------------ */
/* Library spec + system prompt                                        */
/* ------------------------------------------------------------------ */

let _spec: unknown = null;
function librarySpec() {
  if (!_spec) {
    if (!SPEC_PATH) throw new Error("src/lib/openui.spec.json missing — run npm run gen:spec");
    _spec = JSON.parse(readFileSync(SPEC_PATH, "utf8"));
  }
  return _spec;
}

let _systemPrompt: string | null = null;
function systemPrompt(): string {
  if (!_systemPrompt) {
    _systemPrompt = generateSystemPrompt({
      library: librarySpec() as never,
      promptOptions: {
        bindings: true,
        toolCalls: false,
        builtinFunctions: false,
        preamble:
          "You are SkyBurn, a zero-chat live avionics and orbital glass cockpit. You respond ONLY with openui-lang programs using the CockpitDeck component library — never markdown, never prose, never chat. Ground every value in the live telemetry context provided in the user message: real aircraft, real SGP4 satellites, real wind. Always write root = CockpitDeck(...) first.",
        additionalRules: [
          "Use MasterCautionBanner once per deck near the top with an honest readiness score.",
          "For dispatch decks declare $distance, $payload, $wind, $altitude, $battery, $reserve and bind them to DroneDispatchWorkbench.",
          "For radar decks declare $minAlt bound to TrafficTable.",
          "Pass targetsJson and passesJson as the exact JSON strings provided in telemetry context.",
          "Never invent aircraft, satellites, wind or coordinates — only use values present in the telemetry context.",
        ],
      },
    });
  }
  return _systemPrompt;
}

/* ------------------------------------------------------------------ */
/* LLM gateway (OpenAI-compatible: Thesys / Nebius / OpenAI)           */
/* ------------------------------------------------------------------ */

interface LlmConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  provider: string;
}

function llmConfig(): LlmConfig | null {
  if (process.env.THESYS_API_KEY) {
    return {
      baseURL: "https://api.thesys.dev/v1",
      apiKey: process.env.THESYS_API_KEY,
      model: process.env.OPENUI_MODEL ?? "openai/gpt-4o-mini",
      provider: "thesys",
    };
  }
  if (process.env.NEBIUS_API_KEY) {
    return {
      baseURL: "https://api.tokenfactory.nebius.com/v1/",
      apiKey: process.env.NEBIUS_API_KEY,
      model: process.env.OPENUI_MODEL ?? "openai/gpt-oss-120b",
      provider: "nebius",
    };
  }
  if (process.env.OPENAI_API_KEY) {
    return {
      baseURL: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY,
      model: process.env.OPENUI_MODEL ?? "gpt-4o-mini",
      provider: "openai",
    };
  }
  return null;
}

async function streamFromLlm(
  cfg: LlmConfig,
  userMessage: string,
  emit: (event: string, data: unknown) => void,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { default: OpenAI } = await import("openai");
    const client = new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, timeout: 25_000 });
    const stream = await client.chat.completions.create(
      {
        model: cfg.model,
        stream: true,
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt() },
          { role: "user", content: userMessage },
        ],
      },
      { signal },
    );
    for await (const part of stream) {
      if (signal.aborted) return false;
      const delta = part.choices?.[0]?.delta?.content;
      if (delta) emit("chunk", { text: delta });
    }
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";

const SEC_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": CSP,
};

function send(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    ...SEC_HEADERS,
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  send(res, status, JSON.stringify(data), "application/json; charset=utf-8");
}

function sendFile(res: ServerResponse, filePath: string, immutable = false) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
    ...SEC_HEADERS,
  });
  createReadStream(filePath).pipe(res);
}

function safeJoin(base: string, rel: string): string | null {
  const resolvedBase = path.resolve(base);
  const p = path.resolve(resolvedBase, rel);
  return p === resolvedBase || p.startsWith(resolvedBase + path.sep) ? p : null;
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

function staticFrom(dir: string, rel: string, res: ServerResponse, spaFallback = false): boolean {
  const p = safeJoin(dir, rel);
  if (p && existsSync(p) && isFile(p)) {
    sendFile(res, p, /assets\/.+\.[a-z0-9]{8}\./i.test(p) || /\.(js|css)$/.test(p));
    return true;
  }
  if (spaFallback) {
    const idx = path.join(dir, "index.html");
    if (existsSync(idx) && isFile(idx)) {
      sendFile(res, idx);
      return true;
    }
  }
  return false;
}

async function readBody(req: IncomingMessage, limit = 64_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      data += c;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/* ------------------------------------------------------------------ */
/* SSE                                                                 */
/* ------------------------------------------------------------------ */

function sseWrite(res: ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/* ------------------------------------------------------------------ */
/* Route handlers                                                      */
/* ------------------------------------------------------------------ */

function healthPayload(tel: Awaited<ReturnType<typeof getTelemetry>>) {
  return {
    ok: true,
    service: "skyburn",
    uptimeSec: Math.round((Date.now() - STARTED) / 1000),
    rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    mode: llmConfig() ? "gateway" : "live-synthesizer",
    upstream: {
      tleLive: tel.live.tle,
      adsbLive: tel.live.adsb,
      weatherLive: tel.live.weather,
      sector: tel.sector.id,
      aircraft: tel.aircraft.count,
      satellites: tel.satellites.map((s) => ({ name: s.name, altKm: s.altKm, velKmS: s.velKmS })),
      passes48h: tel.passes.length,
      nextVisiblePass: tel.nextVisiblePass?.culmIso ?? null,
      windKmh: tel.weather.windKmh,
      gustsKmh: tel.weather.gustsKmh,
    },
  };
}

async function handleStream(req: IncomingMessage, res: ServerResponse) {
  const raw = await readBody(req);
  let body: Record<string, unknown> = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    sendJson(res, 400, { error: "invalid json body" });
    return;
  }
  const prompt =
    typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : "open the live avionics hud";
  const preferLlm = body.preferLlm !== false;
  const scenario =
    typeof body.scenario === "string" && (INTENTS as readonly string[]).includes(body.scenario)
      ? (body.scenario as Intent)
      : undefined;
  /* explicit sector (deterministic scenario chips) > sector mentioned in a
     typed prompt > client fallback sector > default LHR */
  const sector = body.sector !== undefined ? getSector(body.sector) : getSector(detectSector(prompt) ?? body.fallbackSector);

  const ip = clientIp(req);
  const active = sseActive.get(ip) ?? 0;
  if (active >= SSE_MAX_PER_IP) {
    sendJson(res, 429, { error: "too many concurrent streams", retryAfterSec: 10 });
    return;
  }
  sseActive.set(ip, active + 1);
  const release = () => sseActive.set(ip, Math.max(0, (sseActive.get(ip) ?? 1) - 1));

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...SEC_HEADERS,
  });

  const ac = new AbortController();
  req.on("close", () => {
    ac.abort();
    release();
  });
  const emit = (event: string, data: unknown) => {
    if (!ac.signal.aborted) sseWrite(res, event, data);
  };

  const telemetry = await getTelemetry(sector);
  const userContext = JSON.stringify({ telemetry, scenario: scenario ?? null });

  const cfg = preferLlm ? llmConfig() : null;
  emit("meta", {
    mode: cfg ? `gateway:${cfg.provider}` : "live-synthesizer",
    intent: scenario ?? detectIntent(prompt),
    sector: sector.id,
    telemetry,
  });

  if (cfg) {
    const ok = await streamFromLlm(
      cfg,
      `User request: ${prompt}\n\nLive telemetry context (ground truth — use these exact values):\n${userContext}`,
      emit,
      ac.signal,
    );
    if (ok && !ac.signal.aborted) {
      emit("done", { ok: true, mode: `gateway:${cfg.provider}` });
      res.end();
      release();
      return;
    }
    emit("replace", { text: "" });
    emit("meta", { mode: "live-synthesizer", note: `llm ${cfg.provider} unavailable — synthesized from live data` });
  }

  const callsign =
    typeof body.callsign === "string" && /^[A-Z0-9-]{1,12}$/i.test(body.callsign) ? body.callsign.toUpperCase() : undefined;
  const { program } = synthesize({ prompt, telemetry, scenario, callsign });
  for await (const chunk of streamProgram(program, ac.signal)) {
    emit("chunk", { text: chunk });
  }
  emit("done", { ok: true, mode: "live-synthesizer" });
  res.end();
  release();
}

const RATE_LIMITED_PATHS = [
  "/api/openui/skyburn/stream",
  "/api/openui/skyburn/protocol/dispatch",
];

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "GET";

  /* ---------- static shell assets (shared Creative Grace system) ---------- */
  if (method === "GET" && pathname.startsWith("/assets/") && VIEWS_DIR) {
    const rel = pathname.slice("/assets/".length);
    const p = safeJoin(path.join(VIEWS_DIR, "assets"), rel);
    if (p && existsSync(p)) {
      sendFile(res, p, true);
      return;
    }
  }
  if (method === "GET" && pathname.startsWith("/openui/assets/")) {
    if (VIEWS_DIR) {
      const rel = pathname.slice("/openui/assets/".length);
      const p = safeJoin(path.join(VIEWS_DIR, "assets"), rel);
      if (p && existsSync(p)) {
        sendFile(res, p, true);
        return;
      }
    }
    send(res, 404, "not found");
    return;
  }
  if (method === "GET" && pathname.startsWith("/openui/skyburn-assets/")) {
    if (VIEWS_DIR) {
      const rel = pathname.slice("/openui/skyburn-assets/".length);
      const p = safeJoin(VIEWS_DIR, rel);
      if (p && existsSync(p)) {
        sendFile(res, p, true);
        return;
      }
    }
    send(res, 404, "not found");
    return;
  }

  /* ---------- root redirect ---------- */
  if (method === "GET" && (pathname === "/" || pathname === "")) {
    res.writeHead(302, { location: "/openui/skyburn" });
    res.end();
    return;
  }

  /* ---------- API ---------- */
  const isProtocolRoute = pathname.startsWith("/api/openui/skyburn/protocol/");
  if (method === "POST" && (RATE_LIMITED_PATHS.includes(pathname) || isProtocolRoute)) {
    if (rateLimited(clientIp(req))) {
      res.writeHead(429, { "retry-after": "60", "content-type": "application/json; charset=utf-8", ...SEC_HEADERS });
      res.end(JSON.stringify({ error: "too many requests", retryAfterSec: 60 }));
      return;
    }
  }

  if (pathname === "/api/openui/skyburn/health" && method === "GET") {
    const tel = await getTelemetry(getSector(url.searchParams.get("sector") ?? undefined));
    sendJson(res, 200, healthPayload(tel));
    return;
  }

  if (pathname === "/api/openui/skyburn/telemetry" && method === "GET") {
    sendJson(res, 200, await getTelemetry(getSector(url.searchParams.get("sector") ?? undefined)));
    return;
  }

  if (pathname === "/api/openui/skyburn/stream" && method === "POST") {
    await handleStream(req, res);
    return;
  }

  if (pathname === "/api/openui/skyburn/protocol/dispatch" && method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      sendJson(res, 400, { ok: false, code: "INVALID_JSON", reason: "invalid json body" });
      return;
    }
    const sector = getSector(body.sectorId);
    const tel = await getTelemetry(sector);
    const r = await dispatch(body, { weather: tel.weather, aircraft: tel.aircraft.list, aircraftLive: tel.aircraft.live });
    sendJson(res, r.status, r.body);
    return;
  }

  if (pathname === "/api/openui/skyburn/protocol/ledger" && method === "GET") {
    sendJson(res, 200, protocolLedger());
    return;
  }

  if (pathname === "/api/openui/skyburn/tle-pack" && method === "GET") {
    const sector = getSector(url.searchParams.get("sector") ?? undefined);
    const tel = await getTelemetry(sector);
    const pack = await fetchTlesForPack();
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="skyburn-skypass-${sector.id}.json"`,
      "cache-control": "no-store",
      ...SEC_HEADERS,
    });
    res.end(
      JSON.stringify(
        {
          pack: "SkyBurn SkyPass offline pack",
          generatedAt: new Date().toISOString(),
          sector,
          tleLive: pack.live,
          satellites: pack.sats,
          upcomingPasses: tel.passes,
        },
        null,
        2,
      ),
    );
    return;
  }

  /* ---------- SPA ---------- */
  if (method === "GET" && (pathname === "/openui/skyburn" || pathname.startsWith("/openui/skyburn/"))) {
    const rel = pathname === "/openui/skyburn" ? "index.html" : pathname.slice("/openui/skyburn/".length);
    if (CLIENT_DIR && staticFrom(CLIENT_DIR, rel === "index.html" ? "index.html" : rel, res, true)) return;
    send(res, 503, "SPA not built — run npm run build");
    return;
  }

  sendJson(res, 404, { error: "not found", path: pathname });
}

export function createAppServer(): Server {
  return createServer((req, res) => {
    route(req, res).catch((e) => {
      try {
        if (!res.headersSent) sendJson(res, 500, { error: "internal", message: (e as Error).message });
        else res.end();
      } catch {
        /* socket already gone */
      }
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  createAppServer().listen(PORT, HOST, () => {
    console.log(`[skyburn] http://${HOST}:${PORT}/openui/skyburn — mode ${llmConfig() ? "gateway" : "live-synthesizer"}`);
  });
}
