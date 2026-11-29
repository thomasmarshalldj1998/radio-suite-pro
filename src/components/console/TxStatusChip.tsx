import { useEffect, useState } from "react";
import { Radio } from "lucide-react";
import { cn } from "@/lib/utils";
import { getRuntime, subscribeRuntime } from "@/lib/audio/runtime";
import { TX_BADGE_GLYPH, txBadge, type BadgeTone } from "@/lib/audio/stream-status";
import { formatUptime } from "@/lib/audio/encoder";

const TONE_CHIP: Record<BadgeTone, string> = {
  ok: "border-meter-ok/45 bg-meter-ok/10 text-meter-ok",
  busy: "border-signal/45 bg-signal/10 text-signal",
  warn: "border-amber-led/50 bg-amber-led/10 text-amber-led",
  err: "border-meter-hot/50 bg-meter-hot/10 text-meter-hot",
  idle: "border-rack-line bg-white/[0.02] text-rack-mut",
};

/**
 * Always-visible transmission state in the engine header.
 *
 * The stream deck lives three pages deep under DSP → Stream, so without this
 * chip the operator has no way to tell from the rack whether the source is on
 * air. It reads the same `StreamClientState` the deck does — one vocabulary,
 * one truth — and doubles as the shortcut back to the stream section.
 */
export function TxStatusChip({ onOpen }: { onOpen: () => void }) {
  const [snap, setSnap] = useState(() => {
    const r = getRuntime();
    return { onAir: r.onAir, tx: r.tx, kbps: r.stats.kbps };
  });
  /** Wall clock for the live uptime — read in an effect, never during render. */
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(
    () =>
      subscribeRuntime(() => {
        const r = getRuntime();
        setSnap({ onAir: r.onAir, tx: r.tx, kbps: r.stats.kbps });
      }),
    [],
  );

  const badge = txBadge(snap.tx.status, snap.tx.warning);
  const live = snap.onAir && badge.code === "LIVE";
  const label = snap.onAir ? badge.code : "OFF AIR";

  return (
    <button
      type="button"
      onClick={onOpen}
      title={
        snap.onAir
          ? `${snap.tx.mount || "source"} · ${snap.kbps.toFixed(1)} kbps${
              snap.tx.error ? ` · ${snap.tx.error}` : ""
            }`
          : "Open the stream transmission deck"
      }
      aria-label={`Stream ${label.toLowerCase()} — open the transmission deck`}
      className={cn(
        "glass-plate flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-[9px] font-bold tracking-[0.14em] whitespace-nowrap uppercase transition-colors sm:gap-2 sm:px-2.5 sm:tracking-[0.16em]",
        TONE_CHIP[badge.tone],
        live && "tx-live-sheen",
      )}
    >
      <span
        className={cn(
          "led size-1.5",
          badge.tone === "ok" && "led-on",
          badge.tone === "warn" && "led-warn",
          badge.tone === "err" && "led-hot",
          badge.tone === "busy" && "led-warn animate-pulse-live",
        )}
        aria-hidden
      />
      <Radio className="hidden size-3.5 opacity-80 sm:block" aria-hidden />
      <span className="text-readout">{TX_BADGE_GLYPH[badge.code]} {label}</span>
      {snap.onAir && snap.tx.since > 0 && (
        <span className="text-readout hidden text-[10px] font-medium tracking-normal text-white/70 xl:inline">
          {formatUptime(now - snap.tx.since)}
        </span>
      )}
    </button>
  );
}
