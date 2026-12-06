/**
 * Monitor latency probe.
 *
 * The browser reports two numbers: `baseLatency` (the render buffer) and
 * `outputLatency` (the device queue). Neither covers the graph between them,
 * and this chain deliberately spends samples there: the declipper holds a
 * fixed `DECLIP_DELAY` (200 samples ≈ 4.2 ms) whether it is engaged or not,
 * and the lookahead limiter holds its attack window. A console that quotes
 * only base + output therefore under-reports the feed the operator is
 * hearing — which is exactly the number a "low latency" claim has to be
 * honest about.
 *
 * This kernel measures that gap on the audio thread: a normalised
 * cross-correlation between the programme *before* the chain and the monitor
 * tap *after* it. Nothing is injected, so the measurement can run while the
 * station is on air; it only listens.
 *
 * Search: the chain is milliseconds, not seconds, so the lag window is 85 ms.
 * The coarse pass steps four samples and a fine pass resolves to one, which
 * costs a few hundred thousand multiplies per reading instead of millions.
 * A DC blocker runs on both inputs first, because programme material carries
 * an offset and correlation is mean-sensitive.
 */

export const LATENCY_PROBE_NAME = "signalpath-latency-probe";

/** Longest lag searched, in samples (85 ms at 48 kHz). */
export const PROBE_MAX_LAG = 4096;

/** Correlation window, in samples (8 ms at 48 kHz). */
export const PROBE_WINDOW = 384;

/** Render quanta between readings. */
export const PROBE_HOP_BLOCKS = 32;

/** Samples the coarse pass steps. */
const PROBE_COARSE = 4;

export interface ProbeReading {
  /** Delay of the monitor tap behind the reference, in samples. */
  lag: number;
  /** Normalised correlation at that lag, 0…1. */
  confidence: number;
}

export interface ProbeOptions {
  maxLag?: number;
  window?: number;
  hopBlocks?: number;
}

/**
 * Sample-accurate lag estimator. Deliberately free of module-scope
 * references inside its methods: the worklet source below embeds this class
 * by `toString()`, so the audio thread runs exactly the code the tests run.
 * The default values are mirrored as literals for the same reason.
 */
export class LatencyProbeKernel {
  private maxLag: number;
  private win: number;
  private hop: number;
  private size: number;
  private hist: Float32Array;
  private bWin: Float32Array;
  private bScratch: Float32Array;
  private write = 0;
  private bWrite = 0;
  private filled = 0;
  private blocks = 0;
  private aPrev = 0;
  private aDc = 0;
  private bPrev = 0;
  private bDc = 0;

  constructor(opts: ProbeOptions = {}) {
    this.maxLag = Math.max(16, Math.round(opts.maxLag ?? 4096));
    this.win = Math.max(64, Math.round(opts.window ?? 384));
    this.hop = Math.max(1, Math.round(opts.hopBlocks ?? 32));
    this.size = this.maxLag + this.win * 2;
    this.hist = new Float32Array(this.size);
    this.bWin = new Float32Array(this.win);
    this.bScratch = new Float32Array(this.win);
  }

  /** Forget every sample. A device swap re-times the graph. */
  reset(): void {
    this.hist.fill(0);
    this.bWin.fill(0);
    this.write = 0;
    this.bWrite = 0;
    this.filled = 0;
    this.blocks = 0;
    this.aPrev = 0;
    this.aDc = 0;
    this.bPrev = 0;
    this.bDc = 0;
  }

  /** Samples of reference still held; the search needs maxLag + window. */
  get history(): number {
    return this.filled;
  }

  /**
   * Feed one render block of both signals. Returns a reading on hop blocks,
   * null otherwise (and null while the history is too short to search).
   */
  push(reference: Float32Array, tap: Float32Array): ProbeReading | null {
    const n = Math.min(reference.length, tap.length);
    for (let i = 0; i < n; i++) {
      // DC blocker: y[n] = x[n] − x[n−1] + R·y[n−1]
      const a = reference[i] - this.aPrev + 0.995 * this.aDc;
      this.aPrev = reference[i];
      this.aDc = a;
      const b = tap[i] - this.bPrev + 0.995 * this.bDc;
      this.bPrev = tap[i];
      this.bDc = b;
      this.hist[this.write] = a;
      this.write = (this.write + 1) % this.size;
      this.bWin[this.bWrite] = b;
      this.bWrite = (this.bWrite + 1) % this.win;
      if (this.filled < this.size) this.filled += 1;
    }
    this.blocks += 1;
    if (this.blocks % this.hop !== 0) return null;
    if (this.history < this.maxLag + this.win) return null;
    return this.measure();
  }

  private measure(): ProbeReading | null {
    const win = this.win;
    let bEnergy = 0;
    for (let j = 0; j < win; j++) {
      const v = this.bWin[(this.bWrite + j) % win]; // bWrite = oldest
      this.bScratch[j] = v;
      bEnergy += v * v;
    }
    // −60 dBFS of energy over the window is silence, not a signal.
    if (bEnergy < 1e-7) return null;

    const newest = (this.write - 1 + this.size) % this.size;
    let best = -1;
    let bestLag = 0;
    for (let lag = 0; lag <= this.maxLag; lag += PROBE_COARSE) {
      const score = this.score(lag, newest, bEnergy);
      if (score > best) {
        best = score;
        bestLag = lag;
      }
    }
    const from = Math.max(0, bestLag - PROBE_COARSE);
    const to = Math.min(this.maxLag, bestLag + PROBE_COARSE);
    for (let lag = from; lag <= to; lag++) {
      const score = this.score(lag, newest, bEnergy);
      if (score > best) {
        best = score;
        bestLag = lag;
      }
    }
    return { lag: bestLag, confidence: Math.max(0, Math.min(1, best)) };
  }

  /** Normalised correlation of the tap window against the reference at `lag`. */
  private score(lag: number, newest: number, bEnergy: number): number {
    const win = this.win;
    const size = this.size;
    // Tap sample j was captured (win − 1 − j) samples ago; aligned with the
    // reference at that time minus the lag under test.
    let idx = newest - (win - 1) - lag;
    idx = ((idx % size) + size) % size;
    let dot = 0;
    let energy = 0;
    for (let j = 0; j < win; j++) {
      const a = this.hist[idx];
      const b = this.bScratch[j];
      dot += a * b;
      energy += a * a;
      idx += 1;
      if (idx === size) idx = 0;
    }
    if (energy < 1e-9) return 0;
    // Magnitude: the chain can invert polarity (phase rotator, polarity check)
    // without changing delay, and a negative peak is the same lock.
    return Math.abs(dot) / Math.sqrt(energy * bEnergy);
  }
}

/**
 * The module the audio thread loads. Reference goes to input 0, the monitor
 * tap to input 1; the node's own output is silent — it exists to be pulled.
 */
export function latencyProbeWorkletSource(): string {
  return `
const LatencyProbeKernel = ${LatencyProbeKernel.toString()};
class SignalpathLatencyProbeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.kernel = new LatencyProbeKernel();
  }
  process(inputs, outputs) {
    const ref = inputs[0] && inputs[0][0];
    const tap = inputs[1] && inputs[1][0];
    if (ref && tap && ref.length === tap.length) {
      const reading = this.kernel.push(ref, tap);
      if (reading) this.port.postMessage(reading);
    }
    const out = outputs[0];
    if (out) for (let i = 0; i < out.length; i++) out[i].fill(0);
    return true;
  }
}
try { registerProcessor("${LATENCY_PROBE_NAME}", SignalpathLatencyProbeProcessor); } catch (e) {}
`;
}
