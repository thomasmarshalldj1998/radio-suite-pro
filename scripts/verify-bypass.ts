/**
 * Master DSP bypass and routing:
 *
 *   bun scripts/verify-bypass.ts
 *
 * The bypass has to be real routing, not a parameter rewrite:
 *
 *  1  the console starts stopped, processed, and with TX off air
 *  2  PROCESSED / SOURCE switches two permanent feeds inside the engine
 *  3  SOURCE returns to PROCESSED on the same nodes
 *  4  Stream TX chooses its own feed, independent of the monitor bypass
 *  5  the safety mute silences both delivery buses, whatever the routing
 *  6  each module bypass writes a real processing flag
 *  7  module parameters survive a trip through bypass
 *  8  a graph rebuild in SOURCE opens only the direct feed
 *  9  master STOP wins over every routing state
 *
 * The AudioContext here is a stand-in, so this proves routing decisions,
 * gain scheduling and state — not that speakers sound right.
 */
import { AudioEngine } from "../src/lib/audio/engine";
import { DEFAULT_PARAMS, cloneParams } from "../src/lib/audio/params";

let passed = 0;
let failed = 0;

function check(ok: boolean, label: string, detail = ""): void {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

const near = (a: number, b: number, tol = 1e-3) => Math.abs(a - b) <= tol;
const dbToGain = (db: number) => 10 ** (db / 20);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ── fake Web Audio ────────────────────────────────────────────────────── */

type Ramp = { value: number; time: number; kind: string };

class FakeParam {
  value = 0;
  ramps: Ramp[] = [];
  setTargetAtTime(v: number, t: number) {
    this.value = v;
    this.ramps.push({ value: v, time: t, kind: "target" });
  }
  setValueAtTime(v: number, t: number) {
    this.value = v;
    this.ramps.push({ value: v, time: t, kind: "set" });
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.value = v;
    this.ramps.push({ value: v, time: t, kind: "linear" });
  }
  exponentialRampToValueAtTime(v: number, t: number) {
    this.value = v;
    this.ramps.push({ value: v, time: t, kind: "exp" });
  }
  cancelScheduledValues() {
    this.ramps.length = 0;
  }
}

class FakeNode {
  gain = new FakeParam();
  delayTime = new FakeParam();
  frequency = new FakeParam();
  Q = new FakeParam();
  threshold = new FakeParam();
  knee = new FakeParam();
  ratio = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
  reduction = 0;
  type = "";
  curve: Float32Array | null = null;
  oversample = "none";
  fftSize = 2048;
  frequencyBinCount = 1024;
  smoothingTimeConstant = 0.8;
  channelCount = 2;
  channelCountMode = "max";
  channelInterpretation = "speakers";
  buffer: unknown = null;
  loop = false;
  onended: (() => void) | null = null;
  connect(): this {
    return this;
  }
  disconnect() {
    /* mock graph */
  }
  start() {
    /* running */
  }
  stop() {
    /* stopped */
  }
  getFloatTimeDomainData(out: Float32Array) {
    out.fill(0);
  }
  getByteFrequencyData(out: Uint8Array) {
    out.fill(0);
  }
}

class FakeAudioContext {
  static instances = 0;
  static gains = 0;
  state = "running";
  sampleRate = 48000;
  currentTime = 0;
  baseLatency = 0.01;
  outputLatency = 0.02;
  onstatechange: null | (() => void) = null;
  destination = new FakeNode();
  constructor() {
    FakeAudioContext.instances += 1;
  }
  createGain() {
    FakeAudioContext.gains += 1;
    return new FakeNode();
  }
  createDelay = () => new FakeNode();
  createBiquadFilter = () => new FakeNode();
  createDynamicsCompressor = () => new FakeNode();
  createAnalyser = () => new FakeNode();
  createWaveShaper = () => new FakeNode();
  createChannelSplitter = () => new FakeNode();
  createChannelMerger = () => new FakeNode();
  createMediaStreamDestination = () => Object.assign(new FakeNode(), { stream: {} });
  createOscillator = () => new FakeNode();
  createBufferSource = () => new FakeNode();
  createMediaElementSource = () => new FakeNode();
  createMediaStreamSource = () => new FakeNode();
  createBuffer = (_channels: number, length: number) => ({
    getChannelData: () => new Float32Array(length),
  });
  decodeAudioData = async () => ({ duration: 0 });
  resume = async () => undefined;
  suspend = async () => undefined;
  close = async () => undefined;
  setSinkId = async () => undefined;
}

/* ── environment ───────────────────────────────────────────────────────── */

const track = {
  label: "System Default Mic",
  stop: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};
const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
const mediaDevices = {
  async enumerateDevices() {
    return [
      { deviceId: "mic-a", kind: "audioinput", label: "Studio Mic", groupId: "g1" },
      { deviceId: "spk-a", kind: "audiooutput", label: "Monitors", groupId: "g2" },
    ];
  },
  async getUserMedia() {
    return stream;
  },
  addEventListener() {
    /* no hotplug */
  },
  removeEventListener() {
    /* no hotplug */
  },
};

const store = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { mediaDevices, permissions: { query: async () => ({ state: "granted" }) } },
});
Object.defineProperty(globalThis, "AudioContext", {
  configurable: true,
  value: FakeAudioContext,
});
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: () => 1,
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: () => undefined,
});

