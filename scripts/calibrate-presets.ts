/**
 * Preset delivery calibration — the harness behind `CALIBRATED_MAKEUP_DB`.
 *
 *   npx esbuild scripts/calibrate-presets.ts --bundle --format=iife \
 *     --target=chrome120 --define:import.meta.env='{}' \
 *     --outfile=/tmp/calibrate-presets.js
 *
 * then load that bundle into any page that has Web Audio (the console itself,
 * `about:blank` via `page.addScriptTag`, or the browser's console) and call
 * `SignalpathCalibration.report()` from the console or a CDP evaluate.
 *
 * Why a browser: the presets are only meaningful through the real chain, and
 * the real chain is Web Audio. An offline render through `OfflineAudioContext`
 * runs exactly the graph the console runs — BiquadFilters, DynamicsCompressors,
 * WaveShapers and the whole crossfaded stage topology — so the numbers here are
 * the numbers the processor delivers. Nothing in this file re-implements the
 * chain; only the measurement (BS.1770-4 gating, true peak) is computed here,
 * and it reuses `measure.ts` for the block formula and the true-peak kernel.
 *
 * Three properties this harness is built to make checkable:
 *
 *  1. `selfTest()` pins the loudness maths to the ITU calibration (a 997 Hz
 *     sine at −20 dBFS peak in both channels reads −20.0 LUFS; in one channel
 *     −23.0), so a channel-weighting slip cannot hide again.
 *  2. `transparency()` renders the three bypassed reference presets with their
 *     output trim forced to zero and compares them with the programme that went
 *     in: a fully bypassed chain is unity, so in and out must measure the same.
 *  3. `report()` renders every built-in from the parameters now in `params.ts`
 *     and prints delivered loudness against −23 LUFS, so the table in that file
 *     is verified from real renders rather than trusted.
 *
 * The programme is synthetic but deterministic (seeded): chords, an eighth-note
 * envelope, transient hits and a decorrelated noise bed, in four sections at
 * different levels, so the AGC, multiband and rider all see the kind of level
 * movement they are built for. It is normalised to −23.00 LUFS by the same
 * measurement used on the output — one implementation, no second gain path.
 */
import { AudioEngine } from "../src/lib/audio/engine";
import { loudnessOf, peakDb, truePeak } from "../src/lib/audio/measure";
import {
  BUILTIN_PRESETS,
  cloneParams,
  type ProcessorParams,
} from "../src/lib/audio/params";

/** Delivery rate. The K-weighting coefficients below are exact at 48 kHz. */
export const RATE = 48000;
/** BS.1770 block length and hop (75 % overlap). */
const BLOCK_S = 0.4;
const HOP_S = 0.1;
/** Render length, programme length and the window that is measured. */
const RENDER_S = 12;
const PROGRAMME_S = 10;
const LEAD_S = 1;
const MEASURE_FROM_S = 1.25;
const MEASURE_TO_S = 10.95;
/** Delivery target the presets are calibrated to. */
export const TARGET_LUFS = -23;

/** The three presets whose whole point is to be unprocessed. */
export const REFERENCE_IDS = [
  "reference-flat",
  "source-through-reference",
  "reference-mastering-off",
] as const;

/* ── programme ─────────────────────────────────────────────────────────── */

/** Small seeded PRNG so every run renders the identical programme. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Programme {
  l: Float32Array;
  r: Float32Array;
  /** Integrated loudness of the programme as handed to the chain (LUFS). */
  lufs: number;
}

/**
 * Ten seconds of programme-like signal, normalised to −23.00 LUFS.
 *
 * Four 2.5 s sections at 0 / −4 / +2 / −1 dB exercise level movement; the
 * chords change with the section, the envelope runs at eighth notes, and every
 * half-beat carries a noise burst plus a 55 Hz thump so transient and bass
 * stages have something to work on. The channels are detuned and their noise
 * beds are independent, so width, M/S and correlation are all meaningful.
 */
