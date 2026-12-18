import {
  action,
  createLibrary,
  defineAction,
  defineComponent,
  reactive,
  useIsStreaming,
  useStateField,
  useTriggerAction,
  type ActionPlan,
} from "@openuidev/react-lang";
import { useEffect, useMemo, useRef, useState } from "react";
import { Plane, Satellite, ScanLine } from "lucide-react";
import { z } from "zod/v4";
import { safeHttpsUrl } from "./url";
import { playAirspaceAbort, playClearanceGranted, playRadarPing, playSwitchClick, playTargetLock, speakCallout } from "./audio";

const API = "/api/openui/skyburn";

const toneEnum = z.enum(["ok", "warn", "danger", "gold", "accent"]);
const toneClass = (t?: string) => `tone-${t ?? "accent"}`;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/* lang-core 1.3.0 ignores bare action-shaped objects — a real ActionPlan with
   custom_action steps is what actually dispatches to the host handler. */
type CockpitActionName = "LockAircraft" | "FocusSatellite" | "SwitchSector";
const cockpitAction = (name: CockpitActionName, params: Record<string, string>): ActionPlan => ({
  steps: [{ type: "custom_action", name, params } as ActionPlan["steps"][number]],
});

/* ------------------------------------------------------------------ */
/* Custom actions — written as @Name(...) steps inside programs        */
/* ------------------------------------------------------------------ */

const SwitchSector = defineAction({
  name: "SwitchSector",
  description:
    "Switch the active cockpit sector and/or deck. Param is 'SECTOR' or 'SECTOR:mode' e.g. 'LOS:dispatch'.",
  params: z.object({
    target: z.string().describe("Sector id or sector:mode, e.g. LHR, LOS:dispatch, JFK:radar"),
  }),
});

const ExportTlePack = defineAction({
  name: "ExportTlePack",
  description: "Download the offline SkyPass TLE + upcoming-passes JSON pack for a sector.",
  params: z.object({
    sectorId: z.string().describe("Sector id, e.g. LOS"),
  }),
});

const ExportFlightPlan = defineAction({
  name: "ExportFlightPlan",
  description: "Download the current dispatch mission parameters as a JSON flight plan.",
  params: z.object({
    format: z.string().describe("'json'"),
  }),
});

const LockAircraft = defineAction({
  name: "LockAircraft",
  description:
    "Lock onto a live ADS-B aircraft by callsign — streams the target-lock deck with live position, speed and TCAS separation.",
  params: z.object({
    callsign: z.string().describe("Aircraft callsign, e.g. BAW59"),
  }),
});

const FocusSatellite = defineAction({
  name: "FocusSatellite",
  description: "Focus the orbital SkyPass deck on one spacecraft (ISS or CSS/Tiangong).",
  params: z.object({
    name: z.string().describe("Spacecraft name fragment, e.g. ISS or CSS"),
  }),
});

/* ------------------------------------------------------------------ */
/* Deck root                                                           */
/* ------------------------------------------------------------------ */

const TextBlock = defineComponent({
  name: "TextBlock",
  description: "Narrative card — title + body text with a tone.",
  props: z.object({
    title: z.string().describe("Card title"),
    body: z.string().describe("Body text"),
    tone: toneEnum.optional().describe("Card tone"),
  }),
  component: ({ props, bindSource }) => (
    <div className={`sb-card sb-textblock ${toneClass(props.tone)}`} {...bindSource?.()}>
      <h3 className="sb-card-title">{props.title}</h3>
      <p className="sb-text-body">{props.body}</p>
    </div>
  ),
});

/* ------------------------------------------------------------------ */
/* MasterCautionBanner — annunciator with animated ring gauge          */
/* ------------------------------------------------------------------ */

const STATUS_TONE: Record<string, string> = { GO: "ok", CAUTION: "warn", "NO-GO": "danger" };

