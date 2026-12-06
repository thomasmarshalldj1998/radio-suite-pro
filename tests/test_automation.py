#!/usr/bin/env python3
"""SignalPath automation and segue-ducking verification.

    python3 tests/test_automation.py

Covers the event bridge, the parameter seqlock, the duck envelopes (timing,
click-free ramps, overlap arbitration, hard stop), the bus matrix and the
telemetry frame, then runs the whole path end to end through
`AutomationRuntime`. Prints "N checks passed, M failed." and exits non-zero.
"""

from __future__ import annotations

import math
import os
import sys
import threading
import traceback
from array import array

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from automation_events import (  # noqa: E402
    AutomationEvent,
    DuckSource,
    EventKind,
    EventRing,
    ParamId,
    ParamSnapshot,
    sanitize,
)
from automation_runtime import AutomationControl, AutomationRuntime  # noqa: E402
from automation_telemetry import Telemetry  # noqa: E402
from proc_bus_router import Bus, BusRouter  # noqa: E402
from proc_dsp import db_to_lin  # noqa: E402
from proc_segue_duck import SegueDuck  # noqa: E402

FS = 48_000
PASSED = 0
FAILED = 0


def check(name: str, ok: bool, detail: object = "") -> None:
    global PASSED, FAILED
    if ok:
        PASSED += 1
    else:
        FAILED += 1
        print(f"FAIL {name}" + (f" — {detail}" if detail != "" else ""))


def dc(value: float, n: int) -> list[float]:
    return [value] * n


def max_step(values: list[float]) -> float:
    return max((abs(values[i] - values[i - 1]) for i in range(1, len(values))), default=0.0)


def run_blocks(duck: SegueDuck, samples: int, value: float = 0.25, block: int = 256) -> list[float]:
    """Push `samples` samples through the duck and return the left output."""
    out: list[float] = []
    produced = 0
    while produced < samples:
        n = min(block, samples - produced)
        left, _ = duck.process_stereo(dc(value, n), dc(value, n))
        out.extend(left)
        produced += n
    return out


def tone(freq: float, amp: float, count: int) -> list[float]:
    return [amp * math.sin(2.0 * math.pi * freq * i / FS) for i in range(count)]


def test_sanitize() -> None:
    check("sanitize NaN", sanitize(float("nan")) == 0.0)
    check("sanitize +/-Inf", sanitize(float("inf")) == 0.0 and sanitize(float("-inf")) == 0.0)
    check("sanitize denormal", sanitize(1e-30) == 0.0)
    check("sanitize passthrough", sanitize(-0.25) == -0.25)
    check("sanitize bound", sanitize(1e6) == 16.0)


def test_event_ring() -> None:
    ring = EventRing(8)
    check("ring capacity is a power of two", ring.capacity == 8)
    for i in range(8):
        check(f"ring publish {i}", ring.publish_fields(EventKind.TRACK_START, track_id=i))
    check("ring reports pending", ring.pending == 8)
    check("ring refuses overflow", ring.publish_fields(EventKind.TRACK_END) is False)
    check("ring counts overflow", ring.overflows == 1)

    buffer = [AutomationEvent() for _ in range(8)]
    count = ring.drain_into(buffer)
    check("ring drains every event", count == 8, count)
    check("ring preserves order", [e.track_id for e in buffer] == list(range(8)))
    check("ring empties", ring.pending == 0)

    for i in range(5):
        ring.publish_fields(EventKind.SHOW_MARK, track_id=100 + i)
    check("ring wraps", ring.drain_into(buffer) == 5 and buffer[4].track_id == 104)

    single = AutomationEvent()
    single.kind = EventKind.HARD_STOP
    single.fade_ms = 12.0
    ring.publish(single)
    ring.drain_into(buffer, 1)
    check("ring copies whole records", buffer[0].kind == EventKind.HARD_STOP and buffer[0].fade_ms == 12.0)