export function programme(): Programme {
  const n = Math.round(PROGRAMME_S * RATE);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  const rnd = mulberry32(0x51_97_a1);
  const roots = [110, 98, 130.81, 87.31];
  const sectionDb = [0, -4, 2, -1];
  const secLen = PROGRAMME_S / roots.length;
  const detune = 1.0013;
  let lpL = 0;
  let lpR = 0;

  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    const section = Math.min(roots.length - 1, Math.floor(t / secLen));
    const level = 10 ** (sectionDb[section] / 20);
    const f0 = roots[section];
    const beat = (t % 0.5) / 0.5;
    const pulse = 0.45 + 0.55 * Math.exp(-6 * beat);

    // tonal stack, slightly wider on the right channel
    let toneL = 0;
    let toneR = 0;
    for (let k = 1; k <= 6; k++) {
      const amp = 1 / k ** 1.15;
      const w = 2 * Math.PI * f0 * k * t;
      toneL += amp * Math.sin(w);
      toneR += amp * Math.sin(w * detune);
    }
    toneL *= pulse * 0.42;
    toneR *= pulse * 0.42;

    // decorrelated noise bed: a low-passed body plus its high-passed top
    const wl = rnd() * 2 - 1;
    const wr = rnd() * 2 - 1;
    lpL += 0.22 * (wl - lpL);
    lpR += 0.22 * (wr - lpR);
    const bodyL = 0.1 * lpL;
    const bodyR = 0.1 * lpR;
    const topL = 0.05 * (wl - lpL);
    const topR = 0.05 * (wr - lpR);

    // transient every half beat: noise crack plus a low thump
    const u = t % 0.5;
    let hitL = 0;
    let hitR = 0;
    if (u < 0.12) {
      const crack = Math.exp(-u * 38);
      const thump = Math.exp(-u * 18) * Math.sin(2 * Math.PI * 55 * u);
      hitL = 0.55 * crack * wl + 0.35 * thump;
      hitR = 0.55 * crack * wr + 0.35 * thump;
    }

    l[i] = (toneL + bodyL + topL + hitL) * level;
    r[i] = (toneR + bodyR + topR + hitR) * level;
  }

  // One normalisation step, measured by the same BS.1770 maths as the output:
  // the earlier harness normalised the source with per-channel power and then
  // measured the render with a channel sum, which made every unprocessed path
  // look 3 dB hot. There is no second gain path here.
  const raw = integratedLufs(l, r);
  const gain = 10 ** ((TARGET_LUFS - raw) / 20);
  for (let i = 0; i < n; i++) {
    l[i] *= gain;
    r[i] *= gain;
  }
  return { l, r, lufs: integratedLufs(l, r) };
}

/* ── loudness (BS.1770-4) ──────────────────────────────────────────────── */

/** K-weighting stage 1 (high shelf), exact coefficients at 48 kHz. */
const K_SHELF = {
  b: [1.53512485958697, -2.69169618940638, 1.19839281085285],
  a: [1, -1.69065929318241, 0.73248077421585],
};
/** K-weighting stage 2 (RLB high-pass), exact coefficients at 48 kHz. */
const K_HIGHPASS = {
  b: [1, -2, 1],
  a: [1, -1.99004745483398, 0.99007225036621],
};

/** Direct-form II transposed biquad over a whole buffer. */
function biquad(
  x: Float32Array,
  c: { b: number[]; a: number[] },
): Float32Array {
  const [b0, b1, b2] = c.b;
  const [, a1, a2] = c.a;
  const y = new Float32Array(x.length);
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    const out = b0 * v + z1;
    z1 = b1 * v - a1 * out + z2;
    z2 = b2 * v - a2 * out;
    y[i] = out;
  }
  return y;
}

export function kWeight(x: Float32Array): Float32Array {
  return biquad(biquad(x, K_SHELF), K_HIGHPASS);
}

