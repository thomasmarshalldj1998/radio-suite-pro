"""Telemetry from the audio thread back to automation, without a lock.

The automation UI and any remote VT client poll at 5–10 Hz. The audio thread
must not care about that rate, must not block on a reader, and must not hand
out a half-updated frame: a UI that shows "ducked, −12 dB, 4.2 s remaining"
computed from two different blocks is worse than one that updates a little
late.

A seqlock over one flat double array, published once per block:

    audio:  observe(...) fills _live          (audio-owned, never read outside)
            commit() bumps seq odd, memcpy _live → _values, bumps seq even
    reader: snapshot() copies _values, retries if seq moved

Everything the readers want is derived here rather than in the processors:
BS.1770 momentary and short-term loudness from 100 ms energy buckets, an
inter-sample true-peak estimate, dead-air detection with the same envelope and
hold as the silence gate, and the duck's own state. Cost is four biquads and
one bucket close per 100 ms, which is the cheapest honest loudness measure
available in this tree.
"""

from __future__ import annotations

import time
from array import array
from typing import Sequence

from automation_events import DENORMAL_FLOOR
from proc_dsp import cubic, db_to_lin, lin_to_db
from proc_segue_duck import STATE_NAMES
from stream_encoder_core import k_weighting, lufs_from_mean_square

__all__ = ["Telemetry", "FIELDS"]

# Momentary loudness is a 400 ms window, short-term 3 s (ITU-R BS.1770-4).
BUCKET_S = 0.1
BUCKETS_3S = 30
BUCKETS_400MS = 4

FIELDS = (
    "lufs_momentary",
    "lufs_short_term",
    "true_peak_db",
    "program_peak_db",
    "bed_peak_db",
    "duck_gain_db",
    "duck_depth_db",
    "duck_hold_ms",
    "duck_state",
    "silence_s",
    "silent",
    "dead_air",
    "position_s",
    "track_remaining_s",
    "track_id",
    "clipped",
    "events_dropped",
    "blocks",
)

_IDX = {name: i for i, name in enumerate(FIELDS)}
# duck_state is an enum index, converted to a name by snapshot(); every other
# field listed here is an integer count or flag that must not be rounded.
_INT_FIELDS = {"silent", "dead_air", "track_id", "clipped", "events_dropped", "blocks"}

SILENCE_THRESHOLD_DB = -60.0
TRUE_PEAK_DECAY_DB_PER_S = 12.0