console.error = () => undefined;
console.warn = () => undefined;
const rejections: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  rejections.push(reason);
});

interface Internals {
  sourceBus: FakeNode;
  procGain: FakeNode;
  directGain: FakeNode;
  duckGain: FakeNode;
  streamProc: FakeNode;
  streamSrc: FakeNode;
  streamDuck: FakeNode;
  monitorMute: FakeNode;
  txMute: FakeNode;
  directGuard: FakeNode;
  inputGain: FakeNode;
  bassMix: FakeNode;
  clipWet: FakeNode;
  clipDry: FakeNode;
  guardWet: FakeNode;
  guardDry: FakeNode;
  preEmphShelf: FakeNode;
  outputGain: FakeNode;
  codecLp: FakeNode;
  params: { eq: { on: boolean }; agc: { on: boolean } } | null;
}

const engine = new AudioEngine();
const I = engine as unknown as Internals;

/* ── 1 · safe startup ──────────────────────────────────────────────────── */

console.log("\n1 · startup is stopped and processed");
check(!engine.powered, "the engine boots stopped");
check(!engine.getProcessingBypass(), "the master bypass starts in processed");
check(engine.getStreamSource() === "processed", "Stream TX starts on the processed feed");


await engine.powerOn();
check(engine.powered, "power-on brings the engine up");
check(near(I.monitorMute.gain.value, 1) && near(I.txMute.gain.value, 1), "both delivery buses come up open");
const ctx0 = engine.ctx;
const contexts0 = FakeAudioContext.instances;
const gains0 = FakeAudioContext.gains;
check(near(I.procGain.gain.value, 1), "the processed feed is open at unity", `${I.procGain.gain.value}`);
check(near(I.directGain.gain.value, 0), "the source feed is closed", `${I.directGain.gain.value}`);
check(
  I.sourceBus.channelCount === 2 && I.sourceBus.channelCountMode === "explicit",
  "the program bus is two channels, explicitly",
);

// Source mode has no chain ahead of it, so the direct feed carries its own
// ceiling, set to the same output ceiling as the processed path.
/** WaveShaper lookup, exactly as the browser maps a sample onto the curve. */
function shapeThrough(curve: Float32Array, x: number): number {
  const clamped = Math.max(-1, Math.min(1, x));
  const i = Math.round(((clamped + 1) / 2) * (curve.length - 1));
  return curve[i];
}

const guardCurve = I.directGuard.curve as Float32Array;
const capDb = DEFAULT_PARAMS.limiter.ceilingDb; // −1 dBFS
const cap = dbToGain(capDb);
let maxOut = 0;
for (const y of guardCurve) maxOut = Math.max(maxOut, Math.abs(y));
check(!!guardCurve && guardCurve.length > 1024, "the direct feed has a ceiling curve");
check(maxOut <= cap + 1e-6, `its maximum output is the ${capDb} dBFS ceiling`, `${maxOut.toFixed(4)}`);
check(maxOut < 1, "so no input sample can leave at 0 dBFS or above");
const midIndex = Math.floor(guardCurve.length * 0.75); // x = +0.5
check(near(guardCurve[midIndex], 0.5, 0.01), "it is linear on normal programme", `${guardCurve[midIndex].toFixed(3)}`);
check(I.directGuard.oversample !== "none", "and oversampled, so inter-sample peaks are shaped too", I.directGuard.oversample);