def test_param_snapshot() -> None:
    params = ParamSnapshot(2)
    values = array("d", [0.0, 0.0])
    params.write({0: 1.0, 1: 2.0})
    check("param read coherent", params.read_into(values) and list(values) == [1.0, 2.0])
    params.write({0: float("nan"), 1: 3.0})
    check("param rejects NaN", params.read_into(values) and values[0] == 0.0 and values[1] == 3.0)

    stop = threading.Event()

    def writer() -> None:
        for i in range(20_000):
            value = 1.0 if i % 2 else 2.0
            params.write({0: value, 1: value})
        stop.set()

    thread = threading.Thread(target=writer)
    thread.start()
    reads = 0
    torn = 0
    while not stop.is_set():
        if params.read_into(values):
            reads += 1
            if values[0] != values[1]:
                torn += 1
    thread.join()
    check("param snapshot never torn", torn == 0, f"{torn} of {reads} reads")
    check("param snapshot kept updating", reads > 100, reads)


def test_duck_depth_and_timing() -> None:
    duck = SegueDuck(FS, depth_db=12.0, attack_ms=80.0, hold_ms=1_200.0, release_ms=600.0)
    duck.engage(DuckSource.MIC, 12.0, 0.0)
    out = run_blocks(duck, int(0.08 * FS))
    check("duck reaches depth on time", abs(duck.gain_db + 12.0) < 0.05, duck.gain_db)
    check("duck reports ducked", duck.ducked and duck.state_name == "ducked", duck.state_name)
    check("duck target reported", abs(duck.target_depth_db - 12.0) < 1e-9, duck.target_depth_db)
    check("duck output at depth", abs(out[-1] - 0.25 * db_to_lin(-12.0)) < 1e-4, out[-1])

    duck.release(DuckSource.MIC)
    out = run_blocks(duck, int(0.6 * FS))
    check("duck releases on time", abs(duck.gain_db) < 0.01, duck.gain_db)
    check("duck output back to unity", abs(out[-1] - 0.25) < 1e-4, out[-1])
    check("duck idle after release", duck.state_name == "idle", duck.state_name)


def test_duck_click_free() -> None:
    duck = SegueDuck(FS, depth_db=14.0, attack_ms=80.0, release_ms=600.0)
    duck.engage(DuckSource.VT, 14.0, 0.0)
    engaged = run_blocks(duck, int(0.2 * FS), 0.5)
    duck.release(DuckSource.VT)
    released = run_blocks(duck, int(0.7 * FS), 0.5)
    # A 0.5 DC signal moves by exactly 0.5 × gain-step per sample; any click
    # would show up as a much larger jump.
    check("duck attack has no step", max_step(engaged) < 1e-3, max_step(engaged))
    check("duck release has no step", max_step(released) < 1e-3, max_step(released))
    check("duck output stays bounded", max(engaged + released) <= 0.5 + 1e-9)


def test_duck_overlap_and_hold() -> None:
    duck = SegueDuck(FS, depth_db=10.0, attack_ms=80.0, release_ms=600.0)
    duck.engage(DuckSource.MIC, 6.0, 0.0)
    run_blocks(duck, int(0.1 * FS))
    check("mic duck at 6 dB", abs(duck.gain_db + 6.0) < 0.05, duck.gain_db)

    duck.engage(DuckSource.VT, 14.0, 0.0)
    run_blocks(duck, int(0.1 * FS))
    check("deeper source wins", abs(duck.gain_db + 14.0) < 0.05, duck.gain_db)

    duck.release(DuckSource.VT)
    run_blocks(duck, int(0.65 * FS))
    check("releasing deeper source keeps shallower duck", abs(duck.gain_db + 6.0) < 0.05, duck.gain_db)

    duck.release(DuckSource.MIC)
    run_blocks(duck, int(0.65 * FS))
    check("both released returns to unity", abs(duck.gain_db) < 0.01, duck.gain_db)

    cart = SegueDuck(FS, depth_db=8.0, hold_ms=200.0, release_ms=400.0)
    cart.engage(DuckSource.CART, 8.0, 200.0)
    run_blocks(cart, int(0.15 * FS))
    check("cart still ducked inside hold", cart.ducked, cart.state_name)
    run_blocks(cart, int(0.85 * FS))
    check("cart releases itself after hold", abs(cart.gain_db) < 0.05, cart.gain_db)


