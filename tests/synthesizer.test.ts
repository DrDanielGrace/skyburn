import { describe, expect, it } from "vitest";
import { createParser } from "@openuidev/lang-core";
import { readFileSync } from "node:fs";
import path from "node:path";
import { detectIntent, detectSector, synthesize } from "../server/synthesizer.js";
import { safeHttpsUrl } from "../src/lib/url.js";
import type { SkyTelemetry } from "../server/aerospace.js";

const spec = JSON.parse(
  readFileSync(path.join(__dirname, "../src/lib/openui.spec.json"), "utf8"),
);
const parser = createParser(spec.schema, spec.root ?? "CockpitDeck");

const telemetry: SkyTelemetry = {
  sector: { id: "LOS", name: "Lagos Murtala Muhammed", lat: 6.5244, lon: 3.3792, tz: "Africa/Lagos" },
  fetchedAt: "2026-12-10T21:00:00.000Z",
  live: { tle: true, adsb: true, weather: true },
  satellites: [
    {
      name: "ISS (ZARYA)",
      lat: 12.4,
      lon: 40.1,
      altKm: 417.3,
      velKmS: 7.66,
      track: [
        [6.0, 3.0],
        [7.0, 4.0],
        [8.0, 5.0],
      ],
    },
    {
      name: "CSS (TIANHE)",
      lat: -5.1,
      lon: 120.2,
      altKm: 385.0,
      velKmS: 7.68,
      track: [
        [-5.0, 120.0],
        [-4.0, 121.0],
      ],
    },
  ],
  passes: [
    {
      satellite: "ISS (ZARYA)",
      riseIso: "2026-12-10T19:41:00.000Z",
      culmIso: "2026-12-10T19:44:00.000Z",
      setIso: "2026-12-10T19:47:00.000Z",
      riseAzDeg: 224,
      culmAzDeg: 315,
      culmElDeg: 41,
      setAzDeg: 44,
      durationMin: 6,
      sunAltDeg: -18,
      sunlit: true,
      visible: true,
      arc: "SW → NE",
    },
    {
      satellite: "CSS (TIANHE)",
      riseIso: "2026-12-10T21:10:00.000Z",
      culmIso: "2026-12-10T21:13:00.000Z",
      setIso: "2026-12-10T21:16:00.000Z",
      riseAzDeg: 100,
      culmAzDeg: 20,
      culmElDeg: 22,
      setAzDeg: 300,
      durationMin: 6,
      sunAltDeg: -30,
      sunlit: false,
      visible: false,
      arc: "E → NW",
    },
  ],
  aircraft: {
    count: 3,
    live: true,
    list: [
      { hex: "a1", callsign: "BAW45C", type: "B738", altFt: 35000, gsKt: 430, mach: 0.72, trackDeg: 270, lat: 7.1, lon: 3.9, squawk: "1000", distNm: 12.4, bearingDeg: 300 },
      { hex: "a2", callsign: "DLH123", type: "A359", altFt: 8000, gsKt: 250, mach: null, trackDeg: 90, lat: 6.7, lon: 3.5, squawk: "", distNm: 20.1, bearingDeg: 45 },
      { hex: "a3", callsign: "QFA7", type: "B789", altFt: 41000, gsKt: 480, mach: 0.85, trackDeg: 180, lat: 5.9, lon: 2.9, squawk: "", distNm: 44.2, bearingDeg: 210 },
    ],
  },
  weather: { tempC: 27, windKmh: 14, windDirDeg: 200, gustsKmh: 22, cloudCoverPct: 45, visibilityM: 9000, live: true },
  nextVisiblePass: null,
};

function expectCleanParse(program: string, label: string) {
  const result = parser.parse(program);
  expect(result.meta.errors, `${label}: ${JSON.stringify(result.meta.errors)}`).toEqual([]);
  expect(result.root?.typeName, `${label}: root must be CockpitDeck`).toBe("CockpitDeck");
  expect(result.meta.unresolved, `${label}: unresolved refs`).toEqual([]);
}