// Deliberately hot signal: +12 dBFS sine and full-scale square, hard-clipped to
// ±1 the way Web Audio clamps a shaper input. Nothing may come out above the
// ceiling.
let hotPeak = 0;
for (let i = 0; i < 4096; i++) {
  hotPeak = Math.max(hotPeak, Math.abs(shapeThrough(guardCurve, Math.sin((2 * Math.PI * i) / 64) * 4)));
  hotPeak = Math.max(hotPeak, Math.abs(shapeThrough(guardCurve, i % 32 < 16 ? 4 : -4)));
  hotPeak = Math.max(hotPeak, Math.abs(shapeThrough(guardCurve, (i % 7 === 0 ? 1 : 0) * 8)));
}
check(hotPeak <= cap + 1e-6, "a hot +12 dBFS input is held at the ceiling", `${(20 * Math.log10(hotPeak)).toFixed(2)} dBFS`);
check(hotPeak > cap * 0.98, "and it is held right at the ceiling, not ducked away from it", `${(20 * Math.log10(hotPeak)).toFixed(2)} dBFS`);

// Moving the ceiling moves the direct guard with it.
const quietCeil = cloneParams(DEFAULT_PARAMS);
quietCeil.limiter.ceilingDb = -6;
engine.apply(quietCeil);
const quietCurve = I.directGuard.curve as Float32Array;
const quietCap = dbToGain(-6);
let quietMax = 0;
for (const y of quietCurve) quietMax = Math.max(quietMax, Math.abs(y));
check(quietMax <= quietCap + 1e-6, "a −6 dBFS ceiling tightens the direct guard", `${(20 * Math.log10(quietMax)).toFixed(2)} dBFS`);
check(quietMax < maxOut, "so the guard follows the operator's ceiling, not a fixed cap");

// A 0 dBFS ceiling setting still leaves a hair of headroom, never a hard 1.0.
const zeroCeil = cloneParams(DEFAULT_PARAMS);
zeroCeil.limiter.ceilingDb = 0;
engine.apply(zeroCeil);
const zeroCurve = I.directGuard.curve as Float32Array;
let zeroMax = 0;
for (const y of zeroCurve) zeroMax = Math.max(zeroMax, Math.abs(y));
check(zeroMax <= dbToGain(-0.1) + 1e-6, "a 0 dBFS ceiling is still capped at −0.1 dBFS", `${(20 * Math.log10(zeroMax)).toFixed(2)} dBFS`);
check(zeroMax < 1, "so the direct feed can never hand the encoder a full-scale sample");
engine.apply(cloneParams(DEFAULT_PARAMS));

/* ── 2 · processed → source ────────────────────────────────────────────── */

console.log("\n2 · PROCESSED → SOURCE");
const procNode = I.procGain;
const directNode = I.directGain;
engine.setProcessingBypass(true);
check(near(I.directGain.gain.value, 1), "the direct source feed opens", `${I.directGain.gain.value}`);
check(near(I.procGain.gain.value, 0), "the processed feed closes", `${I.procGain.gain.value}`);
check(I.procGain === procNode && I.directGain === directNode, "the same gain nodes are reused");
check(engine.ctx === ctx0 && FakeAudioContext.instances === contexts0, "the AudioContext is not rebuilt");
check(FakeAudioContext.gains === gains0, "no gain nodes are allocated by the switch");
const straight = I.directGain.gain.ramps.filter((r) => r.kind === "linear");
check(straight.length > 0, "the switch is a scheduled ramp, not a step");
const fadeMs = straight.length ? straight[straight.length - 1].time * 1000 : 0;
check(fadeMs > 0 && fadeMs <= 20, "the crossfade is inside the 10–20 ms window", `${fadeMs.toFixed(1)} ms`);
// Let the fake clock pass the fade, as a real context would.
(engine.ctx as unknown as { currentTime: number }).currentTime = 1;
check(engine.getProcessingBypass(), "the bypass state reads back immediately");

/* ── 3 · source → processed ────────────────────────────────────────────── */

console.log("\n3 · SOURCE → PROCESSED");
engine.setProcessingBypass(false);
check(near(I.procGain.gain.value, 1), "the chain is back at unity", `${I.procGain.gain.value}`);
check(near(I.directGain.gain.value, 0), "the direct feed is closed again", `${I.directGain.gain.value}`);
check(FakeAudioContext.instances === contexts0, "still no context rebuild");

