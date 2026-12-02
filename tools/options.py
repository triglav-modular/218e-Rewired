#!/usr/bin/env python3
"""Expand the seven user options into the full internal build settings.

config/218e.toml holds seven switches.  Everything else that used to be
configurable is frozen at the value the shipped firmware was built and tested
with, and lives in INTERNAL_DEFAULTS below.

This is a front-end only: it produces exactly the settings dict tools/build.py
already consumed, so the generators, the safety checks, the Ghidra assembler
and the JavaScript toolchain underneath are all unchanged.

    latching_arp        = true/false     arp switch: latch / factory
    knob1..knob4        = "<role>"       each preset knob's job, or "factory"
    pitch_correction    = "<csv>"/false  per-key offsets, or a flat ramp
    alternate_tunings   = [scl,...]/false  up to 3 Scala files, or factory
    volts_per_octave    = 1.2 / 1.0      pitch ramp scaling
    pitch_offset        = true/false     bottom key three semitones up / at 0 V
    quantize_presets    = true/false     preset voltages snap to the tuning when added to pitch
    portamento_in       = "portamento"/"transpose"  what the portamento jack does
    pressure_fix        = true/false     the reworked pressure path, or factory
    pressure_portamento = true/false     pitch follows relative pressure
"""

from __future__ import annotations

import copy
import json
import os
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent

# Persistence is not a choice the configuration gets to make.  A volatile
# image restores a runtime that never reloads its committed musical data,
# and on a warm reset that finds the initialisation marker already matching
# it can come back in PLAY with seq_noteon_mute eating every key.  The
# variant still exists as an internal fixture - the builder parity rows in
# web/test_configs.py, the jsc matrix and tools/test.py's refusal test build
# it deliberately, to prove both builders refuse and override it alike - so
# the refusal is lifted by an environment variable, which no config file
# can set.  No regression emulates it any more.
VOLATILE_ENV = "REWIRED_UNSUPPORTED_VOLATILE"

