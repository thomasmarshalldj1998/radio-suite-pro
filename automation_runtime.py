"""The audio-thread automation loop, and the control facade that feeds it.

This is where the three pieces meet. One call per block:

    process_stereo(bed_l, bed_r, mic_l, mic_r, cart_l, cart_r)
        1. drain the event ring, applying anything due this block and holding
           scheduled events until their sample arrives
        2. read the coherent parameter block and apply it to duck and router
        3. duck the bed  (per-sample ramps, hard stop, optional leveling)
        4. route: program = bed + mic + cart; logger and cue from the clean mix
        5. meter, publish one coherent telemetry frame
        6. return program, logger and cue feeds for this block

Everything in the loop is bounded work with no locks, no allocation beyond the
block outputs every SignalPath stage already returns, and no dependence on the
control thread's timing: if automation stops talking, the last state simply
persists, and if the ring overflows the drop is counted and reported rather
than swallowed.

`AutomationControl` is the mirror image, for the thread that owns the socket or
the show clock. It validates, schedules, and publishes; it never touches audio
state directly.
"""

from __future__ import annotations

import math
from array import array

from automation_events import (
    PARAM_COUNT,
    AutomationEvent,
    DuckSource,
    EventKind,
    EventRing,
    ParamId,
    ParamSnapshot,
)
from automation_telemetry import Telemetry
from proc_bus_router import Bus, BusRouter
from proc_dsp import clamp
from proc_segue_duck import SegueDuck

__all__ = ["AutomationRuntime", "AutomationControl", "EVENT_CAPACITY", "DEFERRED_CAPACITY"]

EVENT_CAPACITY = 256
DEFERRED_CAPACITY = 64

