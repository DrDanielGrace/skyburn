/* SkyBurn synthesized cockpit audio — 100% Web Audio API, zero external
   assets. Muted until the user opts in (autoplay-policy safe); every
   tone is a short oscillator envelope, cheap enough to fire at will. */

let ctx: AudioContext | null = null;
let enabled = false;

function ac(): AudioContext | null {
  if (!enabled || typeof window === "undefined") return null;
  try {
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx ??= new AC();
    if (ctx.state === "suspended") void ctx.resume();
    return ctx;
  } catch {
    return null;
  }
}

export function setAudioEnabled(on: boolean): void {
  enabled = on;
  if (on) ac();
}

export const isAudioEnabled = (): boolean => enabled;

/** One enveloped oscillator note. `at` is seconds in the future. */
function note(
  freq: number,
  at: number,
  dur: number,
  peak: number,
  type: OscillatorType = "sine",
  glideTo?: number,
): void {
  const c = ac();
  if (!c) return;
  const t0 = c.currentTime + at;
  const osc = c.createOscillator();
  const g = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (glideTo) osc.frequency.exponentialRampToValueAtTime(glideTo, t0 + dur);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(peak, t0 + 0.006);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(c.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

/** Subtle phosphor sweep sonar ping — once per radar revolution. */
export function playRadarPing(): void {
  note(1180, 0, 0.35, 0.028, "sine", 880);
}

/** Sharp dual-tone transponder lock chime on blip click. */
export function playTargetLock(): void {
  note(1420, 0, 0.045, 0.07, "square");
  note(1890, 0.06, 0.045, 0.07, "square");
}

/** 18ms tactile avionics switch/slider click. */
export function playSwitchClick(): void {
  note(2400, 0, 0.018, 0.08, "square");
}

/** Uplifting C5–E5–G5 triad on a server-signed Flight Release. */
export function playClearanceChime(): void {
  note(523.25, 0, 0.14, 0.1, "triangle");
  note(659.25, 0.12, 0.14, 0.1, "triangle");
  note(783.99, 0.24, 0.3, 0.12, "triangle");
}

/** GPWS-style dual-pulse master caution on 403 DISPATCH_NO_GO. */
export function playMasterCautionAlarm(): void {
  note(680, 0, 0.16, 0.1, "sawtooth");
  note(680, 0.2, 0.16, 0.1, "sawtooth");
  note(520, 0.42, 0.3, 0.11, "sawtooth");
}

/* ------------------------------------------------------------------ */
/* Cockpit voice callouts — TCAS / GPWS style spoken annunciations      */
/* via window.speechSynthesis. Zero assets, gracefully no-ops when      */
/* unsupported or muted; stale utterances are cancelled so the voice    */
/* never queues up lag behind fast events.                              */
/* ------------------------------------------------------------------ */

export type CalloutUrgency = "advisory" | "caution" | "warning";

export function speakCallout(phrase: string, urgency: CalloutUrgency = "advisory"): void {
  if (!enabled) return;
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    const synth = window.speechSynthesis;
    synth.cancel(); /* never queue stale callouts — latest wins */
    const u = new SpeechSynthesisUtterance(phrase);
    u.rate = urgency === "warning" ? 1.16 : 1.08;
    u.pitch = urgency === "warning" ? 0.82 : 0.95;
    u.volume = urgency === "advisory" ? 0.9 : 1;
    synth.speak(u);
  } catch {
    /* speech unsupported — tones still carry the cockpit */
  }
}

/** Thin orbital ping pair — satellite acquire. */
export function playOrbitalPing(): void {
  note(1567.98, 0, 0.11, 0.06, "sine"); /* G6 */
  note(2093, 0.14, 0.22, 0.05, "sine"); /* C7 */
}

/** TCAS traffic advisory — radar-warning warble + voice. */
export function playTrafficAdvisory(): void {
  note(880, 0, 0.09, 0.09, "square");
  note(660, 0.11, 0.09, 0.09, "square");
  note(880, 0.22, 0.09, 0.09, "square");
  speakCallout("Traffic, traffic", "caution");
}

/** GPWS abort — dual whoop escalation + voice. */
export function playAirspaceAbort(): void {
  note(540, 0, 0.18, 0.11, "sawtooth", 760);
  note(540, 0.26, 0.18, 0.11, "sawtooth", 760);
  speakCallout("Preflight stopped. Nearby traffic.", "warning");
}

/** Clearance granted — ascending triad + voice. */
export function playClearanceGranted(): void {
  playClearanceChime();
  speakCallout("Simulation passed", "advisory");
}

/** ISS acquired — orbital ping + voice. */
export function playIssAcquired(spacecraft = "ISS"): void {
  playOrbitalPing();
  speakCallout(`${spacecraft} acquired`, "advisory");
}