/**
 * Gated integrated loudness of a stereo buffer, BS.1770-4.
 *
 * The 20 s floor in `measure.ts` is a live-metering rule (a reading from five
 * seconds of air is not a programme measurement); an offline render of known
 * length has no such problem, so this takes every 400 ms block it is given.
 */
export function integratedLufs(
  l: Float32Array,
  r: Float32Array,
  fromS = 0,
  toS = l.length / RATE,
): number {
  // The coefficients above are the standard's 48 kHz set; every render here is
  // at RATE for that reason.
  const kl = kWeight(l);
  const kr = kWeight(r);
  const start = Math.max(0, Math.round(fromS * RATE));
  const end = Math.min(l.length, Math.round(toS * RATE));
  const blockN = Math.round(BLOCK_S * RATE);
  const hopN = Math.round(HOP_S * RATE);
  const blocks: number[] = [];
  for (let s = start; s + blockN <= end; s += hopN) {
    let power = 0;
    for (let i = s; i < s + blockN; i++) power += kl[i] * kl[i] + kr[i] * kr[i];
    blocks.push(power / blockN);
  }
  const absolute = blocks.filter((p) => loudnessOf(p) >= -70);
  if (absolute.length === 0) return -Infinity;
  const mean = absolute.reduce((a, b) => a + b, 0) / absolute.length;
  const relative = loudnessOf(mean) - 10;
  const gated = absolute.filter((p) => loudnessOf(p) >= relative);
  const gatedMean = gated.reduce((a, b) => a + b, 0) / gated.length;
  return loudnessOf(gatedMean);
}

export interface Measurement {
  lufs: number;
  truePeakDb: number;
  peakDb: number;
  /** Delivered loudness minus the −23 LUFS target. */
  deviation: number;
}

export function measure(l: Float32Array, r: Float32Array): Measurement {
  const lufs = integratedLufs(l, r, MEASURE_FROM_S, MEASURE_TO_S);
  // Peaks come from the steady window too. A render starts and stops a buffer
  // mid-air, and the click that makes rings the high-Q allpasses in the chain;
  // over the whole buffer that ring reads up to 3 dB above the programme and
  // says nothing about how the chain behaves on programme.
  const from = Math.round(MEASURE_FROM_S * RATE);
  const to = Math.round(MEASURE_TO_S * RATE);
  const steadyL = l.subarray(from, to);
  const steadyR = r.subarray(from, to);
  const tp = Math.max(truePeak(steadyL), truePeak(steadyR));
  const pk = Math.max(peakDb(steadyL), peakDb(steadyR));
  return {
    lufs: round(lufs, 2),
    truePeakDb: round(tp, 2),
    peakDb: round(pk, 2),
    deviation: round(lufs - TARGET_LUFS, 2),
  };
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

/* ── render ────────────────────────────────────────────────────────────── */

/** The private graph handles the console's own boot path uses. */
interface Graph {
  ctx: AudioContext;
  sourceBus: GainNode;
  webGain: GainNode;
  /** Monitor bus, which the graph itself sends to `ctx.destination`. */
  monitorGain: GainNode;
  buildGraph(ctx: AudioContext): void;
  apply(params: ProcessorParams): void;
}

export interface RenderOptions {
  /**
   * Deep patch applied after the preset is cloned — used to prove what a trim
   * hides, and to move one stage at a time when a level needs explaining.
   */
  force?: DeepPartial<ProcessorParams>;
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[]
    ? T[K]
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};

/** Recursive patch for plain data: objects merge, everything else replaces. */
function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (
    Array.isArray(base) ||
    Array.isArray(patch) ||
    !base ||
    typeof base !== "object" ||
    !patch ||
    typeof patch !== "object"
  ) {
    return patch as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    out[key] = deepMerge((base as Record<string, unknown>)[key], value);
  }
  return out as T;
}

export interface Rendered {
  l: Float32Array;
  r: Float32Array;
  measurement: Measurement;
}