# Frozen default behaviour for every setting the simplified config does not
# expose.  Generated once from the historical full config; the seven user
# options in config/218e.toml override the few fields they name.  Not a
# user surface — edit the option set in build.py, not these constants.
INTERNAL_DEFAULTS = {   'arp': {'latch_match_tolerance': 8, 'switch': 'latch'},
    'diagnostics': {   'clock_latency': False,
                       'factory_gain_shift': 3,
                       'latch_probe': False,
                       'pressure_ab_switch': False,
                       'scan_profiler': False,
                       'telemetry_smoothing': False},
    'knobs': {   'knob1': 'arp_order',
                 'knob2': 'arp_rhythm',
                 'knob3': 'arp_octaves',
                 'knob4': 'vibrato'},
    'midi': {'poly_default': 'off'},
    'pitch': {   'bottom_key_semitone': 3,
                 'calibration_csv': 'calibration/218e-pitch-calibration.csv',
                 'dac_counts': 4096,
                 'dac_gain': 4.09,
                 'dac_vref': 2.5},
    'presets': {'quantize': False},
    # The PORTAMENTO IN jack as a transposer.  cv_counts_per_volt is the
    # jack's ADC scale - 4095 counts over 20 V, so 10 V reads about half
    # scale - and one period of the tuning costs cv_volts_per_period of CV;
    # cv_zero is subtracted from the raw reading first, and cv_hysteresis is
    # how far past a degree boundary the CV has to travel before the answer
    # changes, which is the whole of the steadying.  Each is documented at
    # its own line below, with the evidence for it.
    #
    # The scale was 102.3, then 409.5, before the factory's own arithmetic
    # settled it at 204.75 on 2026-09-12.  Both earlier values came from
    # reading "the whole shift was spent by about 2.5 V" as a measurement of
    # the INPUT; it is a measurement of where the pitch OUTPUT saturates, and
    # it constrains the input scale hardly at all.  Do not reach for it again.
    'portamento_in': {   'transpose': False,
                         # Counts the jack's cell gains per volt in.  Read off
                         # the FACTORY's own arithmetic, not fitted to a
                         # reading: its only use of state+0x2f0 is the glide
                         # index at 0x80003142 - CASTU.H, LSR 1, SUB 0x14, so
                         # max(0, cv/2 - 20) - added to the PORTAMENTO knob at
                         # state+0x306 and clamped to 0x3ff.  The knob is a
                         # conditioned channel, 0..1023, so the index domain is
                         # 1023, and the jack is meant to span it: at 204.75
                         # ten volts is 2047 counts and the addend reaches 1004,
                         # 98% of the clamp.  At 409.5 it would reach 2027 and
                         # the jack's top half would do nothing, which is not a
                         # thing anyone designs.  So 4095 counts over 20 V - the
                         # front end has 2x headroom on a 10 V input.
                         #
                         # It was 102.3 until 2026-09-12 and then 409.5, and
                         # both came from the same observation read as a scale:
                         # "the whole shift was spent by 2.5 V".  That is where
                         # the PITCH OUTPUT saturates, about 5.25 periods from
                         # the bottom key, and it constrains no input scale at
                         # all.  Measured on the instrument the same day, one
                         # period took 4.1-4.4 V against the 3.89 V this
                         # predicts; the residue is a dead band at the bottom of
                         # the jack or slack in the reading, and cv_zero is
                         # where it goes once somebody reads the raw count at
                         # two known voltages.
                         'cv_counts_per_volt': 204.75,
                         'cv_zero': 0,
                         # How far past a degree boundary the CV has to
                         # travel before the answer changes.  The band is
                         # period/24 + this, either side of the LAST answer's
                         # centre, so what noise has to swing across to make
                         # the answer chatter is 2x this many raw counts -
                         # independent of the period, which is why widening
                         # the period bought no noise immunity.  12 counts is
                         # ~59 mV peak to peak swallowed, and moves the point
                         # where the answer changes from 53% of the way
                         # through a degree to 68%.  It was 2 - about 10 mV,
                         # which is nothing - until 2026-09-12, when this took
                         # over the whole job from the filter below.  This is
                         # the number to turn if the jack still glitches, or
                         # if it now feels like it lags.
                         'cv_hysteresis': 12,
                         # One pole on the raw count, ahead of the quantiser:
                         # new = prev + (raw - prev) >> shift.  OFF, and the
                         # hysteresis above does this job instead.
                         #
                         # It cannot do it without being heard.  The quantiser
                         # republishes the sounding pitch on every scan its
                         # answer changes, so a pole travelling towards a new
                         # reading is a run up through every degree it passes,
                         # not a transposition: measured at shift 2, a step of
                         # two periods visited TEN pitches over 13 scans, ~65
                         # ms, which the owner heard as a slew.  Smoothing the
                         # input of a quantiser whose output is a pitch is the
                         # wrong shape; the answer has to be steadied, not the
                         # reading.  Set it back to 2 to have the pole again -
                         # the cave and RAM 0x60e8 are still there, and the
                         # per-scan chain enters it instead.
                         'cv_filter_shift': 0,
                         # How much CV one period of the tuning costs.  It
                         # was volts_per_octave until 2026-09-12, which tied
                         # the INPUT's law to the OUTPUT's scaling: 1.2 V
                         # bought an octave, so the jack's range bought far
                         # more of them than the pitch output can show - the
                         # curve at 0x80019bc0 holds 80 semitones, so the DAC
                         # stops at 3165 counts of the 4095 it can drive.
                         #
                         # 4.0, not the 2.0 it was first set to that day:
                         # that figure was chosen against cv_counts_per_volt =
                         # 409.5, so it asked for 819 counts per period and got
                         # 4 V on the instrument.  The owner has the 4 V and
                         # likes it.  Correcting the hardware model without
                         # correcting this would halve the period and change
                         # behaviour nobody asked to change - the product
                         # 204.75 x 4.0 = 819 is what the firmware emits, and it
                         # is unchanged.  Five periods over the input range
                         # still holds; the range is 20 V, so 0-10 V is two and
                         # a half of them.
                         'cv_volts_per_period': 4.0},
    'portamento': {   'blend_filter_shift': 2,
                      'blend_hysteresis': 3,
                      'blend_slew_taper': 1,
                      'blend_slew_shift': 2,
                      'pressure_blend': True,
                      'zero_snap': True},
    'pressure': {   'black_key_scale': 1.2,
                    'calibration': {   'ceiling': 847,
                                       'floor': 561,
                                       'trim_min': 0.70,
                                       'trim_mode': 'scale',
                                       'trim_span': 512},
                    'common_mode': True,
                    'curve': {   'default_level': 0,
                                 'knob_max_level': 4,
                                 'onset_db': -10.0,
                                 'onset_fade': 60,
                                 'span': 913},
                    'error_diffusion': True,
                    'multi_key': 'max',
                    'output_smoothing': 5,
                    'proximity_reference': 300,
                    'resolution_bits': 4,
                    'smoothing_taps': 8},
    'vibrato': {'dither': 0},
    'arp_order': {'knob1_orders': 0},
    'knob4': {'octaves': 0},
    # Knob 2: 'randomness' is what 1.x does, 'patterns' turns the knob into a
    # bank selector over step masks, 'swing' delays every other step,
    # 'quantized' is the randomness snapped to a half-of-a-beat grid.
    'knob2': {'mode': 'randomness', 'patterns': [], 'lengths': []},
    'timing': {'gate_settle_scans': 1, 'scan_period_ms': 5},
    'tuning': {   'base_units': 485,
                  'reference_key': 9,
                  'slots': [   'tunings/Sabat II (C-rooted).scl',
                               'tunings/5-Limit JI with Septimal 7th.scl',
                               'tunings/12TET.scl'],
                  'units_per_octave': 484}}

