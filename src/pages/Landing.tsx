import { Brand } from "@/components/Brand";
import { SpectrumCanvas } from "@/components/console/Spectrum";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { motion } from "framer-motion";
import {
  Activity,
  ArrowRight,
  AudioLines,
  BookOpenText,
  Check,
  Gauge,
  Mic2,
  RadioTower,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Waves,
  Zap,
} from "lucide-react";
import { Link } from "react-router";

const fadeUp = {
  initial: { opacity: 0, y: 18 },
  whileInView: { opacity: 1, y: 0 },
  viewport: { once: true, margin: "-60px" },
  transition: { duration: 0.5, ease: "easeOut" as const },
};

/* ── static console visual pieces (marketing only) ──────────────────────── */

function StaticMeter({ level, peak }: { level: number; peak: number }) {
  return (
    <div className="panel-well flex h-full w-5 flex-col-reverse gap-0.5 rounded p-0.5">
      {Array.from({ length: 22 }).map((_, i) => {
        const on = i < level;
        const color =
          i >= 19 ? "bg-meter-hot" : i >= 15 ? "bg-meter-warn" : "bg-meter-ok";
        return (
          <div
            key={i}
            className={cn(
              "flex-1 rounded-[1px]",
              on ? color : "bg-white/8",
              i === peak && "shadow-[0_0_6px_rgba(255,255,255,0.7)]",
            )}
          />
        );
      })}
    </div>
  );
}