/**
 * Run one parameter set through the real chain on an offline context and
 * measure the Web/HD delivery bus (post output trim, post safety mute).
 */
export async function render(
  params: ProcessorParams,
  prog: Programme,
  options: RenderOptions = {},
): Promise<Rendered> {
  const frames = Math.round(RENDER_S * RATE);
  const ctx = new OfflineAudioContext(2, frames, RATE);
  // The encoder send is a hardware node (an OfflineAudioContext refuses to make
  // one), so the graph gets a sink-shaped stub: nothing renders through it and
  // the delivery tap below is what is measured.
  const offline = ctx as OfflineAudioContext & {
    createMediaStreamDestination?: () => MediaStreamAudioDestinationNode;
  };
  if (typeof offline.createMediaStreamDestination !== "function") {
    // A GainNode is a legal connection target and reaches nothing, which is
    // exactly what an encoder send should do in a render.
    const sink = ctx.createGain() as GainNode & { stream: MediaStream | null };
    sink.stream = null;
    offline.createMediaStreamDestination = () =>
      sink as unknown as MediaStreamAudioDestinationNode;
  }
  const engine = new AudioEngine();
  const graph = engine as unknown as Graph;
  // powerOn() does exactly this ordering: the context is on the engine before
  // the graph exists, because buildGraph and apply both read it.
  graph.ctx = ctx as unknown as AudioContext;
  graph.buildGraph(ctx as unknown as AudioContext);
  graph.apply(deepMerge(cloneParams(params), options.force));
  // The graph already sends the monitor bus to the destination. Mute that feed
  // rather than unplugging it (a monitor path exists to reach the speakers), so
  // the render carries exactly one copy of the programme: the delivery bus.
  // Without this the render measured programme twice and read 6 dB high.
  graph.monitorGain.gain.cancelScheduledValues(0);
  graph.monitorGain.gain.setValueAtTime(0, 0);

  const buffer = ctx.createBuffer(2, prog.l.length, RATE);
  buffer.copyToChannel(prog.l, 0);
  buffer.copyToChannel(prog.r, 1);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  // The lead lets every setTargetAtTime ramp settle before programme starts.
  source.connect(graph.sourceBus);
  source.start(LEAD_S);
  graph.webGain.connect(ctx.destination);

  const out = await ctx.startRendering();
  const l = out.getChannelData(0);
  const r = out.getChannelData(1);
  return { l, r, measurement: measure(l, r) };
}

/* ── suites ────────────────────────────────────────────────────────────── */

export interface SelfTestRow {
  label: string;
  expected: number;
  actual: number;
  ok: boolean;
}

/**
 * ITU calibration checks. A stereo 997 Hz sine at −20 dBFS peak must read
 * −20.0 LUFS and a single-channel copy −23.0; a channel-sum error of the kind
 * that made the reference presets look hot would read 3 dB off here.
 */
export function selfTest(): SelfTestRow[] {
  const fs = RATE;
  const n = 5 * fs;
  const stereo = { l: new Float32Array(n), r: new Float32Array(n) };
  const single = { l: new Float32Array(n), r: new Float32Array(n) };
  const amp = 10 ** (-20 / 20);
  for (let i = 0; i < n; i++) {
    // 997 Hz, the loudness reference tone (not 1 kHz: 997 is co-prime to fs).
    const v = amp * Math.sin((2 * Math.PI * 997 * i) / fs);
    stereo.l[i] = v;
    stereo.r[i] = v;
    single.l[i] = v;
  }
  // Half the buffer silent: the absolute gate has to drop it.
  const gated = { l: new Float32Array(n), r: new Float32Array(n) };
  for (let i = 0; i < n; i++) {
    const v = i < n / 2 ? stereo.l[i] : 0;
    gated.l[i] = v;
    gated.r[i] = v;
  }
  const rows: SelfTestRow[] = [
    row("stereo −20 dBFS 997 Hz", -20, integratedLufs(stereo.l, stereo.r)),
    row("single-channel −20 dBFS 997 Hz", -23.01, integratedLufs(single.l, single.r)),
    // Half the buffer is silence, so the blocks that straddle the boundary are
    // quieter and pass the relative gate: the figure sits just below the tone
    // rather than 3 LU down at "signal plus silence".
    row("silent half gated out", -20.3, integratedLufs(gated.l, gated.r)),
  ];
  return rows;
}

