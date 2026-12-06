/**
 * Dehummer and crosstalk wiring, at the node level:
 *
 *   bun scripts/verify-hum-xtalk.ts
 *
 * Both modules shipped parameter-complete but with no DSP behind them. They
 * now drive stages that already exist in the chain — the mains-locked notch
 * bank and the M/S trim gains — rather than adding nodes, so engaging either
 * one is a parameter write: no graph rebuild, no change in latency.
 *
 * The AudioContext here is a stand-in that records what each node was set to,
 * so this proves the modules move the real nodes in the real chain and that
 * their limits are honoured. It does not prove how they sound — that needs an
 * audio render.
 *
 *  1  dehummer bypass leaves the mains chain passing
 *  2  dehummer notches the mains and its harmonics
 *  3  depth sets the notch width
 *  4  the mains select retunes every harmonic
 *  5  both modules ride existing nodes, never new ones
 *  6  crosstalk bypass is unity
 *  7  crosstalk turns bleed into a mid lift and a side cut
 *  8  crosstalk composes with the M/S trim
 */
import { DEFAULT_PARAMS, type ProcessorParams } from "../src/lib/audio/params";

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

const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) <= tol;
const gain = (db: number) => 10 ** (db / 20);

/* ── a Web Audio stand-in that remembers every setting ────────────────── */

class Param {
  value: number;
  constructor(v = 0) {
    this.value = v;
  }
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
class StubNode {
  connections: StubNode[] = [];
  connect(to: StubNode): this {
    this.connections.push(to);
    return this;
  }
  disconnect() {
    this.connections = [];
  }
}
const gainNode = () => Object.assign(new StubNode(), { gain: new Param(1) });
const filterNode = () =>
  Object.assign(new StubNode(), {
    type: "lowpass",
    frequency: new Param(1000),
    Q: new Param(1),
    gain: new Param(0),
    detune: new Param(0),
  });

class StubContext {
  state: AudioContextState = "running";
  sampleRate = 48000;
  currentTime = 0;
  baseLatency = 0.005;
  outputLatency = 0.01;
  audioWorklet = undefined as unknown;
  onstatechange: (() => void) | null = null;
  destination = new StubNode();
  /** How many nodes of each kind the graph has built. */
  built: Record<string, number> = {};
  private count(kind: string) {
    this.built[kind] = (this.built[kind] ?? 0) + 1;
  }
  createGain = () => {
    this.count("gain");
    return gainNode();
  };
  createBiquadFilter = () => {
    this.count("biquad");
    return filterNode();
  };
  createDynamicsCompressor = () => {
    this.count("compressor");
    return Object.assign(new StubNode(), {
      threshold: new Param(),
      knee: new Param(),
      ratio: new Param(),
      attack: new Param(),
      release: new Param(),
      reduction: 0,
    });
  };
  createAnalyser = () => {
    this.count("analyser");
    return Object.assign(new StubNode(), {
      fftSize: 2048,
      smoothingTimeConstant: 0.8,
      get frequencyBinCount() {
        return 1024;
      },
      getFloatTimeDomainData(out: Float32Array) {
        out.fill(0);
      },
      getByteFrequencyData(out: Uint8Array) {
        out.fill(0);
      },
      getFloatFrequencyData(out: Float32Array) {
        out.fill(-100);
      },
    });
  };
  createWaveShaper = () => {
    this.count("waveshaper");
    return Object.assign(new StubNode(), { oversample: "none", curve: null as Float32Array | null });
  };
  createChannelSplitter = () => {
    this.count("splitter");
    return new StubNode();
  };
  createChannelMerger = () => {
    this.count("merger");
    return new StubNode();
  };
  createDelay = () => {
    this.count("delay");
    return Object.assign(new StubNode(), { delayTime: new Param(0) });
  };
  createBufferSource = () => {
    this.count("buffersource");
    return Object.assign(new StubNode(), { buffer: null, loop: false, start() {}, stop() {} });
  };
  createOscillator = () => {
    this.count("oscillator");
    return Object.assign(new StubNode(), {
      type: "sine",
      frequency: new Param(440),
      start() {},
      stop() {},
    });
  };
  createMediaElementSource = () => new StubNode();
  createMediaStreamSource = () => new StubNode();
  createMediaStreamDestination = () => Object.assign(new StubNode(), { stream: {} });
  createBuffer = (channels: number, length: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate: this.sampleRate,
      duration: length / this.sampleRate,
      getChannelData: (ch: number) => data[ch],
    };
  };
  async resume() {
    this.state = "running";
  }
  async suspend() {
    this.state = "suspended";
  }
  async close() {
    this.state = "closed";
  }
}

/* The engine reads these on power-up; nothing here needs real hardware. */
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

type Filter = { type: string; frequency: Param; Q: Param; connections: StubNode[] };
type Trim = { gain: Param; connections: StubNode[] };

/** The nodes the two modules drive, reached through the engine. */
type Internals = {
  createContext: () => AudioContext;
  ctx: StubContext | null;
  mainsNotch: Filter;
  mainsHarmonics: Filter[];
  midTrim: Trim;
  sideTrim: Trim;
};