function HeroConsole() {
  const chain = [
    { name: "HPF", on: true },
    { name: "EQ", on: true },
    { name: "MB", on: true },
    { name: "AGC", on: true },
    { name: "LIM", on: true },
  ];
  return (
    <div className="panel rounded-2xl p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="led led-on" />
          <span className="text-[10px] font-semibold tracking-[0.18em] text-panel-mut uppercase">
            Program bus
          </span>
        </div>
        <span className="flex items-center gap-1.5 rounded-full bg-signal px-2 py-0.5 text-[9px] font-bold tracking-[0.16em] text-signal-fg uppercase animate-pulse-live">
          <RadioTower className="size-3" /> On air
        </span>
      </div>

      <SpectrumCanvas mode="synthetic" height={188} className="mt-3" />

      <div className="mt-3 grid grid-cols-[auto_1fr] gap-3">
        <div className="flex gap-1.5">
          <StaticMeter level={16} peak={18} />
          <StaticMeter level={14} peak={17} />
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[
            { label: "Loudness", value: "−23.0", unit: "LUFS" },
            { label: "True peak", value: "−1.2", unit: "dBTP" },
            { label: "Limiter GR", value: "−4.8", unit: "dB" },
          ].map((s) => (
            <div key={s.label} className="panel-well rounded-md px-2.5 py-2">
              <p className="text-[8px] font-semibold tracking-[0.12em] text-panel-mut uppercase">
                {s.label}
              </p>
              <p className="text-readout mt-1 text-sm font-semibold text-panel-fg">
                {s.value}
                <span className="ml-1 text-[8px] font-normal text-panel-mut">
                  {s.unit}
                </span>
              </p>
            </div>
          ))}
          <div className="panel-well col-span-3 flex items-center gap-1.5 rounded-md px-2.5 py-2">
            {chain.map((stage, i) => (
              <span key={stage.name} className="flex items-center gap-1.5">
                {i > 0 && <span className="text-[9px] text-panel-mut">→</span>}
                <span className="flex items-center gap-1 rounded bg-white/6 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-panel-fg uppercase">
                  <span
                    className="led size-1 animate-pulse-live"
                    style={{ animationDelay: `${i * 0.35}s` }}
                  />
                  {stage.name}
                </span>
              </span>
            ))}
            <span className="ml-auto text-[9px] text-panel-mut">→ encoder</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── page ───────────────────────────────────────────────────────────────── */

const FEATURES = [
  {
    icon: <AudioLines className="size-5" />,
    title: "Six-band multiband dynamics",
    body: "Linkwitz-Riley crossovers split the programme into six independent lanes, each with its own threshold, ratio and time constants — bass transients never pump the midrange, sibilance never trips the low band.",
  },
  {
    icon: <Zap className="size-5" />,
    title: "Three-stage final limiting",
    body: "A lookahead brickwall on the audio thread, a slow program limiter that does the audible work, and a distortion-controlled clipper — with 8× true-peak metering behind all of it.",
  },
  {
    icon: <Gauge className="size-5" />,
    title: "Adaptive composite drive",
    body: "The MPX clipper only spends headroom when the programme is dense enough for it to read as loudness, backing out on percussive material — 0.5 dB/s, never a pump.",
  },
  {
    icon: <RadioTower className="size-5" />,
    title: "FM exciter with MPX + RDS",
    body: "A 4× oversampled composite: pilot, DSB-SC stereo, RDS with RT+ and clock-time, SCA, 25/50/75 µs pre-emphasis and multipath protection — all phase-locked to one pilot accumulator.",
  },
  {
    icon: <ShieldCheck className="size-5" />,
    title: "Compliance built into the chain",
    body: "EBU R128 / ITU-R BS.1770-4 loudness, ITU-R BS.412 multiplex power over the full 60 s clause, FCC 73.319 subcarrier budgets and a 100 % deviation alarm that tells the truth.",
  },
  {
    icon: <Activity className="size-5" />,
    title: "Repair before it reaches air",
    body: "Flat-top declipping, tracked hum notches, spectral noise reduction and a harmonic bass synthesiser restore tired playout files before the dynamics stages ever see them.",
  },
];

const CHAIN = [
  { name: "Input", desc: "Mic · generator · files", icon: <Mic2 className="size-4" /> },
  { name: "Declip", desc: "Flat-top repair", icon: <Sparkles className="size-4" /> },
  { name: "HPF · Phase", desc: "Rumble cut · rotator", icon: <Waves className="size-4" /> },
  { name: "EQ · De-ess", desc: "6-band voicing", icon: <SlidersHorizontal className="size-4" /> },
  { name: "Multiband", desc: "6-band dynamics", icon: <AudioLines className="size-4" /> },
  { name: "AGC", desc: "Wideband levelling", icon: <Gauge className="size-4" /> },
  { name: "Limiter", desc: "3-stage · true peak", icon: <Zap className="size-4" /> },
  { name: "MPX · RDS", desc: "Composite to exciter", icon: <RadioTower className="size-4" /> },
  { name: "Encoder", desc: "Opus / AAC to Icecast", icon: <Server className="size-4" /> },
];

/* Standards the chain is built against — and tested against. */
const PROOF = [
  { k: "loudness", v: "ITU-R BS.1770-4" },
  { k: "multiplex power", v: "ITU-R BS.412" },
  { k: "RDS", v: "IEC 62106" },
  { k: "subcarriers", v: "FCC 73.319" },
  { k: "verification", v: "1,500+ checks" },
];

/* Figures produced by the verification suite that runs against this build. */
const MEASURED = [
  {
    v: "0.00 dB",
    l: "Deviation change on pilot and RDS while the multiplex power limiter is taking 12 dB out of the audio",
  },
  {
    v: "−0.30 dBr",
    l: "BS.412 multiplex power over the full 60 s clause, against a 0 dBr limit, on a deliberately hot composite",
  },
  {
    v: "100 %",
    l: "Composite peak held at the ceiling under 790 % demand, with every sample finite",
  },
  {
    v: "12 / 12",
    l: "RDS block syndromes correct through the real 57 kHz DSB-SC biphase path, offsets and CRC included",
  },
];

const SPECS: [string, string][] = [
  ["Audio path", "48 kHz engine · 32-bit float · 128-frame quantum"],
  ["Composite", "4× oversampling (192 kHz) · pilot / RDS / SCA"],
  ["Pre-emphasis", "Off · 25 · 50 · 75 µs, linear-phase to 15 kHz"],
  ["Dynamics", "6-band LR4 · AGC · three-stage limiter"],
  ["Clipping", "Manual 0–6 dB plus adaptive 0–6 dB composite drive"],
  ["RDS", "0A / 2A / 3A / 4A / 10A / 11A · RT+ · clock-time · PTYN · AF · TP / TA"],
  ["Test signals", "Combo MPX · left / right separation · pilot-only"],
  ["Compliance", "EBU R128 · ITU-R BS.1770-4 · BS.412 · FCC 73.319"],
  ["Monitoring", "Room EQ · loudness · protection · azimuth alignment"],
  ["Latency", "Measured end to end, lookahead included"],
  ["Streaming", "Opus / AAC-LC · 64–320 kbps · Icecast / Shoutcast"],
];

export default function Landing() {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.4 }}
      className="min-h-screen bg-background"
    >
      {/* ── nav ── */}
      <header className="sticky top-0 z-50 border-b border-border/60 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5">
          <Brand size={30} />
          <nav className="hidden items-center gap-7 text-sm text-muted-foreground md:flex">
            <a href="#chain" className="transition-colors hover:text-foreground">
              Signal path
            </a>
            <a href="#features" className="transition-colors hover:text-foreground">
              Features
            </a>
            <a href="#metering" className="transition-colors hover:text-foreground">
              Metering
            </a>
            <a href="#proof" className="transition-colors hover:text-foreground">
              Proof
            </a>
            <a href="#specs" className="transition-colors hover:text-foreground">
              Specification
            </a>
            <a href="#encoder" className="transition-colors hover:text-foreground">
              Encoder
            </a>
            <Link to="/studio" className="transition-colors hover:text-foreground">
              Studio
            </Link>
          </nav>
          <div className="flex shrink-0 items-center gap-2">
            {/* below sm the header carries the single primary CTA so the
                brand + button never overflow a 320–360 px viewport */}
            <Button variant="ghost" asChild className="hidden sm:inline-flex">
              <Link to="/auth?returnTo=/dashboard">Sign in</Link>
            </Button>
            <Button asChild className="shrink-0">
              <Link to="/auth?returnTo=/dashboard">
                Open console
                <ArrowRight className="ml-1.5 size-4" />
              </Link>
            </Button>
          </div>
        </div>
      </header>

      {/* ── hero ── */}
      <section className="relative overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-[420px] bg-[radial-gradient(60%_100%_at_50%_0%,oklch(0.645_0.19_32/7%),transparent)]"
        />
        <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-5 pt-16 pb-14 lg:grid-cols-[1.05fr_1fr] lg:pt-24">
          <motion.div
            initial={{ opacity: 0, y: 22 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.55, ease: "easeOut" }}
          >
            <span className="inline-flex items-center gap-2 rounded-full border border-signal/25 bg-signal/8 px-3 py-1 text-[11px] font-semibold tracking-[0.14em] text-signal uppercase">
              <Sparkles className="size-3" />
              The on-air processor · FM and streaming
            </span>
            <h1 className="mt-5 text-4xl leading-[1.05] font-bold tracking-tight sm:text-5xl lg:text-[3.4rem]">
              The last processor
              <span className="text-signal"> before the transmitter.</span>
            </h1>
            <p className="mt-5 max-w-xl text-base leading-7 text-muted-foreground">
              Signalpath runs a complete major-market air chain — six-band
              dynamics, three-stage limiting, an adaptive composite clipper, FM
              MPX with RDS, and EBU R128 compliance — in one console where the
              meters, the processing and the stream all agree.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button size="lg" asChild>
                <Link to="/auth?returnTo=/dashboard">
                  Open the console
                  <ArrowRight className="ml-2 size-4" />
                </Link>
              </Button>
              <Button size="lg" variant="outline" asChild>
                <Link to="/auth?returnTo=/dashboard">Sign in to your station</Link>
              </Button>
            </div>
            <dl className="mt-10 grid max-w-lg grid-cols-3 gap-4 border-t border-border/60 pt-6">
              {[
                { k: "Dynamics", v: "6-band + AGC" },
                { k: "Composite", v: "4× oversampled" },
                { k: "Delivery", v: "−23 LUFS · −1 dBTP" },
              ].map((s) => (
                <div key={s.k}>
                  <dt className="text-[10px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                    {s.k}
                  </dt>
                  <dd className="text-readout mt-1 text-sm font-semibold">{s.v}</dd>
                </div>
              ))}
            </dl>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 30, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.6, delay: 0.12, ease: "easeOut" }}
          >
            <HeroConsole />
          </motion.div>
        </div>

        {/* proof strip — the standards this chain is built and tested against */}
        <div className="border-y border-border/60 bg-muted/30">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-center gap-x-8 gap-y-3 px-5 py-5">
            <span className="text-[10px] font-semibold tracking-[0.14em] text-muted-foreground uppercase">
              Built to
            </span>
            {PROOF.map((p) => (
              <span key={p.k} className="flex items-baseline gap-1.5 text-sm">
                <span className="font-semibold tracking-tight text-foreground/75">
                  {p.v}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {p.k}
                </span>
              </span>
            ))}
          </div>
        </div>
      </section>

      {/* ── signal path ── */}
      <section id="chain" className="mx-auto max-w-6xl scroll-mt-24 px-5 py-20">
        <motion.div {...fadeUp} className="mx-auto max-w-2xl text-center">
          <p className="text-[11px] font-semibold tracking-[0.16em] text-signal uppercase">
            The signal path
          </p>
          <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
            Every stage a real rack would have
          </h2>
          <p className="mt-4 text-base leading-7 text-muted-foreground">
            A single program bus, processed in order, metered end to end. Bypass
            any stage and the meters keep telling you the truth.
          </p>
        </motion.div>

        <motion.div
          {...fadeUp}
          transition={{ ...fadeUp.transition, delay: 0.08 }}
          className="mt-12 flex flex-wrap items-stretch justify-center gap-2"
        >
          {CHAIN.map((stage, i) => (
            <div key={stage.name} className="flex items-center gap-2">
              {i > 0 && (
                <span className="text-xs text-muted-foreground/50" aria-hidden>
                  →
                </span>
              )}
              <div className="card-layer group min-w-[128px] flex-1 rounded-xl border border-border/70 bg-card px-3.5 py-3 transition-all hover:-translate-y-0.5 hover:border-signal/30">
                <span className="flex size-8 items-center justify-center rounded-lg bg-foreground/6 text-foreground/80 transition-colors group-hover:bg-signal/10 group-hover:text-signal">
                  {stage.icon}
                </span>
                <p className="mt-2.5 text-[11px] font-semibold tracking-[0.1em] text-foreground/90 uppercase">
                  {stage.name}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{stage.desc}</p>
              </div>
            </div>
          ))}
        </motion.div>
      </section>

      {/* ── features ── */}
      <section id="features" className="scroll-mt-24 border-y border-border/60 bg-muted/25">
        <div className="mx-auto max-w-6xl px-5 py-20">
          <motion.div {...fadeUp} className="max-w-xl">
            <p className="text-[11px] font-semibold tracking-[0.16em] text-signal uppercase">
              The chain
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
              A major-market processor, not a plug-in
            </h2>
            <p className="mt-4 text-base leading-7 text-muted-foreground">
              Every stage a competitive station needs — and the metering to prove
              it. Attack times in milliseconds, ceilings in tenths of a dB,
              loudness in LUFS, deviation in percent.
            </p>
          </motion.div>

          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((f, i) => (
              <motion.article
                key={f.title}
                {...fadeUp}
                transition={{ ...fadeUp.transition, delay: 0.04 * i }}
                className="card-layer group rounded-xl border border-border/70 bg-card p-5 transition-all hover:-translate-y-0.5 hover:border-signal/25 hover:shadow-[0_2px_4px_rgba(16,24,40,0.05),0_18px_44px_-20px_rgba(16,24,40,0.28)]"
              >
                <span className="flex size-10 items-center justify-center rounded-lg bg-foreground/6 text-foreground/85 transition-colors group-hover:bg-signal/10 group-hover:text-signal">
                  {f.icon}
                </span>
                <h3 className="mt-4 text-sm font-semibold tracking-tight">{f.title}</h3>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">{f.body}</p>
              </motion.article>
            ))}
          </div>
        </div>
      </section>

      {/* ── metering spotlight ── */}
      <section id="metering" className="mx-auto max-w-6xl scroll-mt-24 px-5 py-20">
        <div className="grid items-center gap-12 lg:grid-cols-2">
          <motion.div {...fadeUp}>
            <p className="text-[11px] font-semibold tracking-[0.16em] text-signal uppercase">
              Loudness, measured properly
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
              Master the loudness,
              <br />
              not just the level
            </h2>
            <p className="mt-4 text-base leading-7 text-muted-foreground">
              Peak meters lie. Signalpath implements ITU-R BS.1770-4
              K-weighting in the browser: momentary and short-term LUFS,
              inter-sample true peak, and stereo correlation — with the EBU
              R128 −23 LUFS target drawn right on the history graph.
            </p>
            <ul className="mt-6 space-y-3">
              {[
                { icon: <Activity className="size-4" />, t: "Momentary & short-term LUFS", d: "400 ms and 3 s windows, updated continuously" },
                { icon: <Gauge className="size-4" />, t: "True peak (dBTP)", d: "Inter-sample peak estimation ahead of the encoder" },
                { icon: <BookOpenText className="size-4" />, t: "Target deviation", d: "Live delta against your −23 LUFS compliance target" },
              ].map((r) => (
                <li key={r.t} className="flex gap-3">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-signal/10 text-signal">
                    {r.icon}
                  </span>
                  <div>
                    <p className="text-sm font-semibold">{r.t}</p>
                    <p className="text-sm text-muted-foreground">{r.d}</p>
                  </div>
                </li>
              ))}
            </ul>
          </motion.div>

          <motion.div {...fadeUp} transition={{ ...fadeUp.transition, delay: 0.1 }}>
            <div className="panel rounded-2xl p-5">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold tracking-[0.18em] text-panel-mut uppercase">
                  Loudness · BS.1770-4
                </span>
                <span className="rounded-full bg-meter-ok/15 px-2 py-0.5 text-[9px] font-semibold text-meter-ok">
                  ±0.4 LU vs target
                </span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-4">
                <div>
                  <p className="text-[9px] font-semibold tracking-[0.14em] text-panel-mut uppercase">
                    Momentary
                  </p>
                  <p className="text-readout text-4xl font-semibold text-panel-fg">
                    −23.4
                    <span className="ml-1 text-xs font-normal text-panel-mut">LUFS</span>
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-[9px] font-semibold tracking-[0.14em] text-panel-mut uppercase">
                    Short-term
                  </p>
                  <p className="text-readout text-2xl font-medium text-panel-fg">
                    −22.9
                    <span className="ml-1 text-[10px] font-normal text-panel-mut">LUFS</span>
                  </p>
                </div>
              </div>
              {/* history mock */}
              <div className="panel-well mt-4 rounded-md p-2">
                <svg viewBox="0 0 320 64" className="h-16 w-full" preserveAspectRatio="none">
                  <line x1="0" y1="34" x2="320" y2="34" stroke="rgba(239,91,43,0.5)" strokeWidth="1" strokeDasharray="4 4" />
                  <polyline
                    fill="none"
                    stroke="#3ec48a"
                    strokeWidth="1.6"
                    points="0,38 20,35 40,40 60,33 80,36 100,30 120,35 140,31 160,38 180,34 200,29 220,36 240,32 260,37 280,33 300,35 320,31"
                  />
                </svg>
                <div className="mt-1 flex justify-between text-[8px] text-panel-mut">
                  <span>60 s ago</span>
                  <span>target −23</span>
                  <span>now</span>
                </div>
              </div>
              <div className="mt-4 grid grid-cols-3 gap-2">
                {[
                  { l: "True peak", v: "−1.2 dBTP" },
                  { l: "Correlation", v: "+0.82" },
                  { l: "Limiter GR", v: "−4.8 dB" },
                ].map((s) => (
                  <div key={s.l} className="panel-well rounded-md px-2 py-2">
                    <p className="text-[8px] font-semibold tracking-[0.12em] text-panel-mut uppercase">
                      {s.l}
                    </p>
                    <p className="text-readout mt-1 text-xs font-medium text-panel-fg">
                      {s.v}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ── encoder ── */}
      <section id="encoder" className="scroll-mt-24 border-y border-border/60 bg-muted/25">
        <div className="mx-auto grid max-w-6xl items-center gap-12 px-5 py-20 lg:grid-cols-2">
          <motion.div {...fadeUp} className="order-2 lg:order-1">
            <div className="card-layer overflow-hidden rounded-2xl border border-border/70 bg-card">
              <div className="flex items-center justify-between border-b border-border/60 px-5 py-3.5">
                <span className="flex items-center gap-2 text-[11px] font-semibold tracking-[0.12em] text-foreground/80 uppercase">
                  <Server className="size-4" />
                  Mount configuration
                </span>
                <span className="rounded-full bg-signal px-2 py-0.5 text-[9px] font-bold tracking-[0.14em] text-signal-fg uppercase">
                  On air
                </span>
              </div>
              <table className="w-full text-sm">
                <tbody className="divide-y divide-border/60">
                  {[
                    { k: "Endpoint", v: "stream.yourstation.fm:8000/live" },
                    { k: "Codec", v: "Opus · 48 kHz · 128 kbps" },
                    { k: "Measured", v: "127.4 kbps (live)" },
                    { k: "Uptime", v: "02:41:08" },
                    { k: "Metadata", v: "Nova Waves — Midnight Drive" },
                    { k: "Protocol", v: "Icecast 2 · source auth" },
                  ].map((r) => (
                    <tr key={r.k}>
                      <th className="w-36 px-5 py-2.5 text-left text-[10px] font-semibold tracking-[0.1em] text-muted-foreground uppercase">
                        {r.k}
                      </th>
                      <td className="text-readout px-5 py-2.5 text-xs text-foreground/90">
                        {r.v}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="border-t border-border/60 bg-muted/40 px-5 py-3 text-[11px] text-muted-foreground">
                Chunks are measured as they leave the encoder — you see the real
                bitrate on the wire, not the nominal one.
              </div>
            </div>
          </motion.div>

          <motion.div {...fadeUp} className="order-1 lg:order-2">
            <p className="text-[11px] font-semibold tracking-[0.16em] text-signal uppercase">
              The stream encoder
            </p>
            <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
              From the program bus to your listeners
            </h2>
            <p className="mt-4 text-base leading-7 text-muted-foreground">
              The processed output feeds a live encoder with production codecs —
              Opus for efficiency, AAC-LC for universal hardware decode. Save
              your mount once, push ICY now-playing metadata, and every session
              is timestamped in the broadcast log.
            </p>
            <dl className="mt-8 grid grid-cols-2 gap-4">
              {[
                { k: "Codecs", v: "Opus · AAC-LC" },
                { k: "Bitrates", v: "64 – 320 kbps" },
                { k: "Endpoints", v: "Icecast 2 · Shoutcast" },
                { k: "Metadata", v: "ICY now-playing" },
              ].map((s) => (
                <div key={s.k} className="rounded-xl border border-border/70 bg-card p-3.5">
                  <dt className="text-[10px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                    {s.k}
                  </dt>
                  <dd className="text-readout mt-1 text-sm font-semibold">{s.v}</dd>
                </div>
              ))}
            </dl>
          </motion.div>
        </div>
      </section>

      {/* ── steps ── */}
      <section className="mx-auto max-w-6xl px-5 py-20">
        <motion.div {...fadeUp} className="mx-auto max-w-xl text-center">
          <p className="text-[11px] font-semibold tracking-[0.16em] text-signal uppercase">
            Three steps to air
          </p>
          <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
            Arm it, shape it, stream it
          </h2>
        </motion.div>
        <div className="mt-12 grid gap-4 md:grid-cols-3">
          {[
            {
              n: "01",
              icon: <Mic2 className="size-5" />,
              t: "Arm a source",
              d: "Microphone, reference generator or a local file — audition the full chain before a single listener hears it.",
            },
            {
              n: "02",
              icon: <SlidersHorizontal className="size-5" />,
              t: "Shape with the chain",
              d: "EQ, multiband, AGC and limiter with live GR meters and BS.1770 loudness. Save any result as a preset.",
            },
            {
              n: "03",
              icon: <RadioTower className="size-5" />,
              t: "Go on air",
              d: "Point the encoder at your mount, hit connect, and watch uptime, measured bitrate and metadata live.",
            },
          ].map((s, i) => (
            <motion.div
              key={s.n}
              {...fadeUp}
              transition={{ ...fadeUp.transition, delay: 0.06 * i }}
              className="card-layer relative rounded-xl border border-border/70 bg-card p-5"
            >
              <span className="text-readout absolute top-5 right-5 text-2xl font-semibold text-foreground/10">
                {s.n}
              </span>
              <span className="flex size-10 items-center justify-center rounded-lg bg-signal/10 text-signal">
                {s.icon}
              </span>
              <h3 className="mt-4 text-sm font-semibold tracking-tight">{s.t}</h3>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">{s.d}</p>
            </motion.div>
          ))}
        </div>
      </section>

      {/* ── measured ── */}
      <section id="proof" className="scroll-mt-24 border-y border-border/60 bg-muted/25">
        <div className="mx-auto max-w-6xl px-5 py-20">
          <motion.div {...fadeUp} className="mx-auto max-w-2xl text-center">
            <ShieldCheck className="mx-auto size-6 text-signal" />
            <h2 className="mt-4 text-3xl font-bold tracking-tight sm:text-4xl">
              Measured, not claimed
            </h2>
            <p className="mt-4 text-base leading-7 text-muted-foreground">
              These figures come from the verification suite that runs against
              this build: filters, RDS framing, deviation and multiplex power
              are measured numerically, not asserted in a brochure.
            </p>
          </motion.div>
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {MEASURED.map((m, i) => (
              <motion.div
                key={m.v}
                {...fadeUp}
                transition={{ ...fadeUp.transition, delay: 0.05 * i }}
                className="card-layer rounded-xl border border-border/70 bg-card p-5"
              >
                <p className="text-readout text-2xl font-semibold text-signal">
                  {m.v}
                </p>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">
                  {m.l}
                </p>
              </motion.div>
            ))}
          </div>
          <motion.ul
            {...fadeUp}
            className="mx-auto mt-10 grid max-w-3xl gap-2 text-sm text-muted-foreground sm:grid-cols-2"
          >
            {[
              "RDS CRC-10 cross-checked against an independent serial implementation",
              "RDS groups decoded end to end through the real 57 kHz biphase path",
              "Composite ceiling held under 790 % demand with every sample finite",
              "BS.412 limit measured over the true 60 s window, sample-capped",
            ].map((t) => (
              <li key={t} className="flex gap-2">
                <Check className="mt-0.5 size-4 shrink-0 text-meter-ok" />
                {t}
              </li>
            ))}
          </motion.ul>
        </div>
      </section>

      {/* ── specification ── */}
      <section id="specs" className="mx-auto max-w-6xl scroll-mt-24 px-5 py-20">
        <motion.div {...fadeUp} className="mx-auto max-w-2xl text-center">
          <p className="text-[11px] font-semibold tracking-[0.16em] text-signal uppercase">
            Specification
          </p>
          <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">
            The whole chain, on paper
          </h2>
          <p className="mt-4 text-base leading-7 text-muted-foreground">
            One console, one clock, one truth: the processing you audition is
            the processing that reaches air.
          </p>
        </motion.div>
        <motion.dl
          {...fadeUp}
          className="mt-10 grid gap-x-12 sm:grid-cols-2"
        >
          {SPECS.map(([k, v]) => (
            <div
              key={k}
              className="flex items-baseline justify-between gap-6 border-b border-border/60 py-3.5"
            >
              <dt className="text-[10px] font-semibold tracking-[0.12em] text-muted-foreground uppercase">
                {k}
              </dt>
              <dd className="text-readout text-right text-xs font-medium text-foreground/90">
                {v}
              </dd>
            </div>
          ))}
        </motion.dl>
      </section>

      {/* ── CTA ── */}
      <section className="mx-auto max-w-6xl px-5 py-20">
        <motion.div
          {...fadeUp}
          className="panel relative overflow-hidden rounded-2xl px-6 py-14 text-center sm:px-12"
        >
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(70%_120%_at_50%_0%,oklch(0.645_0.19_32/16%),transparent)]"
          />
          <div className="relative">
            <Brand size={38} className="mx-auto" />
            <h2 className="mx-auto mt-6 max-w-2xl text-3xl font-bold tracking-tight text-panel-fg sm:text-4xl">
              Put a major-market chain on air today
            </h2>
            <p className="mx-auto mt-4 max-w-xl text-sm leading-6 text-panel-mut">
              Start the engine, audition your own source through the same chain
              that feeds the transmitter, and hear the difference before a
              single listener does.
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Button size="lg" asChild>
                <Link to="/auth?returnTo=/dashboard">
                  Open the console
                  <ArrowRight className="ml-2 size-4" />
                </Link>
              </Button>
              <Button
                size="lg"
                variant="outline"
                className="border-white/15 bg-white/5 text-panel-fg hover:bg-white/10"
                asChild
              >
                <Link to="/auth?returnTo=/dashboard">Create your station</Link>
              </Button>
            </div>
          </div>
        </motion.div>
      </section>

      {/* ── footer ── */}
      <footer className="border-t border-border/60">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-6 px-5 py-10 sm:flex-row">
          <Brand size={26} tagline="The on-air processor" />
          <nav className="flex flex-wrap items-center justify-center gap-6 text-sm text-muted-foreground">
            <a href="#chain" className="transition-colors hover:text-foreground">
              Signal path
            </a>
            <a href="#features" className="transition-colors hover:text-foreground">
              Features
            </a>
            <a href="#encoder" className="transition-colors hover:text-foreground">
              Encoder
            </a>
            <a href="#proof" className="transition-colors hover:text-foreground">
              Proof
            </a>
            <a href="#specs" className="transition-colors hover:text-foreground">
              Specification
            </a>
            <Link to="/auth?returnTo=/dashboard" className="transition-colors hover:text-foreground">
              Sign in
            </Link>
          </nav>
          <p className="text-xs text-muted-foreground">
            © {new Date().getFullYear()} Signalpath · Built for radio operators
          </p>
        </div>
      </footer>
    </motion.div>
  );
}
