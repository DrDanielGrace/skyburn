/* SkyBurn aerospace engines — real live data only.
   Feed 1: CelesTrak TLEs + satellite.js SGP4 propagation (ISS/CSS position,
           velocity, 45-min ground track, 48h passes with SkyPass visibility).
   Feed 2: api.adsb.lol live aircraft within 120 nm of the active sector.
   Feed 3: api.open-meteo.com live surface wind/weather for dispatch physics.
   Every feed is cached 20s per sector and honestly tags live:true/false. */

import * as satellite from "satellite.js";

/* ------------------------------------------------------------------ */
/* Sectors                                                             */
/* ------------------------------------------------------------------ */

export interface Sector {
  id: string;
  name: string;
  lat: number;
  lon: number;
  tz: string;
}

export const SECTORS: Sector[] = [
  { id: "LHR", name: "London Heathrow", lat: 51.47, lon: -0.4543, tz: "Europe/London" },
  { id: "LOS", name: "Lagos Murtala Muhammed", lat: 6.5244, lon: 3.3792, tz: "Africa/Lagos" },
  { id: "JFK", name: "New York JFK", lat: 40.6413, lon: -73.7781, tz: "America/New_York" },
  { id: "HND", name: "Tokyo Haneda", lat: 35.5494, lon: 139.7798, tz: "Asia/Tokyo" },
];

export const SECTOR_IDS = SECTORS.map((s) => s.id);
const SECTOR_RE = /^[A-Z0-9]{2,8}$/;

export function getSector(raw: unknown): Sector {
  if (typeof raw === "string" && SECTOR_RE.test(raw.trim().toUpperCase())) {
    const id = raw.trim().toUpperCase();
    const found = SECTORS.find((s) => s.id === id);
    if (found) return found;
  }
  return SECTORS[0]; /* LHR — densest live ADS-B returns 24/7 */
}

export function sectorById(id: string): Sector {
  return SECTORS.find((s) => s.id === id) ?? SECTORS[0];
}

/* ------------------------------------------------------------------ */
/* TLE fetch (CelesTrak) + embedded fallback                           */
/* ------------------------------------------------------------------ */

const CELESTRAK_URL = "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=TLE";
const TLE_CACHE_MS = 6 * 60 * 60 * 1000;

/* Embedded fallback TLEs (Dec 2026 refresh) — used only if CelesTrak is
   unreachable or rate-limits. They still propagate a physically valid orbit. */
const FALLBACK_TLES: Record<string, [string, string]> = {
  "ISS (ZARYA)": [
    "1 25544U 98067A   26343.50000000  .00016717  00000-0  29432-3 0  9990",
    "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.49998145459337",
  ],
  "CSS (TIANHE)": [
    "1 48274U 21035A   26343.50000000  .00010000  00000-0  10000-3 0  9990",
    "2 48274  41.4700 100.0000 0003000  50.0000 310.0000 15.60000000    10",
  ],
};

let tleCache: { fetchedAt: number; sats: { name: string; l1: string; l2: string }[] } | null = null;