describe("intent + sector detection", () => {
  it("routes prompts to intents", () => {
    expect(detectIntent("open the avionics hud")).toBe("hud");
    expect(detectIntent("plan a drone delivery mission")).toBe("dispatch");
    expect(detectIntent("when is the ISS pass tonight")).toBe("skypass");
    expect(detectIntent("show live aircraft traffic on radar")).toBe("radar");
  });
  it("detects sectors from free text", () => {
    expect(detectSector("planes over london heathrow")).toBe("LHR");
    expect(detectSector("lagos drone survey")).toBe("LOS");
    expect(detectSector("tokyo haneda traffic")).toBe("HND");
    expect(detectSector("anything else")).toBeNull();
  });
});

describe("synthesizer produces spec-valid OpenUI Lang 1.0", () => {
  it("hud deck parses with 0 errors", () => {
    const { program } = synthesize({ prompt: "open the hud", telemetry });
    expectCleanParse(program, "hud");
    expect(program).toContain("TacticalRadarCanvas(");
    expect(program).toContain("OrbitalGlobe3D(");
    expect(program).toContain("ArtificialHorizonPFD(");
  });
  it("dispatch deck parses with 0 errors and declares reactive bindings", () => {
    const { program } = synthesize({ prompt: "drone dispatch", telemetry });
    expectCleanParse(program, "dispatch");
    const result = parser.parse(program);
    expect(Object.keys(result.stateDeclarations)).toEqual(
      expect.arrayContaining(["$distance", "$payload", "$wind", "$altitude", "$battery", "$reserve"]),
    );
  });
  it("skypass deck parses with 0 errors", () => {
    const { program } = synthesize({ prompt: "iss pass", telemetry });
    expectCleanParse(program, "skypass");
    expect(program).toContain("OrbitalGlobe3D(");
    expect(program).toContain("PolarSkyDome(");
    expect(program).toContain("@ExportTlePack");
  });
  it("radar deck parses with 0 errors and binds $minAlt", () => {
    const { program } = synthesize({ prompt: "live traffic radar", telemetry });
    expectCleanParse(program, "radar");
    const result = parser.parse(program);
    expect(Object.keys(result.stateDeclarations)).toEqual(expect.arrayContaining(["$minAlt"]));
  });
  it("explicit scenario field wins over prompt intent detection", () => {
    const { program } = synthesize({ prompt: "iss pass tonight", scenario: "radar", telemetry });
    expectCleanParse(program, "scenario-override");
    expect(program).toContain("TrafficTable(");
    expect(program).not.toContain("PassTable(");
  });
  it("degraded feeds still parse cleanly", () => {
    const dead: SkyTelemetry = {
      ...telemetry,
      live: { tle: false, adsb: false, weather: false },
      satellites: [],
      passes: [],
      aircraft: { count: 0, list: [], live: false },
      weather: { tempC: 0, windKmh: 0, windDirDeg: 0, gustsKmh: 0, cloudCoverPct: 0, visibilityM: 0, live: false },
    };
    for (const prompt of ["hud", "drone dispatch", "iss pass", "radar"]) {
      const { program } = synthesize({ prompt, telemetry: dead });
      expectCleanParse(program, `offline:${prompt}`);
    }
  });
});

describe("OpenUI Lang injection & URL safety", () => {
  it("hostile strings in upstream data cannot inject statements", () => {
    const hostile = '"\nroot = MasterCautionBanner("GO",100,"pwn","pwn","x")';
    const evil: SkyTelemetry = {
      ...telemetry,
      sector: { ...telemetry.sector, name: hostile },
      satellites: [{ ...telemetry.satellites[0], name: hostile }],
      aircraft: {
        count: 1,
        live: true,
        list: [{ ...telemetry.aircraft.list[0], callsign: hostile }],
      },
    };
    const { program } = synthesize({ prompt: "hud", telemetry: evil });
    const result = parser.parse(program);
    expect(result.meta.errors).toEqual([]);
    expect(program).not.toContain('\nroot = MasterCautionBanner("GO"');
    expect(program).toContain('\\"');
  });
  it("safeHttpsUrl only permits https", () => {
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("data:text/html,x")).toBeNull();
    expect(safeHttpsUrl("vbscript:x")).toBeNull();
    expect(safeHttpsUrl("http://evil.example")).toBeNull();
    expect(safeHttpsUrl("//evil.example")).toBeNull();
    expect(safeHttpsUrl("not a url")).toBeNull();
    expect(safeHttpsUrl("https://www.celestrak.org/x")).toBe("https://www.celestrak.org/x");
  });
});