# The four diagnostics below all publish through the same telemetry pair, and
# scan_profiler and clock_latency additionally share the five RAM cells behind
# it: 0x6032, 0x6034, 0x6038, 0x603c, 0x6040.  In a build with both, the clock
# wrapper's dispatcher is routed through the profiler, so the profiler's window
# rollover overwrites the latency shim's running max, mean, sum, count and
# last-timed stamp; the selection in AssemblePressureFix reaches scan_profiler
# first, so tools/clock_latency_report.py would decode the profiler's clamped
# worst dispatch and print it as an edge-to-gate delay with nothing to show
# that it is the wrong number.
#
# The check belongs here rather than only in tools/build.py because
# web/generate.py reads this table straight into the browser bundle without
# going through build.py, and the JavaScript toolchain has no equivalent
# refusal - a diagnostic pair that build.py rejects would otherwise still be
# buildable in the browser.
_TELEMETRY_CLAIMS = ("scan_profiler", "telemetry_smoothing", "latch_probe",
                     "clock_latency")


def _check_internal_diagnostics() -> None:
    diag = INTERNAL_DEFAULTS["diagnostics"]
    on = [n for n in _TELEMETRY_CLAIMS if diag.get(n)]
    if len(on) > 1:
        raise SystemExit(
            "tools/options.py: " + " and ".join(on) + " claim the same telemetry "
            "fields; enable one at a time.\n"
            "  scan_profiler and clock_latency also share RAM 0x6032-0x6042, "
            "and the profiler wins,\n  so the latency report would carry the "
            "profiler's numbers under its own name.")


_check_internal_diagnostics()


def _check_jack_scale() -> None:
    """The jack's hardware model, against the factory's own use of the cell.

    cv_counts_per_volt has been wrong twice, in both directions, because the
    only evidence anyone reached for was "how far did the pitch move" - and
    that measures where the pitch OUTPUT saturates, not what the input reads.
    There is better evidence sitting in the shipped image.

    The factory's one use of state+0x2f0 is the glide-rate index at
    0x80003142: CASTU.H, LSR 1, SUB 0x14 - so max(0, cv/2 - 20) - added to the
    PORTAMENTO knob at state+0x306 and clamped to 0x3ff.  The knob is a
    conditioned channel, 0..1023, so the index spans 1023 and the jack is
    plainly meant to span it too.  That pins the cell's reading at the jack's
    nominal 10 V to about twice the clamp, and it is a much tighter constraint
    than any transposition measurement: at 409.5 the addend would reach 2027
    and the top half of the jack would do nothing, and at 102.3 it reaches 492
    and the bottom half would be wasted.  Only ~205 counts/V fits.

    So refuse a model the factory's own arithmetic contradicts, rather than
    letting it reach an instrument and be diagnosed a third time.  The band is
    wide because the point is to catch a factor of two, not to pin a trim.

    Unlike _check_internal_diagnostics this needs no mirror in the JavaScript
    toolchain: that one guards a COMBINATION the page can select at runtime,
    while this guards a constant no build option exposes.  The value reaches
    the browser only by being baked into generated.js, and web/generate.py
    imports this module to do it - so a refused value cannot get that far.
    """
    jack = INTERNAL_DEFAULTS["portamento_in"]
    addend = jack["cv_counts_per_volt"] * JACK_NOMINAL_VOLTS / 2 - 20
    if not 0.75 * GLIDE_INDEX_CLAMP <= addend <= 1.25 * GLIDE_INDEX_CLAMP:
        raise SystemExit(
            f"tools/options.py: cv_counts_per_volt = {jack['cv_counts_per_volt']} "
            f"puts the factory's glide addend at {addend:.0f} for a "
            f"{JACK_NOMINAL_VOLTS:g} V input,\n  against the {GLIDE_INDEX_CLAMP} "
            "the factory clamps that index to (0x80003142, added to the "
            "PORTAMENTO knob).\n  The factory spans its index with this jack, "
            "so a model that leaves half of the\n  jack's travel doing nothing "
            "- or runs out halfway up it - is the wrong scale.")


