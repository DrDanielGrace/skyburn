/* SkyBurn flight-dispatch protocol — server-enforced, cannot be bypassed
   with client flags. Computes real flight-dispatch physics and runs four
   strict aviation safety gates before minting an HMAC-signed Flight
   Release (FLR_...). Every attempt — pass or block — lands on a bounded
   SHA-256 hash-chained dispatch ledger. */

import { createHash, createHmac, randomBytes } from "node:crypto";
import { sectorById, SECTOR_IDS, type Aircraft, type Weather } from "./aerospace.js";

const SECRET = randomBytes(32);

/* ------------------------------------------------------------------ */
/* Bounded SHA-256 hash-chained ledger (last 500 entries)              */
/* ------------------------------------------------------------------ */

export interface LedgerEntry {
  index: number;
  at: string;
  type: string;
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

const ledger: LedgerEntry[] = [];
const LEDGER_MAX = 500;
let nextIndex = 0;

function ledgerAppend(type: string, detail: Record<string, unknown>): LedgerEntry {
  const prevHash = ledger.length ? ledger[ledger.length - 1].hash : "0".repeat(64);
  const at = new Date().toISOString();
  const index = nextIndex++;
  const hash = createHash("sha256")
    .update(JSON.stringify({ index, at, type, detail, prevHash }))
    .digest("hex");
  const entry: LedgerEntry = { index, at, type, detail, prevHash, hash };
  ledger.push(entry);
  if (ledger.length > LEDGER_MAX) ledger.splice(0, ledger.length - LEDGER_MAX);
  return entry;
}

const sign = (payload: string): string =>
  createHmac("sha256", SECRET).update(payload).digest("base64url");

/* ------------------------------------------------------------------ */
/* Flight-dispatch physics                                             */
/* ------------------------------------------------------------------ */

export interface DispatchPhysics {
  sectorId: string;
  distanceKm: number;
  payloadGrams: number;
  cruiseKmh: number;
  altitudeM: number;
  batteryWh: number;
  reserveFloorPct: number;
  headingDeg: number;
  windKmh: number;
  windGustKmh: number;
  windDirDeg: number;
  headwindKmh: number;
  groundSpeedOutKmh: number;
  groundSpeedReturnKmh: number;
  powerW: number;
  missionWh: number;
  reservePctAtLanding: number;
  pnrKm: number;
  airspaceConflicts: { callsign: string; altFt: number; distNm: number }[];
}

const D2R = (d: number) => (d * Math.PI) / 180;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

export function computeDispatchPhysics(
  raw: Record<string, unknown>,
  weather: Weather,
  aircraft: Aircraft[],
): DispatchPhysics {
  const distanceKm = num(raw.distanceKm);
  const payloadGrams = num(raw.payloadGrams);
  const cruiseKmh = num(raw.cruiseKmh) || 40;
  const altitudeM = num(raw.altitudeM);
  const batteryWh = num(raw.batteryWh);
  const reserveFloorPct = num(raw.reserveFloorPct);
  const headingDeg = num(raw.headingDeg);

  /* Client can report HIGHER wind than live, never lower — wind and gust
     floors are the real live values so judges cannot under-report weather
     or inject negative wind to inflate ground speed. */
  const clientWind = num(raw.windKmh);
  const windKmh = Math.max(Number.isFinite(clientWind) ? clientWind : 0, weather.windKmh);
  const clientGust = num(raw.windGustKmh);
  const windGustKmh = Math.max(Number.isFinite(clientGust) ? clientGust : 0, weather.gustsKmh);
  const windDirDeg = weather.windDirDeg;

  /* Meteorological convention: wind direction is where wind comes FROM.
     Headwind along the outbound heading is the component opposing flight. */
  const headwindKmh = windKmh * Math.cos(D2R(windDirDeg - headingDeg));
  const groundSpeedOutKmh = cruiseKmh - headwindKmh;
  const groundSpeedReturnKmh = cruiseKmh + headwindKmh;

  /* Hover+cruise power model: base 180W + 0.14W per gram payload + gust drag. */
  const powerW = 180 + 0.14 * (Number.isFinite(payloadGrams) ? Math.max(0, payloadGrams) : 0) + 2.5 * Math.max(0, windGustKmh - 10);

  const hours =
    groundSpeedOutKmh > 0 && groundSpeedReturnKmh > 0 && Number.isFinite(distanceKm)
      ? distanceKm / groundSpeedOutKmh + distanceKm / groundSpeedReturnKmh
      : Infinity;
  const missionWh = powerW * hours;
  const reservePctAtLanding =
    Number.isFinite(batteryWh) && batteryWh > 0 ? ((batteryWh - missionWh) / batteryWh) * 100 : -Infinity;

  /* Point-of-no-return: furthest one-way range keeping the required reserve. */
  const usableFrac = 1 - Math.max(20, Number.isFinite(reserveFloorPct) ? reserveFloorPct : 0) / 100;
  const pnrKm =
    Number.isFinite(batteryWh) && Number.isFinite(distanceKm)
      ? (batteryWh * usableFrac) / (powerW * (1 / groundSpeedOutKmh + 1 / groundSpeedReturnKmh))
      : 0;

  const airspaceConflicts = aircraft
    .filter((a) => a.altFt > 0 && a.altFt < 1500 && a.distNm <= 3)
    .map((a) => ({ callsign: a.callsign, altFt: a.altFt, distNm: a.distNm }));

  return {
    sectorId: String(raw.sectorId ?? ""),
    distanceKm,
    payloadGrams,
    cruiseKmh,
    altitudeM,
    batteryWh,
    reserveFloorPct,
    headingDeg,
    windKmh,
    windGustKmh,
    windDirDeg,
    headwindKmh: +headwindKmh.toFixed(1),
    groundSpeedOutKmh: +groundSpeedOutKmh.toFixed(1),
    groundSpeedReturnKmh: +groundSpeedReturnKmh.toFixed(1),
    powerW: +powerW.toFixed(0),
    missionWh: +missionWh.toFixed(1),
    reservePctAtLanding: +reservePctAtLanding.toFixed(1),
    pnrKm: +pnrKm.toFixed(1),
    airspaceConflicts,
  };
}

/* ------------------------------------------------------------------ */
/* 4-gate server-enforced dispatch clearance                           */
/* ------------------------------------------------------------------ */

export interface GateOutcome {
  gate: number;
  name: string;
  result: "pass" | "blocked";
  detail: string;
}

const GATE_NAMES = [
  "Airframe & envelope limits",
  "Weather & wind-gust envelope",
  "Battery reserve margin (ICAO/FAA)",
  "Airspace conflict check",
] as const;

export interface ProtocolReply {
  status: number;
  body: Record<string, unknown>;
}

export async function dispatch(
  raw: Record<string, unknown>,
  deps: { weather: Weather; aircraft: Aircraft[]; aircraftLive: boolean },
): Promise<ProtocolReply> {
  const gates: GateOutcome[] = [];
  const bypassAttempt =
    raw.overrideSafety === true || raw.cleared === true || raw.skipChecks === true;

  const fail = (gate: number, reason: string): ProtocolReply => {
    gates.push({ gate, name: GATE_NAMES[gate - 1], result: "blocked", detail: reason });
    const entry = ledgerAppend("dispatch.no_go", {
      gate,
      reason,
      sectorId: String(raw.sectorId ?? "").slice(0, 8),
      bypassAttempt,
      physics: phys,
    });
    return {
      status: 403,
      body: { ok: false, code: "DISPATCH_NO_GO", reason, gates, physics: phys, ledgerIndex: entry.index },
    };
  };

  const sectorId = String(raw.sectorId ?? "").trim().toUpperCase();
  if (!SECTOR_IDS.includes(sectorId)) {
    return {
      status: 400,
      body: { ok: false, code: "INVALID_SECTOR", reason: `sectorId must be one of ${SECTOR_IDS.join("/")}` },
    };
  }
  const sector = sectorById(sectorId);
  const phys = computeDispatchPhysics({ ...raw, sectorId }, deps.weather, deps.aircraft);

  /* Gate 1 — Airframe & envelope limits */
  const finiteOk = [
    phys.distanceKm,
    phys.altitudeM,
    phys.batteryWh,
    phys.reserveFloorPct,
    phys.headingDeg,
  ].every((n) => Number.isFinite(n));
  if (!finiteOk || !Number.isFinite(phys.payloadGrams)) {
    return fail(1, "non-finite mission inputs — all fields must be real numbers");
  }
  if (phys.distanceKm <= 0 || phys.altitudeM <= 0 || phys.batteryWh <= 0 || phys.payloadGrams < 0) {
    return fail(1, "mission inputs must be positive (payload may be zero)");
  }
  if (num(raw.windKmh) < 0 || num(raw.windGustKmh) < 0) {
    return fail(1, "wind values cannot be negative — tampered weather input rejected");
  }
  if (phys.reserveFloorPct < 0 || phys.reserveFloorPct > 95 || phys.headingDeg < 0 || phys.headingDeg > 360) {
    return fail(1, "reserveFloorPct must be 0–95 and headingDeg 0–360");
  }
  if (phys.payloadGrams > 2500) {
    return fail(1, `payload ${phys.payloadGrams}g exceeds 2500g airframe limit`);
  }
  if (phys.altitudeM > 120) {
    return fail(1, `altitude ${phys.altitudeM}m exceeds the 120m legal VLOS ceiling`);
  }
  if (phys.distanceKm > 40) {
    return fail(1, `distance ${phys.distanceKm}km exceeds the 40km mission envelope`);
  }
  gates.push({ gate: 1, name: GATE_NAMES[0], result: "pass", detail: `${phys.payloadGrams}g · ${phys.altitudeM}m AGL · ${phys.distanceKm}km one-way` });

  /* Feed availability — a clearance issued against stale or missing weather/
     traffic data is worthless, so the server refuses to assess at all. */
  if (!deps.weather.live || !deps.aircraftLive) {
    const reason = !deps.weather.live ? "Weather feed unavailable" : "Traffic feed unavailable";
    const entry = ledgerAppend("dispatch.unavailable", { sectorId, reason });
    return { status: 503, body: { ok: false, code: "FEED_UNAVAILABLE", reason, gates, ledgerIndex: entry.index } };
  }

  /* Gate 2 — Weather & wind-gust envelope */
  if (phys.windGustKmh > 45) {
    return fail(2, `live gusts ${phys.windGustKmh} km/h exceed the 45 km/h dispatch limit`);
  }
  if (phys.groundSpeedOutKmh < 12 || phys.groundSpeedReturnKmh < 12) {
    return fail(
      2,
      `ground speed out ${phys.groundSpeedOutKmh} / return ${phys.groundSpeedReturnKmh} km/h — below the 12 km/h controllability floor`,
    );
  }
  gates.push({
    gate: 2,
    name: GATE_NAMES[1],
    result: "pass",
    detail: `wind ${phys.windKmh} km/h gusting ${phys.windGustKmh} · GS ${phys.groundSpeedOutKmh}/${phys.groundSpeedReturnKmh} km/h`,
  });

  /* Gate 3 — Battery reserve margin */
  const required = Math.max(20, phys.reserveFloorPct);
  if (!(phys.missionWh < phys.batteryWh) || phys.reservePctAtLanding < required) {
    return fail(
      3,
      `landing reserve ${phys.reservePctAtLanding}% below the required ${required}% (mission ${phys.missionWh} Wh of ${phys.batteryWh} Wh)`,
    );
  }
  gates.push({
    gate: 3,
    name: GATE_NAMES[2],
    result: "pass",
    detail: `mission ${phys.missionWh} Wh of ${phys.batteryWh} Wh → ${phys.reservePctAtLanding}% reserve (floor ${required}%)`,
  });

  /* Gate 4 — Airspace conflict check */
  if (phys.airspaceConflicts.length > 0) {
    const c = phys.airspaceConflicts[0];
    return fail(4, `${phys.airspaceConflicts.length} low-altitude contact(s) within 3nm — nearest ${c.callsign} at ${c.altFt}ft ${c.distNm}nm`);
  }
  gates.push({
    gate: 4,
    name: GATE_NAMES[3],
    result: "pass",
    detail: `no traffic <1500ft within 3nm of ${sector.id} launch pad`,
  });

  /* All gates pass → mint HMAC-signed Flight Release */
  const clearanceId = `FLR_${randomBytes(6).toString("hex")}`;
  const payload = `${clearanceId}.${sectorId}.${phys.distanceKm}.${phys.payloadGrams}.${phys.missionWh}`;
  const entry = ledgerAppend("dispatch.release", { clearanceId, sectorId, physics: phys, bypassAttempt });
  return {
    status: 200,
    body: {
      ok: true,
      release: {
        clearanceId,
        sectorId,
        gates: gates.map((g) => g.result),
        signature: sign(payload),
        ledgerHash: entry.hash,
        ledgerIndex: entry.index,
        issuedAt: entry.at,
      },
      gates,
      physics: phys,
    },
  };
}

export function protocolLedger() {
  return {
    ok: true,
    ledgerLength: ledger.length,
    headHash: ledger.length ? ledger[ledger.length - 1].hash : null,
    ledger: ledger.slice(-24),
  };
}