class AutomationRuntime:
    """Owns the audio-thread state for broadcast automation and ducking."""

    def __init__(
        self,
        sample_rate: int = 48_000,
        block_size: int = 1_024,
        dead_air_s: float = 3.0,
    ) -> None:
        self.sample_rate = int(sample_rate)
        self.block_size = max(1, int(block_size))
        self.events = EventRing(EVENT_CAPACITY)
        self.params = ParamSnapshot(PARAM_COUNT)
        self.duck = SegueDuck(self.sample_rate)
        self.router = BusRouter(self.block_size)
        self.telemetry = Telemetry(self.sample_rate, dead_air_s=dead_air_s)

        # Audio-thread owned scratch: preallocated, reused every block.
        self._events = [AutomationEvent() for _ in range(EVENT_CAPACITY)]
        self._deferred = [AutomationEvent() for _ in range(DEFERRED_CAPACITY)]
        self._deferred_count = 0
        self._scratch = AutomationEvent()
        self._param_values = array("d", [0.0]) * PARAM_COUNT
        self._zero = [0.0] * self.block_size

        self._position = 0
        self._track_id = 0
        self._track_length = 0
        self._marks = 0
        self._deferred_overflows = 0
        self._buffer_grows = 0

        self._seed_params()

    def _seed_params(self) -> None:
        self.params.write(
            {
                ParamId.DUCK_DEPTH_DB: self.duck.depth_db,
                ParamId.DUCK_ATTACK_MS: self.duck.attack_ms,
                ParamId.DUCK_HOLD_MS: self.duck.hold_ms,
                ParamId.DUCK_RELEASE_MS: self.duck.release_ms,
                ParamId.DUCK_FADE_MS: self.duck.fade_ms,
                ParamId.BED_LEVELING_DB: self.duck.bed_leveling_db,
                ParamId.MIC_TRIM_DB: 0.0,
                ParamId.BED_TRIM_DB: 0.0,
                ParamId.CART_TRIM_DB: 0.0,
                ParamId.LOGGER_TRIM_DB: 0.0,
                ParamId.CUE_TRIM_DB: 0.0,
            }
        )

    # ── scheduling ──────────────────────────────────────────────────────
    def _defer(self, event: AutomationEvent) -> None:
        if self._deferred_count >= DEFERRED_CAPACITY:
            # A hard stop applied a block early beats one applied never.
            self._deferred_overflows += 1
            self._apply(event)
            return
        self._scratch.copy_from(event)
        index = self._deferred_count
        while index > 0 and self._deferred[index - 1].at_sample > self._scratch.at_sample:
            self._deferred[index].copy_from(self._deferred[index - 1])
            index -= 1
        self._deferred[index].copy_from(self._scratch)
        self._deferred_count += 1

    def _drain(self, n: int) -> None:
        block_end = self._position + n
        count = self.events.drain_into(self._events, EVENT_CAPACITY)
        for i in range(count):
            event = self._events[i]
            if event.at_sample > block_end:
                self._defer(event)
            else:
                self._apply(event)
        due = 0
        while due < self._deferred_count and self._deferred[due].at_sample <= block_end:
            self._apply(self._deferred[due])
            due += 1
        if due:
            for i in range(due, self._deferred_count):
                self._deferred[i - due].copy_from(self._deferred[i])
            self._deferred_count -= due

    def _apply(self, event: AutomationEvent) -> None:
        kind = event.kind
        source = event.source if 0 <= event.source < len(DuckSource) else 0
        depth = event.depth_db if event.depth_db > 0.0 else None
        # 0 means "latched": the source releases itself when its event does.
        hold = event.hold_ms

        if kind == EventKind.TRACK_START:
            self._track_id = event.track_id
            self._track_length = max(0, int(event.value * self.sample_rate))
            if depth is not None:
                self.duck.depth_db = clamp(depth, 0.0, 24.0)
        elif kind == EventKind.TRACK_END:
            self._track_id = 0
            self._track_length = 0
        elif kind == EventKind.SEGUE_START:
            # A segue always lifts again by itself, so an unspecified hold is
            # the configured one rather than "forever".
            self.duck.engage(DuckSource.SEGUE, depth, hold if hold > 0.0 else self.duck.hold_ms)
        elif kind == EventKind.DUCK_ENGAGE:
            self.duck.engage(DuckSource(source), depth, hold)
        elif kind == EventKind.DUCK_RELEASE:
            self.duck.release(DuckSource(source))
        elif kind == EventKind.CART_TRIGGER:
            self.duck.engage(DuckSource.CART, depth, hold if hold > 0.0 else 800.0)
        elif kind == EventKind.HARD_STOP:
            self.duck.hard_stop(event.fade_ms if event.fade_ms > 0.0 else None)
        elif kind == EventKind.NEWS_JOIN:
            # Bed straight out, every duck released: the mic owns the air.
            self.duck.hard_stop(event.fade_ms if event.fade_ms > 0.0 else None)
            self.duck.release_all()
        elif kind == EventKind.MIC_OPEN:
            # The mic duck is held by the mic, not by a stopwatch.
            self.duck.engage(DuckSource.MIC, depth, hold)
        elif kind == EventKind.MIC_CLOSE:
            self.duck.release(DuckSource.MIC)
        elif kind == EventKind.RESUME:
            # The way back from a hard stop or a news join: clear the stop and
            # let the ordinary release ramp bring the bed up.
            self.duck.resume()
        elif kind == EventKind.SHOW_MARK:
            self._marks += 1

    def _apply_params(self) -> None:
        if not self.params.read_into(self._param_values):
            return  # torn read: the previous coherent set keeps playing
        values = self._param_values
        duck = self.duck
        duck.depth_db = clamp(values[ParamId.DUCK_DEPTH_DB], 0.0, 24.0)
        duck.attack_ms = clamp(values[ParamId.DUCK_ATTACK_MS], 1.0, 2_000.0)
        duck.hold_ms = clamp(values[ParamId.DUCK_HOLD_MS], 0.0, 10_000.0)
        duck.release_ms = clamp(values[ParamId.DUCK_RELEASE_MS], 5.0, 5_000.0)
        duck.fade_ms = clamp(values[ParamId.DUCK_FADE_MS], 2.0, 100.0)
        duck.bed_leveling_db = clamp(values[ParamId.BED_LEVELING_DB], 0.0, 6.0)
        # Clamped here, not left to `set_trim`'s ValueError: this runs on the
        # audio thread, where an exception is a broken block, and the parameter
        # block is reachable from a socket.
        self.router.set_trim(Bus.MIC, clamp(values[ParamId.MIC_TRIM_DB], -60.0, 24.0))
        self.router.set_trim(Bus.BED, clamp(values[ParamId.BED_TRIM_DB], -60.0, 24.0))
        self.router.set_trim(Bus.CART, clamp(values[ParamId.CART_TRIM_DB], -60.0, 24.0))
        self.router.set_output_trim("logger", values[ParamId.LOGGER_TRIM_DB])
        self.router.set_output_trim("cue", values[ParamId.CUE_TRIM_DB])

    def _ensure_buffers(self, n: int) -> None:
        if n > self.block_size:
            self._buffer_grows += 1
            self.block_size = n
            self.router.ensure(n)
            self._zero = [0.0] * n

    # ── audio thread ────────────────────────────────────────────────────
    def process_stereo(
        self,
        bed_l,
        bed_r,
        mic_l=None,
        mic_r=None,
        cart_l=None,
        cart_r=None,
    ):
        """One block. Returns (program_l, program_r, logger_l, logger_r, cue_l, cue_r)."""
        n = min(len(bed_l), len(bed_r))
        if n == 0:
            return (
                self.router.program_l,
                self.router.program_r,
                self.router.logger_l,
                self.router.logger_r,
                self.router.cue_l,
                self.router.cue_r,
            )
        if n > self.block_size:
            self._ensure_buffers(n)

        zero = self._zero
        if mic_l is None:
            mic_l = mic_r = zero
        if cart_l is None:
            cart_l = cart_r = zero

        self._drain(n)
        self._apply_params()

        # Clean copy first: the logger and cue feeds are the pre-duck mix.
        self.router.load_clean(bed_l, bed_r, mic_l, mic_r, n)
        # `n` is min(len(bed_l), len(bed_r)) — the same truncation the duck
        # applies itself — so the inputs go in unsliced and uncopied.
        ducked_l, ducked_r = self.duck.process_stereo(bed_l, bed_r)
        self.router.load(Bus.BED, ducked_l, ducked_r, n)
        self.router.load(Bus.MIC, mic_l, mic_r, n)
        self.router.load(Bus.CART, cart_l, cart_r, n)
        self.router.render(n)

        self.telemetry.observe(
            self.router.program_l,
            self.router.program_r,
            self.router.bus(Bus.BED)[0],
            self.router.bus(Bus.BED)[1],
            self.duck,
            n,
            position=self._position,
            track_id=self._track_id,
            track_length=self._track_length,
            dropped=self.events.overflows + self._deferred_overflows,
        )
        self.telemetry.commit()

        self._position += n
        if self._track_length and self._position >= self._track_length:
            self._track_length = 0
            self._track_id = 0

        return (
            self.router.program_l,
            self.router.program_r,
            self.router.logger_l,
            self.router.logger_r,
            self.router.cue_l,
            self.router.cue_r,
        )

    # ── diagnostics ─────────────────────────────────────────────────────
    def state(self) -> dict[str, object]:
        return {
            "sample_rate": self.sample_rate,
            "block_size": self.block_size,
            "duck": self.duck.state(),
            "position_s": round(self._position / self.sample_rate, 3),
            "track_id": self._track_id,
            "marks": self._marks,
            "events_pending": self.events.pending,
            "events_dropped": self.events.overflows + self._deferred_overflows,
            "buffer_grows": self._buffer_grows,
        }


