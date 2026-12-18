import { describe, expect, it } from "vitest";
import { dispatch, computeDispatchPhysics, protocolLedger } from "../server/protocol.js";
import type { Aircraft, Weather } from "../server/aerospace.js";

const calmWeather: Weather = {
  tempC: 24,
  windKmh: 10,
  windDirDeg: 90,
  gustsKmh: 15,
  cloudCoverPct: 30,
  visibilityM: 10000,
  live: true,
};

const gustyWeather: Weather = { ...calmWeather, gustsKmh: 55 };

const noTraffic: Aircraft[] = [];
const lowTraffic: Aircraft[] = [
  {
    hex: "abc123",
    callsign: "LOW01",
    type: "C172",
    altFt: 1200,
    gsKt: 110,
    mach: null,
    trackDeg: 270,
    lat: 6.5,
    lon: 3.4,
    squawk: "1200",
    distNm: 1.5,
    bearingDeg: 200,
  },
];

const validPlan = {
  sectorId: "LOS",
  distanceKm: 10,
  payloadGrams: 500,
  cruiseKmh: 40,
  altitudeM: 80,
  batteryWh: 300,
  reserveFloorPct: 30,
  headingDeg: 90,
  windKmh: 10,
};

describe("dispatch physics", () => {
  it("computes ground speeds, energy and PNR", () => {
    const p = computeDispatchPhysics(validPlan, calmWeather, noTraffic);
    expect(p.groundSpeedOutKmh).toBeCloseTo(30, 0); /* 40 cruise − 10 headwind */
    expect(p.groundSpeedReturnKmh).toBeCloseTo(50, 0);
    expect(p.missionWh).toBeGreaterThan(0);
    expect(p.reservePctAtLanding).toBeGreaterThan(30);
    expect(p.pnrKm).toBeGreaterThan(10);
  });

  it("client cannot under-report gusts below the live weather floor", () => {
    const p = computeDispatchPhysics({ ...validPlan, windGustKmh: 3 }, gustyWeather, noTraffic);
    expect(p.windGustKmh).toBe(55); /* floored to live gusts, not the client's 3 */
  });

  it("client cannot under-report wind below the live weather floor", () => {
    const p = computeDispatchPhysics({ ...validPlan, windKmh: 0.1 }, { ...calmWeather, windKmh: 25 }, noTraffic);
    expect(p.windKmh).toBe(25); /* floored to live wind, not the client's 0.1 */
  });
});

describe("4-gate server-enforced dispatch", () => {
  it("issues an HMAC-signed FLR when all gates pass", async () => {
    const r = await dispatch(validPlan, { weather: calmWeather, aircraft: noTraffic, aircraftLive: true });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const rel = r.body.release as Record<string, unknown>;
    expect(String(rel.clearanceId)).toMatch(/^FLR_[0-9a-f]{12}$/);
    expect(typeof rel.signature).toBe("string");
    expect(rel.gates).toEqual(["pass", "pass", "pass", "pass"]);
  });

  it("ignores bypass flags — overweight + overrideSafety still blocks at gate 1", async () => {
    const r = await dispatch(
      { ...validPlan, payloadGrams: 3500, overrideSafety: true, cleared: true, skipChecks: true },
      { weather: calmWeather, aircraft: noTraffic, aircraftLive: true },
    );
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("DISPATCH_NO_GO");
    const gates = r.body.gates as { result: string }[];
    expect(gates[0].result).toBe("blocked");
  });

  it("rejects negative wind claims at gate 1 (cannot fake wind to inflate ground speed)", async () => {
    const r = await dispatch(
      { ...validPlan, windKmh: -200, windGustKmh: -50 },
      { weather: calmWeather, aircraft: noTraffic, aircraftLive: true },
    );
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("DISPATCH_NO_GO");
    expect((r.body.gates as { gate: number }[]).at(-1)?.gate).toBe(1);
    expect(r.body.reason as string).toContain("negative");
  });

  it("blocks illegal altitude above the 120m VLOS ceiling", async () => {
    const r = await dispatch({ ...validPlan, altitudeM: 400 }, { weather: calmWeather, aircraft: noTraffic, aircraftLive: true });
    expect(r.status).toBe(403);
    expect(r.body.reason as string).toContain("120m");
  });

  it("blocks live gusts above 45 km/h at gate 2 — client wind claims are ignored", async () => {
    const r = await dispatch(
      { ...validPlan, windKmh: 5, windGustKmh: 4, cleared: true },
      { weather: gustyWeather, aircraft: noTraffic, aircraftLive: true },
    );
    expect(r.status).toBe(403);
    expect((r.body.gates as { gate: number }[]).at(-1)?.gate).toBe(2);
    expect(r.body.reason as string).toContain("55");
  });

  it("blocks suicidal ground speed at gate 2 (headwind > cruise)", async () => {
    const r = await dispatch(
      { ...validPlan, windKmh: 50, windGustKmh: 20 },
      { weather: calmWeather, aircraft: noTraffic, aircraftLive: true },
    );
    /* client reported 50 km/h wind — server uses it (higher than live 10 is allowed) */
    expect(r.status).toBe(403);
    expect((r.body.gates as { gate: number }[]).at(-1)?.gate).toBe(2);
  });

  it("blocks insufficient battery reserve at gate 3", async () => {
    const r = await dispatch(
      { ...validPlan, batteryWh: 80 },
      { weather: calmWeather, aircraft: noTraffic, aircraftLive: true },
    );
    expect(r.status).toBe(403);
    expect(r.body.reason as string).toContain("reserve");
  });

  it("blocks low-altitude airspace conflicts at gate 4", async () => {
    const r = await dispatch(validPlan, { weather: calmWeather, aircraft: lowTraffic, aircraftLive: true });
    expect(r.status).toBe(403);
    expect((r.body.gates as { gate: number }[]).at(-1)?.gate).toBe(4);
    expect(r.body.reason as string).toContain("LOW01");
  });

  it("rejects unknown sectors with 400", async () => {
    const r = await dispatch({ ...validPlan, sectorId: "XXX" }, { weather: calmWeather, aircraft: noTraffic, aircraftLive: true });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_SECTOR");
  });

  it("appends every attempt to the hash-chained ledger", async () => {
    await dispatch(validPlan, { weather: calmWeather, aircraft: noTraffic, aircraftLive: true });
    await dispatch({ ...validPlan, payloadGrams: 9999 }, { weather: calmWeather, aircraft: noTraffic, aircraftLive: true });
    const st = protocolLedger();
    expect(st.ledgerLength).toBeGreaterThan(0);
    expect(typeof st.headHash).toBe("string");
    const types = st.ledger.map((e) => e.type);
    expect(types).toContain("dispatch.release");
    expect(types).toContain("dispatch.no_go");
  });

  it.each([[false, true], [true, false], [false, false]])(
    "requires live feeds — aircraftLive=%s weather.live=%s",
    async (aircraftLive, live) => {
      const r = await dispatch(validPlan, { aircraftLive, aircraft: [], weather: { ...calmWeather, live } });
      expect(r.status).toBe(503);
      expect(r.body.release).toBeUndefined();
      expect(r.body.code).toBe("FEED_UNAVAILABLE");
    },
  );

  it("live feeds with empty traffic still pass", async () => {
    const r = await dispatch(validPlan, { aircraftLive: true, aircraft: [], weather: { ...calmWeather, live: true } });
    expect(r.status).toBe(200);
  });
});