const ctx = new StubContext();
const engine = new AudioEngine();
const internal = engine as unknown as Internals;
internal.createContext = () => ctx as unknown as AudioContext;
await engine.powerOn();

const notches = () => [internal.mainsNotch, ...internal.mainsHarmonics];
const engaged = () => notches().filter((n) => n.type === "notch");
const identity = () => notches().concat(internal.midTrim as never, internal.sideTrim as never);

/** A fresh copy of the neutral console with the two modules patched in. */
function withModules(
  hum: Partial<ProcessorParams["psy"]["dehummer"]> = {},
  xt: Partial<ProcessorParams["psy"]["xtalk"]> = {},
  ms: Partial<ProcessorParams["psy"]["msTrim"]> = {},
): ProcessorParams {
  const p = structuredClone(DEFAULT_PARAMS) as ProcessorParams;
  p.psy.dehummer = { ...p.psy.dehummer, ...hum };
  p.psy.xtalk = { ...p.psy.xtalk, ...xt };
  p.psy.msTrim = { ...p.psy.msTrim, ...ms };
  // the restoration interference panel drives the same notches; keep it out of
  // the way so each assertion is about the dehummer alone
  p.advanced.restoration.interference.on = false;
  return p;
}

const apply = (p: ProcessorParams) => engine.apply(p);

/* ── 1 · bypass ───────────────────────────────────────────────────────── */

console.log("\n1 · dehummer bypass");

{
  apply(withModules());
  const nodes = notches();
  check(nodes.length === 8, "the mains bank holds the fundamental plus 2f–8f", `${nodes.length} notches`);
  check(
    nodes.every((n) => n.type === "allpass"),
    "bypassed, every notch is an allpass — in circuit at unity",
    nodes.map((n) => n.type).join(","),
  );
  check(near(internal.mainsNotch.Q.value, 20), "and the parked width is the neutral Q", internal.mainsNotch.Q.value.toFixed(1));
  check(internal.mainsNotch.connections.length > 0, "the stage stays wired into the chain while bypassed");
}

/* ── 2 · engaged ──────────────────────────────────────────────────────── */

console.log("\n2 · dehummer engaged");

{
  apply(withModules({ on: true, freqHz: 50, harmonics: 4, depth: 50 }));
  const on = engaged();
  check(on.length === 4, "50 Hz with 4 harmonics engages 50/100/150/200 Hz", on.length + " notches");
  check(internal.mainsNotch.type === "notch", "the fundamentals stage is a notch, not an allpass");
  check(near(internal.mainsNotch.frequency.value, 50), "tuned to 50 Hz", internal.mainsNotch.frequency.value.toFixed(1));
  check(
    internal.mainsHarmonics.map((n) => n.frequency.value).join(",") === "100,150,200,250,300,350,400",
    "every harmonic notch carries its multiple of the fundamental",
    internal.mainsHarmonics.map((n) => `${n.frequency.value}`).join(","),
  );
  check(
    internal.mainsHarmonics.map((n) => n.type).join(",") === "notch,notch,notch,allpass,allpass,allpass,allpass",
    "harmonics past the selected count stay allpass",
    internal.mainsHarmonics.map((n) => n.type).join(","),
  );
  check(
    near(internal.mainsNotch.Q.value, 0.5 * 28 + 12, 1e-6),
    "depth 50 asks for Q 26",
    internal.mainsNotch.Q.value.toFixed(1),
  );
  check(
    internal.mainsHarmonics.slice(0, 3).every((n) => near(n.Q.value, internal.mainsNotch.Q.value)),
    "the harmonic notches share the fundamentals width",
  );
}

/* ── 3 · depth ────────────────────────────────────────────────────────── */

console.log("\n3 · depth");

{
  const qAt = (depth: number) => {
    apply(withModules({ on: true, depth }));
    return internal.mainsNotch.Q.value;
  };
  check(near(qAt(0), 12), "depth 0 is the widest notch (Q 12)", qAt(0).toFixed(1));
  check(near(qAt(100), 40), "depth 100 is the narrowest (Q 40)", qAt(100).toFixed(1));
  check(near(qAt(150), 40), "depth above 100 is clamped", qAt(150).toFixed(1));
  check(near(qAt(-20), 12), "depth below 0 is clamped", qAt(-20).toFixed(1));
  check(qAt(25) < qAt(75), "deeper means narrower, monotonically", `${qAt(25).toFixed(1)} → ${qAt(75).toFixed(1)}`);
}

/* ── 4 · mains select ─────────────────────────────────────────────────── */

console.log("\n4 · mains select and harmonic count");