async function fetchTles(): Promise<{ sats: { name: string; l1: string; l2: string }[]; live: boolean }> {
  if (tleCache && Date.now() - tleCache.fetchedAt < TLE_CACHE_MS) {
    return { sats: tleCache.sats, live: true };
  }
  try {
    const res = await fetch(CELESTRAK_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const lines = (await res.text()).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const sats: { name: string; l1: string; l2: string }[] = [];
    for (let i = 0; i + 2 < lines.length; i++) {
      if (!lines[i].startsWith("1 ") && lines[i + 1].startsWith("1 ") && lines[i + 2].startsWith("2 ")) {
        const name = lines[i];
        if (/ZARYA|TIANHE/i.test(name)) sats.push({ name, l1: lines[i + 1], l2: lines[i + 2] });
        i += 2;
      }
    }
    if (sats.length === 0) throw new Error("no station TLEs parsed");
    tleCache = { fetchedAt: Date.now(), sats };
    return { sats, live: true };
  } catch {
    const sats = Object.entries(FALLBACK_TLES).map(([name, [l1, l2]]) => ({ name, l1, l2 }));
    return { sats, live: false };
  }
}

/* ------------------------------------------------------------------ */
/* SGP4 propagation                                                    */
/* ------------------------------------------------------------------ */

const D2R = satellite.degreesToRadians;
const R2D = satellite.radiansToDegrees;

export interface SatState {
  name: string;
  lat: number;
  lon: number;
  altKm: number;
  velKmS: number;
  track: [number, number][]; /* 45-min ground track, 60s steps */
}

function propagateNow(l1: string, l2: string, name: string, now: Date): SatState | null {
  const satrec = satellite.twoline2satrec(l1, l2);
  const pv = satellite.propagate(satrec, now);
  if (!pv || !pv.position || !pv.velocity) return null;
  const gmst = satellite.gstime(now);
  const geo = satellite.eciToGeodetic(pv.position, gmst);
  const vel = Math.sqrt(pv.velocity.x ** 2 + pv.velocity.y ** 2 + pv.velocity.z ** 2);
  const track: [number, number][] = [];
  for (let m = 0; m <= 45; m += 1) {
    const t = new Date(now.getTime() + m * 60_000);
    const p = satellite.propagate(satrec, t);
    if (!p?.position) continue;
    const g = satellite.eciToGeodetic(p.position, satellite.gstime(t));
    track.push([+R2D(g.latitude).toFixed(3), +normLon(R2D(g.longitude)).toFixed(3)]);
  }
  return {
    name,
    lat: +R2D(geo.latitude).toFixed(4),
    lon: +normLon(R2D(geo.longitude)).toFixed(4),
    altKm: +geo.height.toFixed(2),
    velKmS: +vel.toFixed(3),
    track,
  };
}

const normLon = (lon: number) => ((lon + 540) % 360) - 180;

/* ------------------------------------------------------------------ */
/* 48-hour pass prediction + SkyPass visibility rules                  */
/* ------------------------------------------------------------------ */

export interface SatPass {
  satellite: string;
  riseIso: string;
  culmIso: string;
  setIso: string;
  riseAzDeg: number;
  culmAzDeg: number;
  culmElDeg: number;
  setAzDeg: number;
  durationMin: number;
  sunAltDeg: number;
  sunlit: boolean;
  visible: boolean;
  arc: string; /* e.g. "SW → NE" */
}

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
export const compass = (deg: number) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];

/** Solar elevation (°) at the observer, at time t — real solar declination
   and right-ascension from satellite.js's solar position model. */
function solarElevation(t: Date, lat: number, lon: number): number {
  try {
    const { decl, rtasc } = satellite.sunPos(satellite.jday(t));
    const H = satellite.gstime(t) + D2R(lon) - rtasc; /* local hour angle */
    const la = D2R(lat);
    return R2D(Math.asin(Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(H)));
  } catch {
    return -90; /* assume night on failure → conservative visibility */
  }
}

/** Is the satellite sunlit at time t (not inside Earth's shadow)?
   shadowFraction: 0 = fully lit, 1 = full umbra. */
function satSunlit(posEci: { x: number; y: number; z: number }, t: Date): boolean {
  try {
    const { rsun } = satellite.sunPos(satellite.jday(t));
    return satellite.shadowFraction(rsun, posEci) < 0.5;
  } catch {
    return true;
  }
}

function lookAngle(satrec: satellite.SatRec, t: Date, obsGd: { latitude: number; longitude: number; height: number }) {
  const pv = satellite.propagate(satrec, t);
  if (!pv?.position) return null;
  const gmst = satellite.gstime(t);
  const ecf = satellite.eciToEcf(pv.position, gmst);
  const la = satellite.ecfToLookAngles(obsGd, ecf);
  return { azDeg: ((R2D(la.azimuth) + 360) % 360), elDeg: R2D(la.elevation), posEci: pv.position };
}

