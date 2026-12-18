import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAppServer } from "../server/index.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

let server: Server;
let base = "";

beforeAll(async () => {
  server = createAppServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

describe("http server", () => {
  it("GET / redirects to the cockpit", async () => {
    const res = await fetch(`${base}/`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/openui/skyburn");
  });

  it("GET /api/openui/skyburn/health returns service health", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/health?sector=LOS`);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.service).toBe("skyburn");
    expect(j.upstream.sector).toBe("LOS");
    expect(Array.isArray(j.upstream.satellites)).toBe(true);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("GET /api/openui/skyburn/telemetry returns live sector telemetry", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/telemetry?sector=LHR`);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.sector.id).toBe("LHR");
    expect(Array.isArray(j.satellites)).toBe(true);
    expect(j.satellites.length).toBeGreaterThanOrEqual(1);
    expect(j.satellites[0].altKm).toBeGreaterThan(300);
    expect(typeof j.live).toBe("object");
  });

  it("POST /api/openui/skyburn/protocol/dispatch blocks overweight missions — bypass flags ignored", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/protocol/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sectorId: "LOS",
        distanceKm: 10,
        payloadGrams: 3500,
        cruiseKmh: 40,
        altitudeM: 400,
        batteryWh: 300,
        reserveFloorPct: 5,
        headingDeg: 90,
        overrideSafety: true,
        cleared: true,
        skipChecks: true,
      }),
    });
    expect(res.status).toBe(403);
    const j = await res.json();
    expect(j.code).toBe("DISPATCH_NO_GO");
    expect(Array.isArray(j.gates)).toBe(true);
  });

  it("POST /api/openui/skyburn/protocol/dispatch rejects unknown sectors", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/protocol/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sectorId: "XX9", distanceKm: 5, payloadGrams: 100, altitudeM: 50, batteryWh: 100, reserveFloorPct: 20, headingDeg: 0 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_SECTOR");
  });

  it("GET /api/openui/skyburn/protocol/ledger records dispatch attempts", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/protocol/ledger`);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.ledgerLength).toBeGreaterThan(0);
    expect(typeof j.headHash).toBe("string");
  });

  it("GET /api/openui/skyburn/tle-pack downloads the offline pack", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/tle-pack?sector=LOS`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("skyburn-skypass-LOS.json");
    const j = await res.json();
    expect(j.pack).toContain("SkyPass");
    expect(Array.isArray(j.satellites)).toBe(true);
    expect(j.satellites[0].l1).toMatch(/^1 /);
  });

  it("POST /api/openui/skyburn/stream emits SSE openui-lang", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "open the avionics hud", scenario: "hud", sector: "LOS", preferLlm: false }),
      signal: AbortSignal.timeout(25_000),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: meta");
    expect(text).toContain("event: chunk");
    expect(text).toContain("event: done");
    /* reassemble chunks → the program must be a CockpitDeck program */
    const program = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => {
        try {
          const j = JSON.parse(l.slice(5));
          return typeof j.text === "string" ? j.text : "";
        } catch {
          return "";
        }
      })
      .join("");
    expect(program).toContain("CockpitDeck(");
    expect(program).toContain("TacticalRadarCanvas(");
  }, 30_000);

  it("typed Lagos prompt with fallbackSector LHR resolves to LOS metadata", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: "Plan a 14 km Lagos drone survey with 900g payload",
        fallbackSector: "LHR",
        preferLlm: false,
      }),
      signal: AbortSignal.timeout(25_000),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const meta = text.match(/event: meta\r?\ndata: (.+)/);
    expect(JSON.parse(meta![1]).sector).toBe("LOS");
  }, 30_000);

  it("stream honors explicit sector + scenario over prompt", async () => {
    const res = await fetch(`${base}/api/openui/skyburn/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "iss pass over london", scenario: "radar", sector: "JFK", preferLlm: false }),
      signal: AbortSignal.timeout(25_000),
    });
    const text = await res.text();
    expect(text).toContain('"sector":"JFK"');
    expect(text).toContain('"intent":"radar"');
    expect(text).toContain("TrafficTable(");
  }, 30_000);
});
