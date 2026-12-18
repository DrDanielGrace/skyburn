import { useCallback, useEffect, useRef, useState } from "react";
import {
  Renderer,
  type LibraryActionEvent,
  type OpenUIError,
  type ParseResult,
} from "@openuidev/react-lang";
import { skyLibrary } from "./lib/openui";
import { safeHttpsUrl } from "./lib/url";
import { isAudioEnabled, playIssAcquired, playSwitchClick, playTrafficAdvisory, setAudioEnabled } from "./lib/audio";
import { Braces, Flame, Volume2, VolumeX } from "lucide-react";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

interface SkyTelemetry {
  fetchedAt: string;
  live: { tle: boolean; adsb: boolean; weather: boolean };
  sector?: { id: string; name: string; lat: number; lon: number; tz: string };
  satellites?: { name: string; lat: number; lon: number; altKm: number; velKmS: number }[];
  aircraft?: { count: number; live: boolean };
  weather?: { windKmh: number; gustsKmh: number; windDirDeg: number; live: boolean };
  nextVisiblePass?: { culmIso: string; culmElDeg: number } | null;
}

interface ParseStats {
  statements: number;
  errors: number;
  unresolved: number;
}

type LibraryEvent = LibraryActionEvent<typeof skyLibrary>;

const API = "/api/openui/skyburn";

/* ------------------------------------------------------------------ */
/* Theme (cg-theme cookie + localStorage, Creative Grace convention)   */
/* ------------------------------------------------------------------ */

