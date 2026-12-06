/**
 * Monitor-route checks for the console engine:
 *
 *   bun scripts/verify-monitor-path.ts
 *
 * Every other suite proves a *calculation*; this one proves a *route*. The
 * console's meters tap the programme bus, so a fault anywhere between that
 * tap and `ctx.destination` reads exactly the same on screen: meters moving,
 * no sound. Here the real `buildGraph` runs against a recording Web Audio
 * mock, and the gain product from the programme bus to the destination is
 * computed along every branch of the built graph.
 *
 *  1  the graph builds from the engine's own source
 *  2  the programme bus reaches ctx.destination (default parameters)
 *  3  the monitor branch is the named -6 dB stage, not a bypass
 *  4  muting the monitor silences the speakers and not the stream feed
 *  5  the monitor level control really reaches the destination
 *  6  mono fold and channel invert keep audio on the monitor
 *  7  the encoder send is independent of the monitor
 *  8  the header readout reports the bus as the node holds it
 *  9  the latency budget counts every part the monitor feed spends
 * 10  a preset cannot take over the patch point or the on-air delay
 */
import { DECLIP_DELAY } from "../src/lib/audio/declip";
import {
  DEFAULT_PARAMS,
  coerceParams,
  presetSafeParams,
  withSessionState,
  type ProcessorParams,
} from "../src/lib/audio/params";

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

/* ── recording Web Audio ───────────────────────────────────────────────── */

class Param {
  value = 0;
  setTargetAtTime(v: number) {
    this.value = v;
  }
  setValueAtTime(v: number) {
    this.value = v;
  }
  linearRampToValueAtTime(v: number) {
    this.value = v;
  }
  cancelScheduledValues() {
    /* no automation */
  }
  setValueCurveAtTime() {
    /* no automation */
  }
}

interface Edge {
  to: Node;
  out: number;
  input: number;
}

class Node {
  kind = "node";
  connections: Edge[] = [];
  constructor(public ctx: MockContext) {
    ctx.nodes.push(this);
  }
  connect(to: Node, out = 0, input = 0): this {
    this.connections.push({ to, out, input });
    return this;
  }
  disconnect() {
    this.connections = [];
  }
}

class Gain extends Node {
  kind = "gain";
  gain = new Param();
}

class Filter extends Node {
  kind = "filter";
  type = "lowpass";
  frequency = new Param();
  Q = new Param();
  gain = new Param();
  detune = new Param();
}

class Compressor extends Node {
  kind = "compressor";
  threshold = new Param();
  knee = new Param();
  ratio = new Param();
  attack = new Param();
  release = new Param();
  reduction = 0;
}

class Analyser extends Node {
  kind = "analyser";
  fftSize = 2048;
  smoothingTimeConstant = 0;
  get frequencyBinCount() {
    return this.fftSize / 2;
  }
  getFloatTimeDomainData(out: Float32Array) {
    out.fill(0.1);
  }
  getFloatFrequencyData(out: Float32Array) {
    out.fill(-90);
  }
  getByteFrequencyData(out: Uint8Array) {
    out.fill(0);
  }
}

class Shaper extends Node {
  kind = "shaper";
  oversample = "none";
  curve: Float32Array | null = null;
}

class Splitter extends Node {
  kind = "splitter";
  constructor(
    ctx: MockContext,
    public outputs: number,
  ) {
    super(ctx);
  }
}

class Merger extends Node {
  kind = "merger";
  constructor(
    ctx: MockContext,
    public inputs: number,
  ) {
    super(ctx);
  }
}

class BufferSource extends Node {
  kind = "bufferSource";
  buffer: unknown = null;
  loop = false;
  start() {}
  stop() {}
}

class Oscillator extends Node {
  kind = "oscillator";
  type = "sine";
  frequency = new Param();
  start() {}
  stop() {}
}

class StreamDest extends Node {
  kind = "streamDest";
  stream = {};
}

class MockContext {
  sampleRate = 48000;
  currentTime = 0;
  state = "running";
  baseLatency = 0.005;
  outputLatency = 0.01;
  nodes: Node[] = [];
  destination = new Node(this);
  audioWorklet = undefined as unknown;
  onstatechange: (() => void) | null = null;

