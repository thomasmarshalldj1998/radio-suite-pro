"""Bus matrix: three sources in, three deliveries out.

Broadcast needs more than one output. The processed program bus goes to air
and to the stream encoder; the logger and the remote cue feed must be clean
and unclipped, so they are taken from the input mix *before* the duck and the
limiter. Taking a copy after processing and calling it "clean" is the mistake
this stage exists to avoid.

    bed  ─┐
    mic  ─┼─► Σ trim ─► program  (post-duck, post-trim, to air / stream)
    cart ─┘

    bed+mic (pre-duck) ─► logger trim ─► logger   (logging, compliance)
                       ─► cue trim    ─► cue      (remote VT / monitor)

Trims are interpolated across the block, so moving a fader or applying a preset
cannot step a sample. Buffers are preallocated; `render` writes into the same
lists every block and returns nothing, so the caller reads `program_l`,
`program_r`, `logger_l`, `logger_r`, `cue_l`, `cue_r` directly.
"""

from __future__ import annotations

from enum import IntEnum
from typing import Sequence

from automation_events import sanitize
from proc_dsp import clamp, db_to_lin, lin_to_db

__all__ = ["Bus", "BusRouter"]


class Bus(IntEnum):
    """Program sources that sum into air."""

    BED = 0
    MIC = 1
    CART = 2


_NUM_BUSES = len(Bus)
_PROGRAM = 0
_LOGGER = 1
_CUE = 2


class BusRouter:
    """Fixed matrix, preallocated buffers, no allocation in `render`."""

    def __init__(
        self,
        block_size: int = 1_024,
        program_trim_db: float = 0.0,
        logger_trim_db: float = 0.0,
        cue_trim_db: float = 0.0,
    ) -> None:
        self._gain = [1.0] * _NUM_BUSES
        self._target = [1.0] * _NUM_BUSES
        self._out_gain = [1.0, 1.0, 1.0]
        self._out_target = [db_to_lin(program_trim_db), db_to_lin(logger_trim_db), db_to_lin(cue_trim_db)]
        self.peak = 0.0
        self.clipped = 0
        self._allocate(max(1, int(block_size)))

    def _allocate(self, n: int) -> None:
        """Size every buffer to `n`. The only allocation this stage ever makes."""
        self.block_size = n
        self._bus_l = [[0.0] * n for _ in range(_NUM_BUSES)]
        self._bus_r = [[0.0] * n for _ in range(_NUM_BUSES)]
        self._clean_l = [0.0] * n
        self._clean_r = [0.0] * n
        self.program_l = [0.0] * n
        self.program_r = [0.0] * n
        self.logger_l = [0.0] * n
        self.logger_r = [0.0] * n
        self.cue_l = [0.0] * n
        self.cue_r = [0.0] * n
        # Rebuilt here rather than per block: `render` walks this tuple and
        # must not build one on the audio thread.
        self._outputs = (
            (_LOGGER, self.logger_l, self.logger_r),
            (_CUE, self.cue_l, self.cue_r),
        )

    # ── configuration (control thread) ─────────────────────────────────
    def ensure(self, n: int) -> None:
        """Grow to a larger block. Documented as the one allocation a block can cost."""
        if n > self.block_size:
            self._allocate(n)

    def set_trim(self, bus: Bus, gain_db: float) -> None:
        if not -60.0 <= gain_db <= 24.0:
            raise ValueError("bus trim must be -60…+24 dB")
        self._target[int(bus)] = db_to_lin(float(gain_db))

    def set_output_trim(self, name: str, gain_db: float) -> None:
        index = {"program": _PROGRAM, "logger": _LOGGER, "cue": _CUE}[name]
        self._out_target[index] = db_to_lin(clamp(float(gain_db), -60.0, 24.0))

    def trim_db(self, bus: Bus) -> float:
        return lin_to_db(self._gain[int(bus)])

    # ── audio thread ────────────────────────────────────────────────────
    def load(self, bus: Bus, left: Sequence[float], right: Sequence[float], n: int) -> None:
        """Stage one program source with its trim, interpolated across the block."""
        index = int(bus)
        bl = self._bus_l[index]
        br = self._bus_r[index]
        gain = self._gain[index]
        target = self._target[index]
        step = (target - gain) / n if n else 0.0
        for i in range(n):
            gain += step
            bl[i] = sanitize(left[i]) * gain
            br[i] = sanitize(right[i]) * gain
        self._gain[index] = target

    def load_clean(self, bed_l: Sequence[float], bed_r: Sequence[float],
                   mic_l: Sequence[float], mic_r: Sequence[float], n: int) -> None:
        """Stage the pre-duck input mix that feeds logger and cue."""
        clean_l = self._clean_l
        clean_r = self._clean_r
        for i in range(n):
            clean_l[i] = sanitize(bed_l[i]) + sanitize(mic_l[i])
            clean_r[i] = sanitize(bed_r[i]) + sanitize(mic_r[i])

    def render(self, n: int) -> None:
        """Sum program, then write logger and cue from the clean mix."""
        bed_l, mic_l, cart_l = self._bus_l
        bed_r, mic_r, cart_r = self._bus_r
        program_l = self.program_l
        program_r = self.program_r

        gain = self._out_gain[_PROGRAM]
        target = self._out_target[_PROGRAM]
        step = (target - gain) / n if n else 0.0
        peak = 0.0
        clipped = 0
        for i in range(n):
            gain += step
            yl = (bed_l[i] + mic_l[i] + cart_l[i]) * gain
            yr = (bed_r[i] + mic_r[i] + cart_r[i]) * gain
            program_l[i] = yl
            program_r[i] = yr
            a = yl if yl >= 0.0 else -yl
            b = yr if yr >= 0.0 else -yr
            if a > peak:
                peak = a
            if b > peak:
                peak = b
            if a > 1.0 or b > 1.0:
                clipped += 1
        self._out_gain[_PROGRAM] = target
        self.peak = peak
        self.clipped = clipped

        clean_l = self._clean_l
        clean_r = self._clean_r
        for index, out_l, out_r in self._outputs:
            gain = self._out_gain[index]
            target = self._out_target[index]
            step = (target - gain) / n if n else 0.0
            for i in range(n):
                gain += step
                out_l[i] = clean_l[i] * gain
                out_r[i] = clean_r[i] * gain
            self._out_gain[index] = target

    def bus(self, bus: Bus) -> tuple[list[float], list[float]]:
        index = int(bus)
        return self._bus_l[index], self._bus_r[index]