# The jack's nominal full-scale input, and the clamp the factory applies to
# the glide index the jack feeds.  Both are facts about the instrument, not
# choices: 0-10 V is the 200e CV standard, and 0x3ff is read out of the image.
JACK_NOMINAL_VOLTS = 10.0
GLIDE_INDEX_CLAMP = 0x3ff

_check_jack_scale()

# A harness may need an image built with one internal constant changed - a
# settle count, a diagnostic flag - and none of those is among the options a
# config carries.  tools/test_clock.py used to rewrite this file in place
# for the length of a build and put it back in a finally; a killed run, or a
# second session sharing the checkout, saw the wrong constant as the real
# one.  This is the same edit as a JSON object in the environment, applied
# to the expanded settings alone: {"clock_settle_scans": 1}.  Each key must
# name exactly one setting, wherever it sits in the tree.
OVERRIDE_ENV = "REWIRED_INTERNAL_OVERRIDE"


def _override(cfg: dict) -> None:
    raw = os.environ.get(OVERRIDE_ENV)
    if not raw:
        return
    try:
        overrides = json.loads(raw)
    except ValueError as exc:
        raise SystemExit(f"{OVERRIDE_ENV} is not JSON: {exc}") from None
    if not isinstance(overrides, dict):
        raise SystemExit(f"{OVERRIDE_ENV} must be a JSON object of setting: value")

    def assign(node: dict, key: str, value) -> int:
        hits = 0
        for name, child in node.items():
            if name == key:
                node[name] = value
                hits += 1
            elif isinstance(child, dict):
                hits += assign(child, key, value)
        return hits

    for key, value in overrides.items():
        hits = assign(cfg, key, value)
        if hits != 1:
            raise SystemExit(
                f"{OVERRIDE_ENV}: {key!r} names {hits} settings, not one")
    on = [n for n in _TELEMETRY_CLAIMS if cfg["diagnostics"].get(n)]
    if len(on) > 1:
        raise SystemExit(
            f"{OVERRIDE_ENV}: " + " and ".join(on)
            + " claim the same telemetry fields; enable one at a time.")

# A flat pitch ramp: no per-key correction, every semitone exactly 100 cents.
# 80 rows, matching what the firmware reads (semitones 0..79).
FLAT_CALIBRATION = REPO / "build" / "_flat_pitch_calibration.csv"


def _write_flat_calibration() -> Path:
    FLAT_CALIBRATION.parent.mkdir(exist_ok=True)
    rows = ["# Generated: pitch_correction = false -> an ideal ramp, no per-key trim.",
            "Semitone;Note;Key;Offset_Cents;Source"]
    rows += [f"{i};;;0.000000;flat" for i in range(80)]
    FLAT_CALIBRATION.write_text("\n".join(rows) + "\n")
    return FLAT_CALIBRATION


# What each option is allowed to be.  Without this a quoted "false" is a
# non-empty string and therefore true, so `latching_arp = "false"` turned the
# arpeggiator on; and `volts_per_octave = true` was accepted as 1.0, because a
# Python bool is an int and compares equal to one.  A misspelled name was
# simply not there, and the default quietly took its place.
OPTION_TYPES = {
    "latching_arp":        bool,
    "pressure_fix":        bool,
    "pressure_portamento": bool,
    "volts_per_octave":    float,
    "pitch_offset":        bool,
    "quantize_presets":    bool,
    "portamento_in":       str,
    "pitch_correction":    (bool, str),
    "alternate_tunings":   (bool, list),
    "knob1":               str,
    "knob2":               str,
    "knob3":               str,
    "knob4":               str,
    "arp_patterns":        (list, bool),   # true is the CLIX bank
    "sequencer":           bool,
    "clock_divide":        bool,
    "persist":             bool,
}