def test_duck_hard_stop() -> None:
    duck = SegueDuck(FS, fade_ms=8.0)
    duck.hard_stop()
    fade = run_blocks(duck, int(0.008 * FS), 0.3)
    check("hard stop reaches silence", duck.gain_db <= -119.0, duck.gain_db)
    check("hard stop lands on exact zero", fade[-1] == 0.0, fade[-1])
    check("hard stop fades monotonically",
          all(fade[i] <= fade[i - 1] + 1e-12 for i in range(1, len(fade))))
    check("hard stop latches", duck.state_name == "stopped", duck.state_name)
    held = run_blocks(duck, int(0.5 * FS), 0.3)
    check("hard stop holds silence", all(value == 0.0 for value in held))

    duck.resume()
    out = run_blocks(duck, int(0.6 * FS), 0.3)
    check("resume returns to unity", abs(duck.gain_db) < 0.01, duck.gain_db)
    check("resume has no step", max_step(out) < 1e-3, max_step(out))
    check("resume restores level", abs(out[-1] - 0.3) < 1e-4, out[-1])


def test_duck_leveling_and_bypass() -> None:
    duck = SegueDuck(FS, depth_db=0.0, bed_leveling_db=3.0, leveling_target_db=-18.0)
    run_blocks(duck, int(3.0 * FS), 0.5)
    check("bed leveling reduces a hot bed", -3.2 < duck.level_gain_db < -2.5, duck.level_gain_db)
    check("bed leveling does not touch duck gain", abs(duck.gain_db) < 1e-6)

    bypass = SegueDuck(FS, enabled=False)
    bypass.engage(DuckSource.MIC, 20.0, 0.0)
    left = dc(0.1, 256)
    out_l, out_r = bypass.process_stereo(left, left)
    check("duck bypass is bit-exact", out_l == left and out_r == left)


def test_bus_router() -> None:
    router = BusRouter(256)
    bed = dc(0.2, 256)
    mic = dc(0.1, 256)
    cart = dc(0.0, 256)
    router.load_clean(bed, bed, mic, mic, 256)
    router.load(Bus.BED, bed, bed, 256)
    router.load(Bus.MIC, mic, mic, 256)
    router.load(Bus.CART, cart, cart, 256)
    router.render(256)
    check("router program sums buses", abs(router.program_l[0] - 0.3) < 1e-9, router.program_l[0])
    check("router logger is the clean mix", abs(router.logger_l[0] - 0.3) < 1e-9, router.logger_l[0])
    check("router does not mutate inputs", bed[0] == 0.2 and mic[0] == 0.1)
    check("router reports no clipping", router.clipped == 0)

    router.set_trim(Bus.BED, -6.0)
    router.load(Bus.BED, bed, bed, 256)
    router.load(Bus.MIC, mic, mic, 256)
    router.render(256)
    check("router trim ramps across the block", router.program_l[0] > router.program_l[-1] + 0.02,
          (router.program_l[0], router.program_l[-1]))
    check("router trim has no step", max_step(router.program_l) < 1e-2, max_step(router.program_l))
    router.load(Bus.BED, bed, bed, 256)
    router.render(256)
    check("router trim settles", abs(router.program_l[0] - 0.2) < 1e-3, router.program_l[0])