{
  apply(withModules({ on: true, freqHz: 60, harmonics: 8 }));
  check(near(internal.mainsNotch.frequency.value, 60), "60 Hz mains retunes the fundamental", internal.mainsNotch.frequency.value.toFixed(1));
  check(
    internal.mainsHarmonics.every((n, i) => near(n.frequency.value, 60 * (i + 2))),
    "and every harmonic moves with it",
    internal.mainsHarmonics.map((n) => n.frequency.value).join(","),
  );
  check(engaged().length === 8, "eight harmonics engage the whole bank", engaged().length + " notches");

  apply(withModules({ on: true, harmonics: 1 }));
  check(engaged().length === 1, "one harmonic leaves only the fundamental notching", engaged().length + " notches");
  apply(withModules({ on: true, harmonics: 99 }));
  check(engaged().length === 8, "the harmonic count is capped at 8", engaged().length + " notches");
  apply(withModules({ on: true, harmonics: 3.4 }));
  check(engaged().length === 3, "a fractional count rounds down", engaged().length + " notches");
  apply(withModules({ on: true, harmonics: 3.6 }));
  check(engaged().length === 4, "and rounds up past the midpoint", engaged().length + " notches");
}

/* ── 5 · no rebuild ───────────────────────────────────────────────────── */

console.log("\n5 · same nodes, no rebuild");

{
  apply(withModules());
  const before = identity();
  const builtBefore = { ...ctx.built };
  apply(withModules({ on: true, depth: 90 }, { on: true, lrDb: -18, rlDb: -24 }));
  check(
    before.every((node, i) => node === identity()[i]),
    "engaging both modules reuses every node the graph already had",
  );
  check(
    JSON.stringify(ctx.built) === JSON.stringify(builtBefore),
    "and the context is asked to create no new nodes",
    `biquads ${builtBefore.biquad}`,
  );
}

/* ── 6 · crosstalk bypass ─────────────────────────────────────────────── */

console.log("\n6 · crosstalk bypass");

{
  apply(withModules());
  check(near(internal.midTrim.gain.value, 1), "bypassed, mid is unity", internal.midTrim.gain.value.toFixed(4));
  check(near(internal.sideTrim.gain.value, 1), "bypassed, side is unity", internal.sideTrim.gain.value.toFixed(4));
  check(internal.midTrim.connections.length > 0, "the trim stays wired into the M/S matrix");
}

/* ── 7 · crosstalk engaged ────────────────────────────────────────────── */

console.log("\n7 · crosstalk engaged");

{
  const trims = (lrDb: number, rlDb: number) => {
    apply(withModules({}, { on: true, lrDb, rlDb }));
    return [internal.midTrim.gain.value, internal.sideTrim.gain.value] as const;
  };

  const [mid, side] = trims(-20, -20);
  check(near(mid, 1 + gain(-20), 1e-9), "20 dB of bleed lifts mid by that gain (×1.10)", mid.toFixed(4));
  check(near(side, 1 - gain(-20), 1e-9), "and cuts side by the same amount (×0.90)", side.toFixed(4));
  check(mid > 1 && side < 1, "so the matrix output gains L→R and R→L bleed");

  const [asymMid] = trims(-10, -30);
  check(near(asymMid, 1 + gain(-20), 1e-9), "an asymmetric pair is averaged across the two legs", asymMid.toFixed(4));

  const [openMid, openSide] = trims(0, 0);
  check(near(openMid, 2) && near(openSide, 0), "full bleed is a 2× mid lift and a dead side", `${openMid.toFixed(2)} / ${openSide.toFixed(3)}`);

  const [floorMid, floorSide] = trims(-90, -200);
  check(
    near(floorMid, 1 + gain(-60), 1e-9) && near(floorSide, 1 - gain(-60), 1e-9),
    "bleed is clamped at 60 dB rather than reaching zero",
    `${floorMid.toFixed(4)} / ${floorSide.toFixed(4)}`,
  );

  const [off] = trims(-60, -60);
  check(off > 1 && off < 1.002, "the default -60 dB pair is very nearly unity", off.toFixed(5));
}

/* ── 8 · composed with the M/S trim ───────────────────────────────────── */

console.log("\n8 · crosstalk with the M/S trim");

{
  apply(withModules({}, { on: true, lrDb: -20, rlDb: -20 }, { on: true, midDb: 6, sideDb: -6 }));
  check(
    near(internal.midTrim.gain.value, gain(6) * (1 + gain(-20)), 1e-9),
    "mid is the trim times the bleed lift",
    internal.midTrim.gain.value.toFixed(4),
  );
  check(
    near(internal.sideTrim.gain.value, gain(-6) * (1 - gain(-20)), 1e-9),
    "side is the trim times the bleed cut",
    internal.sideTrim.gain.value.toFixed(4),
  );

  apply(withModules({}, {}, { on: true, midDb: 6, sideDb: -6 }));
  check(
    near(internal.midTrim.gain.value, gain(6), 1e-9) && near(internal.sideTrim.gain.value, gain(-6), 1e-9),
    "with crosstalk bypassed the trim alone is heard",
    `${internal.midTrim.gain.value.toFixed(4)} / ${internal.sideTrim.gain.value.toFixed(4)}`,
  );
}

console.log(`\n${passed} checks passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