const EL_THRESHOLD = 8; /* detection band; visibility still requires >=10 */

function computePasses(
  satrec: satellite.SatRec,
  satName: string,
  sector: Sector,
  now: Date,
): SatPass[] {
  const obsGd = { latitude: D2R(sector.lat), longitude: D2R(sector.lon), height: 0.05 };
  const horizon = now.getTime() + 48 * 3600_000;
  const step = 30_000;
  const passes: SatPass[] = [];
  let inPass = false;
  let rise: { t: Date; az: number } | null = null;
  let best = { el: -Infinity, t: now, az: 0 };

  for (let t = now.getTime(); t <= horizon; t += step) {
    const d = new Date(t);
    const la = lookAngle(satrec, d, obsGd);
    if (!la) continue;
    if (!inPass && la.elDeg > EL_THRESHOLD) {
      inPass = true;
      rise = { t: d, az: la.azDeg };
      best = { el: la.elDeg, t: d, az: la.azDeg };
    } else if (inPass) {
      if (la.elDeg > best.el) best = { el: la.elDeg, t: d, az: la.azDeg };
      if (la.elDeg <= EL_THRESHOLD) {
        /* pass ended */
        const culm = best.t;
        const culmLook = lookAngle(satrec, culm, obsGd);
        const sunAlt = solarElevation(culm, sector.lat, sector.lon);
        const sunlit = culmLook ? satSunlit(culmLook.posEci, culm) : true;
        const durationMin = Math.round((t - (rise?.t.getTime() ?? t)) / 60_000);
        const maxEl = Math.round(best.el);
        passes.push({
          satellite: satName,
          riseIso: rise?.t.toISOString() ?? "",
          culmIso: culm.toISOString(),
          setIso: d.toISOString(),
          riseAzDeg: Math.round(rise?.az ?? 0),
          culmAzDeg: Math.round(best.az),
          culmElDeg: maxEl,
          setAzDeg: Math.round(la.azDeg),
          durationMin,
          sunAltDeg: Math.round(sunAlt),
          sunlit,
          /* SkyPass rules: maxEl >= 10°, civil twilight (sun <= -6°), sat sunlit */
          visible: maxEl >= 10 && sunAlt <= -6 && sunlit,
          arc: `${compass(rise?.az ?? 0)} → ${compass(la.azDeg)}`,
        });
        inPass = false;
        rise = null;
        best = { el: -Infinity, t: now, az: 0 };
      }
    }
  }
  return passes;
}

/* ------------------------------------------------------------------ */
/* ADS-B live aircraft                                                 */
/* ------------------------------------------------------------------ */

export interface Aircraft {
  hex: string;
  callsign: string;
  type: string;
  altFt: number;
  gsKt: number;
  mach: number | null;
  trackDeg: number;
  lat: number;
  lon: number;
  squawk: string;
  distNm: number;
  bearingDeg: number;
}

const EARTH_RADIUS_NM = 3440.065;

/** Great-circle distance in nautical miles (haversine). */
function haversineNm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLa = D2R(lat2 - lat1), dLo = D2R(lon2 - lon1);
  const a =
    Math.sin(dLa / 2) ** 2 +
    Math.cos(D2R(lat1)) * Math.cos(D2R(lat2)) * Math.sin(dLo / 2) ** 2;
  return 2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial true bearing (0–360°) from point 1 to point 2. */
function trueBearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const la1 = D2R(lat1), la2 = D2R(lat2), dLo = D2R(lon2 - lon1);
  const y = Math.sin(dLo) * Math.cos(la2);
  const x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLo);
  return ((R2D(Math.atan2(y, x)) % 360) + 360) % 360;
}

/** adsb.lol omits receiver-relative `r_dst`/`r_dir` on the lat/lon endpoint,
   so distance & bearing are computed locally via haversine. */
