import { afterEach, describe, expect, it, vi } from "vitest";
import * as satellite from "satellite.js";
import { _internals, SECTORS, compass, getSector } from "../server/aerospace.js";

const { propagateNow, computePasses, FALLBACK_TLES, fetchAircraft } = _internals;
const [issL1, issL2] = FALLBACK_TLES["ISS (ZARYA)"];
const los = SECTORS.find((s) => s.id === "LOS")!;

describe("sector config", () => {
  it("resolves sectors and defaults to LHR", () => {
    expect(getSector("LOS").id).toBe("LOS");
    expect(getSector("los").id).toBe("LOS");
    expect(getSector(undefined).id).toBe("LHR");
    expect(getSector("XX").id).toBe("LHR");
    expect(getSector("garbage$").id).toBe("LHR");
  });
  it("compass bearing names work", () => {
    expect(compass(0)).toBe("N");
    expect(compass(90)).toBe("E");
    expect(compass(247)).toBe("WSW");
    expect(compass(359)).toBe("N");
  });
});

describe("real SGP4 propagation (satellite.js + TLE)", () => {
  it("ISS propagates to a valid live state", () => {
    const st = propagateNow(issL1, issL2, "ISS (ZARYA)", new Date());
    expect(st).not.toBeNull();
    expect(st!.lat).toBeGreaterThan(-52);
    expect(st!.lat).toBeLessThan(52);
    expect(st!.lon).toBeGreaterThanOrEqual(-180);
    expect(st!.lon).toBeLessThanOrEqual(180);
    expect(st!.altKm).toBeGreaterThan(380);
    expect(st!.altKm).toBeLessThan(450);
    expect(st!.velKmS).toBeGreaterThan(7.4);
    expect(st!.velKmS).toBeLessThan(7.9);
    /* 45-minute ground track is populated */
    expect(st!.track.length).toBeGreaterThanOrEqual(45);
    for (const [la, lo] of st!.track) {
      expect(Math.abs(la)).toBeLessThanOrEqual(52);
      expect(Math.abs(lo)).toBeLessThanOrEqual(180);
    }
  });

  it("computes 48h passes over Lagos with valid fields", () => {
    const satrec = satellite.twoline2satrec(issL1, issL2);
    const passes = computePasses(satrec, "ISS (ZARYA)", los, new Date());
    /* ISS orbits ~15.5x/day — a 48h window over any site yields many rises above 8° */
    expect(passes.length).toBeGreaterThan(0);
    for (const p of passes) {
      expect(p.culmElDeg).toBeGreaterThan(8);
      expect(p.culmElDeg).toBeLessThanOrEqual(90);
      expect(p.durationMin).toBeGreaterThan(0);
      expect(p.durationMin).toBeLessThan(15);
      expect(p.riseIso < p.culmIso && p.culmIso <= p.setIso).toBe(true);
      expect(typeof p.sunlit).toBe("boolean");
      expect(typeof p.visible).toBe("boolean");
      if (p.visible) {
        expect(p.culmElDeg).toBeGreaterThanOrEqual(10);
        expect(p.sunAltDeg).toBeLessThanOrEqual(-6);
        expect(p.sunlit).toBe(true);
      }
      expect(p.arc).toMatch(/→/);
    }
  });
});

