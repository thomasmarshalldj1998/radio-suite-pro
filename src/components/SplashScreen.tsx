import logo from "@/assets/logo.svg";
import { cn } from "@/lib/utils";

/**
 * Branded launch surface shown while the first route chunk loads.
 *
 * The markup deliberately mirrors the pre-JS splash in index.html and uses the
 * same class names from public/splash.css, so the two surfaces are one design
 * with one stylesheet. This component only provides the React Suspense
 * fallback (and the label); the static copy covers the window before modules
 * load. Kept dependency-free (CSS animation only) so it renders before the
 * audio engine, fonts or app providers start.
 */
export function SplashScreen({
  label = "Calibrating signal path",
  className,
}: {
  label?: string;
  className?: string;
}) {
  return (
    <div
      className={cn("splash-screen", className)}
      role="status"
      aria-label={`Signalpath — ${label}`}
    >
      <span aria-hidden className="splash-edge splash-edge-top" />
      <span aria-hidden className="splash-edge splash-edge-bottom" />

      <div className="splash-center">
        <div className="splash-mark">
          <span aria-hidden className="splash-mark-halo" />
          <img
            className="splash-logo"
            src={logo}
            width={88}
            height={88}
            alt=""
          />
        </div>

        <p className="splash-brand">Signalpath</p>
        <span aria-hidden className="splash-rule" />
        <p className="splash-eyebrow">Broadcast processor</p>
        <p className="splash-spec">FM · RDS · Streaming</p>

        <div className="splash-meter">
          <div className="splash-track">
            <span aria-hidden className="splash-bar" />
          </div>
          <div className="splash-status">
            <span aria-hidden className="splash-led" />
            {label}
          </div>
        </div>
      </div>

      <div className="splash-foot">
        <span>48 kHz · 32-bit float</span>
        <span aria-hidden className="splash-dash splash-optional" />
        <span className="splash-optional">signalpath.app</span>
      </div>
    </div>
  );
}