class AutomationControl:
    """Control-thread facade for OSC / WebSocket / gRPC / REST adapters.

    Every method returns False when the ring is full, so an adapter can surface
    the failure instead of assuming the instruction landed. Times are seconds;
    `at=None` means "the next block", anything else is scheduled against the
    audio clock and applied on the block that contains it.
    """

    def __init__(self, runtime: AutomationRuntime) -> None:
        self.rt = runtime

    # ── show ────────────────────────────────────────────────────────────
    def track_start(self, track_id: int, length_s: float = 0.0, segue_depth_db: float = 0.0, at: float | None = None) -> bool:
        return self.rt.events.publish_fields(
            EventKind.TRACK_START,
            at_sample=self._at(at),
            track_id=track_id,
            depth_db=segue_depth_db,
            value=length_s,
        )

    def track_end(self, at: float | None = None) -> bool:
        return self.rt.events.publish_fields(EventKind.TRACK_END, at_sample=self._at(at))

    def segue(self, depth_db: float = 0.0, hold_ms: float = 0.0, at: float | None = None) -> bool:
        return self.rt.events.publish_fields(
            EventKind.SEGUE_START, at_sample=self._at(at), depth_db=depth_db, hold_ms=hold_ms
        )

    def cart(self, hold_ms: float = 0.0, depth_db: float = 0.0) -> bool:
        return self.rt.events.publish_fields(
            EventKind.CART_TRIGGER, depth_db=depth_db, hold_ms=hold_ms
        )

    def mark(self, at: float | None = None) -> bool:
        """Log a show mark (spot out, ID, legal). Counted, never audible."""
        return self.rt.events.publish_fields(EventKind.SHOW_MARK, at_sample=self._at(at))

    # ── duck / mic ──────────────────────────────────────────────────────
    def duck(self, source: DuckSource, depth_db: float = 0.0, hold_ms: float = 0.0) -> bool:
        return self.rt.events.publish_fields(
            EventKind.DUCK_ENGAGE, source=int(source), depth_db=depth_db, hold_ms=hold_ms
        )

    def unduck(self, source: DuckSource) -> bool:
        return self.rt.events.publish_fields(EventKind.DUCK_RELEASE, source=int(source))

    def mic(self, opening: bool, depth_db: float = 0.0) -> bool:
        return self.rt.events.publish_fields(
            EventKind.MIC_OPEN if opening else EventKind.MIC_CLOSE, depth_db=depth_db
        )

    # ── emergency ───────────────────────────────────────────────────────
    def hard_stop(self, fade_ms: float = 0.0, at: float | None = None) -> bool:
        return self.rt.events.publish_fields(
            EventKind.HARD_STOP, at_sample=self._at(at), fade_ms=fade_ms
        )

    def news_join(self, fade_ms: float = 0.0, at: float | None = None) -> bool:
        return self.rt.events.publish_fields(
            EventKind.NEWS_JOIN, at_sample=self._at(at), fade_ms=fade_ms
        )

    def resume(self, at: float | None = None) -> bool:
        """Lift a hard stop or news join. The bed returns at the release time."""
        return self.rt.events.publish_fields(EventKind.RESUME, at_sample=self._at(at))

    # ── parameters ──────────────────────────────────────────────────────
    def set_param(self, param: ParamId, value: float) -> None:
        self.rt.params.stage(param, value)
        self.rt.params.commit()

    def set_params(self, values: dict[ParamId, float]) -> None:
        self.rt.params.stage_many(values)
        self.rt.params.commit()

    def params(self) -> dict[str, float]:
        """The committed parameter block, keyed by slot name, for read-back.

        Control-thread side: an unset slot reports the value the block already
        holds, so a console can show the whole set around the two fields it
        changed.
        """
        values = array("d", [0.0]) * PARAM_COUNT
        self.rt.params.read_into(values)
        return {
            ParamId(index).name.lower(): round(values[index], 3)
            for index in range(PARAM_COUNT)
        }

    # ── telemetry back to the UI ────────────────────────────────────────
    def state(self) -> dict[str, float | int | str]:
        return self.rt.telemetry.snapshot()

    def diagnostics(self) -> dict[str, object]:
        return self.rt.state()

    def _at(self, seconds: float | None) -> int:
        if seconds is None or not math.isfinite(seconds):
            return 0
        return max(0, int(round(seconds * self.rt.sample_rate)))
