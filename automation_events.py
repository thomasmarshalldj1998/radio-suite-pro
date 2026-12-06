"""Broadcast automation events and the lock-free bridge into the audio thread.

SignalPath renders blocks on a scheduler thread that must never block, allocate
or wait on a lock. Automation arrives from somewhere else entirely — OSC,
WebSocket, gRPC, or the console's REST bridge — in bursts that mean nothing at
sample rate: a track starts, a mic opens, a cart fires, a hard stop is booked
for the top of the hour. This module is the vocabulary and the pipe between
those two worlds, and nothing else:

    control thread                       audio thread
    ─────────────                        ────────────
    EventRing.emit(...)        ────►     EventRing.drain_into(buf, n)
    ParamSnapshot.stage/commit ────►     ParamSnapshot.read_into(values)
    Telemetry.snapshot()       ◄────     Telemetry.commit()   (automation_telemetry)

Both directions are single-producer/single-consumer and lock-free. CPython
stores a list element and updates an int without releasing the GIL, and the GIL
orders them, so a write index published *after* its slot is filled hands the
audio thread a complete event with no fence of our own. Nothing waits: a
producer that finds the ring full counts the drop and returns False, and
`overflows` is carried into telemetry so the automation layer can raise an
alarm instead of assuming it was heard.

The shapes are deliberately the ones a native port would keep: the ring is a
fixed array of pre-allocated slots with monotonic head/tail indices (atomics,
cache-line padded in C++), the parameter block is a seqlock over a flat double
array, and events are flat records with no references to anything that could
outlive a block.
"""

from __future__ import annotations

import math
from array import array
from enum import IntEnum

__all__ = [
    "DuckSource",
    "EventKind",
    "ParamId",
    "PARAM_COUNT",
    "AutomationEvent",
    "EventRing",
    "ParamSnapshot",
    "sanitize",
    "DENORMAL_FLOOR",
]

# Anything smaller than this is a denormal on its way to costing a hundred
# cycles an operation on x86; flush it to zero at the boundary instead.
DENORMAL_FLOOR = 1e-25

# A bus input beyond +24 dBFS is already broken; bounding it keeps a wild
# float (or an absurd trim) from poisoning the whole chain with Inf.
VALUE_LIMIT = 16.0


def sanitize(x: float) -> float:
    """NaN/Inf to zero, denormals flushed, wild values bounded.

    Two compares in the common case. The unpredictable branches only run for
    input that is already broken, which is exactly when a guard earns its
    cost. The reverb tails and slow envelope releases downstream are where
    denormals actually appear, so this is applied at the bus edge, not to
    every intermediate.
    """
    if x != x:  # NaN: every comparison below would be False
        return 0.0
    if -DENORMAL_FLOOR < x < DENORMAL_FLOOR:
        return 0.0
    # A wild but finite value is bounded. An infinity is not a level at all,
    # so it becomes silence rather than 24 dB of full-scale DC.
    if x > VALUE_LIMIT:
        return 0.0 if x == math.inf else VALUE_LIMIT
    if x < -VALUE_LIMIT:
        return 0.0 if x == -math.inf else -VALUE_LIMIT
    return x


class DuckSource(IntEnum):
    """Who is asking the bed to step back. One depth slot per source."""

    MIC = 0
    VT = 1
    CART = 2
    SEGUE = 3


class EventKind(IntEnum):
    """The automation vocabulary. Ids are stable: they cross a socket."""

    TRACK_START = 1
    TRACK_END = 2
    SEGUE_START = 3
    DUCK_ENGAGE = 4
    DUCK_RELEASE = 5
    CART_TRIGGER = 6
    HARD_STOP = 7
    NEWS_JOIN = 8
    MIC_OPEN = 9
    MIC_CLOSE = 10
    SHOW_MARK = 11
    # Appended, never renumbered: an old console that never sends RESUME keeps
    # working, and a new one can always undo a stop or a news join.
    RESUME = 12


class ParamId(IntEnum):
    """Slots in the coherent parameter block.

    Parameters live here rather than inside the processors because they change
    from the control thread and must be read as one consistent set: a preset
    that moves depth, attack and hold together must not be half-applied for a
    block.
    """

    DUCK_DEPTH_DB = 0
    DUCK_ATTACK_MS = 1
    DUCK_HOLD_MS = 2
    DUCK_RELEASE_MS = 3
    DUCK_FADE_MS = 4
    BED_LEVELING_DB = 5
    MIC_TRIM_DB = 6
    BED_TRIM_DB = 7
    CART_TRIM_DB = 8
    LOGGER_TRIM_DB = 9
    CUE_TRIM_DB = 10


PARAM_COUNT = len(ParamId)


