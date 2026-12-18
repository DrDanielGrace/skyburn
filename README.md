# SkyBurn — Flight Simulator

A playable drone-flight and orbital cockpit that streams its entire UI as **OpenUI Lang** — zero chat, burn-the-chat style. Real ADS-B air traffic, TLE/SGP4 satellite propagation and live surface wind feed a server-signed 4-gate dispatch simulation.

## Run

```bash
npm ci
npm run build
npm start          # serves /openui/skyburn on PORT (default 3850)
```

Lightweight demo: everything runs offline-degraded without any keys — ADS-B/TLE/weather fetches fail gracefully and the cockpit stays fully interactive (globe, radar, flyable PFD, preflight simulation honestly reports feed state).

## Provenance

- Air traffic: ADS-B Open Data (opendata.adsb.fi, fallback api.adsb.lol), cached 30s, failures never cached.
- Orbits: public TLEs (CelesTrak), propagated server-side with satellite.js (SGP4).
- Weather: Open-Meteo surface wind at the active sector.
- Telemetry tiles and the radar scope derive from those feeds; degraded feeds are labeled offline rather than dressed up as live.

## Simulation disclaimer

SkyBurn is a **simulator**. "Cleared" stamps, callouts and the launch sequence exercise the server's dispatch gate logic against live data for demonstration — nothing here controls, or should be used for, real aircraft.