def test_telemetry() -> None:
    telemetry = Telemetry(FS, dead_air_s=1.0)
    duck = SegueDuck(FS)
    # The short-term window only reports once all thirty 100 ms buckets are
    # full, so feed past three seconds rather than exactly three.
    signal = tone(1_000.0, 0.5, 3 * FS + FS // 2)
    chunk = 1_024
    position = 0
    while position + chunk <= len(signal):
        piece = signal[position:position + chunk]
        telemetry.observe(piece, piece, piece, piece, duck, chunk, position=position)
        telemetry.commit()
        position += chunk

    snapshot = telemetry.snapshot()
    check("telemetry momentary loudness", -16.0 < snapshot["lufs_momentary"] < -4.0, snapshot["lufs_momentary"])
    check("telemetry short-term loudness", -16.0 < snapshot["lufs_short_term"] < -4.0, snapshot["lufs_short_term"])
    check("telemetry program peak", -7.0 < snapshot["program_peak_db"] < -5.0, snapshot["program_peak_db"])
    check("telemetry true peak estimate", snapshot["true_peak_db"] >= -7.0, snapshot["true_peak_db"])
    check("telemetry reports idle duck", snapshot["duck_state"] == "idle", snapshot["duck_state"])
    check("telemetry counts blocks", snapshot["blocks"] > 150, snapshot["blocks"])

    silence = dc(0.0, chunk)
    for _ in range(144):
        telemetry.observe(silence, silence, silence, silence, duck, chunk, position=position)
        telemetry.commit()
        position += chunk
    snapshot = telemetry.snapshot()
    check("telemetry flags silence", snapshot["silent"] == 1, snapshot)
    check("telemetry flags dead air", snapshot["dead_air"] == 1, snapshot)
    check("telemetry accumulates silence seconds", snapshot["silence_s"] > 2.0, snapshot["silence_s"])
    check("telemetry loudness drops in silence", snapshot["lufs_momentary"] < -60.0, snapshot["lufs_momentary"])


def test_runtime() -> None:
    runtime = AutomationRuntime(block_size=256)
    control = AutomationControl(runtime)
    check("runtime accepts track start", control.track_start(77, length_s=180.0))

    bed = dc(0.3, 256)
    mic = dc(0.1, 256)
    program, _, logger_l, _, _, _ = runtime.process_stereo(bed, bed, mic, mic)
    check("runtime sums program buses", abs(program[0] - 0.4) < 1e-6, program[0])
    check("runtime logger is clean", abs(logger_l[0] - 0.4) < 1e-6, logger_l[0])

    check("runtime accepts mic duck", control.duck(DuckSource.MIC, depth_db=10.0))
    for _ in range(int(0.2 * FS / 256)):
        program, _, logger_l, _, _, _ = runtime.process_stereo(bed, bed, mic, mic)
    expected = 0.3 * db_to_lin(-10.0) + 0.1
    check("runtime ducks the bed", abs(program[0] - expected) < 5e-3, (program[0], expected))
    check("runtime duck leaves logger clean", abs(logger_l[0] - 0.4) < 1e-6, logger_l[0])
    snapshot = control.state()
    check("runtime reports duck state", snapshot["duck_state"] in ("attack", "ducked"), snapshot["duck_state"])
    check("runtime reports track remaining", 170.0 < snapshot["track_remaining_s"] < 180.0,
          snapshot["track_remaining_s"])
    check("runtime reports track id", snapshot["track_id"] == 77, snapshot["track_id"])

    check("runtime accepts mic release", control.unduck(DuckSource.MIC))
    for _ in range(int(0.8 * FS / 256)):
        program, _, _, _, _, _ = runtime.process_stereo(bed, bed, mic, mic)
    check("runtime restores the bed", abs(program[0] - 0.4) < 5e-3, program[0])

    # A mic duck is held by the mic, not by the default hold timer.
    check("runtime accepts mic open", control.mic(True, depth_db=8.0))
    for _ in range(int(2.0 * FS / 256)):
        program, _, _, _, _, _ = runtime.process_stereo(bed, bed, mic, mic)
    check("runtime latches the mic duck", control.state()["duck_state"] == "ducked",
          control.state()["duck_state"])
    check("runtime keeps the mic duck in for 2 s", program[0] < 0.35, program[0])
    control.mic(False)

    diagnostics = control.diagnostics()
    check("runtime reports no dropped events", diagnostics["events_dropped"] == 0, diagnostics["events_dropped"])
    check("runtime reports no buffer growth", diagnostics["buffer_grows"] == 0, diagnostics["buffer_grows"])


def test_runtime_scheduling() -> None:
    runtime = AutomationRuntime(block_size=256)
    control = AutomationControl(runtime)
    bed = dc(0.3, 256)
    check("runtime accepts a scheduled hard stop", control.hard_stop(fade_ms=10.0, at=1.0))

    for _ in range(94):  # 0.501 s
        program, _, _, _, _, _ = runtime.process_stereo(bed, bed)
    check("scheduled stop is not early", program[0] > 0.25, program[0])

    for _ in range(131):  # to 1.20 s
        program, _, _, _, _, _ = runtime.process_stereo(bed, bed)
    check("scheduled stop silences the bed", abs(program[0]) < 1e-9, program[0])
    check("scheduled stop reports stopped", control.state()["duck_state"] == "stopped",
          control.state()["duck_state"])

    check("runtime accepts resume via news join", control.news_join(fade_ms=10.0, at=1.3))
    for _ in range(200):
        runtime.process_stereo(bed, bed)
    check("news join keeps the bed out until automation says otherwise", control.state()["duck_state"] == "stopped")


def test_runtime_resume_and_params() -> None:
    runtime = AutomationRuntime(block_size=256)
    control = AutomationControl(runtime)
    bed = dc(0.3, 256)

    check("runtime accepts a hard stop", control.hard_stop(fade_ms=8.0))
    for _ in range(4):
        runtime.process_stereo(bed, bed)
    check("hard stop latches the bed out", control.state()["duck_state"] == "stopped",
          control.state()["duck_state"])

    check("runtime accepts resume", control.resume())
    for _ in range(int(0.9 * FS / 256)):  # release is 600 ms
        program, _, _, _, _, _ = runtime.process_stereo(bed, bed)
    check("resume brings the bed back", abs(program[0] - 0.3) < 5e-3, program[0])
    check("resume clears the stopped state", control.state()["duck_state"] == "idle",
          control.state()["duck_state"])

    control.news_join(fade_ms=8.0)
    for _ in range(4):
        runtime.process_stereo(bed, bed)
    check("news join stops the bed", control.state()["duck_state"] == "stopped",
          control.state()["duck_state"])
    control.resume()
    for _ in range(int(0.9 * FS / 256)):
        program, _, _, _, _, _ = runtime.process_stereo(bed, bed)
    check("resume lifts a news join", abs(program[0] - 0.3) < 5e-3, program[0])

    control.set_params(
        {
            ParamId.DUCK_ATTACK_MS: 10.0,
            ParamId.DUCK_HOLD_MS: 250.0,
            ParamId.DUCK_RELEASE_MS: 120.0,
            ParamId.MIC_TRIM_DB: -6.0,
        }
    )
    runtime.process_stereo(bed, bed, dc(0.1, 256), dc(0.1, 256))
    duck = control.diagnostics()["duck"]
    check("params set the attack", duck["attack_ms"] == 10.0, duck["attack_ms"])
    check("params set the hold", duck["hold_ms"] == 250.0, duck["hold_ms"])
    check("params set the release", duck["release_ms"] == 120.0, duck["release_ms"])

    mic = dc(0.1, 256)
    program, _, _, _, _, _ = runtime.process_stereo(bed, bed, mic, mic)
    trimmed = 0.3 + 0.1 * db_to_lin(-6.0)
    check("params trim the mic bus", abs(program[0] - trimmed) < 1e-3, (program[0], trimmed))

    control.set_param(ParamId.DUCK_ATTACK_MS, 0.0)
    control.set_param(ParamId.MIC_TRIM_DB, -80.0)  # below the router's own floor
    runtime.process_stereo(bed, bed, mic, mic)
    program, _, _, _, _, _ = runtime.process_stereo(bed, bed, mic, mic)
    check("out-of-range attack is clamped, not applied",
          control.diagnostics()["duck"]["attack_ms"] == 1.0,
          control.diagnostics()["duck"]["attack_ms"])
    floor = 0.3 + 0.1 * db_to_lin(-60.0)
    check("out-of-range trim is clamped, not raised", abs(program[0] - floor) < 1e-6, program[0])

    readback = control.params()
    check("params read back by slot name", readback["mic_trim_db"] == -80.0,
          readback.get("mic_trim_db"))
    check("params read back the whole block", len(readback) == len(ParamId), len(readback))


def main() -> int:
    tests = (
        test_sanitize,
        test_event_ring,
        test_param_snapshot,
        test_duck_depth_and_timing,
        test_duck_click_free,
        test_duck_overlap_and_hold,
        test_duck_hard_stop,
        test_duck_leveling_and_bypass,
        test_bus_router,
        test_telemetry,
        test_runtime,
        test_runtime_scheduling,
        test_runtime_resume_and_params,
    )
    for test in tests:
        try:
            test()
        except Exception:  # noqa: BLE001 - a crash is a failed check, not a stopped suite
            global FAILED
            FAILED += 1
            print(f"FAIL {test.__name__} raised")
            traceback.print_exc()
    print(f"{PASSED} checks passed, {FAILED} failed.")
    return 0 if FAILED == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