function row(label: string, expected: number, actual: number): SelfTestRow {
  return { label, expected, actual: round(actual, 2), ok: Math.abs(actual - expected) <= 0.15 };
}

export interface TransparencyRow {
  id: string;
  /** Delivered loudness with the preset's own output trim forced to zero. */
  lufs: number;
  /** Programme loudness that went in. */
  inputLufs: number;
  /** Delivered minus input: 0.00 means the bypassed chain is unity. */
  deltaLu: number;
  presetTrimDb: number;
}

/**
 * Render each reference preset with its output trim forced to zero.
 *
 * A fully bypassed chain has no gain of its own, so anything it adds (or loses)
 * is a real chain error and shows up here as a non-zero delta — which is what
 * the trims must not be used to paper over.
 */
export async function transparency(): Promise<TransparencyRow[]> {
  const prog = programme();
  const rows: TransparencyRow[] = [];
  for (const id of REFERENCE_IDS) {
    const preset = BUILTIN_PRESETS.find((p) => p.id === id);
    if (!preset) throw new Error(`no built-in preset "${id}"`);
    const params = cloneParams(preset.params);
    const trim = params.outputGainDb;
    const rendered = await render(params, prog, {
      force: { outputGainDb: 0 },
    });
    rows.push({
      id,
      lufs: rendered.measurement.lufs,
      inputLufs: round(prog.lufs, 2),
      deltaLu: round(rendered.measurement.lufs - prog.lufs, 2),
      presetTrimDb: trim,
    });
  }
  return rows;
}

/**
 * One preset, one render, with optional parameter overrides — the debugging
 * door: "what is this stage doing to the level?" is a single call away.
 */
export async function measurePreset(
  id: string,
  force: DeepPartial<ProcessorParams> = {},
  signal?: Programme,
): Promise<Measurement & { id: string }> {
  const preset = BUILTIN_PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`no built-in preset "${id}"`);
  const rendered = await render(preset.params, signal ?? programme(), { force });
  return { id, ...rendered.measurement };
}

/** A steady stereo tone — the probe used to measure one stage's gain. */
export function tone(freqHz: number, peakDbfs: number): Programme {
  const n = Math.round(PROGRAMME_S * RATE);
  const amp = 10 ** (peakDbfs / 20);
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = amp * Math.sin((2 * Math.PI * freqHz * i) / RATE);
    l[i] = v;
    r[i] = v;
  }
  return { l, r, lufs: integratedLufs(l, r) };
}

export interface ReportRow {
  index: number;
  id: string;
  makeupDb: number;
  outputGainDb: number;
  lufs: number;
  deviation: number;
  truePeakDb: number;
}

export interface Report {
  inputLufs: number;
  rows: ReportRow[];
  /** Worst absolute deviation from −23 LUFS across the reported presets. */
  worst: number;
  /** Number of presets outside ±0.25 LU. */
  outside: number;
}

/**
 * Render presets `[from, to)` from `BUILTIN_PRESETS` and report delivered
 * loudness. Batched because a full 78-preset sweep is minutes of rendering on
 * one thread — the console stays usable if it is driven in chunks.
 */
