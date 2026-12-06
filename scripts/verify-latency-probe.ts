/**
 * Monitor latency probe checks.
 *
 *   bun scripts/verify-latency-probe.ts
 *
 * The probe is the only thing in the console that measures the graph's own
 * delay instead of assuming it. Its whole claim rests on one property: for a
 * tap delayed by D samples, the reported lag is D. This suite feeds it
 * synthetic programme with known delays — including a filtered, attenuated
 * tap, a DC-offset programme and an uncorrelated distractor — and checks the
 * estimate, so a regression in the kernel cannot quietly under-report the
 * monitor feed.
 */
import {
  LatencyProbeKernel,
  PROBE_MAX_LAG,
} from "../src/lib/audio/latency-probe";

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

const SR = 48000;
const BLOCK = 128;
const SECONDS = 2;

/** Deterministic, broadband, slightly low-weighted programme. */
function programme(n: number, seed: number): Float32Array {
  let s = seed >>> 0;
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    s = (1664525 * s + 1013904223) >>> 0;
    const white = (s / 0xffffffff) * 2 - 1;
    lp = lp * 0.6 + white * 0.4;
    out[i] = lp;
  }
  return out;
}

function delayed(src: Float32Array, d: number): Float32Array {
  const out = new Float32Array(src.length);
  for (let i = d; i < src.length; i++) out[i] = src[i - d];
  return out;
}

/** One-pole low-pass, standing in for the chain's filters. */
function lowPassed(src: Float32Array, gain: number): Float32Array {
  const out = new Float32Array(src.length);
  let y = 0;
  for (let i = 0; i < src.length; i++) {
    y += 0.25 * (src[i] - y);
    out[i] = y * gain;
  }
  return out;
}

function run(
  ref: Float32Array,
  tap: Float32Array,
  opts: { maxLag?: number } = {},
): { lag: number; confidence: number } | null {
  const kernel = new LatencyProbeKernel({
    maxLag: opts.maxLag ?? PROBE_MAX_LAG,
  });
  let last: { lag: number; confidence: number } | null = null;
  for (let i = 0; i + BLOCK <= ref.length; i += BLOCK) {
    const reading = kernel.push(
      ref.subarray(i, i + BLOCK),
      tap.subarray(i, i + BLOCK),
    );
    if (reading) last = reading;
  }
  return last;
}

const N = SR * SECONDS;
const ref = programme(N, 0x5eed1234);

/* ── 1 · the lag it reports is the delay it was given ──────────────────── */

console.log("\n1 · known delays");

const zero = run(ref, ref);
check(zero !== null && zero.lag === 0, "an undelayed tap reads as zero lag", `${zero?.lag} samples`);
check(zero !== null && zero.confidence > 0.95, "with a tight lock", `corr ${zero?.confidence.toFixed(3)}`);

for (const d of [271, 913, 1840]) {
  const reading = run(ref, delayed(ref, d));
  check(
    reading !== null && Math.abs(reading.lag - d) <= 1,
    `a tap delayed by ${d} samples reads back as ${d}`,
    `${reading?.lag} samples · corr ${reading?.confidence.toFixed(3)}`,
  );
  check(
    reading !== null && reading.confidence > 0.9,
    "and the lock is confident, not a lucky correlation",
    `corr ${reading?.confidence.toFixed(3)}`,
  );
}

/* ── 2 · it survives what the chain actually does to the signal ────────── */

console.log("\n2 · filtered, attenuated and DC-offset taps");

const shaped = run(ref, lowPassed(delayed(ref, 642), 0.35));
check(
  shaped !== null && Math.abs(shaped.lag - 642) <= 1,
  "a low-passed tap at −9 dB still reads its true delay",
  `${shaped?.lag} samples · corr ${shaped?.confidence.toFixed(3)}`,
);

const offset = new Float32Array(N);
for (let i = 0; i < N; i++) offset[i] = ref[i] + 0.4;
const biased = run(offset, delayed(offset, 120));
check(
  biased !== null && Math.abs(biased.lag - 120) <= 1,
  "a DC-offset programme reads correctly (the kernel blocks DC first)",
  `${biased?.lag} samples`,
);

/* ── 3 · it refuses to report a lag it cannot see ─────────────────────── */

console.log("\n3 · no false lock");

const other = programme(N, 0x0badf00d);
const unrelated = run(ref, other);
check(
  unrelated === null || unrelated.confidence < 0.4,
  "uncorrelated programme does not produce a confident lag",
  `corr ${unrelated?.confidence.toFixed(3) ?? "null"}`,
);

const silence = run(ref, new Float32Array(N));
check(silence === null, "a silent tap produces no reading at all");

const beyond = run(ref, delayed(ref, PROBE_MAX_LAG + 600));
check(
  beyond === null || beyond.confidence < 0.5,
  "a delay past the search window is not reported as a lock",
  `corr ${beyond?.confidence.toFixed(3) ?? "null"}`,
);

/* ── 4 · reset ────────────────────────────────────────────────────────── */

console.log("\n4 · reset");

const kernel = new LatencyProbeKernel({ maxLag: 256 });
for (let i = 0; i + BLOCK <= 4096; i += BLOCK) {
  kernel.push(ref.subarray(i, i + BLOCK), ref.subarray(i, i + BLOCK));
}
check(kernel.history > 0, "the kernel keeps the reference history it needs", `${kernel.history} samples`);
kernel.reset();
check(kernel.history === 0, "reset drops that history, so a re-timed graph is not measured against the old one");
let afterReset: unknown = "none";
for (let i = 0; i + BLOCK <= 2048; i += BLOCK) {
  afterReset = kernel.push(ref.subarray(i, i + BLOCK), ref.subarray(i, i + BLOCK)) ?? afterReset;
}
check(afterReset === "none", "and no reading is offered until the history has refilled");

console.log(`\n${passed} checks passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
