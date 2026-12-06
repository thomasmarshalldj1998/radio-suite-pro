"""Segue and voice-track ducking for the music/bed bus.

A broadcast bed duck is not a compressor: it has a declared depth, a declared
attack, a hold, and a release, and the operator can hear all four. This stage
implements exactly that, owned by automation events rather than by a detector,
so a VT open, a cart and a segue all duck by the amount they asked for.

    target_gain = 10^(−max(active depths)/20)     (1.0 when nothing is active)
    gain        = linear ramp from its current value to target_gain
    output      = bed × gain × optional slow bed leveling

Every move is a per-sample linear ramp whose step is recomputed at the start of
the move from the distance left *and* the requested time, so an 80 ms duck is
80 ms whether it is 6 dB or 14 dB deep, and re-triggering a releasing duck
reverses direction without a step. That is the whole click-free argument:
there is no path through this class that writes a gain discontinuity, and the
hard stop is just the same ramp with a shorter time.

Rapid triggers need no special case. Sources arbitrate by depth (deepest wins),
so a cart firing under a mic duck cannot raise the bed, and releasing the cart
cannot lift the mic duck. Hold timers are per source, so a cart releases itself
while a mic stays down until the mic actually closes.

The only per-block allocation is the returned output block, the same contract
every stage in this tree keeps; all filter, timer and leveling state is
preallocated in `reset()`.
"""

from __future__ import annotations

import math
from typing import Sequence

from automation_events import DENORMAL_FLOOR, DuckSource
from proc_dsp import clamp, copy_stereo, db_to_lin, lin_to_db

__all__ = ["SegueDuck", "STATE_NAMES", "STATE_IDLE", "STATE_ATTACK", "STATE_DUCKED", "STATE_RELEASE", "STATE_STOPPED"]

STATE_IDLE = 0
STATE_ATTACK = 1
STATE_DUCKED = 2
STATE_RELEASE = 3
STATE_STOPPED = 4

STATE_NAMES = ("idle", "attack", "ducked", "release", "stopped")