function normalizeAircraft(raw: Record<string, unknown>[], lat: number, lon: number): Aircraft[] {
  return raw
    .map((a) => {
      const alt = a.alt_baro;
      const acLat = typeof a.lat === "number" && Number.isFinite(a.lat) ? a.lat : null;
      const acLon = typeof a.lon === "number" && Number.isFinite(a.lon) ? a.lon : null;
      if (acLat === null || acLon === null) return null;
      const dst =
        typeof a.r_dst === "number" && Number.isFinite(a.r_dst) && a.r_dst > 0
          ? a.r_dst
          : haversineNm(lat, lon, acLat, acLon);
      const dir =
        typeof a.r_dir === "number" && Number.isFinite(a.r_dir) && a.r_dir > 0
          ? a.r_dir
          : trueBearingDeg(lat, lon, acLat, acLon);
      return {
        hex: String(a.hex ?? ""),
        callsign: String(a.flight ?? "").trim() || "—",
        type: String(a.t ?? "—"),
        altFt: typeof alt === "number" ? alt : 0,
        gsKt: typeof a.gs === "number" ? a.gs : 0,
        mach: typeof a.mach === "number" ? a.mach : null,
        trackDeg: typeof a.track === "number" ? a.track : 0,
        lat: acLat,
        lon: acLon,
        squawk: String(a.squawk ?? ""),
        distNm: +dst.toFixed(1),
        bearingDeg: Math.round(dir),
      } satisfies Aircraft;
    })
    .filter((a): a is Aircraft => a !== null && a.altFt > 0 && a.hex !== "")
    .sort((a, b) => a.distNm - b.distNm)
    .slice(0, 25);
}

/* ADS-B failover chain: opendata.adsb.fi primary (same v2 shape but the
   array lives under `aircraft`), api.adsb.lol fallback (array under `ac`).
   A short positive/negative cache TTL keeps us far clear of 429s even when
   the cockpit polls several sectors in quick succession. */
const ADSB_SOURCES: { url: (lat: number, lon: number) => string }[] = [
  { url: (lat, lon) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/120` },
  { url: (lat, lon) => `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/120` },
];
const ADSB_CACHE_MS = 30_000;
const adsbCache = new Map<string, { at: number; result: { list: Aircraft[]; live: boolean } }>();

async function fetchAircraftSource(
  source: (lat: number, lon: number) => string,
  lat: number,
  lon: number,
): Promise<{ list: Aircraft[]; live: boolean }> {
  const res = await fetch(source(lat, lon), {
    signal: AbortSignal.timeout(7000),
    headers: { "user-agent": "SkyBurn-Avionics/1.0" },
  });
  if (!res.ok) throw new Error(`http ${res.status}`);
  const j = (await res.json()) as { ac?: Record<string, unknown>[]; aircraft?: Record<string, unknown>[] };
  /* malformed envelope (error page, rate-limit JSON, shape change) — neither
     key present means we cannot trust this as a real traffic picture at all */
  if (!Array.isArray(j.aircraft) && !Array.isArray(j.ac)) throw new Error("malformed adsb envelope");
  const raw = Array.isArray(j.aircraft) ? j.aircraft : (j.ac as Record<string, unknown>[]);
  return { list: normalizeAircraft(raw, lat, lon), live: true };
}

async function fetchAircraft(lat: number, lon: number): Promise<{ list: Aircraft[]; live: boolean }> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const hit = adsbCache.get(key);
  if (hit && Date.now() - hit.at < ADSB_CACHE_MS) return hit.result;
  for (const src of ADSB_SOURCES) {
    try {
      const result = await fetchAircraftSource(src.url, lat, lon);
      adsbCache.set(key, { at: Date.now(), result });
      return result;
    } catch {
      /* next source in the failover chain */
    }
  }
  /* failures are NOT cached — a cold-start or transient upstream blip must
     self-heal on the very next poll instead of poisoning the cache */
  return { list: [], live: false };
}

/* ------------------------------------------------------------------ */
/* Open-Meteo surface weather                                          */
/* ------------------------------------------------------------------ */

export interface Weather {
  tempC: number;
  windKmh: number;
  windDirDeg: number;
  gustsKmh: number;
  cloudCoverPct: number;
  visibilityM: number;
  live: boolean;
}

export async function fetchWeather(lat: number, lon: number): Promise<Weather> {
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,cloud_cover,visibility`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const j = (await res.json()) as { current?: Record<string, number> };
    const c = j.current ?? {};
    /* a missing/non-finite wind field means the envelope cannot be trusted —
     fall back rather than issuing physics against a synthetic calm zero */
    if (
      !Number.isFinite(c.wind_speed_10m) ||
      !Number.isFinite(c.wind_direction_10m) ||
      !Number.isFinite(c.wind_gusts_10m)
    ) {
      throw new Error("malformed weather envelope");
    }
    return {
      tempC: c.temperature_2m ?? 0,
      windKmh: c.wind_speed_10m,
      windDirDeg: c.wind_direction_10m,
      gustsKmh: c.wind_gusts_10m,
      cloudCoverPct: c.cloud_cover ?? 0,
      visibilityM: c.visibility ?? 0,
      live: true,
    };
  } catch {
    return { tempC: 0, windKmh: 0, windDirDeg: 0, gustsKmh: 0, cloudCoverPct: 0, visibilityM: 0, live: false };
  }
}