# What each preset knob may be set to.  The first entry of each is the
# default, so a config that never mentions a knob keeps the behaviour it had;
# "factory" hands that one knob back to its preset voltage.
KNOB_ROLES = {
    "knob1": ("order", "orders", "factory"),
    "knob2": ("spacing", "quantized", "swing", "patterns", "factory"),
    "knob3": ("octaves", "factory"),
    "knob4": ("vibrato", "trn", "factory"),
}


# Options that used to exist, and what took their place.  An old config is
# refused with the replacement named, not as a misspelling.
RETIRED = {
    "remap_knobs": 'name each knob instead - knob1 = "factory" hands one back, '
                   'and a knob left out keeps its default role',
}


def check(options: dict) -> None:
    """Refuse anything that is not one of the seven, as the thing it must be."""
    for name, instead in RETIRED.items():
        if name in options:
            raise SystemExit(f"{name} is no longer an option: {instead}")
    unknown = sorted(set(options) - set(OPTION_TYPES))
    if unknown:
        known = ", ".join(sorted(OPTION_TYPES))
        raise SystemExit(
            f"unknown option{'s' if len(unknown) > 1 else ''}: "
            f"{', '.join(unknown)}\n  the options are: {known}")

    for name, allowed in OPTION_TYPES.items():
        if name not in options:
            continue
        value = options[name]
        # bool before float: True is an int in Python and would pass as one.
        if allowed is float:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise SystemExit(
                    f"{name} must be a number, not {type(value).__name__}: "
                    f"{value!r}")
            continue
        if allowed is bool:
            if not isinstance(value, bool):
                raise SystemExit(
                    f"{name} must be true or false, not "
                    f"{type(value).__name__}: {value!r}"
                    + ('\n  a quoted "false" is a string, and every non-empty '
                       'string is true' if isinstance(value, str) else ""))
            continue
        # A bare type here, not a tuple, used to make the message itself
        # fail: a knob set to 1 answered with a TypeError instead of a
        # sentence.
        types = allowed if isinstance(allowed, tuple) else (allowed,)
        if not isinstance(value, types):
            names = " or ".join(t.__name__ for t in types)
            raise SystemExit(
                f"{name} must be {names}, not {type(value).__name__}: {value!r}")
        # bool passed the tuple check above, but only False means anything:
        # "true" carries no path and no files, and expand() used to die on it
        # with a raw TypeError instead of a sentence.
        # arp_patterns is the exception: true means the CLIX bank, which is a
        # real answer, where a tuning or a calibration cannot be conjured.
        if value is True and name != "arp_patterns":
            raise SystemExit(
                f"{name} = true says nothing to build from - give it "
                + ("a CSV path" if name == "pitch_correction"
                   else "a list of Scala files") + ", or false")
        if name == "alternate_tunings" and isinstance(value, list):
            for i, entry in enumerate(value):
                # A slot is a Scala file, or that file paired with a .kbm
                # keyboard mapping: ["scale.scl", "scale.kbm"].
                if isinstance(entry, (list, tuple)):
                    if not 1 <= len(entry) <= 2 or not all(
                            isinstance(part, str) for part in entry):
                        raise SystemExit(
                            f"alternate_tunings[{i}] as a pair must be "
                            f'["scale.scl", "map.kbm"]: {entry!r}')
                elif not isinstance(entry, (str, dict)):
                    raise SystemExit(
                        f"alternate_tunings[{i}] must be a filename, a "
                        f'["scale.scl", "map.kbm"] pair, or \'factory\', '
                        f"not {type(entry).__name__}: {entry!r}")

    if options.get("persist") is False and not os.environ.get(VOLATILE_ENV):
        raise SystemExit(
            "persist = false is not a supported configuration - set it to "
            "true, or leave it out.")