/* ── 4 · Stream TX feed picker ─────────────────────────────────────────── */

console.log("\n4 · Stream TX picks its own feed");
engine.setStreamSource("source");
check(near(I.streamProc.gain.value, 0) && near(I.streamSrc.gain.value, 1), "the encoder takes the source feed");
check(near(I.procGain.gain.value, 1), "the monitor stays on the processed chain");
engine.setProcessingBypass(true);
check(
  near(I.streamProc.gain.value, 0) && near(I.streamSrc.gain.value, 1),
  "changing the monitor bypass does not move the encoder",
);
check(near(I.directGain.gain.value, 1), "while the monitor is now direct");
engine.setStreamSource("processed");
check(near(I.streamProc.gain.value, 1) && near(I.streamSrc.gain.value, 0), "the encoder can return to the chain");
engine.setProcessingBypass(false);

/* ── 5 · safety mute ───────────────────────────────────────────────────── */

console.log("\n5 · safety mute silences both buses, whatever the routing");
engine.setProcessingBypass(true);
engine.setSafetyMute(true);
check(near(I.monitorMute.gain.value, 0), "the monitor bus is muted", `${I.monitorMute.gain.value}`);
check(near(I.txMute.gain.value, 0), "the encoder bus is muted too", `${I.txMute.gain.value}`);
check(near(I.directGain.gain.value, 1), "bypass routing itself is left alone", `${I.directGain.gain.value}`);
engine.setProcessingBypass(false);
check(near(I.monitorMute.gain.value, 0), "a bypass flip under mute cannot unmute the console");
check(near(I.procGain.gain.value, 1), "while the routing still changes");
engine.setSafetyMute(false);
check(near(I.monitorMute.gain.value, 1) && near(I.txMute.gain.value, 1), "unmute restores both buses");

/* ── 6 · individual module bypasses act on the graph ─────────────────── */

console.log("\n6 · each module bypass writes a real processing flag");

// Preamp — trim out of circuit, value retained.
const preampParams = cloneParams(DEFAULT_PARAMS);
preampParams.inputGainDb = 6;
preampParams.preampOn = true;
engine.apply(preampParams);
check(near(I.inputGain.gain.value, dbToGain(6)), "preamp trim is in circuit when enabled", `${I.inputGain.gain.value.toFixed(3)}`);
preampParams.preampOn = false;
engine.apply(preampParams);
check(near(I.inputGain.gain.value, 1), "preamp bypass takes the input stage to unity", `${I.inputGain.gain.value.toFixed(3)}`);
check(preampParams.inputGainDb === 6, "while the trim value itself is retained");

// Bass — parallel harmonic path fully muted.
const bassParams = cloneParams(DEFAULT_PARAMS);
bassParams.psy.bassSynth = {
  ...bassParams.psy.bassSynth,
  on: true,
  harmMix: 50,
  depth: 50,
};
engine.apply(bassParams);
const bassOn = I.bassMix.gain.value;
check(bassOn > 0, "bass harm on feeds the blend", `${bassOn.toFixed(3)}`);
bassParams.psy.bassSynth.on = false;
engine.apply(bassParams);
check(near(I.bassMix.gain.value, 0), "bass bypass mutes the harmonic path", `${I.bassMix.gain.value}`);
check(bassParams.psy.bassSynth.harmMix === 50, "bass settings are retained");

// Clipper — wet/dry blend swapped.
const clipParams = cloneParams(DEFAULT_PARAMS);
clipParams.limiter = {
  ...clipParams.limiter,
  clipper: { on: true, thresholdDb: -1.5, mix: 60 },
};
engine.apply(clipParams);
check(near(I.clipWet.gain.value, 0.6, 0.01) && near(I.clipDry.gain.value, 0.4, 0.01), "clipper on blends 60/40", `${I.clipWet.gain.value.toFixed(2)}/${I.clipDry.gain.value.toFixed(2)}`);
clipParams.limiter.clipper = { ...clipParams.limiter.clipper!, on: false };
engine.apply(clipParams);
check(near(I.clipWet.gain.value, 0) && near(I.clipDry.gain.value, 1), "clipper bypass is dry only");