class SegueDuck:
    """Bed ducking driven by automation, with a broadcast-safe hard stop."""

    def __init__(
        self,
        sample_rate: int = 48_000,
        enabled: bool = True,
        depth_db: float = 10.0,
        attack_ms: float = 80.0,
        hold_ms: float = 1_200.0,
        release_ms: float = 600.0,
        fade_ms: float = 8.0,
        bed_leveling_db: float = 0.0,
        leveling_target_db: float = -18.0,
    ) -> None:
        if not 0.0 <= depth_db <= 24.0:
            raise ValueError("duck depth must be 0–24 dB")
        if not 1.0 <= attack_ms <= 2_000.0:
            raise ValueError("attack must be 1–2000 ms")
        if not 0.0 <= hold_ms <= 10_000.0:
            raise ValueError("hold must be 0–10000 ms")
        if not 5.0 <= release_ms <= 5_000.0:
            raise ValueError("release must be 5–5000 ms")
        if not 2.0 <= fade_ms <= 100.0:
            raise ValueError("hard-stop fade must be 2–100 ms")
        if not 0.0 <= bed_leveling_db <= 6.0:
            raise ValueError("bed leveling must be 0–6 dB")
        self.sample_rate = int(sample_rate)
        self.enabled = bool(enabled)
        self.depth_db = float(depth_db)
        self.attack_ms = float(attack_ms)
        self.hold_ms = float(hold_ms)
        self.release_ms = float(release_ms)
        self.fade_ms = float(fade_ms)
        self.bed_leveling_db = float(bed_leveling_db)
        self.leveling_target_db = float(leveling_target_db)
        self.reset()

    # ── configuration / state ───────────────────────────────────────────
    def reset(self) -> None:
        fs = self.sample_rate
        sources = len(DuckSource)
        self._active = [False] * sources
        self._depth = [0.0] * sources
        self._hold = [0] * sources
        self._stopped = False
        self._gain = 1.0
        self._target = 1.0
        self._ramp_step = 0.0
        self._gain_db = 0.0
        self._state = STATE_IDLE

        # Gentle bed leveling: only ever reduces, and slowly, so it cannot
        # fight the operator's fader or pump on a snare.
        self._level_gain = 1.0
        self._level_db_env = self.leveling_target_db
        self._level_gain_db = 0.0

    def _effective_depth(self) -> float:
        depth = 0.0
        for i in range(len(self._active)):
            if self._active[i] and self._depth[i] > depth:
                depth = self._depth[i]
        return depth

    def _retarget(self) -> None:
        """Recompute the gain target and the ramp slope that reaches it.

        The slope is distance/time, so the move always takes exactly the
        configured time regardless of where it starts — the property a
        cue-sheet and a VT editor both assume.
        """
        depth = self._effective_depth()
        if self._stopped:
            target = 0.0
        elif depth > 0.0:
            target = db_to_lin(-depth)
        else:
            target = 1.0
        if target == self._target:
            return
        if self._stopped and target < self._gain:
            time_ms = self.fade_ms
        elif target < self._gain:
            time_ms = self.attack_ms
        else:
            time_ms = self.release_ms
        self._target = target
        samples = max(1, int(round(time_ms * self.sample_rate / 1000.0)))
        self._ramp_step = abs(target - self._gain) / samples

    # ── automation API (called from the audio thread's event dispatch) ──
    def engage(self, source: DuckSource, depth_db: float | None = None, hold_ms: float | None = None) -> None:
        """Duck for `source`. `hold_ms` releases it automatically; 0 latches."""
        index = int(source)
        self._active[index] = True
        self._depth[index] = self.depth_db if depth_db is None else clamp(float(depth_db), 0.0, 24.0)
        hold = self.hold_ms if hold_ms is None else float(hold_ms)
        self._hold[index] = max(0, int(round(clamp(hold, 0.0, 10_000.0) * self.sample_rate / 1000.0)))
        self._retarget()

    def release(self, source: DuckSource) -> None:
        index = int(source)
        self._active[index] = False
        self._hold[index] = 0
        self._retarget()

    def release_all(self) -> None:
        for i in range(len(self._active)):
            self._active[i] = False
            self._hold[i] = 0
        self._retarget()

    def hard_stop(self, fade_ms: float | None = None) -> None:
        """Take the bed to true silence and hold it there (news join, EAS).

        The fade is short but never a cut: the ramp still steps by a fraction
        of full scale per sample, so a stop half-way through a bar is inaudible
        apart from the intended fast fade.
        """
        if fade_ms is not None:
            self.fade_ms = clamp(float(fade_ms), 2.0, 100.0)
        self._stopped = True
        self._retarget()

    def resume(self) -> None:
        self._stopped = False
        self._retarget()

    # ── processing ──────────────────────────────────────────────────────
    def _advance_holds(self, n: int) -> bool:
        expired = False
        for i in range(len(self._hold)):
            if self._hold[i]:
                self._hold[i] -= n
                if self._hold[i] <= 0:
                    self._hold[i] = 0
                    self._active[i] = False
                    expired = True
        return expired

    def _level_block(self, left: Sequence[float], right: Sequence[float], n: int) -> tuple[float, float]:
        """Slow bed leveling, updated once per block and ramped across it.

        Block-rate gain changes are only inaudible if they are also smoothed
        across the block, hence the returned slope rather than a constant.
        """
        total = 0.0
        for i in range(n):
            xl = left[i]
            xr = right[i]
            total += xl * xl + xr * xr
        mean_square = total / (2.0 * n)
        level_db = lin_to_db(math.sqrt(mean_square))
        # One update per block, so the one-pole coefficient has to be derived
        # from the block length — otherwise the leveler's 250 ms constant
        # becomes 250 ms per block and it stops responding to anything.
        fs = self.sample_rate
        env_coef = 1.0 - math.exp(-n / max(1.0, 0.25 * fs))
        smooth_coef = 1.0 - math.exp(-n / max(1.0, 0.15 * fs))
        self._level_db_env += (level_db - self._level_db_env) * env_coef
        wanted_db = clamp(self.leveling_target_db - self._level_db_env, -self.bed_leveling_db, 0.0)
        target = db_to_lin(wanted_db)
        previous = self._level_gain
        self._level_gain += (target - self._level_gain) * smooth_coef
        return self._level_gain, (self._level_gain - previous) / n

    def process_stereo(
        self, left: Sequence[float], right: Sequence[float]
    ) -> tuple[list[float], list[float]]:
        n = min(len(left), len(right))
        if n == 0:
            return [], []
        if not self.enabled:
            # Bypass must be exact, and must not advance a single ramp sample.
            return copy_stereo(left[:n], right[:n])

        if self._advance_holds(n):
            self._retarget()

        level = 1.0
        level_step = 0.0
        if self.bed_leveling_db > 0.0 and not self._stopped:
            # `n` is already min(len(left), len(right)), so no slice is needed.
            level, level_step = self._level_block(left, right, n)

        out_l = [0.0] * n
        out_r = [0.0] * n
        gain = self._gain
        target = self._target
        step = self._ramp_step
        floor = DENORMAL_FLOOR
        for i in range(n):
            # Snap onto the target within a −240 dB residue: the ramp must
            # actually arrive, or a hard stop leaves a denormal instead of
            # true silence and a duck never reads back as exactly 0 dB.
            if gain < target:
                gain += step
                if gain > target - 1e-12:
                    gain = target
            elif gain > target:
                gain -= step
                if gain < target + 1e-12:
                    gain = target
            if level_step:
                level += level_step

            xl = left[i]
            xr = right[i]
            # Bus-edge guard: a NaN from a decoder or a denormal from a reverb
            # tail must not reach the limiter or the encoders.
            if xl != xl:
                xl = 0.0
            elif -floor < xl < floor:
                xl = 0.0
            if xr != xr:
                xr = 0.0
            elif -floor < xr < floor:
                xr = 0.0

            gain_total = gain * level
            out_l[i] = xl * gain_total
            out_r[i] = xr * gain_total

        self._gain = gain
        self._level_gain = level
        self._gain_db = lin_to_db(gain)
        self._level_gain_db = lin_to_db(level)
        self._state = self._classify()
        return out_l, out_r

    def _classify(self) -> int:
        if self._stopped:
            return STATE_STOPPED
        if self._gain > self._target + 1e-4:
            return STATE_ATTACK
        if self._gain < self._target - 1e-4:
            return STATE_RELEASE
        if self._target < 1.0:
            return STATE_DUCKED
        return STATE_IDLE

    # ── telemetry ───────────────────────────────────────────────────────
    @property
    def state_id(self) -> int:
        return self._state

    @property
    def state_name(self) -> str:
        return STATE_NAMES[self._state]

    @property
    def ducked(self) -> bool:
        return self._state in (STATE_ATTACK, STATE_DUCKED)

    @property
    def target_depth_db(self) -> float:
        """Depth currently requested: the target, not the instantaneous gain."""
        return 0.0 if self._target >= 1.0 else -lin_to_db(self._target)

    @property
    def gain_db(self) -> float:
        return self._gain_db

    @property
    def level_gain_db(self) -> float:
        return self._level_gain_db

    @property
    def hold_remaining_ms(self) -> float:
        return max(self._hold) * 1000.0 / self.sample_rate

    def state(self) -> dict[str, float | bool | str]:
        return {
            "enabled": self.enabled,
            "state": self.state_name,
            "ducked": self.ducked,
            "target_depth_db": round(self.target_depth_db, 2),
            "gain_db": round(self._gain_db, 2),
            "level_gain_db": round(self._level_gain_db, 2),
            "hold_remaining_ms": round(self.hold_remaining_ms, 1),
            "attack_ms": self.attack_ms,
            "hold_ms": self.hold_ms,
            "release_ms": self.release_ms,
            "stopped": self._stopped,
        }