class AutomationEvent:
    """One automation instruction: a flat record, pooled and reused.

    `at_sample` is the absolute sample position it should take effect at, or 0
    for "on the next block". Nothing here is a reference, so a queued event
    cannot keep a track object (or its buffers) alive on the audio thread.
    """

    __slots__ = (
        "kind",
        "at_sample",
        "source",
        "track_id",
        "depth_db",
        "hold_ms",
        "fade_ms",
        "value",
    )

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.kind = 0
        self.at_sample = 0
        self.source = 0
        self.track_id = 0
        self.depth_db = 0.0
        self.hold_ms = 0.0
        self.fade_ms = 0.0
        self.value = 0.0

    def copy_from(self, other: "AutomationEvent") -> None:
        self.kind = other.kind
        self.at_sample = other.at_sample
        self.source = other.source
        self.track_id = other.track_id
        self.depth_db = other.depth_db
        self.hold_ms = other.hold_ms
        self.fade_ms = other.fade_ms
        self.value = other.value

    def as_dict(self) -> dict[str, float | int]:
        return {name: getattr(self, name) for name in self.__slots__}


class EventRing:
    """Single-producer/single-consumer ring of pre-allocated events.

    The producer owns every slot from `_write` backwards, the consumer owns
    everything from `_read` forwards, and the two indices never touch the same
    slot at once. `publish` must not block: when the ring is full the event is
    dropped and counted, because a control thread that waits for the audio
    thread is a control thread that can deadlock the mixer.
    """

    __slots__ = ("_capacity", "_mask", "_slots", "_write", "_read", "overflows")

    def __init__(self, capacity: int = 256) -> None:
        # Power of two so the index wrap is a mask, not a modulo.
        size = 1 << max(3, (int(capacity) - 1).bit_length())
        self._capacity = size
        self._mask = size - 1
        self._slots = [AutomationEvent() for _ in range(size)]
        self._write = 0
        self._read = 0
        self.overflows = 0

    @property
    def capacity(self) -> int:
        return self._capacity

    @property
    def pending(self) -> int:
        return self._write - self._read

    def publish_fields(
        self,
        kind: int,
        *,
        at_sample: int = 0,
        source: int = 0,
        track_id: int = 0,
        depth_db: float = 0.0,
        hold_ms: float = 0.0,
        fade_ms: float = 0.0,
        value: float = 0.0,
    ) -> bool:
        """Control thread: fill the next slot, then publish it.

        The keyword dict is allocated here, on the producer. That is allowed:
        only the audio thread is forbidden from allocating.
        """
        if self._write - self._read >= self._capacity:
            self.overflows += 1
            return False
        slot = self._slots[self._write & self._mask]
        slot.kind = int(kind)
        slot.at_sample = int(at_sample)
        slot.source = int(source)
        slot.track_id = int(track_id)
        slot.depth_db = float(depth_db) if math.isfinite(depth_db) else 0.0
        slot.hold_ms = float(hold_ms) if math.isfinite(hold_ms) else 0.0
        slot.fade_ms = float(fade_ms) if math.isfinite(fade_ms) else 0.0
        slot.value = float(value) if math.isfinite(value) else 0.0
        self._write += 1  # publish: everything above is already in the slot
        return True

    def publish(self, event: AutomationEvent) -> bool:
        """Publish an event the caller already filled in."""
        if self._write - self._read >= self._capacity:
            self.overflows += 1
            return False
        self._slots[self._write & self._mask].copy_from(event)
        self._write += 1
        return True

    def drain_into(self, out: list[AutomationEvent], limit: int | None = None) -> int:
        """Audio thread: copy up to `limit` events into a pre-allocated list.

        `out` must already hold `limit` (or more) `AutomationEvent` instances;
        they are overwritten, never appended to, so no allocation happens here.
        """
        read = self._read
        write = self._write
        available = write - read
        count = available if limit is None else min(available, limit, len(out))
        for i in range(count):
            out[i].copy_from(self._slots[(read + i) & self._mask])
        self._read = read + count
        return count


class ParamSnapshot:
    """Coherent parameter block: written rarely, read every block.

    A seqlock. The writer bumps the sequence odd, copies its staging array over
    the live one with one C-level slice assignment, and bumps it even. The
    reader copies the live array one time and accepts the copy only if the
    sequence did not move, so it can never see half of an update. The fallback
    is the previous coherent set — an old preset for one block beats a spliced
    one.
    """

    __slots__ = ("_values", "_staging", "_seq")

    def __init__(self, count: int = PARAM_COUNT) -> None:
        self._values = array("d", [0.0]) * int(count)
        self._staging = array("d", [0.0]) * int(count)
        self._seq = 0

    def stage(self, param: int, value: float) -> None:
        number = float(value)
        self._staging[int(param)] = number if math.isfinite(number) else 0.0

    def stage_many(self, values: dict[int, float]) -> None:
        for param, value in values.items():
            self.stage(param, value)

    def commit(self) -> None:
        """Publish every staged value as one atomic set."""
        self._seq += 1  # odd: a write is in progress
        self._values[:] = self._staging
        self._seq += 1  # even: stable again

    def write(self, values: "dict[int, float]") -> None:
        self.stage_many(values)
        self.commit()

    def peek(self, param: int) -> float:
        """One slot, no coherence check: a single float read is atomic."""
        return self._values[int(param)]

    def read_into(self, out: array) -> bool:
        """Audio thread: fill `out` coherently. False means keep last values."""
        if self._seq & 1:
            return False
        before = self._seq
        out[:] = self._values
        return self._seq == before