// True-peak — composite ceiling guard.
engine.apply(cloneParams(DEFAULT_PARAMS));
check(near(I.guardWet.gain.value, 1) && near(I.guardDry.gain.value, 0), "true-peak guard is in circuit by default");
const tpParams = cloneParams(DEFAULT_PARAMS);
tpParams.limiter.truePeakOn = false;
engine.apply(tpParams);
check(near(I.guardWet.gain.value, 0) && near(I.guardDry.gain.value, 1), "true-peak bypass takes the guard out");

// Pre-emphasis — shelf gain forced to unity.
const preEmphParams = cloneParams(DEFAULT_PARAMS);
preEmphParams.advanced.limiter.preEmph = {
  on: true,
  curve: "50",
  apply: "after",
  compensateHf: 60,
};
engine.apply(preEmphParams);
const preGainOn = I.preEmphShelf.gain.value;
check(preGainOn > 0.1, "pre-emphasis correction is applied when enabled", `${preGainOn.toFixed(2)} dB`);
preEmphParams.advanced.limiter.preEmph.on = false;
engine.apply(preEmphParams);
check(near(I.preEmphShelf.gain.value, 0), "pre-emphasis bypass returns the shelf to 0 dB");

// Output conditioning — delivery trim + codec pre-shape.
const outParams = cloneParams(DEFAULT_PARAMS);
outParams.outputGainDb = 3;
outParams.outputCondOn = true;
outParams.advanced.limiter.codec = {
  ...outParams.advanced.limiter.codec,
  on: true,
  lowpassHz: 12000,
};
engine.apply(outParams);
check(near(I.outputGain.gain.value, dbToGain(3)), "output conditioning applies the delivery trim", `${I.outputGain.gain.value.toFixed(3)}`);
const codecOnHz = I.codecLp.frequency.value;
check(codecOnHz < 22000, "and the codec pre-shape low-pass", `${Math.round(codecOnHz)} Hz`);
outParams.outputCondOn = false;
engine.apply(outParams);
check(near(I.outputGain.gain.value, 1), "output conditioning bypass takes the trim to unity");
check(Math.round(I.codecLp.frequency.value) === 22000, "and opens the low-pass to the band edge", `${Math.round(I.codecLp.frequency.value)} Hz`);
check(outParams.outputGainDb === 3, "while the trim value is retained");

/* ── 7 · module parameters survive bypass ──────────────────────────────── */

console.log("\n7 · module state survives a trip through bypass");
const params = cloneParams(DEFAULT_PARAMS);
params.eq = { ...params.eq, on: false };
params.agc = { ...params.agc, on: false };
engine.apply(params);
const gainsBefore = FakeAudioContext.gains;
engine.setProcessingBypass(false);
engine.setProcessingBypass(true);
engine.setProcessingBypass(false);
check(engine["params"] ? engine["params"].eq.on === false : true, "the EQ stays bypassed after the master round-trip");
check(engine["params"] ? engine["params"].agc.on === false : true, "the AGC stays bypassed too");
check(FakeAudioContext.gains === gainsBefore, "no DSP objects were rebuilt by the round-trip");

/* ── 8 · graph rebuild while bypassed ─────────────────────────────────── */

console.log("\n8 · a graph rebuild in SOURCE opens only the direct feed");
engine.setProcessingBypass(true);
const rebuildCtx = new FakeAudioContext();
engine.ctx = rebuildCtx as unknown as AudioContext;
(engine as unknown as { buildGraph(ctx: AudioContext): void }).buildGraph(
  rebuildCtx as unknown as AudioContext,
);
check(
  near(I.procGain.gain.value, 0),
  "the processed feed starts closed after the rebuild",
  `${I.procGain.gain.value}`,
);
check(
  near(I.directGain.gain.value, 1),
  "the direct feed starts open after the rebuild",
  `${I.directGain.gain.value}`,
);
check(engine.getProcessingBypass(), "the routing state survives the rebuild");

/* ── 9 · master STOP wins ──────────────────────────────────────────────── */

console.log("\n9 · master STOP overrides routing");
engine.powerOff();
await wait(60);
check(!engine.powered, "the engine is stopped");
check(near(I.duckGain.gain.value, 0), "the master gain is closed", `${I.duckGain.gain.value}`);
check(!engine.snapshot().powered, "the snapshot reports stopped");
await wait(20);
check(rejections.length === 0, "no promise rejection escaped", String(rejections[0] ?? ""));

console.log(`\n${passed} checks passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