describe("ADS-B normalization — real haversine distNm & true bearingDeg", () => {
  const { normalizeAircraft, haversineNm, trueBearingDeg } = _internals;

  it("computes real distNm & bearingDeg when adsb.lol omits r_dst/r_dir", () => {
    /* LHR sector center → EGPH Edinburgh approach ≈ 113 nm, bearing ≈ 286° (WNW) */
    const list = normalizeAircraft(
      [{ hex: "400abc", flight: "SHT88M", t: "A320", alt_baro: 39000, gs: 450, track: 135, lat: 51.9547, lon: -3.3936 }],
      51.47,
      -0.4543,
    );
    expect(list).toHaveLength(1);
    const a = list[0];
    expect(a.distNm).toBeGreaterThan(112);
    expect(a.distNm).toBeLessThan(114);
    expect(a.bearingDeg).toBeGreaterThanOrEqual(284);
    expect(a.bearingDeg).toBeLessThanOrEqual(288);
    expect(compass(a.bearingDeg)).toBe("WNW");
  });

  it("raw haversine/bearing helpers agree with the known fix", () => {
    expect(haversineNm(51.47, -0.4543, 51.9547, -3.3936)).toBeGreaterThan(112);
    expect(haversineNm(51.47, -0.4543, 51.9547, -3.3936)).toBeLessThan(114);
    const b = trueBearingDeg(51.47, -0.4543, 51.9547, -3.3936);
    expect(b).toBeGreaterThanOrEqual(284);
    expect(b).toBeLessThanOrEqual(288);
    /* due east of an equatorial point → 90° */
    expect(trueBearingDeg(0, 0, 0, 10)).toBeCloseTo(90, 5);
  });

  it("drops aircraft without valid numeric lat/lon (no pile-up at sector center)", () => {
    const list = normalizeAircraft(
      [
        { hex: "noloc1", flight: "X", alt_baro: 30000, lat: null, lon: null },
        { hex: "noloc2", flight: "Y", alt_baro: 30000 },
        { hex: "ok1", flight: "OK", alt_baro: 30000, lat: 52.0, lon: -1.0 },
      ],
      51.47,
      -0.4543,
    );
    expect(list).toHaveLength(1);
    expect(list[0].hex).toBe("ok1");
    expect(list[0].distNm).toBeGreaterThan(0);
  });

  it("honors finite positive r_dst/r_dir when upstream provides them", () => {
    const list = normalizeAircraft(
      [{ hex: "ok2", flight: "UP", alt_baro: 20000, lat: 51.5, lon: -0.4, r_dst: 42.34, r_dir: 77.6 }],
      51.47,
      -0.4543,
    );
    expect(list[0].distNm).toBe(42.3);
    expect(list[0].bearingDeg).toBe(78);
  });
});


describe("live ADS-B failover (opendata.adsb.fi primary, adsb.lol fallback)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const sampleAc = {
    hex: "4008ad", flight: "BAW59  ", t: "B77W", alt_baro: 35000, gs: 480,
    mach: 0.84, track: 270, lat: 51.6, lon: -0.6, squawk: "1000",
  };

  it("parses the `aircraft` key used by opendata.adsb.fi", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({ aircraft: [sampleAc] }),
    })));
    const r = await fetchAircraft(51.47, -0.4543);
    expect(r.live).toBe(true);
    expect(r.list.length).toBe(1);
    expect(r.list[0].callsign).toBe("BAW59");
    expect(r.list[0].altFt).toBe(35000);
    expect(r.list[0].distNm).toBeGreaterThan(0);
  });

  it("falls back to api.adsb.lol `ac` key when the primary fails", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("adsb.fi")) throw new Error("primary down");
      return { ok: true, json: async () => ({ ac: [sampleAc] }) };
    }));
    /* fresh cache key so the 30s TTL does not mask the failover */
    const r = await fetchAircraft(40.64, -73.78);
    expect(r.live).toBe(true);
    expect(r.list.length).toBe(1);
    expect(calls.some((u) => u.includes("adsb.fi"))).toBe(true);
    expect(calls.some((u) => u.includes("adsb.lol"))).toBe(true);
  });

  it("reports live:false only when every source fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("all down"); }));
    const r = await fetchAircraft(35.55, 139.78);
    expect(r.live).toBe(false);
    expect(r.list).toEqual([]);
  });

  it("serves repeat polls from the 30s cache without extra fetches", async () => {
    const fn = vi.fn(async () => ({ ok: true, json: async () => ({ aircraft: [sampleAc] }) }));
    vi.stubGlobal("fetch", fn);
    await fetchAircraft(6.52, 3.38);
    const after1 = fn.mock.calls.length;
    await fetchAircraft(6.52, 3.38);
    expect(fn.mock.calls.length).toBe(after1);
  });
});