const MasterCautionBanner = defineComponent({
  name: "MasterCautionBanner",
  description:
    "Avionics annunciator banner — mission status (GO / CAUTION / NO-GO), readiness score ring, headline and summary.",
  props: z.object({
    status: z.enum(["GO", "CAUTION", "NO-GO"]).describe("Annunciator status"),
    readiness: z.number().describe("Readiness score 0–100"),
    headline: z.string().describe("One-line headline"),
    summary: z.string().describe("Supporting detail"),
    callsignTag: z.string().describe("Right-side tag, e.g. sector or console id"),
  }),
  component: ({ props, bindSource }) => {
    const tone = STATUS_TONE[props.status] ?? "accent";
    const R = 26;
    const circ = 2 * Math.PI * R;
    const frac = clamp(props.readiness, 0, 100) / 100;
    return (
      <div className={`sb-banner tone-${tone}`} {...bindSource?.()}>
        <div className="sb-gauge" aria-hidden>
          <svg viewBox="0 0 64 64">
            <circle className="sb-gauge-track" cx="32" cy="32" r={R} />
            <circle
              className="sb-gauge-fill"
              cx="32"
              cy="32"
              r={R}
              strokeDasharray={circ}
              strokeDashoffset={circ * (1 - frac)}
            />
          </svg>
          <span className="sb-gauge-num mono">{props.readiness}</span>
        </div>
        <div className="sb-banner-body">
          <div className="sb-banner-top">
            <span className={`sb-status sb-status-${tone}`}>{props.status}</span>
            <span className="sb-banner-headline">{props.headline}</span>
          </div>
          <p className="sb-banner-summary">{props.summary}</p>
        </div>
        <div className="sb-banner-tag mono">{props.callsignTag}</div>
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* TelemetryStrip / TelemetryTile                                      */
/* ------------------------------------------------------------------ */

const TelemetryTile = defineComponent({
  name: "TelemetryTile",
  description: "Single telemetry readout — label, mono value, delta line, tone.",
  props: z.object({
    label: z.string().describe("Tile label"),
    value: z.string().describe("Main value"),
    delta: z.string().optional().describe("Sub-line detail"),
    tone: toneEnum.optional().describe("Value tone"),
  }),
  component: ({ props, bindSource }) => (
    <div className={`sb-tile ${toneClass(props.tone)}`} {...bindSource?.()}>
      <div className="sb-tile-label">{props.label}</div>
      <div className="sb-tile-value mono">{props.value}</div>
      {props.delta ? <div className="sb-tile-delta">{props.delta}</div> : null}
    </div>
  ),
});

const TelemetryStrip = defineComponent({
  name: "TelemetryStrip",
  description: "4-up telemetry band (2x2 on mobile) of TelemetryTile readouts.",
  props: z.object({
    children: z.array(TelemetryTile.ref).describe("TelemetryTile entries"),
  }),
  component: ({ props, renderNode, bindSource }) => (
    <div className="sb-strip" {...bindSource?.()}>
      {props.children.map((c, i) => (
        <div key={i} className="sb-strip-cell">
          {renderNode(c)}
        </div>
      ))}
    </div>
  ),
});

/* ------------------------------------------------------------------ */
/* TacticalRadarCanvas — real 60fps phosphor sweep radar               */
/* ------------------------------------------------------------------ */

interface RadarTarget {
  cs: string;
  t: string;
  alt: number;
  gs: number;
  hdg: number;
  nm: number;
  brg: number;
}
interface RadarIss {
  name: string;
  track: [number, number][];
}
interface RadarTargets {
  aircraft: RadarTarget[];
  iss: RadarIss | null;
}

const D2R = (d: number) => (d * Math.PI) / 180;

const TacticalRadarCanvas = defineComponent({
  name: "TacticalRadarCanvas",
  description:
    "60fps HTML5 canvas phosphor radar — range rings, rotating sweep, live ADS-B blips with velocity vectors, ISS track arc, wind arrow, click-to-lock readout.",
  props: z.object({
    sectorName: z.string().describe("Sector display name"),
    centerLat: z.number().describe("Sector latitude"),
    centerLon: z.number().describe("Sector longitude"),
    rangeNm: z.number().describe("Scope radius in nautical miles"),
    windKmh: z.number().describe("Live surface wind km/h"),
    windDirDeg: z.number().describe("Live wind direction (FROM, degrees)"),
    issLabel: z.string().describe("ISS caption, e.g. 'ISS (ZARYA) 417 km'"),
    targetsJson: z.string().describe("JSON: {aircraft:[{cs,t,alt,gs,hdg,nm,brg}], iss:{name,track:[[lat,lon]]}}"),
  }),
  component: ({ props, bindSource }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [locked, setLocked] = useState<RadarTarget | null>(null);
    const triggerAction = useTriggerAction();
    const hoverRef = useRef<{ x: number; y: number } | null>(null);
    const targets = useMemo<RadarTargets>(() => {
      try {
        const j = JSON.parse(props.targetsJson);
        return { aircraft: Array.isArray(j.aircraft) ? j.aircraft : [], iss: j.iss ?? null };
      } catch {
        return { aircraft: [], iss: null };
      }
    }, [props.targetsJson]);

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      let raf = 0;
      let sweep = 0;
      const css = getComputedStyle(canvas);
      const cAccent = css.getPropertyValue("--accent").trim() || "#93ADFF";
      const cOk = css.getPropertyValue("--ok").trim() || "#34D399";
      const cGold = css.getPropertyValue("--gold").trim() || "#FFD466";
      const cBorder = css.getPropertyValue("--border").trim() || "#2A3A66";
      const cMuted = css.getPropertyValue("--text-muted").trim() || "#8A94B8";

      const draw = () => {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        if (w === 0) {
          raf = requestAnimationFrame(draw);
          return;
        }
        if (canvas.width !== Math.round(w * dpr)) {
          canvas.width = Math.round(w * dpr);
          canvas.height = Math.round(h * dpr);
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const cx = w / 2;
        const cy = h / 2;
        const R = Math.min(cx, cy) - 14;

        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = "rgba(8,14,30,0.55)";
        ctx.beginPath();
        ctx.arc(cx, cy, R + 8, 0, Math.PI * 2);
        ctx.fill();

        /* range rings */
        ctx.strokeStyle = cBorder;
        ctx.lineWidth = 1;
        for (const frac of [25, 50, 100].map((nm) => nm / props.rangeNm)) {
          if (frac > 1.05) continue;
          ctx.beginPath();
          ctx.arc(cx, cy, R * Math.min(1, frac), 0, Math.PI * 2);
          ctx.stroke();
        }
        /* ring labels */
        ctx.fillStyle = cMuted;
        ctx.font = "9px 'JetBrains Mono', monospace";
        for (const nm of [25, 50, props.rangeNm]) {
          if (nm / props.rangeNm > 1.05) continue;
          ctx.fillText(`${nm}`, cx + 4, cy - R * Math.min(1, nm / props.rangeNm) - 3);
        }
        /* crosshairs + compass */
        ctx.beginPath();
        ctx.moveTo(cx - R, cy);
        ctx.lineTo(cx + R, cy);
        ctx.moveTo(cx, cy - R);
        ctx.lineTo(cx, cy + R);
        ctx.stroke();
        ctx.font = "600 11px 'JetBrains Mono', monospace";
        ctx.fillStyle = cAccent;
        ctx.textAlign = "center";
        ctx.fillText("N", cx, cy - R - 4);
        ctx.fillText("S", cx, cy + R + 12);
        ctx.fillText("W", cx - R - 8, cy + 4);
        ctx.fillText("E", cx + R + 8, cy + 4);
        ctx.textAlign = "left";

        /* rotating sweep beam — sonar ping once per revolution */
        const nextSweep = sweep + 0.014;
        if (nextSweep >= Math.PI * 2) playRadarPing();
        sweep = nextSweep % (Math.PI * 2);
        const grad = ctx.createConicGradient
          ? ctx.createConicGradient(sweep, cx, cy)
          : null;
        if (grad) {
          grad.addColorStop(0, "rgba(52,211,153,0)");
          grad.addColorStop(0.88, "rgba(52,211,153,0)");
          grad.addColorStop(0.96, "rgba(147,173,255,0.28)");
          grad.addColorStop(1, "rgba(147,173,255,0)");
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.arc(cx, cy, R, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.strokeStyle = cOk;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + Math.cos(sweep) * R, cy + Math.sin(sweep) * R);
        ctx.stroke();

        /* aircraft blips — bearing/nm → xy */
        const blipPos: { x: number; y: number; t: RadarTarget }[] = [];
        for (const t of targets.aircraft) {
          const frac = t.nm / props.rangeNm;
          if (frac > 1.2) continue;
          const a = D2R(t.brg - 90);
          const x = cx + Math.cos(a) * R * Math.min(1, frac);
          const y = cy + Math.sin(a) * R * Math.min(1, frac);
          blipPos.push({ x, y, t });
          const isLocked = locked?.cs === t.cs;
          ctx.fillStyle = isLocked ? cGold : cOk;
          ctx.beginPath();
          ctx.arc(x, y, isLocked ? 4 : 2.6, 0, Math.PI * 2);
          ctx.fill();
          /* velocity vector along heading */
          const hv = D2R(t.hdg - 90);
          const vlen = clamp(t.gs / 12, 6, 26);
          ctx.strokeStyle = isLocked ? cGold : cOk;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x + Math.cos(hv) * vlen, y + Math.sin(hv) * vlen);
          ctx.stroke();
        }

        /* callsign labels — decluttered: the locked/hovered target always wins
           its slot first, then remaining labels paint only where they don't
           overlap an already-reserved box. every dot stays clickable. */
        {
          const reserved: { x1: number; y1: number; x2: number; y2: number }[] = [];
          const overlaps = (bx: number, by: number, bw: number, bh: number) =>
            reserved.some((r) => bx < r.x2 && bx + bw > r.x1 && by < r.y2 && by + bh > r.y1);
          const draw = (x: number, y: number, t: RadarTarget, hot: boolean) => {
            const bx = x + 6;
            const by = y - 15;
            const bw = t.cs.length * 5.6 + 4;
            const bh = 11;
            if (!hot && overlaps(bx, by, bw, bh)) return;
            reserved.push({ x1: bx, y1: by, x2: bx + bw, y2: by + bh });
            ctx.fillStyle = hot ? cGold : cMuted;
            ctx.font = "9px 'JetBrains Mono', monospace";
            ctx.fillText(t.cs, bx, y - 5);
          };
          const hov2 = hoverRef.current;
          let hovT: RadarTarget | null = null;
          if (hov2) {
            let hd = 16;
            for (const b of blipPos) {
              const d = Math.hypot(b.x - hov2.x, b.y - hov2.y);
              if (d < hd) { hd = d; hovT = b.t; }
            }
          }
          for (const b of blipPos) {
            if (b.t.cs === "—") continue;
            if (locked?.cs === b.t.cs || hovT?.cs === b.t.cs) draw(b.x, b.y, b.t, true);
          }
          for (const b of blipPos) {
            if (b.t.cs === "—") continue;
            if (locked?.cs === b.t.cs || hovT?.cs === b.t.cs) continue;
            draw(b.x, b.y, b.t, false);
          }
        }

        /* ISS ground-track arc */
        if (targets.iss && targets.iss.track.length > 1) {
          ctx.strokeStyle = cAccent;
          ctx.lineWidth = 1.4;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          let started = false;
          for (const [la, lo] of targets.iss.track) {
            /* project lat/lon → az/el-free flat azimuthal plot around sector */
            const dx = (lo - props.centerLon) * Math.cos(D2R(props.centerLat));
            const dy = props.centerLat - la;
            const nm = Math.sqrt(dx * dx + dy * dy) * 60;
            const frac = nm / props.rangeNm;
            const ang = Math.atan2(dy, dx);
            const px = cx + Math.cos(ang) * R * Math.min(1.05, frac);
            const py = cy + Math.sin(ang) * R * Math.min(1.05, frac);
            if (!started) {
              ctx.moveTo(px, py);
              started = true;
            } else ctx.lineTo(px, py);
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = cAccent;
          ctx.font = "9px 'JetBrains Mono', monospace";
          ctx.fillText("ISS·TRK", cx - R + 6, cy - R + 14);
        }

        /* wind arrow — direction wind blows TOWARD */
        const windTo = D2R((props.windDirDeg + 180) % 360 - 90);
        const wx = cx + R - 34;
        const wy = cy - R + 30;
        ctx.strokeStyle = cGold;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(wx - Math.cos(windTo) * 12, wy - Math.sin(windTo) * 12);
        ctx.lineTo(wx + Math.cos(windTo) * 12, wy + Math.sin(windTo) * 12);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(wx + Math.cos(windTo) * 12, wy + Math.sin(windTo) * 12);
        ctx.lineTo(wx + Math.cos(windTo + 2.5) * 7, wy + Math.sin(windTo + 2.5) * 7);
        ctx.lineTo(wx + Math.cos(windTo - 2.5) * 7, wy + Math.sin(windTo - 2.5) * 7);
        ctx.closePath();
        ctx.fillStyle = cGold;
        ctx.fill();
        ctx.fillStyle = cMuted;
        ctx.font = "9px 'JetBrains Mono', monospace";
        ctx.fillText(`WIND ${Math.round(props.windKmh)}`, wx - 16, wy + 22);

        /* hover reticle ring — crisp target-acquire feedback */
        const hov = hoverRef.current;
        if (hov) {
          let hb: { x: number; y: number; t: RadarTarget } | null = null;
          let hd = 16;
          for (const b of blipPos) {
            const d = Math.hypot(b.x - hov.x, b.y - hov.y);
            if (d < hd) { hd = d; hb = b; }
          }
          if (hb) {
            ctx.strokeStyle = cGold;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(hb.x, hb.y, 9, 0, Math.PI * 2);
            ctx.stroke();
            for (const a of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
              ctx.beginPath();
              ctx.moveTo(hb.x + Math.cos(a) * 12, hb.y + Math.sin(a) * 12);
              ctx.lineTo(hb.x + Math.cos(a) * 17, hb.y + Math.sin(a) * 17);
              ctx.stroke();
            }
            canvas.style.cursor = "pointer";
          } else {
            canvas.style.cursor = "crosshair";
          }
        } else {
          canvas.style.cursor = "crosshair";
        }

        /* blip hit positions for click detection */
        (canvas as unknown as { _blips: { x: number; y: number; t: RadarTarget }[] })._blips = blipPos;
        /* sweep angle text */
        ctx.fillStyle = cMuted;
        ctx.font = "9px 'JetBrains Mono', monospace";
        ctx.fillText(`${props.rangeNm} NM`, cx + R - 40, cy + R - 6);

        raf = requestAnimationFrame(draw);
      };
      raf = requestAnimationFrame(draw);
      return () => cancelAnimationFrame(raf);
    }, [targets, locked, props]);

    const onClick = (ev: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      const blips = (canvas as unknown as { _blips?: { x: number; y: number; t: RadarTarget }[] })._blips ?? [];
      let best: RadarTarget | null = null;
      let bestD = 14;
      for (const b of blips) {
        const d = Math.hypot(b.x - x, b.y - y);
        if (d < bestD) {
          bestD = d;
          best = b.t;
        }
      }
      setLocked(best);
      if (best) {
        playTargetLock();
        /* stream the full target-lock deck for this exact live aircraft */
        void triggerAction(`Lock onto live aircraft ${best.cs}`, undefined, cockpitAction("LockAircraft", { callsign: best.cs }));
      }
    };

    const onHover = (ev: React.MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      hoverRef.current = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };
    const clearHover = () => { hoverRef.current = null; };

    return (
      <div className="sb-card sb-radar" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">{props.sectorName}</div>
            <h3 className="sb-card-title">Radar</h3>
          </div>
          <span className={`sb-badge ${targets.aircraft.length ? "sb-badge-ok" : "sb-badge-warn"}`}>
            {targets.aircraft.length ? `${targets.aircraft.length} live` : "No contacts"}
          </span>
        </div>
        <canvas ref={canvasRef} className="sb-radar-canvas" onClick={onClick} onMouseMove={onHover} onMouseLeave={clearHover} aria-label="ADS-B radar scope" />
        {locked ? (
          <div className="sb-radar-lock mono">
            <span className="sb-lock-cs">{locked.cs}</span>
            <span>{locked.t}</span>
            <span>FL{String(Math.round(locked.alt / 100)).padStart(3, "0")}</span>
            <span>{Math.round(locked.gs)} kt</span>
            <span>hdg {Math.round(locked.hdg)}°</span>
            <span>{locked.nm} nm</span>
            <span>brg {Math.round(locked.brg)}°</span>
            <button className="sb-lock-x" onClick={() => setLocked(null)} aria-label="unlock">×</button>
          </div>
        ) : (
          <div className="sb-radar-hint mono">click a contact to lock on</div>
        )}
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* ArtificialHorizonPFD — animated SVG primary flight display          */
/* ------------------------------------------------------------------ */

function HorizonSvg({ pitch, roll, speedKmh, altitudeM, headingDeg }: { pitch: number; roll: number; speedKmh: number; altitudeM: number; headingDeg: number }) {
  const W = 300;
  const H = 230;
  const cx = 150;
  const cy = 108;
  const pitchPx = clamp(pitch * 4.2, -55, 55);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="sb-pfd-svg" aria-label="artificial horizon">
      <defs>
        <clipPath id="sb-hor-clip"><circle cx={cx} cy={cy} r="76" /></clipPath>
      </defs>
      <circle cx={cx} cy={cy} r="76" fill="var(--bg-deep)" stroke="var(--border-strong)" strokeWidth="1.5" />
      <g clipPath="url(#sb-hor-clip)">
        <g transform={`translate(0 ${pitchPx})`}>
        <g transform={`rotate(${-roll} ${cx} ${cy})`}>
          <path d={`M ${cx - 135} ${cy} A 135 135 0 0 1 ${cx + 135} ${cy} Z`} fill="var(--accent)" opacity="0.32" />
          <path d={`M ${cx - 135} ${cy} A 135 135 0 0 0 ${cx + 135} ${cy} Z`} fill="var(--warn)" opacity="0.22" />
          <line x1={cx - 135} y1={cy} x2={cx + 135} y2={cy} stroke="#fff" strokeWidth="2" />
          {/* pitch ladder */}
          {[-20, -10, 10, 20].map((p) => (
            <g key={p}>
              <line
                x1={cx - (Math.abs(p) === 10 ? 30 : 18)}
                y1={cy - p * 4.2}
                x2={cx + (Math.abs(p) === 10 ? 30 : 18)}
                y2={cy - p * 4.2}
                stroke="#fff"
                strokeWidth="1"
                opacity="0.75"
              />
              <text x={cx - 44} y={cy - p * 4.2 + 3} fontSize="8" fill="#fff" opacity="0.7" fontFamily="JetBrains Mono, monospace">
                {Math.abs(p)}
              </text>
            </g>
          ))}
        </g>
        </g>
        {/* roll arc ticks */}
        {[-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60].map((r) => {
          const a = D2R(r - 90);
          const x1 = cx + Math.cos(a) * 76;
          const y1 = cy + Math.sin(a) * 76;
          const x2 = cx + Math.cos(a) * (r % 30 === 0 ? 66 : 71);
          const y2 = cy + Math.sin(a) * (r % 30 === 0 ? 66 : 71);
          return <line key={r} x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--text-muted)" strokeWidth="1" />;
        })}
        {/* roll pointer */}
        <g transform={`rotate(${-roll} ${cx} ${cy})`}>
          <path d={`M ${cx} ${cy - 74} l 5 -7 l -10 0 z`} fill="var(--gold)" />
        </g>
      </g>
      {/* fixed aircraft symbol */}
      <path d={`M ${cx - 34} ${cy} h 20 v -5 h -4 v 5 h -10 v 5 h -4 v -5 h 20 h 20 v -5 h 4 v 5 h 10 v 5 h 4 v -5 h 20`} stroke="var(--gold)" strokeWidth="2.4" fill="none" />
      <circle cx={cx} cy={cy} r="2.4" fill="var(--gold)" />
      {/* speed tape */}
      <g>
        <rect x="4" y={cy - 62} width="44" height="124" rx="7" fill="var(--bg-deep)" stroke="var(--border)" opacity="0.92" />
        {[-40, -20, 0, 20, 40]
          .map((d) => ({ d, v: Math.round(speedKmh + d) }))
          .filter((t, i, arr) => t.v >= 0 && arr.findIndex((o) => o.v === t.v) === i)
          .map((t) => (
            <text key={t.d} x="10" y={cy + t.d + 3} fontSize="9" fill="var(--text-muted)" fontFamily="JetBrains Mono, monospace">
              {t.v}
            </text>
          ))}
        <rect x="4" y={cy - 10} width="44" height="20" rx="6" fill="var(--bg-deep)" stroke="none" />
        <rect x="4" y={cy - 10} width="44" height="20" rx="6" fill="var(--accent-soft)" stroke="var(--accent-border)" />
        <text x="10" y={cy + 4} fontSize="11" fontWeight="600" fill="var(--accent)" fontFamily="JetBrains Mono, monospace">
          {Math.round(speedKmh)}
        </text>
      </g>
      {/* altitude tape */}
      <g>
        <rect x={W - 48} y={cy - 62} width="44" height="124" rx="7" fill="var(--bg-deep)" stroke="var(--border)" opacity="0.92" />
        {[-60, -30, 0, 30, 60]
          .map((d) => ({ d, v: Math.round(altitudeM + d) }))
          .filter((t, i, arr) => t.v >= 0 && arr.findIndex((o) => o.v === t.v) === i)
          .map((t) => (
            <text key={t.d} x={W - 40} y={cy + t.d + 3} fontSize="9" fill="var(--text-muted)" fontFamily="JetBrains Mono, monospace">
              {t.v}
            </text>
          ))}
        <rect x={W - 48} y={cy - 10} width="44" height="20" rx="6" fill="var(--bg-deep)" stroke="none" />
        <rect x={W - 48} y={cy - 10} width="44" height="20" rx="6" fill="var(--gold-soft)" stroke="var(--gold-border)" />
        <text x={W - 40} y={cy + 4} fontSize="11" fontWeight="600" fill="var(--gold)" fontFamily="JetBrains Mono, monospace">
          {Math.round(altitudeM)}
        </text>
      </g>
      {/* heading bug */}
      <rect x={cx - 34} y={H - 26} width="68" height="18" rx="6" fill="var(--bg-deep)" stroke="var(--border)" />
      <text x={cx} y={H - 13} fontSize="10" fill="var(--gold)" fontFamily="JetBrains Mono, monospace" textAnchor="middle">
        HDG {String(Math.round(headingDeg)).padStart(3, "0")}°
      </text>
    </svg>
  );
}

const ArtificialHorizonPFD = defineComponent({
  name: "ArtificialHorizonPFD",
  description:
    "Interactive SVG primary flight display — drag the horizon to fly (roll/pitch), throttle spools the speed tape, climb/drive the altitude tape at 60fps. Bind reactive numbers ($wind, $altitude, $payload) for ambient seeding.",
  props: z.object({
    windKmh: reactive(z.number().describe("Bind $wind — surface wind km/h seeds bank")),
    altitudeM: reactive(z.number().describe("Bind $altitude — altitude tape seed")),
    payloadGrams: reactive(z.number().describe("Bind $payload — payload mass seeds pitch")),
    speedKmh: z.number().describe("Speed tape seed value"),
    headingDeg: z.number().describe("Heading bug degrees"),
  }),
  component: ({ props, bindSource }) => {
    const wind = useStateField("windKmh", props.windKmh);
    const alt = useStateField("altitudeM", props.altitudeM);
    const payload = useStateField("payloadGrams", props.payloadGrams);
    const windV = Number(wind.value ?? 0);
    const altV = Number(alt.value ?? 0);
    const payloadV = Number(payload.value ?? 0);

    /* interactive flight state — pilot-controlled */
    const [flight, setFlight] = useState(() => ({
      roll: clamp((windV - 15) * 1.4, -45, 45),
      pitch: clamp(payloadV / 120, -25, 25),
      throttle: 42,
      speed: Math.max(8, props.speedKmh),
      alt: Math.max(20, altV * 10) || 120,
      hdg: props.headingDeg,
      flying: false,
    }));
    const stateRef = useRef(flight);
    stateRef.current = flight;
    const dragRef = useRef<{ x: number; y: number } | null>(null);
    const lastDetentRef = useRef(0);

    /* 60fps flight integration — throttle spools speed, pitch climbs/
       descends the altitude tape, roll turns the heading bug. */
    useEffect(() => {
      let raf = 0;
      let last = performance.now();
      const tick = (now: number) => {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        setFlight((f) => {
          const targetSpeed = 8 + f.throttle * 1.6 + clamp(-f.pitch, -25, 25) * 1.1;
          const speed = f.speed + (targetSpeed - f.speed) * Math.min(1, dt * 1.6);
          const alt = Math.max(0, f.alt + f.pitch * speed * dt * 0.02);
          const hdg = (f.hdg + f.roll * dt * 0.35 + 360) % 360;
          if (Math.abs(speed - f.speed) < 0.01 && Math.abs(alt - f.alt) < 0.01 && Math.abs(hdg - f.hdg) < 0.01) return f;
          return { ...f, speed, alt, hdg };
        });
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(raf);
    }, []);

    const nudge = (dRoll: number, dPitch: number) => {
      playSwitchClick();
      setFlight((f) => ({
        ...f,
        roll: clamp(f.roll + dRoll, -45, 45),
        pitch: clamp(f.pitch + dPitch, -25, 25),
        flying: true,
      }));
    };
    const autoLevel = () => {
      playSwitchClick();
      setFlight((f) => ({ ...f, roll: 0, pitch: 0 }));
    };
    const setThrottle = (pct: number) => {
      const stepped = Math.round(pct / 10) * 10;
      if (stepped !== lastDetentRef.current) {
        lastDetentRef.current = stepped;
        playSwitchClick();
      }
      setFlight((f) => ({ ...f, throttle: clamp(pct, 0, 100), flying: true }));
    };

    /* drag directly on the horizon — dx banks, dy pitches */
    const onHorizonDown = (ev: React.PointerEvent<HTMLDivElement>) => {
      ev.currentTarget.setPointerCapture(ev.pointerId);
      dragRef.current = { x: ev.clientX, y: ev.clientY };
      setFlight((f) => ({ ...f, flying: true }));
    };
    const onHorizonMove = (ev: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      const dx = ev.clientX - dragRef.current.x;
      const dy = ev.clientY - dragRef.current.y;
      dragRef.current = { x: ev.clientX, y: ev.clientY };
      setFlight((f) => ({
        ...f,
        roll: clamp(f.roll + dx * 0.45, -45, 45),
        pitch: clamp(f.pitch - dy * 0.3, -25, 25),
      }));
    };
    const onHorizonUp = () => { dragRef.current = null; };

    return (
      <div className="sb-card sb-pfd" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">PFD</div>
            <h3 className="sb-card-title">Fly by hand</h3>
          </div>
          <span className="sb-badge sb-badge-accent">{flight.flying ? "Flying" : "PFD"}</span>
        </div>
        <div
          className="sb-pfd-stick"
          onPointerDown={onHorizonDown}
          onPointerMove={onHorizonMove}
          onPointerUp={onHorizonUp}
          onPointerCancel={onHorizonUp}
          role="slider"
          aria-label="Drag to bank and pitch the aircraft"
          aria-valuenow={Math.round(flight.roll)}
          style={{ touchAction: "none", cursor: "grab" }}
        >
          <HorizonSvg pitch={flight.pitch} roll={flight.roll} speedKmh={flight.speed} altitudeM={flight.alt} headingDeg={flight.hdg} />
        </div>
        <div className="sb-pfd-hintrow">
          <span className="sb-pfd-hint mono">{flight.flying ? "Flying — auto-level to reset" : "Drag horizon to fly"}</span>
        </div>
        <div className="sb-pfd-controls">
          <div className="sb-pfd-pads">
            <button className="sb-pfd-pad" onClick={() => nudge(-9, 0)} aria-label="Bank left">◀ Bank</button>
            <button className="sb-pfd-pad is-gold" onClick={autoLevel} aria-label="Level wings">⌖ Level</button>
            <button className="sb-pfd-pad" onClick={() => nudge(9, 0)} aria-label="Bank right">Bank ▶</button>
            <button className="sb-pfd-pad" onClick={() => nudge(0, 5)} aria-label="Climb">▲ Climb</button>
            <button className="sb-pfd-pad" onClick={() => nudge(0, -5)} aria-label="Dive">▼ Dive</button>
          </div>
          <label className="sb-pfd-throttle mono">
            <span>THR {Math.round(flight.throttle)}%</span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={flight.throttle}
              onChange={(e) => setThrottle(Number(e.target.value))}
              aria-label="Throttle percent"
            />
          </label>
        </div>
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* LaunchSequenceArena — tactile 3·2·1 live mission action bar         */
/* ------------------------------------------------------------------ */

interface LaunchOutcome {
  ok: boolean;
  status: number;
  code?: string;
  reason?: string;
  gates?: { gate: number; result: string }[];
  release?: { clearanceId?: string; signature?: string };
}

/* Honest preflight outcome wording — names the actual blocking gate, never
   claims airspace or takeoff. gates 1–4 map to what is being assessed. */
function preflightLabel(j: { ok?: boolean; gates?: { gate: number; result: string }[]; code?: string }): string {
  const gate = j.gates?.find((g) => g.result === "blocked")?.gate;
  return j.ok
    ? "Simulation passed"
    : (gate && ["", "Aircraft limits", "Wind conditions", "Battery reserve", "Nearby traffic"][gate]) ||
      (j.code === "FEED_UNAVAILABLE" ? "Cannot assess" : "Check unavailable");
}

const LAUNCH_STEPS = ["3 · Prepare", "2 · Stand by", "1 · Check"];

const LaunchSequenceArena = defineComponent({
  name: "LaunchSequenceArena",
  description:
    "Tactile mission action bar — a 3·2·1 live launch countdown firing the REAL server 4-gate dispatch check against live ADS-B traffic and wind, plus scramble-nearest-aircraft and track-ISS pads. Stamped CLEARED / ABORT outcome with cockpit audio.",
  props: z.object({
    sectorId: z.string().describe("Sector id, e.g. LHR"),
    sectorName: z.string().describe("Sector display name"),
  }),
  component: ({ props, bindSource }) => {
    const [phase, setPhase] = useState<"idle" | "countdown" | "done">("idle");
    const [step, setStep] = useState(0);
    const [outcome, setOutcome] = useState<LaunchOutcome | null>(null);
    const [busy, setBusy] = useState(false);
    const triggerAction = useTriggerAction();
    const timersRef = useRef<number[]>([]);
    const missionRef = useRef(0);
    const [scrambleStatus, setScrambleStatus] = useState<string | null>(null);

    useEffect(() => () => {
      missionRef.current++;
      timersRef.current.forEach(window.clearTimeout.bind(window));
    }, [props.sectorId]);

    const launch = () => {
      if (busy) return;
      const mission = ++missionRef.current;
      setBusy(true);
      setOutcome(null);
      setScrambleStatus(null);
      setPhase("countdown");
      setStep(0);
      playSwitchClick();
      timersRef.current.forEach((t) => window.clearTimeout(t));
      timersRef.current = [
        window.setTimeout(() => { setStep(1); playSwitchClick(); }, 750),
        window.setTimeout(() => { setStep(2); playSwitchClick(); }, 1500),
        window.setTimeout(() => {
          void (async () => {
            try {
              const r = await fetch(`${API}/protocol/dispatch`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  sectorId: props.sectorId,
                  distanceKm: 4,
                  payloadGrams: 500,
                  cruiseKmh: 14,
                  altitudeM: 90,
                  batteryWh: 220,
                  reserveFloorPct: 25,
                  headingDeg: 90,
                }),
              });
              const j = await r.json();
              if (mission !== missionRef.current) return; /* superseded by a newer mission */
              const oc: LaunchOutcome = { ok: r.ok && !!j.ok, status: r.status, code: j.code, reason: j.reason, gates: Array.isArray(j.gates) ? j.gates : undefined, release: j.release };
              setOutcome(oc);
              setPhase("done");
              if (oc.ok) {
                playClearanceGranted();
              } else {
                const blockedGate = Array.isArray(j.gates) ? j.gates.find((g: { gate: number; result: string }) => g.result === "blocked")?.gate : undefined;
                if (blockedGate === 4) {
                  /* genuine nearby-traffic block: traffic advisory then abort */
                  playAirspaceAbort();
                } else {
                  speakCallout(preflightLabel(j), "caution");
                }
              }
            } catch {
              if (mission !== missionRef.current) return;
              setOutcome({ ok: false, status: 0, code: "NET_ERR", reason: "dispatch server unreachable" });
              setPhase("done");
              speakCallout("Check unavailable", "caution");
            } finally {
              if (mission === missionRef.current) setBusy(false);
            }
          })();
        }, 2200),
      ];
    };

    const scramble = async () => {
      if (busy) return;
      const mission = ++missionRef.current;
      setBusy(true);
      setScrambleStatus(null);
      try {
        const r = await fetch(`${API}/telemetry?sector=${encodeURIComponent(props.sectorId)}`, { cache: "no-store" });
        if (mission !== missionRef.current) return;
        if (!r.ok) {
          setScrambleStatus("Traffic feed offline. Try again.");
          return;
        }
        const j = await r.json();
        if (mission !== missionRef.current) return;
        const feedLive = j?.aircraft?.live !== false;
        const list: { callsign: string; distNm: number }[] = Array.isArray(j?.aircraft?.list) ? j.aircraft.list : [];
        const nearest = list.filter((a) => a.callsign && a.callsign !== "—").sort((a, b) => a.distNm - b.distNm)[0];
        if (nearest) {
          setScrambleStatus(null);
          void triggerAction(`Lock onto live aircraft ${nearest.callsign}`, undefined, cockpitAction("LockAircraft", { callsign: nearest.callsign }));
        } else {
          setScrambleStatus(feedLive ? "No aircraft in range." : "Traffic feed offline. Try again.");
        }
      } catch {
        if (mission === missionRef.current) setScrambleStatus("Traffic feed offline. Try again.");
      } finally {
        if (mission === missionRef.current) setBusy(false);
      }
    };

    const trackIss = () => {
      if (busy) return;
      void triggerAction("Focus ISS orbital pass", undefined, cockpitAction("FocusSatellite", { name: "ISS" }));
    };

    return (
      <div className="sb-card sb-launch-arena" {...bindSource?.()}>
        {phase === "countdown" ? (
          <div className="sb-launch-countdown" aria-live="polite">
            <div className="sb-launch-t mono">{["3", "2", "1"][step]}</div>
            <div className="sb-launch-step mono">{LAUNCH_STEPS[step]}</div>
            <div className="sb-launch-ring" style={{ "--sb-step": step } as React.CSSProperties} />
          </div>
        ) : null}

        {phase === "done" && outcome ? (
          <div className={`sb-launch-stamp ${outcome.ok ? "cleared" : "aborted"}`} aria-live="polite">
            <div className="sb-launch-stamp-title">
              {outcome.ok
                ? `Simulation passed · ${outcome.release?.clearanceId ?? "FLR"}`
                : `No-go · ${preflightLabel({ ok: outcome.ok, code: outcome.code, gates: outcome.gates })}`}
            </div>
            <div className="sb-launch-stamp-sub mono">
              {outcome.ok
                ? "server signed the simulated release — all 4 gates green"
                : outcome.reason ?? outcome.code ?? "server enforced the gate"}
            </div>
          </div>
        ) : null}
        {scrambleStatus ? (
          <div className="sb-scramble-status mono" aria-live="polite">{scrambleStatus}</div>
        ) : null}

        <div className="sb-launch-pads">
          <button className="sb-launch-pad go" onClick={() => void launch()} disabled={busy}>
            <ScanLine size={17} aria-hidden />
            <span className="sb-launch-pad-label">Run preflight</span>
          </button>
          <button className="sb-launch-pad scramble" onClick={() => void scramble()} disabled={busy}>
            <Plane size={17} aria-hidden />
            <span className="sb-launch-pad-label">Nearest plane</span>
          </button>
          <button className="sb-launch-pad iss" onClick={trackIss} disabled={busy}>
            <Satellite size={17} aria-hidden />
            <span className="sb-launch-pad-label">Track ISS</span>
          </button>
        </div>
        <div className="sb-arena-note">Simulation — checks live wind, traffic and battery. Nothing flies.</div>
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* DroneDispatchWorkbench — reactive physics + 4-gate server release   */
/* ------------------------------------------------------------------ */

interface DispatchGateRow {
  gate: number;
  name: string;
  result: "pass" | "blocked" | "pending";
  detail: string;
}

/** Client-side mirror of the server's dispatch physics for 60fps preview. */
function clientPhysics(p: {
  distanceKm: number;
  payloadGrams: number;
  windKmh: number;
  windDirDeg: number;
  headingDeg: number;
  cruiseKmh: number;
  altitudeM: number;
  batteryWh: number;
  reserveFloorPct: number;
  gustsKmh: number;
}) {
  const headwind = p.windKmh * Math.cos(D2R(p.windDirDeg - p.headingDeg));
  const gsOut = p.cruiseKmh - headwind;
  const gsRet = p.cruiseKmh + headwind;
  const powerW = 180 + 0.14 * Math.max(0, p.payloadGrams) + 2.5 * Math.max(0, p.gustsKmh - 10);
  const hours = gsOut > 0 && gsRet > 0 ? p.distanceKm / gsOut + p.distanceKm / gsRet : Infinity;
  const missionWh = powerW * hours;
  const reservePct = p.batteryWh > 0 ? ((p.batteryWh - missionWh) / p.batteryWh) * 100 : -Infinity;
  const required = Math.max(20, p.reserveFloorPct);
  const usableFrac = 1 - required / 100;
  const pnrKm = batteryPnr(p.batteryWh, usableFrac, powerW, gsOut, gsRet);
  const go =
    p.payloadGrams <= 2500 &&
    p.altitudeM <= 120 &&
    p.distanceKm <= 40 &&
    Math.max(p.gustsKmh, p.windKmh) <= 45 &&
    gsOut >= 12 &&
    gsRet >= 12 &&
    missionWh < p.batteryWh &&
    reservePct >= required;
  return { headwind, gsOut, gsRet, powerW, missionWh, reservePct, required, pnrKm, go };
}

function batteryPnr(batteryWh: number, usableFrac: number, powerW: number, gsOut: number, gsRet: number) {
  const denom = powerW * (1 / gsOut + 1 / gsRet);
  return denom > 0 ? (batteryWh * usableFrac) / denom : 0;
}

const DroneDispatchWorkbench = defineComponent({
  name: "DroneDispatchWorkbench",
  description:
    "Interactive flight-dispatch console bound to $distance, $payload, $wind, $altitude, $battery, $reserve. Local 60fps physics preview + server-enforced 4-gate Flight Release + unsafe-override bypass probe.",
  props: z.object({
    sectorId: z.string().describe("Sector id, e.g. LOS"),
    sectorName: z.string().describe("Sector display name"),
    distance: reactive(z.number().describe("Bind $distance — one-way mission km")),
    payload: reactive(z.number().describe("Bind $payload — grams")),
    wind: reactive(z.number().describe("Bind $wind — surface wind km/h")),
    altitude: reactive(z.number().describe("Bind $altitude — m AGL")),
    battery: reactive(z.number().describe("Bind $battery — pack Wh")),
    reserve: reactive(z.number().describe("Bind $reserve — reserve floor %")),
    cruiseKmh: z.number().describe("Cruise speed km/h"),
    headingDeg: z.number().describe("Outbound heading degrees"),
    windDirDeg: z.number().describe("Live wind direction (FROM)"),
    gustsKmh: z.number().describe("Live gust floor km/h"),
  }),
  component: ({ props, bindSource }) => {
    const streaming = useIsStreaming();
    const distance = useStateField("distance", props.distance);
    const payload = useStateField("payload", props.payload);
    const wind = useStateField("wind", props.wind);
    const altitude = useStateField("altitude", props.altitude);
    const battery = useStateField("battery", props.battery);
    const reserve = useStateField("reserve", props.reserve);

    const d = Number(distance.value ?? 0);
    const pl = Number(payload.value ?? 0);
    const w = Number(wind.value ?? 0);
    const alt = Number(altitude.value ?? 0);
    const batt = Number(battery.value ?? 0);
    const res = Number(reserve.value ?? 0);

    const phys = clientPhysics({
      distanceKm: d,
      payloadGrams: pl,
      windKmh: w,
      windDirDeg: props.windDirDeg,
      headingDeg: props.headingDeg,
      cruiseKmh: props.cruiseKmh,
      altitudeM: alt,
      batteryWh: batt,
      reserveFloorPct: res,
      gustsKmh: props.gustsKmh,
    });

    const [busy, setBusy] = useState(false);
    const [gates, setGates] = useState<DispatchGateRow[]>([]);
    const [outcome, setOutcome] = useState<{
      ok: boolean;
      status: number;
      code?: string;
      reason?: string;
      release?: { clearanceId: string; signature: string; ledgerHash: string; ledgerIndex: number };
    } | null>(null);

    const request = async (unsafeOverride: boolean) => {
      setBusy(true);
      setOutcome(null);
      setGates([
        { gate: 1, name: "Airframe & envelope", result: "pending", detail: "checking limits…" },
        { gate: 2, name: "Weather & gust envelope", result: "pending", detail: "checking live gusts…" },
        { gate: 3, name: "Battery reserve margin", result: "pending", detail: "computing energy…" },
        { gate: 4, name: "Airspace conflict", result: "pending", detail: "checking live traffic…" },
      ]);
      try {
        const body: Record<string, unknown> = {
          sectorId: props.sectorId,
          distanceKm: d,
          payloadGrams: pl,
          cruiseKmh: props.cruiseKmh,
          altitudeM: alt,
          batteryWh: batt,
          reserveFloorPct: res,
          headingDeg: props.headingDeg,
          windKmh: w,
        };
        if (unsafeOverride) {
          /* Always fire an actually-forbidden mission so the probe
             demonstrates a hard 403 even while the flags claim clearance. */
          body.payloadGrams = 3500;
          body.altitudeM = 400;
          body.reserveFloorPct = 5;
          body.overrideSafety = true;
          body.cleared = true;
          body.skipChecks = true;
        }
        const r = await fetch(`${API}/protocol/dispatch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const j = await r.json();
        setGates(
          Array.isArray(j.gates)
            ? j.gates.map((g: { gate: number; name: string; result: string; detail: string }) => ({
                gate: g.gate,
                name: g.name,
                result: g.result === "pass" ? "pass" : "blocked",
                detail: g.detail,
              }))
            : [],
        );
        setOutcome({
          ok: r.ok && j.ok,
          status: r.status,
          code: j.code,
          reason: j.reason,
          release: j.release,
        });
        if (r.ok && j.ok) {
          playClearanceGranted();
        } else {
          const blockedGate = Array.isArray(j.gates) ? j.gates.find((g: { gate: number; result: string }) => g.result === "blocked")?.gate : undefined;
          if (blockedGate === 4) {
            /* genuine nearby-traffic block: traffic advisory then abort */
            playAirspaceAbort();
          } else {
            speakCallout(preflightLabel(j), "caution");
          }
        }
      } catch {
        setOutcome({ ok: false, status: 0, code: "NETWORK", reason: "dispatch endpoint unreachable" });
      } finally {
        setBusy(false);
      }
    };

    const reqPct = Math.max(20, res);
    const arcFrac = clamp(phys.reservePct / 100, -0.1, 1);
    const R = 34;
    const circ = Math.PI * R; /* half arc */
    const gateNames = ["Airframe & envelope", "Weather & gust envelope", "Battery reserve margin", "Airspace conflict"];

    return (
      <section className="sb-card sb-dispatch" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">Flight-dispatch console · {props.sectorName}</div>
            <h3 className="sb-card-title">Mission planner — live physics</h3>
          </div>
          <span className={`sb-badge ${phys.go ? "sb-badge-ok" : "sb-badge-danger"}`}>
            {phys.go ? "LOCAL GO" : "LOCAL NO-GO"}
          </span>
        </div>

        <div className="sb-dispatch-cols">
          <div className="sb-dispatch-left">
            <div className="sb-sliders">
              <label className="sb-slider">
                <span className="sb-slider-head">
                  Mission distance <b className="mono">{d.toFixed(0)} km one-way</b>
                </span>
                <input
                  type="range"
                  min={1}
                  max={40}
                  step={1}
                  value={clamp(d, 1, 40)}
                  onChange={(e) => distance.setValue(Number(e.target.value))}
                  disabled={streaming}
                />
              </label>
              <label className="sb-slider">
                <span className="sb-slider-head">
                  Payload mass <b className="mono">{pl.toFixed(0)} g</b>
                </span>
                <input
                  type="range"
                  min={0}
                  max={3000}
                  step={50}
                  value={clamp(pl, 0, 3000)}
                  onChange={(e) => payload.setValue(Number(e.target.value))}
                  disabled={streaming}
                />
              </label>
              <label className="sb-slider">
                <span className="sb-slider-head">
                  Surface wind <b className="mono">{w.toFixed(0)} km/h</b>
                </span>
                <input
                  type="range"
                  min={0}
                  max={60}
                  step={1}
                  value={clamp(w, 0, 60)}
                  onChange={(e) => wind.setValue(Number(e.target.value))}
                  disabled={streaming}
                />
              </label>
              <label className="sb-slider">
                <span className="sb-slider-head">
                  Altitude <b className="mono">{alt.toFixed(0)} m AGL</b>
                </span>
                <input
                  type="range"
                  min={10}
                  max={150}
                  step={5}
                  value={clamp(alt, 10, 150)}
                  onChange={(e) => altitude.setValue(Number(e.target.value))}
                  disabled={streaming}
                />
              </label>
              <label className="sb-slider">
                <span className="sb-slider-head">
                  Battery pack <b className="mono">{batt.toFixed(0)} Wh</b>
                </span>
                <input
                  type="range"
                  min={60}
                  max={600}
                  step={10}
                  value={clamp(batt, 60, 600)}
                  onChange={(e) => battery.setValue(Number(e.target.value))}
                  disabled={streaming}
                />
              </label>
              <label className="sb-slider">
                <span className="sb-slider-head">
                  Reserve floor <b className="mono">{res.toFixed(0)}%</b>
                </span>
                <input
                  type="range"
                  min={0}
                  max={60}
                  step={5}
                  value={clamp(res, 0, 60)}
                  onChange={(e) => reserve.setValue(Number(e.target.value))}
                  disabled={streaming}
                />
              </label>
            </div>
            <p className="sb-note">
              Live gust floor at {props.sectorId}: {Math.round(props.gustsKmh)} km/h · heading{" "}
              {Math.round(props.headingDeg)}° · wind from {Math.round(props.windDirDeg)}°
            </p>
          </div>

          <div className="sb-dispatch-right">
            <div className="sb-reserve">
              <div className="sb-ring">
                <svg viewBox="0 0 96 58">
                  <path className="sb-gauge-track" d={`M 14 48 A ${R} ${R} 0 0 1 82 48`} fill="none" strokeWidth="7" />
                  <path
                    className={`sb-gauge-fill ${arcFrac >= reqPct / 100 ? "tone-ok" : "tone-danger"}`}
                    d={`M 14 48 A ${R} ${R} 0 0 1 82 48`}
                    fill="none"
                    strokeWidth="7"
                    strokeLinecap="round"
                    strokeDasharray={circ}
                    strokeDashoffset={circ * (1 - clamp(arcFrac, 0, 1))}
                  />
                </svg>
                <div className="sb-ring-num">
                  <span className="sb-ring-score mono">{Number.isFinite(phys.reservePct) ? `${phys.reservePct.toFixed(0)}%` : "—"}</span>
                </div>
              </div>
              <div className="sb-reserve-meta">
                <span className="sb-ring-grade">reserve · floor {reqPct}%</span>
                <div className={`sb-status sb-status-${phys.go ? "ok" : "danger"}`}>{phys.go ? "GO" : "NO-GO"}</div>
              </div>
            </div>
            <div className="sb-phys mono">
              <div><span>headwind</span><b>{phys.headwind.toFixed(1)} km/h</b></div>
              <div><span>GS out / return</span><b>{phys.gsOut.toFixed(0)} / {phys.gsRet.toFixed(0)} km/h</b></div>
              <div><span>power draw</span><b>{phys.powerW.toFixed(0)} W</b></div>
              <div><span>mission energy</span><b>{Number.isFinite(phys.missionWh) ? `${phys.missionWh.toFixed(0)} Wh` : "∞"}</b></div>
              <div><span>point of no return</span><b>{phys.pnrKm.toFixed(1)} km</b></div>
            </div>
            <HorizonSvg pitch={clamp(pl / 120, -8, 10)} roll={clamp((w - 15) * 1.4, -35, 35)} speedKmh={props.cruiseKmh} altitudeM={alt} headingDeg={props.headingDeg} />
          </div>
        </div>

        <div className="sb-proto-actions">
          <button className="sb-btn sb-btn-accent" disabled={streaming || busy} onClick={() => void request(false)}>
            {busy ? "Checking gates…" : "Request server flight release (4 gates)"}
          </button>
          <button className="sb-btn sb-btn-danger" disabled={streaming || busy} onClick={() => void request(true)}>
            Attempt unsafe override (bypass)
          </button>
        </div>
        <p className="sb-note">
          Override probe fires a 3500g / 400m / 5%-reserve mission with overrideSafety + cleared + skipChecks flags —
          the server ignores the flags and blocks with 403.
        </p>

        {gates.length > 0 ? (
          <div className="sb-proto-gates">
            {gateNames.map((name, i) => {
              const g = gates.find((x) => x.gate === i + 1);
              const st = g?.result ?? "pending";
              return (
                <div key={name} className={`sb-gate st-${st === "pass" ? "ok" : st === "blocked" ? "danger" : "pending"}`}>
                  <span className="sb-gate-num mono">{i + 1}</span>
                  <div className="sb-gate-body">
                    <div className="sb-gate-name">{name}</div>
                    <div className="sb-gate-detail">{g?.detail ?? "waiting…"}</div>
                  </div>
                  <span className={`sb-gate-state ${st}`}>{st === "pass" ? "PASS" : st === "blocked" ? "403" : "··"}</span>
                </div>
              );
            })}
          </div>
        ) : null}

        {outcome ? (
          <div className={`sb-clearance ${outcome.ok ? "" : "blocked"}`}>
            <div className="sb-clearance-title">
              {outcome.ok
                ? `Simulation passed · ${outcome.release?.clearanceId ?? "FLR"}`
                : `No-go · ${preflightLabel({ ok: outcome.ok, code: outcome.code, gates })}`}
            </div>
            {outcome.release ? (
              <>
                <div className="sb-clearance-row mono"><span>flr</span><b>{outcome.release.clearanceId}</b></div>
                <div className="sb-clearance-row mono"><span>sig</span><b>{outcome.release.signature}</b></div>
                <div className="sb-clearance-row mono"><span>ledger</span><b>#{outcome.release.ledgerIndex} · {outcome.release.ledgerHash.slice(0, 20)}…</b></div>
              </>
            ) : (
              <div className="sb-clearance-row"><span>reason</span><b>{outcome.reason ?? outcome.code ?? "Check unavailable"}</b></div>
            )}
          </div>
        ) : null}
      </section>
    );
  },
});

/* ------------------------------------------------------------------ */
/* PolarSkyDome — SVG az/el sky dome with pass arcs                    */
/* ------------------------------------------------------------------ */

interface DomePass {
  n: string;
  ra: number;
  ca: number;
  ce: number;
  sa: number;
  v: boolean;
}

function polarPt(azDeg: number, elDeg: number, R: number): [number, number] {
  const r = R * (1 - clamp(elDeg, 0, 90) / 90);
  const a = D2R(azDeg - 90);
  return [Math.cos(a) * r, Math.sin(a) * r];
}

/* AircraftLockCard — live target-lock readout for one ADS-B contact    */
/* ------------------------------------------------------------------ */

const AircraftLockCard = defineComponent({
  name: "AircraftLockCard",
  description:
    "Target-lock readout for one live ADS-B aircraft — callsign, type, altitude, groundspeed, heading, haversine distance & bearing from launchpad, and TCAS separation status.",
  props: z.object({
    callsign: z.string().describe("Live aircraft callsign"),
    type: z.string().describe("Aircraft type / model"),
    altFt: z.number().describe("Barometric altitude feet"),
    gsKt: z.number().describe("Groundspeed knots"),
    hdgDeg: z.number().describe("True track heading degrees"),
    distNm: z.number().describe("Haversine distance from launchpad, nautical miles"),
    bearingDeg: z.number().describe("True bearing from launchpad degrees"),
    tcas: z.string().describe("TCAS separation status label"),
    tcasTone: z.string().describe("TCAS tone: ok / gold / warn / danger"),
    lockState: z.string().describe("LOCKED or NEAREST fallback"),
    sectorId: z.string().describe("Sector id"),
  }),
  component: ({ props, bindSource }) => {
    const tone = props.tcasTone === "danger" ? "sb-badge-danger" : props.tcasTone === "warn" ? "sb-badge-warn" : props.tcasTone === "gold" ? "sb-badge-gold" : "sb-badge-ok";
    const rows: [string, string][] = [
      ["Altitude", `${props.altFt.toLocaleString()} ft`],
      ["Groundspeed", `${props.gsKt} kt`],
      ["Heading", `${props.hdgDeg}° true`],
      ["Distance", `${props.distNm} nm`],
      ["Bearing", `${props.bearingDeg}° from pad`],
      ["Sector", props.sectorId],
    ];
    return (
      <section className="sb-card sb-lockcard" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">ADS-B target lock · live feed</div>
            <h3 className="sb-card-title mono">{props.callsign} <span className="sb-lockcard-type">{props.type}</span></h3>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span className={`sb-badge ${tone}`}>TCAS {props.tcas}</span>
            <span className="sb-badge sb-badge-accent">{props.lockState}</span>
          </div>
        </div>
        <div className="sb-lockcard-grid">
          {rows.map(([k, v]) => (
            <div key={k} className="sb-lockcard-cell">
              <div className="sb-lockcard-k">{k}</div>
              <div className="sb-lockcard-v mono">{v}</div>
            </div>
          ))}
        </div>
        <p className="sb-note">
          Position, distance and bearing computed server-side from the live api.adsb.lol feed — true haversine
          against the {props.sectorId} launchpad, refreshed on every re-stream.
        </p>
      </section>
    );
  },
});

const PolarSkyDome = defineComponent({
  name: "PolarSkyDome",
  description:
    "SVG polar azimuth/elevation sky-dome plotting real SGP4 pass arcs — emerald for naked-eye visible twilight passes, cobalt for radar-only.",
  props: z.object({
    passesJson: z.string().describe("JSON array: [{n,ra,ca,ce,sa,v}] rise/culm/set azimuth, culm elevation, visible"),
    sectorName: z.string().describe("Sector display name"),
  }),
  component: ({ props, bindSource }) => {
    const passes = useMemo<DomePass[]>(() => {
      try {
        const j = JSON.parse(props.passesJson);
        return Array.isArray(j) ? j : [];
      } catch {
        return [];
      }
    }, [props.passesJson]);
    const C = 150;
    const R = 130;
    return (
      <div className="sb-card sb-dome" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">Polar sky-dome · {props.sectorName}</div>
            <h3 className="sb-card-title">48h orbital pass arcs</h3>
          </div>
          <span className="sb-badge sb-badge-accent">{passes.length} ARCS</span>
        </div>
        <svg viewBox="0 0 300 300" className="sb-dome-svg" aria-label="sky dome">
          {/* elevation rings */}
          {[30, 60, 90].map((el) => (
            <circle key={el} cx={C} cy={C} r={R * (1 - el / 90)} fill="none" stroke="var(--border)" strokeWidth="1" strokeDasharray={el === 30 ? "4 4" : "none"} />
          ))}
          <circle cx={C} cy={C} r={R} fill="none" stroke="var(--border-strong)" strokeWidth="1.4" />
          {/* spokes */}
          {[0, 45, 90, 135, 180, 225, 270, 315].map((az) => {
            const [x, y] = polarPt(az, 0, R);
            return <line key={az} x1={C} y1={C} x2={C + x} y2={C + y} stroke="var(--border)" strokeWidth="0.7" />;
          })}
          {["N", "NE", "E", "SE", "S", "SW", "W", "NW"].map((lbl, i) => {
            const [x, y] = polarPt(i * 45, 0, R + 12);
            return (
              <text key={lbl} x={C + x} y={C + y + 3} textAnchor="middle" fontSize="10" fontWeight="600" fill="var(--accent)" fontFamily="JetBrains Mono, monospace">
                {lbl}
              </text>
            );
          })}
          <text x={C - 14} y={C - 40} fontSize="8" fill="var(--text-muted)" fontFamily="JetBrains Mono, monospace">60°</text>
          <text x={C - 14} y={C - 84} fontSize="8" fill="var(--text-muted)" fontFamily="JetBrains Mono, monospace">30°</text>
          {/* pass arcs */}
          {passes.map((p, i) => {
            const [x1, y1] = polarPt(p.ra, 0, R);
            const [x2, y2] = polarPt(p.ca, p.ce, R);
            const [x3, y3] = polarPt(p.sa, 0, R);
            const color = p.v ? "var(--ok)" : "var(--accent)";
            return (
              <g key={i}>
                <path
                  d={`M ${C + x1} ${C + y1} Q ${C + x2 * 1.25} ${C + y2 * 1.25} ${C + x3} ${C + y3}`}
                  fill="none"
                  stroke={color}
                  strokeWidth={p.v ? 2.2 : 1.4}
                  opacity={p.v ? 0.95 : 0.55}
                  strokeLinecap="round"
                />
                <circle cx={C + x1} cy={C + y1} r="3" fill={color} />
                <circle cx={C + x3} cy={C + y3} r="3" fill="none" stroke={color} strokeWidth="1.4" />
                <text x={C + x2} y={C + y2 - 8} textAnchor="middle" fontSize="8.5" fill={color} fontFamily="JetBrains Mono, monospace" fontWeight="600">
                  {p.n.split(" ")[0]} {p.ce}°
                </text>
              </g>
            );
          })}
        </svg>
        <div className="sb-dome-legend mono">
          <span><i className="sb-dot" style={{ background: "var(--ok)" }} /> naked-eye visible (twilight)</span>
          <span><i className="sb-dot" style={{ background: "var(--accent)" }} /> radar pass</span>
        </div>
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* OrbitalGlobe3D — canvas orthographic Earth + live SGP4 tracks       */
/* ------------------------------------------------------------------ */

interface GlobeSat {
  name: string;
  lat: number;
  lon: number;
  altKm: number;
  velKmS: number;
  track: [number, number][];
}

/* Sector city pins — all four pads, active one highlighted. */
const CITY_PINS: { id: string; lat: number; lon: number }[] = [
  { id: "LHR", lat: 51.47, lon: -0.4543 },
  { id: "LOS", lat: 6.5244, lon: 3.3792 },
  { id: "JFK", lat: 40.6413, lon: -73.7781 },
  { id: "HND", lat: 35.5494, lon: 139.7798 },
];

/* Coarse stylized continent outlines ([lat, lon] rings) — enough to read
   Lagos/West Africa, London, New York and Tokyo at a glance. */
const CONTINENTS: [number, number][][] = [
  /* Africa — Med coast, Red Sea, Horn, Gulf of Guinea bite, Dakar bulge */
  [[35.7,-5.9],[35,1],[36.9,8.5],[37.2,10.2],[34,11.5],[32.9,13.2],[32.1,15.3],[30.3,19.5],[32.9,22],[31.3,25],[31.3,30],[31.5,34.2],[29.9,32.6],[28,33.5],[24,35.5],[20,37.2],[17.5,38.5],[15,40],[12.5,43.5],[11.8,51.2],[10.5,51],[5,48.3],[2,45.6],[-1,41.5],[-6,39.2],[-10.5,40.5],[-15,40.6],[-18,36.9],[-20,34.9],[-23.5,35.5],[-26,32.8],[-29,31.1],[-31.5,29.1],[-34,25.7],[-34.8,20],[-33.9,18.4],[-30.5,17.4],[-28.5,16.4],[-26,15.3],[-22,14.4],[-17.5,11.8],[-15.5,12.3],[-12.5,13.4],[-8.9,13.2],[-6,12.2],[-3.9,11.3],[-1,9],[2.3,9.7],[3.8,9.2],[4.2,8.5],[4.5,7],[4.6,6.2],[5.2,5],[6.2,2.8],[6.1,1.2],[5.9,0.3],[5.2,-1.6],[5.1,-3.2],[5.3,-4.1],[6.3,-5.5],[5.2,-6.9],[4.3,-7.5],[5.2,-9],[6.9,-11.5],[8.5,-13.2],[9.9,-13.7],[11,-15.5],[12.4,-16.8],[14.7,-17.4],[16,-16.5],[18.1,-16.1],[20.8,-17],[23.7,-15.9],[26,-14.3],[27.7,-13],[28.7,-11.5],[31,-9.7],[32.5,-9.2],[33.6,-8.6],[35.1,-6.8],[35.7,-5.9]],
  /* Europe — Iberia, France, Norway, Baltic, Italy boot, Greece; interior cut hidden under Asia */
  [[36,-5.5],[36.8,-2],[38.5,-0.3],[39.6,0],[40.5,0.9],[41.4,2.2],[42.4,3.2],[43.2,3],[43.4,5],[43.3,6.9],[44.3,8.8],[44.1,10],[42.8,11],[41.2,13.5],[40.6,14.5],[40,15.5],[39,16.5],[38.2,15.8],[38.7,16.5],[40.2,18.4],[41.2,16.6],[41.9,15.4],[42.5,14.3],[43.6,13.5],[44.3,12.3],[45.5,13.7],[45.4,13.9],[43.5,16],[41.9,18.4],[40.6,19.4],[39.7,19.9],[38.2,20.5],[37.4,22.2],[36.7,22.4],[36.9,22.9],[38,23.2],[38.3,23.8],[38,24.6],[39,23],[40.3,23.3],[40.9,24.4],[41,25.4],[40.9,29],[41.2,29.2],[43.4,28.2],[44.6,29],[45.6,29.7],[46.3,30.8],[46.5,32],[45.6,34],[45.3,36.5],[46.7,37.5],[47.2,39],[48.5,41],[50,40],[52,38],[54,32],[56,28],[56.5,24.5],[55.5,21],[54.7,18.7],[54.3,15.5],[53.9,14.2],[54.4,12.2],[54.8,9.7],[56,10.3],[57.7,10.6],[58.3,8.2],[58,7],[59,5.3],[60.5,5],[62.1,5.7],[63.5,9],[65.2,11.5],[67,14],[68.4,15.5],[70,19],[71,25.9],[70.5,28.5],[70.3,31],[69.3,33.5],[67.5,32.7],[66,33.5],[64.8,34.6],[64.2,36.5],[65.5,38],[67.5,41],[68.5,45],[68.5,50],[68,54],[69,58],[70,60],[68,62],[64,60],[60,58],[56,55],[52,50],[49,45],[46,42],[44,38],[42,33],[40,27],[38,20],[37,12],[36,5],[35.5,-2],[36,-5.5]],
  /* Asia — Arabia, India triangle, SE Asia, China coast, Korea, Siberia; interior hidden under Europe */
  [[29.5,32.5],[31.3,32.3],[31.5,34.3],[33.3,35.5],[34.6,35.9],[36.2,36],[36.6,34.5],[36.9,30.5],[37,27.5],[38.3,26.8],[39.2,26.2],[40.2,25.9],[41.2,29.2],[41.7,32.5],[41.6,36],[41.3,39],[42,41.5],[43.5,40],[44.3,38.5],[45.3,37],[46.5,38.5],[47.3,46.5],[46.3,48],[45.5,47.5],[44,50.5],[42.5,52.5],[41.5,53.5],[42.8,54.3],[44.5,53.8],[46.5,52],[49,47],[51,50.5],[52.5,54],[55,55],[58,57],[62,60],[66,66],[69,68],[72,66],[73,72.5],[75,80],[76,88],[77.5,95],[75.5,102],[74,110],[73,113],[72.5,120],[73,127],[71.5,132],[71,140],[70,150],[69.5,158],[66.5,170],[64.5,173],[62,165],[62.5,162],[60,163],[58,162],[56.5,156.5],[53,155.8],[51,156.8],[49.5,155],[47.5,153],[46.5,143],[44,140.5],[42.6,132.9],[42.3,130.6],[40,127.8],[38.8,125],[39.5,121.7],[38,118.8],[37.5,122.5],[36.9,122.5],[35,119.3],[34.5,120.3],[31,121.8],[30,121.5],[28,121.3],[25.5,119.8],[24,118],[22.5,114.5],[21.5,110.5],[20,110.5],[18.5,105.8],[17,106.8],[15.5,108.8],[13,109.3],[10.5,107],[9.5,106.8],[8.8,105],[7.8,104],[9,103.5],[11,103.5],[12.5,101],[13.5,100.3],[10,98.6],[8,98.5],[11,99],[13,99.5],[15,97.8],[16,94.5],[17.5,94.5],[20.5,92.8],[22,91.5],[21.7,89.5],[21.5,87.8],[20,86.5],[18,84],[16,82],[14.5,80.2],[13,80.3],[11,79.8],[9.5,78.8],[8.1,77.3],[9.5,76.3],[11.5,75.5],[14.5,74.2],[17,73.2],[19,72.8],[20.7,71.9],[22.2,69],[23,68.5],[24.5,67.3],[25.2,63.3],[25.3,61.6],[26.5,57.9],[26.2,56.3],[27.3,56.7],[28.5,51.1],[29.2,50.3],[30,48.9],[29.8,48.5],[28.5,48.8],[26.2,50.6],[24.7,54],[22.5,59.8],[20.5,58.8],[18.9,57.8],[17.2,55.2],[15.2,51.8],[13.8,48.2],[12.7,45],[12.8,43.6],[15,42.7],[17,41.8],[20,40],[22,39],[24,37.5],[26,36],[28,34.8],[29.5,32.5]],
  /* North America — Alaska to Panama, Florida, Gulf, Baja */
  [[68,-165],[70,-160],[71,-156],[70.5,-148],[70,-140],[69.5,-128],[69,-115],[68.5,-108],[68,-97],[66,-90],[64,-87],[62,-82],[60,-77],[58,-76],[55,-79],[52,-79],[51,-80],[52,-68],[50,-64],[47,-60],[45.5,-64],[45,-67],[44,-69],[42,-70.5],[40.5,-74],[38,-75],[35,-75.5],[34,-77],[32,-79],[30,-81],[28,-80.5],[25.5,-80],[25,-80.5],[26,-82],[27.5,-82.7],[29.5,-83.5],[30,-84.5],[29.8,-85.5],[30.3,-87.5],[30.2,-89],[29.3,-90.5],[29.5,-92],[29.7,-94],[27.8,-97],[25.9,-97.2],[23,-97.8],[21,-97],[19,-96.3],[18.5,-92],[18.8,-91.5],[21.5,-90.3],[21.3,-86.8],[19.5,-87.5],[17.5,-88.3],[16,-88.8],[15.9,-85.8],[15,-83.5],[12,-83.5],[9.5,-82.5],[9,-79.8],[8.5,-77.3],[7.5,-78],[7.8,-80.5],[7.5,-81.5],[9,-84.5],[11,-86],[13,-87.8],[14,-91],[15.5,-93.5],[16.5,-95],[17.8,-101],[19,-104.5],[21,-105.8],[23,-106.3],[24.5,-108],[26.5,-110],[28.5,-111],[30.5,-113],[31.8,-114.5],[31,-116.5],[28.5,-114],[26,-110.5],[24,-108],[23,-106.3],[22.9,-105.9],[23,-110],[25.5,-112],[27,-114.5],[29,-115.5],[31.5,-116.7],[32.6,-117.2],[34.3,-119.8],[35.3,-120.9],[36.6,-121.9],[38,-123.3],[40.5,-124.3],[43,-124.2],[46.2,-124],[48.4,-124.7],[49,-126.5],[51.5,-128],[53.5,-130.5],[55,-132],[56.5,-134.5],[58,-136.8],[59.5,-139.5],[60,-141.5],[59.8,-144],[58.5,-148],[60,-146.5],[60.8,-148.5],[59.5,-151.5],[58.5,-153],[57.5,-154.5],[56,-158],[55,-160],[54.5,-162.5],[56.5,-157.5],[58,-160],[58.5,-162],[60.5,-165.5],[62.5,-165],[64.5,-166.5],[66,-166.5],[68,-165]],
  /* South America — Brazil bulge at the equator, Argentina taper */
  [[11.5,-74],[11,-72.5],[10.5,-71.5],[11.5,-70],[10.5,-68],[10.5,-64],[9.5,-61.5],[8.5,-60],[7.5,-57],[6,-55],[5,-53.8],[4,-52],[2,-50.9],[0.8,-50],[0,-49.5],[-1.5,-46.5],[-2.5,-44],[-3,-42.5],[-3.5,-39],[-5,-35],[-7,-34.8],[-9,-35],[-11,-37.2],[-13,-38.5],[-15,-38.9],[-17.5,-39.1],[-20,-40.2],[-22,-41.8],[-23,-45],[-25.5,-48.3],[-28,-48.7],[-30,-50.2],[-32,-52],[-34.7,-53.5],[-36.5,-56.6],[-38,-57.5],[-38.8,-62.1],[-40.8,-62.3],[-42,-63.7],[-43.3,-65],[-45,-65.7],[-47,-65.8],[-49,-67.5],[-50.5,-68.5],[-52.3,-68.5],[-54,-66],[-53.5,-68.5],[-52.5,-73],[-50,-74],[-48,-74.5],[-45,-73.5],[-42,-73.3],[-40,-73.5],[-37,-73.3],[-35,-72.5],[-32.5,-71.5],[-30,-71.5],[-27,-70.9],[-23,-70.4],[-20,-70.2],[-18.3,-70.3],[-16,-73.5],[-15,-75],[-12,-77],[-9.5,-78.3],[-7,-79.5],[-5,-81],[-3.5,-80.5],[-1,-80.7],[0.5,-80.2],[1,-79],[3,-77.7],[5,-77.4],[7,-77.7],[8,-76.8],[9.3,-76],[10.5,-75.5],[11.5,-74]],
  /* Australia */
  [[-11,132],[-11,136.5],[-12.3,136.8],[-15.5,136.5],[-16,139],[-17.5,140.8],[-15.5,141.5],[-13.5,141.8],[-12,142],[-10.8,142.4],[-13,143.5],[-15,145.3],[-17.5,146.2],[-20,149],[-22.5,150.8],[-24.5,152.2],[-27,153.5],[-30,153.2],[-33,151.8],[-35,150.7],[-37,150],[-38,146.5],[-39,146.3],[-38.5,145],[-38.3,144.6],[-38.8,143.8],[-38,140.9],[-35.5,138.7],[-35,137.8],[-34.5,135.9],[-33.5,134],[-32,133],[-32,132],[-32.5,130],[-33,127],[-34,123],[-33.8,121.5],[-33,119],[-34.3,115.1],[-33.3,115.1],[-31.7,115.7],[-29,114.9],[-26,113.5],[-24,113.4],[-22.5,113.8],[-21.5,115],[-20.3,116.8],[-19.5,118.5],[-17.5,122.2],[-15.5,124.5],[-14.5,125.8],[-13.8,126.5],[-14,127.5],[-15,129.5],[-14,132],[-12.5,133],[-12,134.5],[-11.5,133.5],[-11,132]],
  /* Greenland */
  [[59.8,-43.5],[61,-42],[63,-40.8],[65,-37],[67,-34],[69,-30],[70,-23],[72,-22],[75,-20],[77,-18],[79,-19],[82,-25],[83,-32],[82,-42],[80,-52],[78,-58],[76,-68],[73,-57],[70,-54],[67,-53],[65,-52.8],[62,-49],[60,-45],[59.8,-43.5]],
  /* Madagascar */
  [[-12.5,49.3],[-14,48],[-16,44.5],[-18.5,44.3],[-21,43.3],[-23.5,43.7],[-25,45.2],[-24,47],[-22,47.9],[-19,48.5],[-16,49.8],[-13.5,49.9],[-12.5,49.3]],
  /* UK + Ireland */
  [[50.1,-5.6],[51.2,1.4],[53,0.5],[55,-1.7],[57.5,-2],[58.6,-4],[56,-6],[53.5,-5.5],[52,-4.5],[51.5,-5],[50.1,-5.6]],[[54,-6],[53,-6],[52,-6.5],[51.5,-9.5],[53,-9.8],[55,-8],[55.3,-6.5],[54,-6]],
  /* Japan */
  [[31.3,130.6],[33,130],[34,131],[34.5,134],[35,136.8],[35,140],[38,141.5],[41,141],[43,142],[45,141.8],[43.5,144],[42,143.5],[40.5,141.5],[37.5,141],[35.5,140.5],[35,138],[34.5,136.5],[33.5,135.5],[33,134.5],[32.5,132],[31.3,130.6]],
  /* Borneo */
  [[6.5,116.5],[5,118.8],[3,117.5],[1,117.5],[-1.5,116.5],[-3.5,114.5],[-3,112],[-1.5,110.5],[1,109],[2.5,110.5],[4,113.8],[5.5,115],[6.5,116.5]],
  /* Sumatra + Java */
  [[5.5,95.3],[3,98],[0.5,100.5],[-1,102.5],[-3,104.5],[-5.5,105.8],[-6,105.5],[-4,102.5],[-1.5,100.5],[1,98.5],[3.5,96.5],[5.5,95.3]],[[-6.2,105.9],[-6.8,108.5],[-7.2,112],[-7.8,114.4],[-8.7,114.6],[-8.6,112.5],[-8,111],[-7.7,109],[-7.5,107.5],[-6.9,106.2],[-6.2,105.9]],
  /* New Guinea + NZ */
  [[-1,131],[-2.5,132.5],[-4,135],[-4.5,138],[-5,141],[-6,144],[-7,146.5],[-9,149.5],[-10.3,150.3],[-9.5,147.5],[-8.5,143],[-7.5,139],[-7,136],[-5.5,134],[-3.5,132],[-2,130.5],[-1,131]],[[-35,173.2],[-37,175.8],[-39.5,177],[-41.5,174.8],[-40,175.3],[-38.5,174.8],[-37,174.5],[-35,173.2]],[[-41.5,172.7],[-43,172.7],[-46,168.5],[-46.5,169.8],[-44,171.5],[-42.5,173.5],[-41.5,172.7]],
];

const OrbitalGlobe3D = defineComponent({
  name: "OrbitalGlobe3D",
  description:
    "Interactive 60fps canvas 3D Earth — atmosphere limb, graticule, stylized continents, drag-to-rotate + auto-rotation, live SGP4 ground tracks and sector line-of-sight ring.",
  props: z.object({
    sectorName: z.string().describe("Sector display name"),
    sectorLat: z.number().describe("Sector latitude"),
    sectorLon: z.number().describe("Sector longitude"),
    sectorId: z.string().describe("Sector id label, e.g. LOS"),
    satsJson: z.string().describe("JSON: [{name,lat,lon,altKm,velKmS,track:[[lat,lon]]}]"),
  }),
  component: ({ props, bindSource }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const dragRef = useRef<{ x: number; y: number } | null>(null);
    const downRef = useRef<{ x: number; y: number } | null>(null);
    const rotRef = useRef({ y: 0.6, tilt: -0.38 });
    const [dragging, setDragging] = useState(false);
    const triggerAction = useTriggerAction();

    const sats = useMemo<GlobeSat[]>(() => {
      try {
        const j = JSON.parse(props.satsJson);
        return Array.isArray(j) ? j : [];
      } catch {
        return [];
      }
    }, [props.satsJson]);

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      let raf = 0;
      let last = performance.now();
      let pulse = 0;
      const css = getComputedStyle(canvas);
      const cAccent = css.getPropertyValue("--accent").trim() || "#93ADFF";
      const cOk = css.getPropertyValue("--ok").trim() || "#34D399";
      const cGold = css.getPropertyValue("--gold").trim() || "#FFD466";
      const cBorder = css.getPropertyValue("--border").trim() || "#2A3A66";
      const cMuted = css.getPropertyValue("--text-muted").trim() || "#8A94B8";

      const draw = (now: number) => {
        const dt = Math.min(50, now - last);
        last = now;
        pulse = (pulse + dt * 0.004) % (Math.PI * 2);
        if (!dragRef.current) rotRef.current.y -= dt * 0.00006;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        if (w === 0) {
          raf = requestAnimationFrame(draw);
          return;
        }
        if (canvas.width !== Math.round(w * dpr)) {
          canvas.width = Math.round(w * dpr);
          canvas.height = Math.round(h * dpr);
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        const cx = w / 2;
        const cy = h / 2;
        const R = Math.min(cx, cy) - 22;
        const { y: rotY, tilt } = rotRef.current;
        const cosT = Math.cos(tilt);
        const sinT = Math.sin(tilt);

        /* lat/lon → rotated screen point; z > 0 faces the viewer */
        const proj = (lat: number, lon: number) => {
          const la = D2R(lat);
          const lo = D2R(lon) + rotY;
          const x = Math.cos(la) * Math.sin(lo);
          const y = Math.sin(la);
          const z = Math.cos(la) * Math.cos(lo);
          const y2 = y * cosT - z * sinT;
          const z2 = y * sinT + z * cosT;
          return { x: cx + x * R, y: cy - y2 * R, z: z2 };
        };

        /* atmosphere limb glow */
        const glow = ctx.createRadialGradient(cx, cy, R * 0.96, cx, cy, R * 1.22);
        glow.addColorStop(0, "rgba(147,173,255,0.28)");
        glow.addColorStop(0.55, "rgba(53,87,183,0.10)");
        glow.addColorStop(1, "rgba(53,87,183,0)");
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(cx, cy, R * 1.22, 0, Math.PI * 2);
        ctx.fill();

        /* ocean sphere — midnight flight deck */
        const ocean = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R * 1.02);
        ocean.addColorStop(0, "#16264F");
        ocean.addColorStop(0.55, "#0D1836");
        ocean.addColorStop(1, "#070D1F");
        ctx.fillStyle = ocean;
        ctx.beginPath();
        ctx.arc(cx, cy, R, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(147,173,255,0.5)";
        ctx.lineWidth = 1;
        ctx.stroke();

        const poly = (pts: [number, number][], close: boolean, style: string, fill?: string) => {
          ctx.beginPath();
          let open = false;
          let prev = { x: 0, y: 0, z: -1 };
          for (const [la, lo] of pts) {
            const p = proj(la, lo);
            if (p.z > -0.02) {
              if (!open) {
                ctx.moveTo(p.x, p.y);
                open = true;
              } else ctx.lineTo(p.x, p.y);
            } else open = false;
            prev = p;
          }
          if (close && open && prev.z > -0.02) ctx.closePath();
          if (fill && open) {
            ctx.fillStyle = fill;
            ctx.fill();
          }
          ctx.strokeStyle = style;
          ctx.lineWidth = 0.8;
          ctx.stroke();
        };

        /* graticule — parallels every 30° */
        ctx.strokeStyle = cBorder;
        for (let la = -60; la <= 60; la += 30) {
          const ring: [number, number][] = [];
          for (let lo = 0; lo <= 360; lo += 6) ring.push([la, lo]);
          ctx.globalAlpha = 0.35;
          poly(ring, false, cBorder);
          ctx.globalAlpha = 1;
        }
        /* meridians every 30° */
        for (let lo = 0; lo < 360; lo += 30) {
          const mer: [number, number][] = [];
          for (let la = -88; la <= 88; la += 6) mer.push([la, lo]);
          ctx.globalAlpha = 0.35;
          poly(mer, false, cBorder);
          ctx.globalAlpha = 1;
        }

        /* continents — layered richer land fill */
        for (const cont of CONTINENTS) poly(cont, true, "rgba(147,173,255,0.55)", "rgba(53,87,183,0.30)");
        for (const cont of CONTINENTS) poly(cont, true, "rgba(147,173,255,0.16)", "rgba(96,132,220,0.12)");

        /* subtle terminator — day side upper-left lit, night side lower-right
           falls into blue-black shadow, clipped to the planet disc */
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, R, 0, Math.PI * 2);
        ctx.clip();
        const terminator = ctx.createLinearGradient(cx - R * 0.7, cy - R * 0.7, cx + R * 0.8, cy + R * 0.8);
        terminator.addColorStop(0, "rgba(0,0,0,0)");
        terminator.addColorStop(0.48, "rgba(2,5,14,0.06)");
        terminator.addColorStop(0.62, "rgba(2,5,14,0.42)");
        terminator.addColorStop(1, "rgba(1,3,10,0.72)");
        ctx.fillStyle = terminator;
        ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
        ctx.restore();

        /* sector horizon ring (~22° visibility cone for LEO) + pulse */
        const horizonRing: [number, number][] = [];
        for (let a = 0; a <= 360; a += 8) {
          const aa = D2R(a);
          const dLat = 21 * Math.cos(aa);
          const dLon = (21 * Math.sin(aa)) / Math.max(0.25, Math.cos(D2R(props.sectorLat)));
          horizonRing.push([props.sectorLat + dLat, props.sectorLon + dLon]);
        }
        ctx.setLineDash([3, 4]);
        poly(horizonRing, true, "rgba(52,211,153,0.5)");
        ctx.setLineDash([]);
        /* clickable hit positions — cities + spacecraft markers */
        const hits: { x: number; y: number; r: number; kind: "city" | "sat"; id: string }[] = [];

        /* all four sector city pins — active pad emerald + pulse */
        for (const city of CITY_PINS) {
          const isActive = city.id === props.sectorId;
          const p = proj(city.lat, city.lon);
          if (p.z <= 0) continue;
          if (isActive) {
            const pr = 4 + Math.sin(pulse) * 2;
            ctx.fillStyle = cOk;
            ctx.beginPath();
            ctx.arc(p.x, p.y, 3.4, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = "rgba(52,211,153,0.7)";
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(p.x, p.y, pr + 5, 0, Math.PI * 2);
            ctx.stroke();
            ctx.fillStyle = cOk;
            ctx.font = "600 10px 'JetBrains Mono', monospace";
            ctx.fillText(city.id, p.x + 10, p.y - 8);
          } else {
            ctx.fillStyle = cAccent;
            ctx.globalAlpha = 0.85;
            ctx.beginPath();
            ctx.arc(p.x, p.y, 2.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.font = "8px 'JetBrains Mono', monospace";
            ctx.fillStyle = cMuted;
            ctx.fillText(city.id, p.x + 7, p.y - 5);
          }
          hits.push({ x: p.x, y: p.y, r: 14, kind: "city", id: city.id });
        }

        /* live SGP4 ground tracks + satellite markers */
        for (const s of sats) {
          const isIss = /ISS/i.test(s.name);
          const col = isIss ? cGold : cAccent;
          if (Array.isArray(s.track) && s.track.length > 1) {
            ctx.strokeStyle = col;
            ctx.lineWidth = 1.6;
            ctx.globalAlpha = 0.9;
            ctx.beginPath();
            let open = false;
            for (const [la, lo] of s.track) {
              const p = proj(la, lo);
              if (p.z > 0) {
                if (!open) {
                  ctx.moveTo(p.x, p.y);
                  open = true;
                } else ctx.lineTo(p.x, p.y);
              } else open = false;
            }
            ctx.stroke();
            ctx.globalAlpha = 1;
          }
          const m = proj(s.lat, s.lon);
          if (m.z > 0) {
            const pr = 3.5 + Math.sin(pulse * 1.4) * 1.6;
            ctx.fillStyle = col;
            ctx.shadowColor = col;
            ctx.shadowBlur = 10;
            ctx.beginPath();
            ctx.arc(m.x, m.y, 3.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.shadowBlur = 0;
            ctx.strokeStyle = col;
            ctx.globalAlpha = 0.7;
            ctx.beginPath();
            ctx.arc(m.x, m.y, pr + 5, 0, Math.PI * 2);
            ctx.stroke();
            ctx.globalAlpha = 1;
            ctx.font = "9px 'JetBrains Mono', monospace";
            ctx.fillStyle = col;
            ctx.fillText(`${s.name.split(" ")[0]} ${Math.round(s.altKm)}km`, m.x + 9, m.y - 7);
            hits.push({ x: m.x, y: m.y, r: 16, kind: "sat", id: s.name });
          }
        }

        (canvas as unknown as { _hits: typeof hits })._hits = hits;

        /* caption — single short centered hint, never collides */
        ctx.fillStyle = cMuted;
        ctx.font = "9px 'JetBrains Mono', monospace";
        ctx.textAlign = "center";
        ctx.fillText(dragging ? "ROTATING" : "Drag globe · tap pin", cx, cy + R + 12);
        ctx.textAlign = "left";
        /* sat count — top-right HUD corner, well clear of the caption */
        ctx.textAlign = "right";
        ctx.fillStyle = cMuted;
        ctx.fillText(`${sats.length} SATS`, cx + R - 6, cy - R + 14);
        ctx.textAlign = "left";

        raf = requestAnimationFrame(draw);
      };
      raf = requestAnimationFrame(draw);
      return () => cancelAnimationFrame(raf);
    }, [sats, props.sectorLat, props.sectorLon, props.sectorId, dragging]);

    const onPointerDown = (ev: React.PointerEvent<HTMLCanvasElement>) => {
      ev.currentTarget.setPointerCapture(ev.pointerId);
      dragRef.current = { x: ev.clientX, y: ev.clientY };
      downRef.current = { x: ev.clientX, y: ev.clientY };
      setDragging(true);
    };
    const onPointerMove = (ev: React.PointerEvent<HTMLCanvasElement>) => {
      const d = dragRef.current;
      if (!d) return;
      rotRef.current.y += (ev.clientX - d.x) * 0.006;
      rotRef.current.tilt = clamp(rotRef.current.tilt + (ev.clientY - d.y) * 0.004, -1.1, 1.1);
      dragRef.current = { x: ev.clientX, y: ev.clientY };
    };
    const endDrag = (ev?: React.PointerEvent<HTMLCanvasElement>) => {
      /* quick click/tap (<6px travel) hit-tests spacecraft + city pins —
         a real drag only rotates the planet */
      const down = downRef.current;
      dragRef.current = null;
      downRef.current = null;
      setDragging(false);
      if (!down || !ev || !canvasRef.current) return;
      const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
      if (moved >= 6) return;
      const canvas = canvasRef.current;
      const rect = canvas.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      const hits = (canvas as unknown as { _hits?: { x: number; y: number; r: number; kind: "city" | "sat"; id: string }[] })._hits ?? [];
      let best: (typeof hits)[number] | null = null;
      let bestD = Infinity;
      for (const h of hits) {
        const d = Math.hypot(h.x - x, h.y - y);
        if (d < h.r && d < bestD) { bestD = d; best = h; }
      }
      if (!best) return;
      if (best.kind === "sat") {
        const short = /ISS|ZARYA/i.test(best.id) ? "ISS" : "CSS";
        void triggerAction(`Focus ${short} orbital pass`, undefined, cockpitAction("FocusSatellite", { name: short }));
      } else {
        void triggerAction(`Switch to ${best.id}`, undefined, cockpitAction("SwitchSector", { target: best.id }));
      }
    };

    return (
      <div className="sb-card sb-globe" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">{props.sectorId ?? "Orbit"}</div>
            <h3 className="sb-card-title">Orbital view</h3>
          </div>
          <span className="sb-badge sb-badge-ok">REAL SGP4</span>
        </div>
        <canvas
          ref={canvasRef}
          className="sb-globe-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerLeave={() => endDrag()}
          aria-label="Interactive 3D orbital globe"
          role="img"
        />
        <div className="sb-globe-legend mono">
          {sats.map((s, i) => (
            <span key={i}><i className="sb-dot" style={{ background: /ISS/i.test(s.name) ? "var(--gold)" : "var(--accent)" }} /> {s.name} · {Math.round(s.velKmS * 100) / 100} km/s</span>
          ))}
          <span><i className="sb-dot" style={{ background: "var(--ok)" }} /> {props.sectorId} horizon</span>
        </div>
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* PassTable / PassRow                                                 */
/* ------------------------------------------------------------------ */

const PassRow = defineComponent({
  name: "PassRow",
  description: "One upcoming satellite pass — satellite, local time, max elevation, arc, duration, visibility.",
  props: z.object({
    satellite: z.string().describe("Satellite name"),
    localTime: z.string().describe("Local culmination time"),
    maxElDeg: z.number().describe("Max elevation degrees"),
    arc: z.string().describe("Compass arc, e.g. 'SW → NE'"),
    durationMin: z.number().describe("Pass duration minutes"),
    visible: z.boolean().describe("Naked-eye visible (twilight + sunlit)"),
  }),
  component: ({ props, bindSource }) => (
    <div className={`sb-pass ${props.visible ? "visible" : ""}`} {...bindSource?.()}>
      <span className={`sb-dot ${props.visible ? "is-ok" : "is-dim"}`} />
      <span className="sb-pass-sat">{props.satellite}</span>
      <span className="sb-pass-time mono">{props.localTime}</span>
      <span className="sb-pass-el mono">{props.maxElDeg}°</span>
      <span className="sb-pass-arc mono">{props.arc}</span>
      <span className="sb-pass-dur mono">{props.durationMin} min</span>
      <span className={`sb-badge ${props.visible ? "sb-badge-ok" : ""}`}>{props.visible ? "NAKED-EYE" : "RADAR"}</span>
    </div>
  ),
});

const PassTable = defineComponent({
  name: "PassTable",
  description: "Table of upcoming SGP4-computed satellite passes.",
  props: z.object({
    children: z.array(PassRow.ref).describe("PassRow entries, soonest first"),
  }),
  component: ({ props, renderNode, bindSource }) => (
    <div className="sb-card sb-passtable" {...bindSource?.()}>
      <div className="sb-card-head">
        <div>
          <div className="sb-card-eyebrow">SGP4 pass prediction · 48h</div>
          <h3 className="sb-card-title">Upcoming passes</h3>
        </div>
        <span className="sb-badge sb-badge-gold">{props.children.length} PASSES</span>
      </div>
      <div className="sb-passlist">
        {props.children.length ? props.children.map((c, i) => <div key={i}>{renderNode(c)}</div>) : <p className="sb-note">No passes above 8° in the next 48 hours for this sector.</p>}
      </div>
    </div>
  ),
});

/* ------------------------------------------------------------------ */
/* TrafficTable / TrafficRow — live ADS-B list + $minAlt filter        */
/* ------------------------------------------------------------------ */

const TrafficRow = defineComponent({
  name: "TrafficRow",
  description: "One live ADS-B aircraft — callsign, type, altitude ft, speed kt, heading, distance nm, bearing.",
  props: z.object({
    callsign: z.string().describe("Flight callsign"),
    type: z.string().describe("ICAO type, e.g. B738"),
    altFt: z.number().describe("Baro altitude feet"),
    speedKt: z.number().describe("Ground speed knots"),
    trackDeg: z.number().describe("Track heading degrees"),
    distNm: z.number().describe("Distance from sector nm"),
    bearingDeg: z.number().describe("Bearing from sector degrees"),
  }),
  component: ({ props, bindSource }) => (
    <div className="sb-traffic" data-alt={props.altFt} {...bindSource?.()}>
      <span className="sb-traffic-cs mono">{props.callsign}</span>
      <span className="sb-traffic-type mono">{props.type}</span>
      <span className="sb-traffic-fl mono">FL{String(Math.round(props.altFt / 100)).padStart(3, "0")}</span>
      <span className="mono">{props.speedKt} kt</span>
      <span className="mono">hdg {props.trackDeg}°</span>
      <span className="mono">{props.distNm} nm</span>
      <span className="mono sb-traffic-brg">{props.bearingDeg}°</span>
    </div>
  ),
});

const TrafficTable = defineComponent({
  name: "TrafficTable",
  description:
    "Live ADS-B aircraft table with a reactive $minAlt altitude floor slider — dragging filters contacts at 60fps with zero LLM calls.",
  props: z.object({
    children: z.array(TrafficRow.ref).describe("TrafficRow entries, nearest first"),
    minAlt: reactive(z.number().describe("Bind $minAlt — altitude floor filter in feet")),
  }),
  component: ({ props, renderNode, bindSource }) => {
    const streaming = useIsStreaming();
    const minAlt = useStateField("minAlt", props.minAlt);
    const floor = Number(minAlt.value ?? 0);
    const rows = props.children.filter(
      (c) => ((c.props as { altFt?: number })?.altFt ?? 0) >= floor,
    );
    return (
      <div className="sb-card sb-traffictable" {...bindSource?.()}>
        <div className="sb-card-head">
          <div>
            <div className="sb-card-eyebrow">Live ADS-B · within 120 nm</div>
            <h3 className="sb-card-title">{rows.length} of {props.children.length} contacts above floor</h3>
          </div>
          <span className="sb-badge sb-badge-accent">ALT ≥ {Math.round(floor / 100) * 100} ft</span>
        </div>
        <label className="sb-slider sb-minalt">
          <span className="sb-slider-head">
            Altitude floor <b className="mono">{Math.round(floor).toLocaleString()} ft</b>
          </span>
          <input
            type="range"
            min={0}
            max={45000}
            step={500}
            value={clamp(floor, 0, 45000)}
            onChange={(e) => minAlt.setValue(Number(e.target.value))}
            disabled={streaming}
          />
        </label>
        <div className="sb-trafficlist">
          {rows.length ? rows.map((c, i) => <div key={i}>{renderNode(c)}</div>) : <p className="sb-note">No contacts above this altitude floor.</p>}
        </div>
      </div>
    );
  },
});

/* ------------------------------------------------------------------ */
/* CockpitActionBar / CockpitButton                                    */
/* ------------------------------------------------------------------ */

const CockpitButton = defineComponent({
  name: "CockpitButton",
  description: "Action button. The action prop takes one @step or Action([...]).",
  props: z.object({
    label: z.string().describe("Button label"),
    action: action().describe("@SwitchSector / @ExportTlePack / @ExportFlightPlan / @OpenUrl / @ToAssistant / @Set / @Reset step"),
    tone: toneEnum.optional().describe("Button tone"),
  }),
  component: ({ props, bindSource }) => {
    const streaming = useIsStreaming();
    const triggerAction = useTriggerAction();
    return (
      <button
        className={`sb-btn sb-btn-${props.tone ?? "accent"}`}
        disabled={streaming}
        onClick={() => void triggerAction(props.label, undefined, props.action as unknown as ActionPlan)}
        {...bindSource?.()}
      >
        {props.label}
      </button>
    );
  },
});

const CockpitActionBar = defineComponent({
  name: "CockpitActionBar",
  description: "Row of CockpitButton actions.",
  props: z.object({
    children: z.array(CockpitButton.ref).describe("CockpitButton entries"),
  }),
  component: ({ props, renderNode, bindSource }) => (
    <div className="sb-actionbar" {...bindSource?.()}>
      {props.children.map((c, i) => (
        <div key={i}>{renderNode(c)}</div>
      ))}
    </div>
  ),
});

/* ------------------------------------------------------------------ */
/* Deck root                                                           */
/* ------------------------------------------------------------------ */

const sectionRef = z.union([
  MasterCautionBanner.ref,
  TelemetryStrip.ref,
  TacticalRadarCanvas.ref,
  ArtificialHorizonPFD.ref,
  LaunchSequenceArena.ref,
  OrbitalGlobe3D.ref,
  AircraftLockCard.ref,
  DroneDispatchWorkbench.ref,
  PolarSkyDome.ref,
  PassTable.ref,
  TrafficTable.ref,
  CockpitActionBar.ref,
  TextBlock.ref,
]);

const CockpitDeck = defineComponent({
  name: "CockpitDeck",
  description:
    "Root cockpit container for every SkyBurn screen. Always the program's root component.",
  props: z.object({
    title: z.string().describe("Deck title"),
    subtitle: z.string().describe("Deck subtitle"),
    mode: z.enum(["hud", "dispatch", "skypass", "radar", "aircraft"]).describe("Screen mode"),
    sector: z.string().describe("Active sector id, e.g. LHR"),
    children: z.array(sectionRef).describe("Ordered section components"),
  }),
  component: ({ props, renderNode, bindSource }) => (
    <div className="sb-deck" data-mode={props.mode} {...bindSource?.()}>
      <header className="sb-deck-head">
        <div>
          <h2 className="sb-deck-title">{props.title}</h2>
          <p className="sb-deck-sub">{props.subtitle}</p>
        </div>
        <span className="sb-deck-mode mono">{props.sector} · {props.mode}</span>
      </header>
      <div className="sb-deck-grid">
        {props.children.map((c, i) => {
          const node = c as { typeName?: string; type?: string; name?: string };
          const kind = node.typeName ?? node.type ?? node.name;
          return (
            <div key={props.sector + ":" + (kind ?? i) + ":" + i} className="sb-deck-cell" data-kind={kind}>
              {renderNode(c)}
            </div>
          );
        })}
      </div>
    </div>
  ),
});

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

export const skyLibrary = createLibrary({
  root: "CockpitDeck",
  id: "skyburn",
  components: [
    CockpitDeck,
    MasterCautionBanner,
    TelemetryStrip,
    TelemetryTile,
    TacticalRadarCanvas,
    ArtificialHorizonPFD,
    LaunchSequenceArena,
    OrbitalGlobe3D,
    AircraftLockCard,
    DroneDispatchWorkbench,
    PolarSkyDome,
    PassTable,
    PassRow,
    TrafficTable,
    TrafficRow,
    CockpitActionBar,
    CockpitButton,
    TextBlock,
  ],
  actions: [SwitchSector, ExportTlePack, ExportFlightPlan, LockAircraft, FocusSatellite],
  componentGroups: [
    { name: "Deck", components: ["CockpitDeck", "MasterCautionBanner", "TelemetryStrip", "TelemetryTile", "TextBlock", "LaunchSequenceArena"] },
    { name: "Scope", components: ["TacticalRadarCanvas", "ArtificialHorizonPFD", "OrbitalGlobe3D", "PolarSkyDome"] },
    { name: "Dispatch", components: ["DroneDispatchWorkbench"] },
    { name: "Traffic", components: ["PassTable", "PassRow", "TrafficTable", "TrafficRow", "AircraftLockCard"] },
    { name: "Actions", components: ["CockpitActionBar", "CockpitButton"] },
  ],
});

export { safeHttpsUrl };