function getTheme(): "dark" | "light" {
  const t = document.documentElement.dataset.theme;
  return t === "light" ? "light" : "dark";
}
function setTheme(next: "dark" | "light") {
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("cg-theme", next);
  } catch {
    /* noop */
  }
  let cookie = `cg-theme=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
  if (/creativegrace\.tech$/.test(location.hostname)) cookie += "; Domain=.creativegrace.tech";
  document.cookie = cookie;
}

/* ------------------------------------------------------------------ */
/* SSE stream client                                                   */
/* ------------------------------------------------------------------ */

async function streamDeck(
  body: Record<string, unknown>,
  onChunk: (full: string) => void,
  onMeta: (meta: Record<string, unknown>) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`${API}/stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`stream http ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  let eventName = "";
  const dispatch = (name: string, data: string) => {
    try {
      const json = JSON.parse(data);
      if (name === "chunk" && typeof json.text === "string") {
        full += json.text;
        onChunk(full);
      } else if (name === "replace") {
        full = typeof json.text === "string" ? json.text : "";
        onChunk(full);
      } else if (name === "meta") {
        onMeta(json);
      } else if (name === "error") {
        throw new Error(json.message ?? "stream error");
      }
    } catch (e) {
      if (name === "error") throw e;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dispatch(eventName, line.slice(5).trim());
      }
      eventName = "";
    }
  }
}

/* ------------------------------------------------------------------ */
/* Shell icons (stroke SVGs, same set as cg-shell.js)                  */
/* ------------------------------------------------------------------ */

const ICONS: Record<string, string> = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  radar: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.24a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/>',
  cube: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
  cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/>',
  bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
  mint: '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>',
  globe: '<circle cx="10.5" cy="14" r="7.5"/><path d="M3 14h15"/><path d="M10.5 6.5c1.4 1.3 2.6 4.3 2.6 7.5s-1.2 6.2-2.6 7.5c-1.4-1.3-2.6-4.3-2.6-7.5S9.1 7.8 10.5 6.5z"/><path d="M16 3h5v5"/><path d="M21 3l-5.5 5.5"/>',
};

function NavIcon({ name }: { name: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICONS[name] ?? ICONS.bolt }}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Rail + topbar shell                                                 */
/* ------------------------------------------------------------------ */

interface NavItem {
  section?: string;
  href?: string;
  label?: string;
  icon?: string;
  live?: boolean;
  queued?: boolean;
  current?: boolean;
}

const NAV: NavItem[] = [
  { section: "Navigate" },
  { href: "https://hackathon.creativegrace.tech/", label: "Hackathon Hub", icon: "dashboard" },
  { href: "/openui", label: "OpenUI Showcase", icon: "layers" },
  { section: "Burn The Chat" },
  { href: "/openui/agentshield", label: "AgentShield", icon: "shield", live: true },
  { href: "/openui/skyburn", label: "SkyBurn", icon: "radar", live: true, current: true },
  { href: "/openui/godot", label: "openui-godot", icon: "cube", live: true },
  { section: "Ecosystem" },
  { href: "https://hackathon.creativegrace.tech/concordium", label: "Concordium", icon: "bolt" },
  { href: "https://hackathon.creativegrace.tech/aevum", label: "VeriMint · Aevum", icon: "mint" },
  { href: "https://creativegrace.tech", label: "Creative Grace", icon: "globe" },
];

function Shell({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<"dark" | "light">(getTheme);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem("cg-rail-collapsed") === "1";
    } catch {
      return false;
    }
  });
  const [drawerOpen, setDrawerOpen] = useState(false);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setThemeState(next);
    setTheme(next);
  };
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem("cg-rail-collapsed", next ? "1" : "0");
    } catch {
      /* noop */
    }
  };

  const themeIcon = theme === "dark" ? "☀" : "☾";
  const themeLabel = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";

  return (
    <div className={`cg-app${collapsed ? " is-collapsed" : ""}`}>
      <aside className={`cg-rail${drawerOpen ? " is-open" : ""}`} id="cgRail" aria-label="Primary">
        <div className="cg-brand">
          <a href="/openui" style={{ display: "flex", alignItems: "center", gap: 10, textDecoration: "none" }}>
            <span className="cg-wordmark" role="img" aria-label="Creative Grace Studios" />
            <img className="cg-mark" src="/openui/assets/favicon.svg" alt="CG" />
          </a>
          <span className="cg-brand-cap">CG RESEARCH · /openui</span>
        </div>
        <div className="cg-rail-btns">
          <button className="cg-icon-btn" id="cgRailClose" aria-label="Close navigation" data-tip="Close navigation" onClick={() => setDrawerOpen(false)}>
            ×
          </button>
          <button className="cg-icon-btn" data-theme-toggle aria-label={themeLabel} data-tip="Theme" onClick={toggleTheme}>
            {themeIcon}
          </button>
          <button
            className="cg-icon-btn"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            data-tip={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            style={{ marginInlineStart: "auto" }}
            onClick={toggleCollapsed}
          >
            {collapsed ? "›" : "‹"}
          </button>
        </div>
        {NAV.map((item, i) =>
          item.section ? (
            <div key={i} className="cg-nav-label">{item.section}</div>
          ) : item.href ? (
            <a
              key={i}
              className={`cg-nav${item.live ? " is-live" : ""}${item.queued ? " is-queued" : ""}`}
              href={item.href}
              title={item.label}
              data-tip={item.label}
              aria-current={item.current ? "page" : undefined}
              {...(/^https?:/.test(item.href) ? { target: "_blank", rel: "noopener noreferrer" } : {})}
            >
              <span className="cg-nav-ic">
                <NavIcon name={item.icon ?? "bolt"} />
                {item.live ? <span className="cg-pip live" /> : item.queued ? <span className="cg-pip planned" /> : null}
              </span>
              <span className="cg-nav-text">{item.label}</span>
            </a>
          ) : (
            <span key={i} className="cg-nav is-queued" style={{ cursor: "default" }} title={item.label} data-tip={item.label}>
              <span className="cg-nav-ic">
                <NavIcon name={item.icon ?? "bolt"} />
                <span className="cg-pip planned" />
              </span>
              <span className="cg-nav-text">{item.label}</span>
            </span>
          ),
        )}
        <div className="cg-rail-foot">
          <a className="cg-foot-link" href="https://creativegrace.tech" target="_blank" rel="noopener noreferrer">
            creativegrace.tech ↗
          </a>
          <a className="cg-foot-link" href="https://hackathon.creativegrace.tech/" target="_blank" rel="noopener noreferrer">
            hackathon.creativegrace.tech ↗
          </a>
          <a
            className="cg-foot-icon cg-icon-btn"
            href="https://creativegrace.tech"
            target="_blank"
            rel="noopener noreferrer"
            title="creativegrace.tech"
            data-tip="creativegrace.tech"
            aria-label="Visit creativegrace.tech"
          >
            <NavIcon name="globe" />
          </a>
        </div>
      </aside>
      <div className={`cg-scrim${drawerOpen ? " is-open" : ""}`} id="cgScrim" onClick={() => setDrawerOpen(false)} />
      <header className="cg-topbar">
        <button className="cg-icon-btn" aria-label="Open navigation" onClick={() => setDrawerOpen(true)}>
          ☰
        </button>
        <a href="/openui" style={{ display: "flex", alignItems: "center", textDecoration: "none" }}>
          <span className="cg-wordmark" role="img" aria-label="Creative Grace Studios" />
        </a>
        <span className="cg-topbar-page">SkyBurn</span>
        <button className="cg-icon-btn" data-theme-toggle aria-label={themeLabel} onClick={toggleTheme}>
          {themeIcon}
        </button>
      </header>
      <main className="cg-main">{children}</main>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */

const SCENARIOS = [
  { id: "hud", label: "Cockpit", note: "Live globe + radar + flight instruments", prompt: "Open the live avionics HUD — real ADS-B traffic, ISS position and surface wind" },
  { id: "dispatch", label: "Preflight", note: "Mission physics + simulated 4-gate check", prompt: "Open the drone flight-dispatch console — tune the mission and request a flight release" },
  { id: "skypass", label: "Orbit", note: "Polar sky-dome + real SGP4 passes", prompt: "Show the orbital SkyPass — polar sky-dome and tonight's visible satellite passes" },
  { id: "radar", label: "Radar", note: "Filterable live airspace traffic", prompt: "Show the live ADS-B radar — all airborne contacts on the scope" },
] as const;

/* 1-click mission quick-launch — the fun front door. */
const MISSIONS: { label: string; scenario: string; sector: string; prompt: string }[] = [
  { label: "Track ISS over Lagos", scenario: "skypass", sector: "LOS", prompt: "Track the ISS over Lagos — live orbital globe, sky-dome and tonight's visible passes" },
  { label: "Live London airspace", scenario: "radar", sector: "LHR", prompt: "Show all live aircraft over London Heathrow on the tactical scope" },
  { label: "Plan a mission", scenario: "dispatch", sector: "LOS", prompt: "Plan a Lagos drone mission — tune the physics and request a server flight release" },
];

const SECTOR_PILLS = [
  { id: "LHR", label: "London" },
  { id: "LOS", label: "Lagos" },
  { id: "JFK", label: "New York" },
  { id: "HND", label: "Tokyo" },
] as const;

/* ------------------------------------------------------------------ */
/* OpenUI Lang inspector syntax coloring                               */
/* ------------------------------------------------------------------ */

const TOK_RE =
  /("(?:[^"\\]|\\.)*")|(\$[A-Za-z_][A-Za-z0-9_]*)|(@[A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*(?=\())|(\b\d+(?:\.\d+)?\b)/g;

function highlightLine(line: string, key: number): React.ReactNode {
  const parts: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  TOK_RE.lastIndex = 0;
  while ((m = TOK_RE.exec(line))) {
    if (m.index > last) parts.push(line.slice(last, m.index));
    const cls = m[1] ? "sb-tok-str" : m[2] ? "sb-tok-var" : m[3] ? "sb-tok-act" : m[4] ? "sb-tok-comp" : "sb-tok-num";
    parts.push(
      <span key={k++} className={cls}>
        {m[0]}
      </span>,
    );
    last = TOK_RE.lastIndex;
  }
  if (last < line.length) parts.push(line.slice(last));
  return <div key={key}>{parts.length ? parts : " "}</div>;
}

function highlightProgram(src: string | null): React.ReactNode {
  if (!src) return "— no program yet —";
  return src.split("\n").map((line, i) => highlightLine(line, i));
}

/* ------------------------------------------------------------------ */
/* Burn The Chat — wall-of-text comparison                             */
/* ------------------------------------------------------------------ */

const SKY_WALL: string[] = [
  "As an AI language model, I do not have real-time access to live airspace radar, METAR gusts, or current SGP4 orbital elements, so I cannot tell you where the ISS is right now or which aircraft are actually overhead. For live flight tracking, you could try a website like Flightradar24, and for satellite passes perhaps a dedicated tracking app. Please consult your local air traffic control authority for anything safety-critical.",
  "Regarding your drone mission: in general, drone operations are subject to regulations that vary by jurisdiction. You may need a license, insurance, or airspace authorization depending on weight, altitude, and proximity to airports. Wind speed and gusts can affect battery consumption, so it's wise to plan conservatively. I can't compute your specific energy budget or reserve margins here, but there are online calculators that may help.",
  "If you're interested in satellite visibility: the ISS is sometimes visible to the naked eye shortly after sunset or before sunrise, when the observer is in darkness but the station is still sunlit. Exact times depend on your location and the current orbital elements, which change due to atmospheric drag. I would recommend checking a pass prediction service for precise times, as any numbers I gave you would be approximate at best and possibly outdated.",
  "In summary: verify everything with official sources, respect local regulations, and remember that I cannot access live data feeds. Nothing in this message should be relied upon for actual flight operations. Is there anything else you'd like me to describe in general terms?",
];

function SkyWallOfText({ prompt, onBurn }: { prompt: string; onBurn: () => void }) {
  return (
    <div className="sb-wallcard">
      <div className="sb-wallcard-head">
        <span className="sb-wallcard-logo">◍ Typical AI Chatbot</span>
        <span className="sb-badge sb-badge-danger">verbose · 0 live facts</span>
      </div>
      <div className="sb-wallcard-user mono">{prompt || "Where is the ISS right now?"}</div>
      {SKY_WALL.map((para, i) => (
        <p key={i} className="sb-wallcard-para">{para}</p>
      ))}
      <div className="sb-wallcard-sugg">
        {["Tell me more", "Summarize that", "Regenerate", "Write as poem"].map((x) => (
          <button key={x} className="sb-wallcard-chip" disabled>{x}</button>
        ))}
      </div>
      <button className="sb-burn-cta" onClick={onBurn}>
        🔥 Burn This Wall of Text → Boot Live Cockpit
      </button>
      <p className="sb-note">Same prompt. Zero disclaimers. Live ADS-B, SGP4 orbits and gusts — streamed as OpenUI Lang.</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

export default function App() {
  const [response, setResponse] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [telemetry, setTelemetry] = useState<SkyTelemetry | null>(null);
  const [mode, setMode] = useState<string>("—");
  const [sector, setSector] = useState<string>("LHR");
  const [parseStats, setParseStats] = useState<ParseStats>({ statements: 0, errors: 0, unresolved: 0 });
  const [errors, setErrors] = useState<OpenUIError[]>([]);
  const [activeChip, setActiveChip] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [audioOn, setAudioOn] = useState(isAudioEnabled);
  const [toast, setToast] = useState<string | null>(null);
  const [compare, setCompare] = useState<"openui" | "chat">("openui");
  const abortRef = useRef<AbortController | null>(null);
  const sectorRef = useRef(sector);
  sectorRef.current = sector;
  const rootJsonLenRef = useRef(0);
  const lastStreamBodyRef = useRef<Record<string, unknown>>({ prompt: SCENARIOS[0].prompt, scenario: SCENARIOS[0].id });
  const lastChipRef = useRef<string | undefined>(SCENARIOS[0].id);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2600);
  };

  const refreshTelemetry = useCallback(async (sec: string) => {
    try {
      const r = await fetch(`${API}/telemetry?sector=${encodeURIComponent(sec)}`, { cache: "no-store" });
      /* drop stale responses — a slower reply for the previous sector must
         never overwrite the telemetry of the sector the user is now on */
      const data = await r.json();
      if (r.ok && sec === sectorRef.current) setTelemetry(data);
    } catch {
      /* telemetry pills stay stale */
    }
  }, []);

  const runStream = useCallback(
    async (body: Record<string, unknown>, chip?: string) => {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setIsStreaming(true);
      setCompare("openui");
      lastStreamBodyRef.current = body;
      lastChipRef.current = chip;
      if (chip !== undefined) setActiveChip(chip);
      /* deterministic scenario chips pin the sector and skip the LLM gateway;
         typed free-text prompts go through the gateway (when configured) and
         carry fallbackSector so the server can still route Lagos → LOS */
      const wire = {
        ...(body.scenario ? { sector: sectorRef.current } : { fallbackSector: sectorRef.current }),
        preferLlm: !body.scenario,
        ...body,
      };
      /* the previous deck stays rendered until the first new chunk lands —
         no blank flash, no stale interactions (stage is inert while busy) */
      setParseStats({ statements: 0, errors: 0, unresolved: 0 });
      /* scrolled deep into an old drill-down? bring the stage top back into view */
      const stageEl = document.querySelector(".sb-stage");
      if (stageEl) {
        const r = stageEl.getBoundingClientRect();
        if (r.top < 0) {
          const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          stageEl.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
        }
      }
      try {
        await streamDeck(
          wire,
          (full) => {
            if (!ac.signal.aborted) setResponse(full);
          },
          (meta) => {
            if (ac.signal.aborted) return;
            if (typeof meta.mode === "string") setMode(meta.mode);
            if (typeof meta.sector === "string" && meta.sector !== sectorRef.current) {
              setSector(meta.sector);
              sectorRef.current = meta.sector;
            }
            if (meta.telemetry) setTelemetry(meta.telemetry as SkyTelemetry);
          },
          ac.signal,
        );
      } catch (e) {
        if (!ac.signal.aborted) showToast(`Stream failed: ${(e as Error).message}`);
      } finally {
        if (!ac.signal.aborted) setIsStreaming(false);
      }
    },
    [],
  );

  /* Auto-load the Avionics HUD on mount + telemetry poll */
  useEffect(() => {
    void refreshTelemetry("LHR");
    const t = window.setInterval(() => void refreshTelemetry(sectorRef.current), 20000);
    void runStream({ prompt: SCENARIOS[0].prompt, scenario: SCENARIOS[0].id }, SCENARIOS[0].id);
    return () => {
      window.clearInterval(t);
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const switchSector = (id: string, scenarioId?: string) => {
    const s = scenarioId ?? activeChip ?? "hud";
    const def = SCENARIOS.find((x) => x.id === s) ?? SCENARIOS[0];
    setSector(id);
    sectorRef.current = id;
    void runStream({ prompt: def.prompt, scenario: def.id, sector: id }, def.id);
  };

  const submitPrompt = () => {
    const p = prompt.trim();
    if (!p || isStreaming) return;
    setActiveChip(null);
    void runStream({ prompt: p });
  };

  const exportTle = useCallback(async (sectorId: string) => {
    try {
      const sec = /^[A-Z0-9]{2,8}$/i.test(sectorId) ? sectorId.toUpperCase() : sectorRef.current;
      window.open(`${API}/tle-pack?sector=${encodeURIComponent(sec)}`, "_blank", "noopener");
      showToast(`TLE pack downloading for ${sec}`);
    } catch (e) {
      showToast(`TLE pack failed: ${(e as Error).message}`);
    }
  }, []);

  const exportFlightPlan = useCallback(async () => {
    try {
      const r = await fetch(`${API}/telemetry?sector=${encodeURIComponent(sectorRef.current)}`, { cache: "no-store" });
      const tel = r.ok ? await r.json() : null;
      const blob = new Blob(
        [
          JSON.stringify(
            {
              pack: "SkyBurn flight-plan export",
              exportedAt: new Date().toISOString(),
              sector: sectorRef.current,
              telemetry: tel,
            },
            null,
            2,
          ),
        ],
        { type: "application/json" },
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `skyburn-flightplan-${sectorRef.current}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("Flight plan exported");
    } catch (e) {
      showToast(`Export failed: ${(e as Error).message}`);
    }
  }, []);

  const onAction = useCallback(
    async (event: LibraryEvent) => {
      const type = event.type as string;
      const params = (event as { params?: Record<string, unknown> }).params ?? {};
      if (type === "SwitchSector") {
        playSwitchClick();
        const raw = String(params.target ?? params.sectorId ?? "");
        const [sec, mode_] = raw.split(":");
        if (/^[A-Z0-9]{2,8}$/i.test(sec)) {
          switchSector(sec.toUpperCase(), mode_ && ["hud", "dispatch", "skypass", "radar"].includes(mode_) ? mode_ : undefined);
        } else if (["hud", "dispatch", "skypass", "radar"].includes(raw)) {
          switchSector(sectorRef.current, raw);
        }
      } else if (type === "LockAircraft") {
        const cs = String(params.callsign ?? "").toUpperCase();
        if (cs) {
          playTrafficAdvisory();
          setCompare("openui");
          void runStream({ prompt: `Lock onto live aircraft ${cs}`, callsign: cs, scenario: "aircraft" }, "radar");
        }
      } else if (type === "FocusSatellite") {
        const nm = String(params.name ?? "ISS").toUpperCase();
        playIssAcquired(nm === "CSS" ? "Tiangong" : "ISS");
        setCompare("openui");
        void runStream(
          { prompt: nm === "CSS" ? "Track the Tiangong CSS station — focused orbital pass deck" : "Track the ISS — focused orbital pass deck", scenario: "skypass" },
          "skypass",
        );
      } else if (type === "ExportTlePack") {
        void exportTle(String(params.sectorId ?? sectorRef.current));
      } else if (type === "ExportFlightPlan") {
        void exportFlightPlan();
      } else if (type === "open_url") {
        const url = safeHttpsUrl(String(params.url ?? ""));
        if (url) window.open(url, "_blank", "noopener");
        else showToast("Blocked unsafe URL");
      } else if (type === "continue_conversation") {
        const msg = (event as { humanFriendlyMessage?: string }).humanFriendlyMessage;
        if (msg) void runStream({ prompt: msg });
      }
    },
    [runStream, exportTle, exportFlightPlan],
  );

  const onParseResult = useCallback((result: ParseResult | null) => {
    if (!result) return;
    if (result.root) {
      try {
        rootJsonLenRef.current = JSON.stringify(result.root).length;
      } catch { /* circular guard */ }
    }
    setParseStats({
      statements: result.meta.statementCount,
      errors: result.meta.errors.length,
      unresolved: result.meta.unresolved.length,
    });
  }, []);

  const onError = useCallback((errs: OpenUIError[]) => setErrors(errs), []);

  const tel = telemetry;
  const iss = tel?.satellites?.[0];
  /* REAL token savings: tokens ≈ bytes/4 — streamed OpenUI Lang vs the JSON
     element tree it parses into (what a JSON-protocol UI would ship). */
  const savings = response && rootJsonLenRef.current > 0
    ? Math.max(0, Math.round((1 - response.length / 4 / (rootJsonLenRef.current / 4)) * 100))
    : 0;

  return (
    <Shell>
      <div className="cg-canvas">
        <div className="sb-cockpit">
          <div className="sb-cockpit-brand">
            <h1 className="sb-cockpit-title">SkyBurn <span className="sb-cockpit-sub">Flight simulator</span></h1>
          </div>
          <div className="sb-cockpit-controls">
            <label className="sb-sector-select">
              <span className="sb-sector-select-cap">Sector</span>
              <select
                value={sector}
                disabled={isStreaming}
                aria-label="Active sector"
                onChange={(e) => {
                  playSwitchClick();
                  switchSector(e.target.value);
                }}
              >
                {SECTOR_PILLS.map((x) => (
                  <option key={x.id} value={x.id}>{x.label}</option>
                ))}
              </select>
            </label>
            <button
              className={`cg-icon-btn sb-ctl${audioOn ? " is-on" : ""}`}
              onClick={() => {
                const next = !audioOn;
                setAudioEnabled(next);
                setAudioOn(next);
                if (next) playSwitchClick();
              }}
              aria-pressed={audioOn}
              aria-label={audioOn ? "Mute cockpit audio" : "Enable cockpit audio and TCAS voice"}
              title={audioOn ? "Mute cockpit audio" : "Enable cockpit audio and TCAS voice"}
            >
              {audioOn ? <Volume2 size={16} /> : <VolumeX size={16} />}
            </button>
            <button
              className="cg-icon-btn sb-ctl"
              onClick={() => setInspectorOpen(true)}
              aria-label={`OpenUI Lang inspector — ${parseStats.statements} statements, ${parseStats.errors} errors`}
              title="OpenUI Lang inspector"
            >
              <Braces size={16} />
            </button>
          </div>
        </div>

        <div className="sb-command">
          <nav className="sb-segmented" aria-label="Cockpit screens">
            {SCENARIOS.map((sc) => (
              <button
                key={sc.id}
                className={`sb-seg${activeChip === sc.id ? " is-on" : ""}`}
                disabled={isStreaming}
                aria-current={activeChip === sc.id ? "page" : undefined}
                onClick={() => {
                  playSwitchClick();
                  void runStream({ prompt: sc.prompt, scenario: sc.id }, sc.id);
                }}
                title={sc.note}
              >
                {sc.label}
              </button>
            ))}
          </nav>
          <details className="sb-composer">
            <summary>
              <span>Plan a mission</span>
            </summary>
            <div className="sb-composer-body">
              <div className="sb-command-row">
                <input
                  className="sb-command-input"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && submitPrompt()}
                  placeholder="e.g. Plan a 14 km Lagos drone survey with 900g payload"
                  disabled={isStreaming}
                  aria-label="Mission prompt"
                />
                <button className="cg-btn cg-btn-primary" onClick={submitPrompt} disabled={isStreaming || !prompt.trim()}>
                  {isStreaming ? "Streaming…" : "Compose"}
                </button>
              </div>
              <div className="sb-missions" aria-label="Mission quick-launch">
                {MISSIONS.map((m) => (
                  <button
                    key={m.label}
                    className="sb-mission"
                    disabled={isStreaming}
                    onClick={() => {
                      playSwitchClick();
                      void runStream({ prompt: m.prompt, scenario: m.scenario, sector: m.sector }, m.scenario);
                    }}
                  >
                    {m.label}
                  </button>
                ))}
                <button
                  className={`sb-mission sb-compare-toggle${compare === "chat" ? " is-burning" : ""}`}
                  onClick={() => setCompare(compare === "openui" ? "chat" : "openui")}
                  title="Toggle the wall-of-text comparison"
                >
                  <Flame size={13} style={{ marginInlineEnd: 5, verticalAlign: "-2px" }} />
                  {compare === "openui" ? "Compare: normal chat" : "Burn the chat"}
                </button>
              </div>
              <div className="sb-telempills" aria-label="Live telemetry">
                <span className="cg-pill sb-mode-pill" title={mode.startsWith("gateway") ? "Composed by the configured LLM gateway" : "Composed deterministically from live telemetry by the local synthesizer"}>
                  <span className="cg-dot" />{mode}
                </span>
                <span className={`cg-pill ${tel?.live.adsb ? "is-ok" : ""}`}>
                  <span className="cg-dot" />{sector} · {tel?.aircraft?.count ?? "…"} ac{tel && !tel.live.adsb ? " (offline)" : ""}
                </span>
                <span className={`cg-pill ${tel?.live.tle ? "is-ok" : ""}`}>
                  <span className="cg-dot" />ISS {iss ? `${iss.velKmS} km/s` : "…"}
                </span>
                <span className={`cg-pill ${tel?.live.weather ? "is-ok" : ""}`}>
                  <span className="cg-dot" />Wind {tel?.weather?.live ? `${Math.round(tel.weather.windKmh)} km/h` : "offline"}
                </span>
                {savings > 0 ? (
                  <span className="cg-pill is-ok" title="Real measurement: streamed OpenUI Lang tokens vs the JSON element tree it parses into (tokens ≈ bytes/4)">
                    ~{savings}% fewer tokens vs JSON
                  </span>
                ) : null}
              </div>
            </div>
          </details>
        </div>

        {tel && (!tel.live.adsb || !tel.live.tle || !tel.live.weather) ? (
          <div className="sb-offline-note mono" role="status">
            {[
              !tel.live.adsb ? "Traffic offline" : "",
              !tel.live.weather ? "Weather offline" : "",
              !tel.live.adsb || !tel.live.weather ? "Preflight unavailable" : "",
              !tel.live.tle ? "Using saved orbital data" : "",
            ].filter(Boolean).join(" · ")}
          </div>
        ) : null}
        <div className={`sb-stage${isStreaming ? " is-busy" : ""}`} aria-busy={isStreaming} inert={isStreaming}>
          {isStreaming ? (
            <div className="sb-streaming-bar">
              <span className="cg-dot" />
              streaming openui-lang · {parseStats.statements} statements · {parseStats.unresolved} pending refs
            </div>
          ) : null}
          {compare === "chat" ? (
            <SkyWallOfText
              prompt={String(lastStreamBodyRef.current.prompt ?? prompt)}
              onBurn={() => {
                setCompare("openui");
                void runStream(lastStreamBodyRef.current, lastChipRef.current);
              }}
            />
          ) : response === null && !isStreaming ? (
            <div className="sb-stage-empty">Composing the first deck…</div>
          ) : (
            <Renderer
              response={response}
              library={skyLibrary}
              isStreaming={isStreaming}
              onAction={onAction}
              onParseResult={onParseResult}
              onError={onError}
            />
          )}
          {errors.length > 0 && !isStreaming ? (
            <p className="sb-note warn">{errors.length} render warning(s) — see inspector.</p>
          ) : null}
        </div>
      </div>

      <div className={`sb-inspector-scrim${inspectorOpen ? " open" : ""}`} onClick={() => setInspectorOpen(false)} />
      <aside className={`sb-inspector${inspectorOpen ? " open" : ""}`} aria-label="OpenUI Lang inspector">
        <div className="sb-inspector-head">
          <span className="sb-inspector-title">{"<>"} OpenUI Lang 1.0</span>
          <div className="sb-inspector-meta">
            <span className="sb-badge sb-badge-accent">{parseStats.statements} statements</span>
            <span className={`sb-badge ${parseStats.errors === 0 ? "sb-badge-ok" : "sb-badge-danger"}`}>
              {parseStats.errors} parse errors
            </span>
            <span className="sb-badge sb-badge-ok">~{savings}% vs JSON</span>
            <button
              className="sb-btn sb-btn-ghost sb-btn-sm"
              disabled={!response}
              onClick={() => {
                if (response) {
                  void navigator.clipboard?.writeText(response);
                  showToast("OpenUI Lang source copied");
                }
              }}
            >
              Copy
            </button>
            <button className="cg-icon-btn" aria-label="Close inspector" onClick={() => setInspectorOpen(false)}>
              ×
            </button>
          </div>
        </div>
        <div className="sb-inspector-body">
          <pre className="sb-inspector-src">{highlightProgram(response)}</pre>
        </div>
      </aside>

      {toast ? <div className="sb-toast">{toast}</div> : null}
    </Shell>
  );
}