export async function report(from = 0, to = BUILTIN_PRESETS.length): Promise<Report> {
  const prog = programme();
  const rows: ReportRow[] = [];
  for (let i = from; i < to; i++) {
    const preset = BUILTIN_PRESETS[i];
    const rendered = await render(preset.params, prog);
    rows.push({
      index: i,
      id: preset.id,
      makeupDb: preset.params.agc.makeupDb,
      outputGainDb: preset.params.outputGainDb,
      lufs: rendered.measurement.lufs,
      deviation: rendered.measurement.deviation,
      truePeakDb: rendered.measurement.truePeakDb,
    });
  }
  const worst = rows.reduce((m, r) => Math.max(m, Math.abs(r.deviation)), 0);
  return {
    inputLufs: round(prog.lufs, 2),
    rows,
    worst: round(worst, 2),
    outside: rows.filter((r) => Math.abs(r.deviation) > 0.25).length,
  };
}

export interface CalibrationRow {
  index: number;
  id: string;
  from: number;
  makeupDb: number;
  lufs: number;
  iterations: number;
}

/**
 * Drive one preset's AGC makeup closed-loop until the delivery bus reads
 * −23.00 LUFS. The makeup sits on the preset's static gain stage, so each
 * iteration moves level almost exactly one decibel per decibel; the loop stops
 * at 0.03 LU or after `maxIter` renders.
 */
export async function calibrate(
  index: number,
  maxIter = 10,
): Promise<CalibrationRow> {
  const preset = BUILTIN_PRESETS[index];
  const prog = programme();
  const params = cloneParams(preset.params);
  const from = params.agc.makeupDb;
  let makeup = from;
  let lufs = NaN;
  for (let iteration = 1; iteration <= maxIter; iteration++) {
    params.agc.makeupDb = makeup;
    const rendered = await render(params, prog);
    lufs = rendered.measurement.lufs;
    const error = TARGET_LUFS - lufs;
    if (Math.abs(error) <= 0.03) {
      return { index, id: preset.id, from, makeupDb: round(makeup, 2), lufs, iterations: iteration };
    }
    makeup = round(makeup + error, 2);
  }
  return { index, id: preset.id, from, makeupDb: round(makeup, 2), lufs, iterations: maxIter };
}

/* ── browser surface ───────────────────────────────────────────────────── */

export interface CalibrationApi {
  RATE: number;
  TARGET_LUFS: number;
  presets(): { index: number; id: string; makeupDb: number }[];
  selfTest(): SelfTestRow[];
  transparency(): Promise<TransparencyRow[]>;
  measurePreset(
    id: string,
    force?: DeepPartial<ProcessorParams>,
    signal?: Programme,
  ): Promise<Measurement & { id: string }>;
  tone(freqHz: number, peakDbfs: number): Programme;
  report(from?: number, to?: number): Promise<Report>;
  calibrate(index: number, maxIter?: number): Promise<CalibrationRow>;
  /** Markdown table of a report, for pasting into a note or a commit message. */
  table(result: Report): string;
}

const api: CalibrationApi = {
  RATE,
  TARGET_LUFS,
  presets: () =>
    BUILTIN_PRESETS.map((p, index) => ({
      index,
      id: p.id,
      makeupDb: p.params.agc.makeupDb,
    })),
  selfTest,
  transparency,
  measurePreset,
  tone,
  report,
  calibrate,
  table(result) {
    const lines = [
      "| preset | makeup dB | out dB | LUFS | Δ LU | dBTP |",
      "| --- | --- | --- | --- | --- | --- |",
      ...result.rows.map(
        (r) =>
          `| ${r.id} | ${r.makeupDb.toFixed(2)} | ${r.outputGainDb.toFixed(2)} | ${r.lufs.toFixed(
            2,
          )} | ${r.deviation >= 0 ? "+" : ""}${r.deviation.toFixed(2)} | ${r.truePeakDb.toFixed(1)} |`,
      ),
    ];
    return lines.join("\n");
  },
};

declare global {
  interface Window {
    SignalpathCalibration: CalibrationApi;
  }
}

if (typeof window !== "undefined") window.SignalpathCalibration = api;