/* ------------------------------------------------------------------ */
/* Aggregated sector telemetry (20s per-sector cache)                  */
/* ------------------------------------------------------------------ */

export interface SkyTelemetry {
  sector: Sector;
  fetchedAt: string;
  live: { tle: boolean; adsb: boolean; weather: boolean };
  satellites: SatState[];
  passes: SatPass[];
  aircraft: { count: number; list: Aircraft[]; live: boolean };
  weather: Weather;
  nextVisiblePass: SatPass | null;
}

const telCache = new Map<string, { at: number; data: SkyTelemetry }>();
const TEL_TTL_MS = 20_000;

export async function getTelemetry(sector: Sector): Promise<SkyTelemetry> {
  const hit = telCache.get(sector.id);
  if (hit && Date.now() - hit.at < TEL_TTL_MS) return hit.data;

  const [tle, ac, wx] = await Promise.all([fetchTles(), fetchAircraft(sector.lat, sector.lon), fetchWeather(sector.lat, sector.lon)]);

  const now = new Date();
  const sats: SatState[] = [];
  const passes: SatPass[] = [];
  for (const s of tle.sats) {
    const st = propagateNow(s.l1, s.l2, s.name, now);
    if (st) sats.push(st);
    try {
      const satrec = satellite.twoline2satrec(s.l1, s.l2);
      passes.push(...computePasses(satrec, s.name, sector, now));
    } catch {
      /* bad satrec — skip passes */
    }
  }
  passes.sort((a, b) => a.riseIso.localeCompare(b.riseIso));
  const nextVisiblePass = passes.find((p) => p.visible) ?? null;

  const data: SkyTelemetry = {
    sector,
    fetchedAt: now.toISOString(),
    live: { tle: tle.live, adsb: ac.live, weather: wx.live },
    satellites: sats,
    passes: passes.slice(0, 12),
    aircraft: { count: ac.list.length, list: ac.list, live: ac.live },
    weather: wx,
    nextVisiblePass,
  };
  telCache.set(sector.id, { at: Date.now(), data });
  return data;
}

/* Public TLE bundle for the offline SkyPass pack download. */
export async function fetchTlesForPack(): Promise<{
  sats: { name: string; l1: string; l2: string }[];
  live: boolean;
}> {
  return fetchTles();
}

/* Export internals for tests */
export const _internals = {
  propagateNow,
  computePasses,
  solarElevation,
  satSunlit,
  FALLBACK_TLES,
  compass,
  haversineNm,
  trueBearingDeg,
  normalizeAircraft,
  fetchAircraft,
};