class Telemetry:
    """Meters and state for the automation layer, published once per block."""

    def __init__(
        self,
        sample_rate: int = 48_000,
        dead_air_s: float = 3.0,
        silence_hold_ms: float = 500.0,
    ) -> None:
        self.sample_rate = int(sample_rate)
        self.dead_air_s = float(dead_air_s)
        self.silence_hold_ms = float(silence_hold_ms)
        self._live = array("d", [0.0]) * len(FIELDS)
        self._values = array("d", [0.0]) * len(FIELDS)
        self._seq = 0
        self._started_at = time.time()
        self.reset()

    def reset(self) -> None:
        fs = self.sample_rate
        self._live[:] = array("d", [0.0]) * len(FIELDS)
        self._live[_IDX["duck_state"]] = 0.0
        self._live[_IDX["lufs_momentary"]] = -120.0
        self._live[_IDX["lufs_short_term"]] = -120.0
        self._live[_IDX["true_peak_db"]] = -120.0
        self._live[_IDX["program_peak_db"]] = -120.0
        self._live[_IDX["bed_peak_db"]] = -120.0
        self._live[_IDX["silent"]] = 1.0
        self._live[_IDX["dead_air"]] = 1.0

        self._shelf_l, self._hpf_l = k_weighting(fs)
        self._shelf_r, self._hpf_r = k_weighting(fs)
        self._bucket_len = max(1, int(round(BUCKET_S * fs)))
        self._buckets = [0.0] * BUCKETS_3S
        self._bucket_pos = 0
        self._buckets_filled = 0
        self._bucket_l = 0.0
        self._bucket_r = 0.0
        self._bucket_count = 0
        self._sum3 = 0.0

        self._silence_hold = max(0, int(round(self.silence_hold_ms * fs / 1000.0)))
        self._hold_left = 0
        self._silence_s = 0.0
        self._silent = True
        self._threshold = db_to_lin(SILENCE_THRESHOLD_DB)

        self._tp_hold = 0.0
        self._tp_a_l = self._tp_b_l = 0.0
        self._tp_a_r = self._tp_b_r = 0.0
        self._blocks = 0

    # ── audio thread ────────────────────────────────────────────────────
    def _close_bucket(self) -> None:
        count = self._bucket_count
        energy = (self._bucket_l + self._bucket_r) / (2.0 * count) if count else 0.0
        pos = self._bucket_pos
        old = self._buckets[pos]
        self._buckets[pos] = energy
        self._sum3 += energy - old
        self._bucket_pos = (pos + 1) % BUCKETS_3S
        if self._buckets_filled < BUCKETS_3S:
            self._buckets_filled += 1
        self._bucket_l = 0.0
        self._bucket_r = 0.0
        self._bucket_count = 0

    def observe(
        self,
        program_l: Sequence[float],
        program_r: Sequence[float],
        bed_l: Sequence[float],
        bed_r: Sequence[float],
        duck,
        n: int,
        position: int = 0,
        track_id: int = 0,
        track_length: int = 0,
        dropped: int = 0,
    ) -> None:
        """Meter one block. Writes only `_live`; `commit()` publishes it."""
        if n <= 0:
            return
        live = self._live
        hpf_l = self._hpf_l
        hpf_r = self._hpf_r
        shelf_l = self._shelf_l
        shelf_r = self._shelf_r
        floor = DENORMAL_FLOOR
        bucket_len = self._bucket_len

        peak = 0.0
        bed_peak = 0.0
        tp = 0.0
        clipped = 0
        bucket_l = self._bucket_l
        bucket_r = self._bucket_r
        bucket_count = self._bucket_count
        a_l, b_l = self._tp_a_l, self._tp_b_l
        a_r, b_r = self._tp_a_r, self._tp_b_r

        for i in range(n):
            xl = program_l[i]
            xr = program_r[i]
            if xl != xl or -floor < xl < floor:
                xl = 0.0
            if xr != xr or -floor < xr < floor:
                xr = 0.0

            al = xl if xl >= 0.0 else -xl
            ar = xr if xr >= 0.0 else -xr
            if al > peak:
                peak = al
            if ar > peak:
                peak = ar
            if al > 1.0 or ar > 1.0:
                clipped += 1

            bl = bed_l[i]
            br = bed_r[i]
            if bl != bl:
                bl = 0.0
            else:
                if bl < 0.0:
                    bl = -bl
                if bl > bed_peak:
                    bed_peak = bl
            if br != br:
                br = 0.0
            else:
                if br < 0.0:
                    br = -br
                if br > bed_peak:
                    bed_peak = br

            # Inter-sample peak: Catmull-Rom through the two previous samples
            # and this one, sampled at the midpoint. Cheaper than 4× oversampled
            # FIR and close enough to warn about codec overshoot.
            if i:
                est_l = cubic(a_l, b_l, xl, xl, 0.5)
                est_r = cubic(a_r, b_r, xr, xr, 0.5)
                if est_l < 0.0:
                    est_l = -est_l
                if est_r < 0.0:
                    est_r = -est_r
                if est_l > tp:
                    tp = est_l
                if est_r > tp:
                    tp = est_r
            a_l, b_l = b_l, xl
            a_r, b_r = b_r, xr
            if al > tp:
                tp = al
            if ar > tp:
                tp = ar

            kl = hpf_l.process(shelf_l.process(xl))
            kr = hpf_r.process(shelf_r.process(xr))
            bucket_l += kl * kl
            bucket_r += kr * kr
            bucket_count += 1
            if bucket_count >= bucket_len:
                self._bucket_l = bucket_l
                self._bucket_r = bucket_r
                self._bucket_count = bucket_count
                self._close_bucket()
                bucket_l = 0.0
                bucket_r = 0.0
                bucket_count = 0

        self._tp_a_l, self._tp_b_l = a_l, b_l
        self._tp_a_r, self._tp_b_r = a_r, b_r
        self._bucket_l = bucket_l
        self._bucket_r = bucket_r
        self._bucket_count = bucket_count

        # True peak holds with a 12 dB/s fall, so a lone overshoot stays
        # readable for a few seconds instead of flickering for one block.
        decay = db_to_lin(-TRUE_PEAK_DECAY_DB_PER_S * n / self.sample_rate)
        self._tp_hold = max(tp, self._tp_hold * decay)
        live[_IDX["true_peak_db"]] = lin_to_db(self._tp_hold)

        # Dead air: peak envelope plus hold, exactly the gate's law.
        if peak > self._threshold:
            self._silent = False
            self._silence_s = 0.0
            self._hold_left = self._silence_hold
        elif self._hold_left > 0:
            self._hold_left -= n
            if self._hold_left < 0:
                self._hold_left = 0
        else:
            self._silent = True
            self._silence_s += n / self.sample_rate

        # Loudness: momentary over the last four 100 ms buckets, short-term
        # over all thirty. Both wait until their window is actually full.
        if self._buckets_filled >= BUCKETS_400MS:
            moment = 0.0
            for k in range(1, BUCKETS_400MS + 1):
                moment += self._buckets[(self._bucket_pos - k) % BUCKETS_3S]
            live[_IDX["lufs_momentary"]] = max(
                -120.0, lufs_from_mean_square(moment / BUCKETS_400MS)
            )
        if self._buckets_filled >= BUCKETS_3S:
            live[_IDX["lufs_short_term"]] = max(
                -120.0, lufs_from_mean_square(self._sum3 / BUCKETS_3S)
            )

        live[_IDX["program_peak_db"]] = lin_to_db(peak)
        live[_IDX["bed_peak_db"]] = lin_to_db(bed_peak)
        live[_IDX["duck_gain_db"]] = duck.gain_db
        live[_IDX["duck_depth_db"]] = duck.target_depth_db
        live[_IDX["duck_hold_ms"]] = duck.hold_remaining_ms
        live[_IDX["duck_state"]] = float(duck.state_id)
        live[_IDX["silence_s"]] = self._silence_s
        live[_IDX["silent"]] = 1.0 if self._silent else 0.0
        live[_IDX["dead_air"]] = 1.0 if self._silence_s >= self.dead_air_s else 0.0
        live[_IDX["position_s"]] = (position + n) / self.sample_rate
        live[_IDX["track_remaining_s"]] = (
            max(0.0, (track_length - position - n) / self.sample_rate) if track_length > 0 else 0.0
        )
        live[_IDX["track_id"]] = float(track_id)
        live[_IDX["clipped"]] = float(clipped)
        live[_IDX["events_dropped"]] = float(dropped)
        self._blocks += 1
        live[_IDX["blocks"]] = float(self._blocks)

    def commit(self) -> None:
        """Publish `_live` as one coherent frame. Called at the end of the block."""
        self._seq += 1  # odd: a write is in progress
        self._values[:] = self._live
        self._seq += 1  # even: stable

    # ── control thread ──────────────────────────────────────────────────
    def snapshot(self) -> dict[str, float | int | str]:
        """Latest coherent frame, for the automation UI or a remote VT client."""
        values = array("d", self._values)
        for _ in range(4):
            before = self._seq
            if before & 1:
                continue
            values = array("d", self._values)
            if self._seq == before:
                break
        out: dict[str, float | int | str] = {}
        for name, index in _IDX.items():
            value = values[index]
            if name == "duck_state":
                out[name] = STATE_NAMES[int(value)] if 0 <= int(value) < len(STATE_NAMES) else "idle"
            elif name in _INT_FIELDS:
                out[name] = int(value)
            else:
                out[name] = round(value, 2)
        out["uptime_s"] = round(time.time() - self._started_at, 1)
        out["sequence"] = self._seq
        return out

    @property
    def sequence(self) -> int:
        return self._seq
