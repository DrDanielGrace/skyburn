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