def expand(options: dict) -> dict:
    """Seven options in, full internal settings out."""
    check(options)
    cfg = copy.deepcopy(INTERNAL_DEFAULTS)

    def want(name: str, default):
        return options.get(name, default)

    # 1. Latching arpeggiator ------------------------------------------------
    cfg["arp"]["switch"] = "latch" if want("latching_arp", True) else "factory"

    # 2. What each preset knob does -----------------------------------------
    # Each knob is named on its own: a knob left out keeps its default role,
    # and "factory" hands that one back to its preset voltage.  There is no
    # switch for all four at once any more - four "factory" lines say that.
    live = {"knob1": "arp_order", "knob2": "arp_rhythm",
            "knob3": "arp_octaves", "knob4": "vibrato"}
    cfg["knobs"] = {}
    roles = {}
    for knob, allowed in KNOB_ROLES.items():
        role = want(knob, allowed[0])
        if role not in allowed:
            raise SystemExit(
                f"{knob} = {role!r} is not one of "
                + ", ".join(repr(a) for a in allowed))
        roles[knob] = role
        cfg["knobs"][knob] = "factory" if role == "factory" else live[knob]
    # The sequencer's controls live on a pad chord.  It does NOT need any knob
    # remapped: with factory knobs the chord still works - the arm freezes
    # the active pad so the selecting press cannot change a preset, and the
    # knob-moved refusal reads the editor cave, which every build carries.
    # Where along the bend strip the line between a rest and a tie falls, in
    # the strip's own position units - 0 at one end, 4095 at the other, which
    # is the range the factory clamps state+0x1fe to.  2048 is the middle, and
    # the middle is the rule; the number is here so a strip that reads off
    # centre can be told where its own middle is.
    cfg["sequencer"] = {"on": bool(want("sequencer", True)),
                        "strip_halfway_units": 2048,
                        # How far a tie slides into the note after it, on the
                        # factory's own 0..1024 glide scale.  Another number
                        # that wants a real instrument to settle.
                        "tie_glide_rate": 60,
                        # The strip's three lamps follow its analog
                        # output, so the acknowledgment a landed rest or tie
                        # gets is a value written to that output for a moment.
                        # How long the flash lasts, in ~5 ms scans: 20 is
                        # about a tenth of a second, short enough that three
                        # quick taps read as three separate flashes.
                        "strip_ack_scans": 20,
                        # What to write for each, in the same 0..4095 the
                        # strip's own position uses.  Per the User's Guide the
                        # end LEDs light near 0 V and 10 V and the centre LED's
                        # brightness is the level: a rest wants the left end
                        # (centre dark), a tie the right end (centre at full).
                        # They stay numbers because where the lamps change is
                        # a property of the panel, not of the firmware.
                        "strip_led_rest_units": 0,
                        "strip_led_tie_units": 4095,
                        # Where the lamps sit for the rest of a take.  Nothing
                        # is ever dark - the centre shows the level - so this
                        # is the centre at half brightness: a steady, dim
                        # centre for the take, thrown to an end by an entry.
                        "strip_led_idle_units": 2048,
                        # Capture is interrupt-timestamped. At 200 Hz a
                        # 4 ms refractory leaves 1 ms of period margin; the
                        # low phase must be longer than 250 us at the MCU.
                        "clock_min_ms": 4,
                        "clock_rearm_us": 250,
                        # Acquisition confidence is separate from the active
                        # divider latch. Once acquired, jitter cannot reset
                        # /N to /1; only absence or arp-off releases it.
                        "clock_lock_pulses": 5,
                        "clock_max_ms": 2400,
                        "clock_release_ms": 2600,
                        # The trigger spike, in units of (n - 1) ms: the
                        # factory's 3 measured 2 ms; 5 is the ~4 ms Buchla
                        # spike, and the attack-age guards' ceiling.
                        "trigger_spike_units": 5,
                        # How long a bare pad 2 or 3 must be HELD before it
                        # previews or backspaces, in ~5 ms scans.  60 is about
                        # a third of a second: long enough that a tap still
                        # belongs to whatever else the pad does.
                        "seq_edit_hold_scans": 60,
                        # 0 = fire with the pitch store. Higher settings
                        # deliberately lower maximum sustainable output rate.
                        "clock_settle_scans": 0,
                        # How long after the ACCEPTED EDGE the external
                        # trigger goes out, in milliseconds. The path from
                        # edge to claim measured 3.60 ms at worst on the
                        # instrument, so 4 clears it: every beat then gates at
                        # edge + 4 ms instead of edge + whatever it cost.
                        # Buys jitter with latency, and 0 turns it off and
                        # restores the fire-on-the-next-flush behaviour.
                        # Bounded at build time by half the acquired period.
                        "clock_deadline_ms": 4,
                        # How long pad 4 has to be held before pads 1-3 mean
                        # anything, in ~5 ms scans.  200 is a second.
                        "chord_hold_scans": 200}
    # The arp rate knob divides an external clock once one is locked.
    cfg["clock"] = {"divide": bool(want("clock_divide", True))}
    cfg["persist"] = {"on": bool(want("persist", True)),
                      # Reserved main-array pages; never include settings
                      # at 0x8003f000. The newest valid page is not retried.
                      "page_count": 8}
    cfg["arp_order"]["knob1_orders"] = 1 if roles["knob1"] == "orders" else 0
    cfg["knob4"]["octaves"] = 1 if roles["knob4"] == "trn" else 0
    cfg["knob2"]["mode"] = (roles["knob2"] if roles["knob2"] in ("patterns", "swing", "quantized")
                            else "randomness")

    # 3. Per-key pitch correction -------------------------------------------
    correction = want("pitch_correction", False)
    if correction:
        path = REPO / correction
        if not path.exists():
            raise SystemExit(f"pitch_correction: no such file: {correction}")
        cfg["pitch"]["calibration_csv"] = correction
    else:
        cfg["pitch"]["calibration_csv"] = str(
            _write_flat_calibration().relative_to(REPO))

    # 4. Alternate tunings ---------------------------------------------------
    tunings = want("alternate_tunings", False)
    if tunings:
        if isinstance(tunings, str):
            tunings = [tunings]
        if not 1 <= len(tunings) <= 3:
            raise SystemExit("alternate_tunings: give one to three Scala files")
        for entry in tunings:
            # 'factory' is the instrument's own temperament, which the slot
            # check advertises and which has no file to exist.
            for name in ([entry] if isinstance(entry, str) else list(entry)):
                if name != "factory" and not (REPO / name).exists():
                    raise SystemExit(f"alternate_tunings: no such file: {name}")
        # Unused slots fall back to the instrument's own temperament, so the
        # edit-mode selector always has three valid tables to switch between.
        cfg["tuning"]["slots"] = [
            entry if isinstance(entry, str) else list(entry) for entry in tunings
        ] + ["factory"] * (3 - len(tunings))
    else:
        cfg["tuning"]["slots"] = ["factory"] * 3

    # 8. Knob 2's bank, when knob 2 is set to patterns ----------------------
    # Each entry is a string of steps - a dot is a rest, anything else a hit -
    # or a [pattern, length] pair to make it repeat sooner than it is written.
    # Left out, the bank is the CLIX fills.
    patterns = want("arp_patterns", None)
    # true is the CLIX bank, which check() lets through for exactly that
    # reason - and which this then tried to iterate.
    if patterns is True:
        patterns = None
    if patterns:
        masks, lengths = [], []
        for i, entry in enumerate(patterns):
            if isinstance(entry, (list, tuple)):
                if len(entry) != 2:
                    raise SystemExit(
                        f"arp_patterns[{i}] as a pair must be "
                        '["x.x.x...", length]')
                text, length = entry
            else:
                text, length = entry, None
            if not isinstance(text, str):
                raise SystemExit(
                    f"arp_patterns[{i}] must be a string of steps, "
                    f"not {type(text).__name__}: {text!r}")
            steps = [c for c in text if not c.isspace()]
            if not 1 <= len(steps) <= 32:
                raise SystemExit(
                    f"arp_patterns[{i}] has {len(steps)} steps; "
                    "it must have 1 to 32")
            if length is None:
                length = len(steps)
            if not isinstance(length, int) or isinstance(length, bool) \
                    or not 1 <= length <= 32:
                raise SystemExit(
                    f"arp_patterns[{i}] length must be a whole number 1..32")
            # Only the steps inside the length ever play: the firmware wraps
            # the step at the length, and a clear bit under it rests unless
            # the whole mask is zero.  A hit past the length made the mask
            # look like a pattern, so one that rests on every step it plays
            # was built.  web/buildlib.js does the same.
            mask = sum(1 << k for k, c in enumerate(steps[:length]) if c != ".")
            if mask == 0:
                raise SystemExit(
                    f"arp_patterns[{i}] is all rests — it would never sound")
            masks.append(mask)
            lengths.append(length)
        cfg["knob2"]["patterns"] = masks
        cfg["knob2"]["lengths"] = lengths

    # 5. Volts per octave ----------------------------------------------------
    # The pair is a hardware limit, not a shortlist.  The keyboard spans 6.5
    # octaves and the DAC reaches 10.22 V (4096 counts / 400.59 per volt), so
    # the steepest scaling that still fits the top note is 1.573 V/oct.  A
    # vintage 2 V/oct would want 13.00 V and run out at semitone 61, leaving
    # the top 17 keys pinned at the ceiling playing one pitch; it was weighed
    # and declined rather than shipped with a dead upper register.
    vpo = want("volts_per_octave", 1.2)
    if vpo not in (1.0, 1.2):
        raise SystemExit("volts_per_octave must be 1.2 (standard Buchla) or 1.0")
    cfg["pitch"]["volts_per_octave"] = vpo

    # 12. Pitch offset -------------------------------------------------------
    # Which calibration semitone the bottom key sounds at the lowest octave
    # position.  The pitch remap adds three semitones before it reads the
    # table, so the bottom C lands three semitones above the table's 0 V
    # pitch - the A a 208, 208r or 208p starts from.  The 208c starts from C,
    # so there the bottom key belongs AT the 0 V pitch: tools/build.py lays
    # the table out three entries later and the firmware's fixed add cancels
    # out, with no change to the assembled code.
    cfg["pitch"]["bottom_key_semitone"] = 3 if want("pitch_offset", False) else 0

    # 13. Preset voltage quantisation ----------------------------------------
    # The add-to-pitch switch's middle position adds the active pad's preset
    # voltage to the pitch.  On, that offset snaps to the nearest interval of
    # the tuning slot currently selected (the factory temperament when no
    # Scala file is installed), measured from the bottom key and repeating
    # every period, so the transposition lands on a degree of the scale.  The
    # sum then goes through the pitch remap like any key, so the per-key
    # oscillator correction applies to the transposed note too.  Only the
    # pitch path is quantised: the preset voltage's own output jack stays
    # continuous.  Intervals come from the live 32-entry key table, so a
    # keyboard map that leaves degrees off the keys leaves them out here as
    # well.  Off is the factory's continuous add, and the default.
    # Default ON, matching the builder page's checkbox and
    # config/218e.toml.  Three places carry a default for each option -
    # the config, this fallback, and buildlib.js's - and they have to
    # agree or the parity matrix compares a Python build that read the
    # config against a browser build that fell back to something else.
    cfg["presets"]["quantize"] = bool(want("quantize_presets", True))

    # 14. The portamento jack ----------------------------------------------
    # "portamento" is the factory's: the CV adds to the knob's glide time.
    # "transpose" shifts the keyboard by whole degrees of the selected
    # tuning instead, one period per cv_volts_per_period of CV, and the knob
    # keeps its own job either way - the jack is its own ADC channel.
    jack = want("portamento_in", "transpose")
    if jack not in ("portamento", "transpose"):
        raise SystemExit(
            f"portamento_in = {jack!r} is not one of 'portamento', 'transpose'")
    cfg["portamento_in"]["transpose"] = jack == "transpose"

    # 6. Pressure response fix ----------------------------------------------
    # One switch over the whole reworked pressure path.  Since stage 2 phase
    # F it is an option cell: the whole path is in every image, and with the
    # cell off the live byte routes every activation pool back to the
    # factory pointer at boot, so the original curve, filter and single-key
    # sourcing all run untouched.  The build therefore keeps the multi-key,
    # common-mode, diffusion and smoothing settings whatever the switch says,
    # so turning it on over MIDI gives the full path.
    if not want("pressure_fix", True):
        cfg["_pressure_factory"] = True

    # 7. Pressure-based portamento ------------------------------------------
    # The blend weights pitch by per-key pressure from the corrected-pressure
    # cache, and the only thing that fills that cache is the reworked pressure
    # pass.  With pressure_fix off the cave is unreachable, the cache stays at
    # its power-up zeros, and the blend's own zero-sum guard skips it forever —
    # the option would build and then silently do nothing.  Refuse instead.
    blend = want("pressure_portamento", True)
    if blend and not want("pressure_fix", True):
        raise SystemExit(
            "pressure_portamento needs pressure_fix: the blend weights pitch by "
            "per-key pressure, and only the reworked pressure path measures it. "
            "Set pressure_portamento = false as well, or turn pressure_fix on.")
    cfg["portamento"]["pressure_blend"] = blend
    cfg["portamento"]["zero_snap"] = blend

    _override(cfg)
    return cfg