  createGain() {
    return new Gain(this);
  }
  createBiquadFilter() {
    return new Filter(this);
  }
  createDynamicsCompressor() {
    return new Compressor(this);
  }
  createAnalyser() {
    return new Analyser(this);
  }
  createWaveShaper() {
    return new Shaper(this);
  }
  createChannelSplitter(n = 2) {
    return new Splitter(this, n);
  }
  createChannelMerger(n = 2) {
    return new Merger(this, n);
  }
  createBufferSource() {
    return new BufferSource(this);
  }
  createOscillator() {
    return new Oscillator(this);
  }
  createMediaStreamDestination() {
    return new StreamDest(this);
  }
  createMediaStreamSource() {
    return new Node(this);
  }
  createDelay() {
    const n = new Node(this) as Node & { delayTime: Param };
    n.delayTime = new Param();
    return n;
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (ch: number) => data[ch],
    };
  }
  resume() {
    return Promise.resolve();
  }
  suspend() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

/* ── environment the engine touches ────────────────────────────────────── */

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
  value: {
    mediaDevices: {
      enumerateDevices: async () => [],
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      getUserMedia: async () => {
        throw new Error("no hardware in this suite");
      },
    },
    permissions: { query: async () => ({ state: "granted" }) },
  },
});
(globalThis as unknown as Record<string, unknown>).requestAnimationFrame = () => 0;
(globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = () => undefined;

const { AudioEngine } = await import("../src/lib/audio/engine");

/* ── 1 · the graph ─────────────────────────────────────────────────────── */

console.log("\n1 · graph");
const ctx = new MockContext();
const engine = new AudioEngine();
const internal = engine as unknown as Record<string, any>;
internal.ctx = ctx;
try {
  internal.buildGraph(ctx as unknown as AudioContext);
  engine.apply(DEFAULT_PARAMS);
  check(true, "the real buildGraph accepts the mock context", `${ctx.nodes.length} nodes`);
} catch (err) {
  check(false, "the real buildGraph accepts the mock context", (err as Error).message);
  console.log(`\n${passed} checks passed, ${failed + 1} failed.`);
  process.exit(1);
}

/**
 * Best gain product from one node to another through the *recorded* edges.
 *
 * Recursion is memoised per target, so parallel branches cost one visit each
 * rather than one per path — the built graph has millions of source→output
 * routes and only their maximum matters here.
 */
function bestGain(start: Node, target: Node): number {
  const memo = new Map<Node, number>();
  const onStack = new Set<Node>();
  const best = (node: Node): number => {
    if (node === target) return 1;
    if (onStack.has(node)) return 0; // cycle: no contribution
    const cached = memo.get(node);
    if (cached !== undefined) return cached;
    onStack.add(node);
    let top = 0;
    for (const edge of node.connections) {
      const step = edge.to instanceof Gain ? (edge.to.gain.value as number) : 1;
      const rest = best(edge.to);
      if (step > 0 && rest > 0) top = Math.max(top, step * rest);
    }
    onStack.delete(node);
    memo.set(node, top);
    return top;
  };
  return best(start);
}

const source = internal.sourceBus as Node;
const duck = internal.duckGain as Node;
const monitor = internal.monitorGain as Gain;
const destination = ctx.destination;
const streamDest = internal.streamDest as StreamDest;

const close = (a: number, b: number, tol = 1e-3) => Math.abs(a - b) < tol;
const monitorDb = () => 20 * Math.log10(Math.max(1e-9, bestGain(duck, destination)));
// The encoder send is picked off the processed bus ahead of the master
// crossfade (engine: tiltHi → streamProc), so the TX feed is independent of
// the monitor mute, the bypass crossfade and the power fade by construction.
const txTap = internal.tiltHi as Node;

/* ── 2 · the route ─────────────────────────────────────────────────────── */

console.log("\n2 · programme reaches the output");
const programGain = bestGain(source, destination);
check(programGain > 0.5, "the programme bus has a live route to the destination", programGain.toFixed(3));
check(Number.isFinite(programGain), "and the route is finite, not a runaway loop");
check(
  close(bestGain(duck, destination), Math.pow(10, DEFAULT_PARAMS.monitorDb / 20)),
  "the monitor tap is the programmed level, not a bypass",
  `${monitorDb().toFixed(2)} dB`,
);
check(
  (internal.monL as Gain).gain.value === 1 && (internal.monR as Gain).gain.value === 1,
  "both monitor legs are open",
  `${(internal.monL as Gain).gain.value} / ${(internal.monR as Gain).gain.value}`,
);

/* ── 3 · mute ──────────────────────────────────────────────────────────── */

console.log("\n3 · monitor mute");
engine.setMonitorMuted(true);
check(monitor.gain.value === 0, "muting zeroes the monitor stage", monitor.gain.value.toFixed(3));
check(bestGain(duck, destination) === 0, "so nothing of the programme reaches the speakers");
check(
  close(bestGain(txTap, streamDest), 1),
  "the stream feed is untouched by the monitor mute",
  bestGain(txTap, streamDest).toFixed(3),
);
engine.setMonitorMuted(false);
check(monitor.gain.value > 0.4, "un-muting reopens the monitor", monitor.gain.value.toFixed(3));

/* ── 4 · level control ─────────────────────────────────────────────────── */

console.log("\n4 · monitor level");
engine.setMonitorDb(-20);
check(close(bestGain(duck, destination), Math.pow(10, -20 / 20)), "a -20 dB monitor is -20 dB at the destination", `${monitorDb().toFixed(2)} dB`);
engine.setMonitorDb(-6);
check(close(bestGain(duck, destination), Math.pow(10, -6 / 20)), "and comes back to -6 dB", `${monitorDb().toFixed(2)} dB`);

/* ── 5 · monitor checks ────────────────────────────────────────────────── */

console.log("\n5 · mono fold and polarity");
engine.apply({ ...DEFAULT_PARAMS, monitor: { mono: true, invertL: false, invertR: false } });
check(bestGain(duck, destination) > 0.2, "a mono fold-down still reaches the speakers", `${monitorDb().toFixed(2)} dB`);
engine.apply({ ...DEFAULT_PARAMS, monitor: { mono: false, invertL: true, invertR: false } });
check(bestGain(duck, destination) > 0.2, "an inverted leg still reaches the speakers", `${monitorDb().toFixed(2)} dB`);
engine.apply(DEFAULT_PARAMS);
check(close(bestGain(duck, destination), Math.pow(10, -6 / 20)), "and the default matrix restores", `${monitorDb().toFixed(2)} dB`);

/* ── 6 · the encoder send ──────────────────────────────────────────────── */

console.log("\n6 · encoder send");
check(close(bestGain(txTap, streamDest), 1), "the stream destination is fed at unity from the processed bus");
check(
  bestGain(duck, streamDest) === 0,
  "and the master crossfade never gates the TX feed",
  bestGain(duck, streamDest).toFixed(3),
);
check(
  bestGain(source, streamDest) > 0.5,
  "the whole chain feeds it, not just the tail",
  bestGain(source, streamDest).toFixed(3),
);

/* ── 7 · the header readout ────────────────────────────────────────────── */

console.log("\n7 · header readout");
engine.setMonitorDb(-12);
const route = engine.monitorState;
check(close(route.gainDb, -12, 0.05), "the readout follows the bus, not the parameter", `${route.gainDb.toFixed(1)} dB`);
check(!route.muted, "an open monitor is reported open");
check(route.sink === "" && route.sinkLabel === "System default", "with no sink picked it names the OS default", route.sinkLabel);
engine.outputDeviceId = "spk-unlisted";
check(
  engine.monitorState.sink === "spk-unlisted" &&
    engine.monitorState.sinkLabel === "Chosen output",
  "a pick the enumeration cannot label is still reported as one",
  engine.monitorState.sinkLabel,
);
engine.outputDeviceId = "";
engine.setMonitorMuted(true);
const mutedRoute = engine.monitorState;
check(mutedRoute.muted, "a muted bus is reported muted");
check(mutedRoute.gainDb === -Infinity, "and reports no level rather than the parameter's", String(mutedRoute.gainDb));
engine.setMonitorMuted(false);
check(close(engine.monitorState.gainDb, -6, 0.05), "un-muting reports the restored level", `${engine.monitorState.gainDb.toFixed(1)} dB`);

/* ── 8 · the stream patch point ────────────────────────────────────────── */

console.log("\n8 · stream patch point");
engine.setMonitorDb(-6);
const monTapProgram = internal.monTapProgram as Gain;
const monTapStream = internal.monTapStream as Gain;
const streamBus = internal.streamGain as Node;
check(
  monTapProgram.gain.value === 1 && monTapStream.gain.value === 0,
  "the monitor starts on the programme bus",
  `${monTapProgram.gain.value} / ${monTapStream.gain.value}`,
);
check(close(bestGain(streamBus, destination), 0), "and the encoder feed is not auditioned");
engine.setMonitorSource("stream");
check(
  monTapStream.gain.value === 1 && monTapProgram.gain.value === 0,
  "choosing the stream feed opens its tap and closes the programme tap",
  `${monTapProgram.gain.value} / ${monTapStream.gain.value}`,
);
check(
  close(bestGain(streamBus, destination), Math.pow(10, -6 / 20)),
  "the headphones now carry the encoder feed at the monitor level",
  `${(20 * Math.log10(Math.max(1e-9, bestGain(streamBus, destination)))).toFixed(2)} dB`,
);
check(bestGain(duck, destination) === 0, "and the programme bus no longer reaches them");
check(
  close(bestGain(streamBus, streamDest), 1),
  "the delivery bus keeps its own unity feed — the monitor cannot touch the stream",
  bestGain(streamBus, streamDest).toFixed(3),
);
engine.setMonitorSource("program");
check(
  close(bestGain(streamBus, destination), 0) &&
    close(bestGain(duck, destination), Math.pow(10, -6 / 20)),
  "switching back restores the programme monitor",
  `${monitorDb().toFixed(2)} dB`,
);

/* ── 9 · the latency budget ───────────────────────────────────────────── */

console.log("\n9 · monitor latency budget");
const budget = () => engine.monitorLatencyBudget;
const idle = budget();
check(
  close(idle.bufferMs, 5, 0.01) && close(idle.outputMs, 10, 0.01),
  "the browser's measured render buffer and output queue are used as-is",
  `${idle.bufferMs} + ${idle.outputMs} ms`,
);
check(
  close(idle.totalMs, idle.chainMs + idle.bufferMs + idle.outputMs, 0.0001),
  "the total is the sum of its parts, not a separate guess",
  `${idle.totalMs} ms`,
);
check(
  idle.declipSamples === 0 && idle.limiterSamples === 0,
  "this graph has no audio worklets, so the chain itself holds no samples",
);
check(
  idle.quantum === 240,
  "the quantum is the granted render buffer, not the requested one",
  `${idle.quantum} fr`,
);
check(
  idle.unreported.length > 0,
  "and the budget names what the platform cannot report",
  idle.unreported.join(", "),
);

// A declipper in circuit spends its fixed delay whether engaged or not.
internal.declipNode = { port: { postMessage() {} } };
const withDeclip = budget();
check(
  withDeclip.declipSamples === DECLIP_DELAY,
  "the declipper's fixed delay line is counted from the node",
  `${withDeclip.declipSamples} samples`,
);
check(
  close(withDeclip.declipMs, (DECLIP_DELAY / ctx.sampleRate) * 1000, 0.001),
  "converted at the running sample rate",
  `${withDeclip.declipMs.toFixed(2)} ms`,
);

internal.workletLimiter = { port: { postMessage() {} } };
internal.limiterLookaheadSamples = 192;
const withLookahead = budget();
check(
  withLookahead.limiterSamples === 192 && close(withLookahead.limiterMs, 4, 0.001),
  "the limiter's lookahead is counted from the audible branch",
  `${withLookahead.limiterSamples} samples · ${withLookahead.limiterMs.toFixed(2)} ms`,
);

internal.delayEnabled = true;
internal.delaySeconds = 7;
const withDelay = budget();
check(
  withDelay.airDelayMs === 7000 &&
    close(
      withDelay.chainMs,
      withDelay.declipMs + withDelay.limiterMs + 7000,
      0.001,
    ),
  "an engaged on-air delay is chain latency too",
  `chain ${withDelay.chainMs.toFixed(1)} ms`,
);

internal.delayEnabled = false;
internal.workletLimiter = null;
internal.limiterLookaheadSamples = 0;
internal.declipNode = null;
check(budget().chainMs === 0, "with nothing in circuit the chain is zero, so the rest is device latency");

// The patch point itself must be a gain, never a delay line.
const seen = new Set<Node>();
const delays: string[] = [];
const walk = (node: Node): void => {
  if (seen.has(node) || node === destination) return;
  seen.add(node);
  for (const edge of node.connections) {
    if ((edge.to as unknown as { delayTime?: unknown }).delayTime) {
      delays.push(edge.to.kind);
    }
    walk(edge.to);
  }
};
walk(monTapProgram);
check(
  delays.length === 0,
  "the monitor patch point adds no delay line between the bus and the speaker",
  delays.join(", ") || "no delay nodes",
);

/* ── 10 · preset isolation ────────────────────────────────────────────── */

console.log("\n10 · preset isolation");
const live: ProcessorParams = {
  ...DEFAULT_PARAMS,
  monitor: { ...DEFAULT_PARAMS.monitor, source: "stream" },
  delay: { on: true, seconds: 7 },
};
const factory: ProcessorParams = {
  ...DEFAULT_PARAMS,
  monitor: { ...DEFAULT_PARAMS.monitor, source: "program" },
  delay: { on: false, seconds: 2 },
};
const applied = withSessionState(factory, live);
check(applied.monitor.source === "stream", "loading a preset cannot change what the monitor auditions");
check(applied.delay.on && applied.delay.seconds === 7, "nor take the on-air delay off air");
check(
  presetSafeParams(live).monitor.source === "program",
  "a saved preset never stores the session's patch point",
);
check(
  withSessionState(coerceParams(presetSafeParams(live)), live).monitor.source ===
    "stream",
  "and loading that stored preset back leaves the headphones alone",
);

/* ── 11 · speaker calibration ─────────────────────────────────────────── */

console.log("\n11 · speaker calibration");
const gainOf = (node: unknown): number =>
  ((node as { gain: { value: number } }).gain.value);
const calLow = internal.monCalLow;
const calMid = internal.monCalMid;
const calHigh = internal.monCalHigh;
const loudLow = internal.monLoudLow;
const loudHigh = internal.monLoudHigh;
const protWet = internal.monProtectWet;
const protDry = internal.monProtectDry;
const monOut = internal.monOut as Node;

engine.apply({
  ...DEFAULT_PARAMS,
  monitorDb: -40,
  monitor: {
    ...DEFAULT_PARAMS.monitor,
    calibration: {
      on: true,
      lowDb: 6,
      midDb: -3,
      highDb: 4,
      loudness: true,
      protect: true,
    },
  },
});
check(
  close(gainOf(calLow), 6) && close(gainOf(calMid), -3) && close(gainOf(calHigh), 4),
  "the room bands land on the monitor path",
  `${gainOf(calLow)} / ${gainOf(calMid)} / ${gainOf(calHigh)} dB`,
);
check(
  close(gainOf(loudLow), 4) && close(gainOf(loudHigh), 2),
  "volume loudness lifts the ends as the fader comes down",
  `+${gainOf(loudLow)} / +${gainOf(loudHigh)} dB at −40 dB`,
);
check(
  close(gainOf(protWet), 1) && close(gainOf(protDry), 0),
  "the protection ceiling is in circuit when asked",
);
check(
  close(bestGain(streamBus, streamDest), 1),
  "and none of it reaches the encoder feed",
  bestGain(streamBus, streamDest).toFixed(4),
);
check(
  bestGain(monOut, destination) > 0.5,
  "the calibrated bus is what reaches the speaker",
  bestGain(monOut, destination).toFixed(3),
);

// Off is a bypass: bands flat and the dry leg only, whatever the knobs say.
engine.apply({
  ...DEFAULT_PARAMS,
  monitorDb: -6,
  monitor: {
    ...DEFAULT_PARAMS.monitor,
    calibration: {
      on: false,
      lowDb: 6,
      midDb: -3,
      highDb: 4,
      loudness: true,
      protect: false,
    },
  },
});
check(
  gainOf(calLow) === 0 && gainOf(calMid) === 0 && gainOf(calHigh) === 0 && gainOf(loudLow) === 0,
  "flat leaves the bands at unity even with values retained",
);
check(
  close(gainOf(protDry), 1) && close(gainOf(protWet), 0),
  "and protection off is a true bypass, not a flat-looking curve",
);

// Calibration belongs to the room, not to the preset being aired.
const roomCal = {
  on: true,
  lowDb: 5,
  midDb: 0,
  highDb: -2,
  loudness: true,
  protect: true,
};
const withRoom: ProcessorParams = {
  ...DEFAULT_PARAMS,
  monitor: { ...DEFAULT_PARAMS.monitor, calibration: roomCal },
};
const presetFlat: ProcessorParams = {
  ...DEFAULT_PARAMS,
  monitor: {
    ...DEFAULT_PARAMS.monitor,
    calibration: { on: false, lowDb: 0, midDb: 0, highDb: 0, loudness: false, protect: false },
  },
};
check(
  withSessionState(presetFlat, withRoom).monitor.calibration?.on === true,
  "loading a preset cannot recalibrate the room",
);
check(
  presetSafeParams(withRoom).monitor.calibration?.on === false,
  "and a saved preset carries no room correction",
);

/* ── 12 · azimuth alignment ───────────────────────────────────────────── */

console.log("\n12 · azimuth alignment");
const alignL = internal.alignDelayL as { delayTime: { value: number } };
const alignR = internal.alignDelayR as { delayTime: { value: number } };
engine.apply({ ...DEFAULT_PARAMS, align: { on: true, delayMs: 2.5 } });
check(
  close(alignR.delayTime.value, 0.0025, 1e-6) && alignL.delayTime.value === 0,
  "a positive azimuth delays the right channel",
  `${(alignR.delayTime.value * 1000).toFixed(2)} ms`,
);
engine.apply({ ...DEFAULT_PARAMS, align: { on: true, delayMs: -1.25 } });
check(
  close(alignL.delayTime.value, 0.00125, 1e-6) && alignR.delayTime.value === 0,
  "and a negative one delays the left",
  `${(alignL.delayTime.value * 1000).toFixed(2)} ms`,
);
engine.apply({ ...DEFAULT_PARAMS, align: { on: true, delayMs: 9 } });
check(
  close(alignR.delayTime.value, 0.005, 1e-6),
  "capped at 5 ms — beyond that it is a routing fault, not an alignment",
  `${(alignR.delayTime.value * 1000).toFixed(2)} ms`,
);
engine.apply({ ...DEFAULT_PARAMS, align: { on: false, delayMs: 3 } });
check(
  alignL.delayTime.value === 0 && alignR.delayTime.value === 0,
  "off is exactly zero delay, not a small one",
);

const inputBus = internal.srcGain as Node;
const chainIn = internal.delayIn as Node;
check(
  !(inputBus as unknown as { connections: { to: Node }[] }).connections.some(
    (e) => e.to === chainIn,
  ),
  "the inputs reach the chain through the alignment, never around it",
);
check(
  bestGain(inputBus, chainIn) > 0.99,
  "and that route is unity",
  bestGain(inputBus, chainIn).toFixed(3),
);
const aligned: ProcessorParams = { ...DEFAULT_PARAMS, align: { on: true, delayMs: 2 } };
check(
  withSessionState(DEFAULT_PARAMS, aligned).align.delayMs === 2,
  "loading a preset cannot move the alignment",
);
check(
  presetSafeParams(aligned).align.on === false,
  "and a saved preset never carries an installation's mic spacing",
);

console.log(`\n${passed} checks passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
