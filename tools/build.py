#!/usr/bin/env python3
"""Build the Buchla 218e V3 patched firmware from config/218e.toml.

Pipeline
--------
    config/218e.toml
        -> generated tables (pressure curve, tuning tables, pitch correction)
        -> build/build.properties          (settings handed to the assembler)
        -> Ghidra headless + src/AssemblePressureFix.java
        -> PATCH records
        -> factory hex + patches           (verified, non-overlapping)
        -> firmware/<output>.hex + build/patch_manifest.txt

Every byte that ends up in the output image is produced by the AVR32 assembler
in Ghidra; nothing here hand-encodes an instruction.

Usage
-----
    python3 tools/build.py                 # build with config/218e.toml
    python3 tools/build.py --config other.toml
    python3 tools/build.py --tables-only   # regenerate tables, skip Ghidra
    python3 tools/build.py --expect-sha <sha256>   # fail unless output matches
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import tomllib
from fractions import Fraction
from pathlib import Path

# tools/ on the path so `import options` works however build.py is invoked.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import settings as SETTINGS  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
BUILD = REPO / "build"

# Flash address of the factory key -> pitch table: 132 halfwords, which the
# .data copy puts at RAM 0x854.  The image carries EXACT_KEY_TABLE there
# since 3.0.2 (key_table_exact in the assembler); nothing is read from here.
FACTORY_KEY_TABLE = 0x80016574
# The factory temperament: twelve equal steps of 484 counts above 485, each
# rounded to the nearest count.  A tuning slot declared as "factory" carries
# the first 32, and the image's own table the same numbers, so the settings
# record takes nothing from the factory image.  The factory's own table runs
# up to two counts over these, and the remap's rounding made every third key
# a count sharp of the pitch table entry calibration mode plays; until 3.0.2
# the slot was copied from it (the page still recognises that table on a
# read-back, BUILDLIB.LEGACY_KEY_TABLE).
EXACT_KEY_TABLE = [485 + (484 * k + 6) // 12 for k in range(132)]
# Where application code may run to.  The flash is 256 KB; above this sit
# the boot guard's word (0x8003ce00), the two settings slots, the
# persistence ring and the factory settings page.  The caves stayed below
# 0x80020000 until the boot guard went just past them (2026-09-26).
CODE_END = 0x8003C000

# Key names by semitone above the bottom key of the 218e, which is a C.  Used
# only to say in the build log which note a tuning is anchored to.
NOTE_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]

# The pitch remap clamps its semitone index to 0x4E and interpolates against
# index+1, so the calibration table must supply 80 entries, the last E6: the
# top key with pad 4 one octave up (3.2).  A shorter table
# would leave the rest of the fixed table area as assembler padding, which the
# firmware would read as pitch values.
PITCH_TABLE_ENTRIES = 0x4E + 2

# The pitch remap adds 120 units - three semitones at 484 to the octave -
# before it reads the table, so the bottom key at the lowest octave position
# (raw pitch 1) lands on entry 3.  That is fixed in the firmware; which pitch
# the build puts there is [pitch].bottom_key_semitone, below.
BOTTOM_KEY_INDEX = 3


# ---------------------------------------------------------------------------
# Feature map: which patches carry which behaviour.
# ---------------------------------------------------------------------------
# Only the *activation* of a behaviour is optional.  Code caves are always
# assembled into unused flash; a disabled feature simply never gets the pointer
# or hook that would reach it, so the factory code path stays byte-for-byte
# intact.  Blocks not named here are core and are always applied.
#
#   setting -> (blocks gated by it, in-cave sections gated by it)
# The key-table rotation: one machinery, two inputs.  The jack transposer and
# the quantised preset voltage both shift the live 32-entry table by whole
# degrees of the selected tuning, and everything that has to follow a shift -
# the stamps under a sounding note, MIDI, the sequencer - follows it the same
# way whichever input moved.  glide_cv_addend is deliberately NOT here: it
# silences the jack's factory glide-rate job, which belongs to the jack alone.
def rotation_hysteresis_limit(cv_period: int, widest: int) -> int:
    """The largest cv_hysteresis at which one degree still moves the answer.

    The firmware's band is `period/2 + hysteresis x keys` and a degree is
    worth `period` in the same units, so the answer follows a single-degree
    shift only while `hysteresis x keys < period - period/2`.
    """
    return (cv_period - cv_period // 2 - 1) // widest


TABLE_ROTATION = [
    "cv_transpose", "midi_transpose", "preset_entry", "latch_preset_pin",
    "midi_transpose_arp_pool", "midi_transpose_poly_pool",
    "midi_transpose_lift_pool", "midi_transpose_compare_pool",
    "seq_record_pitch_cv", "seq_cv_shift", "cv_stamps",
]

FEATURE_MAP = {
    # The four knob roles are option cells since stage 2 phase B: every
    # knob cave is in every image and the live option bytes choose at boot
    # (docs/PLAN-SETTINGS-2.md), so they no longer appear here.
    # The latching arp is an option cell since stage 2 phase C: its caves
    # are in every image and dispatchers on the note-on, the note-off and
    # the hold read the live byte at boot.  The sequencer since phase D:
    # every sequencer cave is in every image and the pad-4 chord's arm
    # reads the live byte.  The jack transposer and the quantised preset
    # voltage since phase E: the rotation caves are in every image and idle
    # at zero degrees, and the live bytes decide where degrees come from.
    # The pressure path since phase F: every pressure cave is in every
    # image, three dispatchers and three hooks give the factory its path
    # back by the live byte, and the blend's route word likewise.
    "midi.poly_default":      (
        ["poly_powerup_default_off", "poly_factory_reset_default_off",
         "poly_arp_independence", "poly_settings_migration",
         "poly_persistence_marker", "poly_settings_loader_pool"],
        [],
    ),
    "pressure.common_mode":   (["proximity_estimator"], ["pressure_common_mode"]),
    "pressure.multi_key":     ([], ["multi_key_pressure"]),
    "pressure.error_diffusion": ([], ["error_diffusion"]),
    "diagnostics.scan_profiler": (["scan_profiler", "profiler_pool"], ["scan_profiler"]),
    "diagnostics.clock_latency": (["clock_latency"], ["clock_latency"]),
    "diagnostics.telemetry_smoothing": ([], ["telemetry_smoothing"]),
    "diagnostics.latch_probe": ([], ["latch_probe"]),
    "diagnostics.pressure_ab_switch": (
        ["octswitch_sync"] + [f"octsw_redirect_{i}" for i in range(1, 10)],
        ["pressure_ab_switch"],
    ),
}

# The value that means "new behaviour" for each setting; anything else (i.e.
# "factory" / false) leaves the original firmware in charge.
ENABLED_WHEN = {
    "midi.poly_default": "off",
    "pressure.common_mode": True,
    "pressure.multi_key": "max",
    "pressure.error_diffusion": True,
    "diagnostics.scan_profiler": True,
    "diagnostics.clock_latency": True,
    "diagnostics.telemetry_smoothing": True,
    "diagnostics.latch_probe": True,
    "diagnostics.pressure_ab_switch": True,
}


def display_path(path: Path) -> str:
    """Name a path the way the summary prints it: repo-relative when it lies
    inside the checkout, absolute otherwise.

    A config may point output_hex or a calibration file outside the
    repository (a per-session scratch directory, say), and Path.relative_to
    raises for those, which used to kill the build after the image had already
    been written."""
    return str(path.relative_to(REPO)) if path.is_relative_to(REPO) else str(path)


def get(cfg: dict, dotted: str):
    node = cfg
    for part in dotted.split("."):
        node = node[part]
    return node


# ---------------------------------------------------------------------------
# Scala parsing and table generation
# ---------------------------------------------------------------------------
def read_lines(path: Path) -> list[str]:
    """The lines of a text file people made elsewhere.

    Scala archive files are often Latin-1 - an accented name in the
    description - and a spreadsheet saves a CSV with a byte-order mark.  The
    first raised a decode error and the second put the mark on the first
    column's name, so the header was never found.  Nothing this reads takes
    its numbers from a non-ASCII byte, so a replaced character is harmless.
    """
    return path.read_bytes().decode("utf-8-sig", errors="replace").splitlines()


def parse_scala(path: Path, *, mapped: bool = False) -> list[float]:
    """Return the scale degrees in cents, starting at 0 for the tonic.

    Scala format: '!' comments, then description, then the degree count, then
    that many pitches as either a ratio (a/b) or a cents value (contains '.').

    Without a keyboard mapping the scale must have twelve degrees, because one
    key table entry per semitone is all the instrument has: 12 degrees are
    returned, the octave implied.  With `mapped` the count is free and the
    whole list is returned, the final degree included - a .kbm then says which
    degree each key takes and which one is the period.
    """
    raw = [ln for ln in read_lines(path)
           if not ln.lstrip().startswith("!")]
    # The first non-comment line is the description, which the format allows
    # to be blank - so it is consumed by position, never filtered.  Dropping
    # blank lines first shifted the count into the description and the first
    # pitch into the count for every legal file with an empty description.
    body = [ln.strip() for ln in raw[1:] if ln.strip()]
    if not raw or not body:
        raise ValueError(f"{path.name}: not a Scala file")
    head = body[0].split()[0]
    try:
        count = int(head)
    except ValueError:
        raise ValueError(
            f"{path.name}: degree count {head!r} is not a number") from None
    # Nothing below this reads a scale with no degrees in it: the ascending
    # check has no pair to compare and the tonic check indexes off the end.
    # A .kbm handed in where the .scl belongs lands here rather than anywhere
    # recognisable - its map size is consumed as the description and its first
    # MIDI note, normally 0, becomes the count.
    if count < 1:
        raise ValueError(
            f"{path.name}: declares {count} degrees, so there is no scale to "
            "read; if this is a .kbm, the two halves of the slot are the wrong "
            "way round")
    pitches = body[1 : 1 + count]
    if len(pitches) != count:
        raise ValueError(f"{path.name}: declares {count} degrees, found {len(pitches)}")

    cents = [0.0]
    for index, token in enumerate(pitches, 1):
        token = token.split()[0]
        if "." in token:
            try:
                value = float(token)
            except ValueError:
                raise ValueError(f"{path.name}: degree {index} is {token!r}, "
                                 "which is not a number") from None
        else:
            # The .scl format: "Ratios are written with a slash, and only one",
            # an integer with neither slash nor period is that integer over 1,
            # and "negative ratios are meaningless and should give a read
            # error".  Spelled out rather than handed to Fraction, which reads
            # "1/2/3" as an error with a message about literals and left the
            # browser - which read it as 1/2 - free to build what this refused.
            parts = token.split("/")
            ratio = None
            if len(parts) <= 2 and all(p.lstrip("+-").isdigit() for p in parts):
                try:
                    ratio = (Fraction(int(parts[0]), int(parts[1]))
                             if len(parts) == 2 else Fraction(int(parts[0])))
                except (ValueError, ZeroDivisionError):
                    ratio = None
            if ratio is None or ratio <= 0:
                raise ValueError(
                    f"{path.name}: degree {index} is {token!r} — a ratio is one "
                    "whole number, or two separated by a single slash, and must "
                    "be above zero")
            value = 1200.0 * math.log2(float(ratio))
        # float() takes "1.0e999" as infinity without complaint, and every
        # check below is a comparison that an infinity or a NaN answers
        # meaninglessly.
        if not math.isfinite(value):
            raise ValueError(
                f"{path.name}: degree {index} is {token!r}, which is not a number")
        cents.append(value)

    if count != 12 and not mapped:
        raise ValueError(
            f"{path.name}: {count} degrees — the key table repeats every octave, "
            "so a 12-note scale is required, or a .kbm to map it"
        )
    if any(b <= a for a, b in zip(cents, cents[1:])):
        raise ValueError(
            f"{path.name}: degrees are not strictly ascending — the key table would "
            "descend or repeat")
    if cents[1] <= 0.0:
        raise ValueError(f"{path.name}: first degree must be above the tonic")
    if mapped:
        return cents  # the .kbm names the period; every degree stays reachable
    return cents[:12]  # degree 12 is the octave, supplied by the octave term


def parse_kbm(path: Path, cents: list[float]) -> tuple[list[int], int]:
    """Return (degree per map position, formal-octave degree) from a .kbm.

    Scala keyboard mapping: '!' comments, then seven header values - map size,
    first and last MIDI note, middle note, reference note, reference frequency,
    formal octave degree - then one line per map position naming a scale
    degree, or 'x' for a position that sounds nothing.

    Four of those seven describe a MIDI keyboard tuned in Hz, and this
    instrument is neither: it has 29 keys with no note numbers, and its
    absolute pitch comes from the 208's trimmer rather than from the firmware.
    So first, last, middle and the reference are read to prove the file is
    well formed and then ignored, map position 0 falling on the bottom key.
    Which key is pinned across slots stays [tuning].reference_key.

    Unmapped positions take the degree of the nearest mapped position, ties to
    the lower - the key sounds like the key beside it rather than falling
    silent, which the firmware has no way to do.
    """
    degree_count = len(cents) - 1
    raw = [ln for ln in read_lines(path)
           if not ln.lstrip().startswith("!")]
    header, index = [], 0
    while index < len(raw) and len(header) < 7:
        token = raw[index].strip()
        index += 1
        if token:
            header.append(token.split()[0])
    if len(header) < 7:
        raise ValueError(f"{path.name}: not a Scala keyboard mapping — "
                         f"needs seven header values, found {len(header)}")
    names = ("map size", "first MIDI note", "last MIDI note", "middle note",
             "reference note", "reference frequency", "formal octave degree")
    values = []
    for name, token in zip(names, header):
        try:
            values.append(float(token) if "frequency" in name else int(token))
        except ValueError:
            raise ValueError(
                f"{path.name}: {name} is {token!r}, which is not a number") from None
    size, _first, _last, _middle, _reference, ref_hz, formal = values
    if not math.isfinite(ref_hz) or ref_hz <= 0:
        raise ValueError(f"{path.name}: reference frequency must be above zero")
    if size < 0:
        raise ValueError(f"{path.name}: map size is {size}, which is negative")
    if not 1 <= formal <= degree_count:
        raise ValueError(
            f"{path.name}: formal octave degree is {formal}, but the scale has "
            f"{degree_count} degrees — it must name one of them")
    # Size zero is the format's "no mapping": every degree in order.
    if size == 0:
        return list(range(degree_count)), formal

    # Only 'x' marks an unmapped position.  Blank lines are skipped, as in
    # the header and as Scala's own readers do; taking a blank line as an
    # entry moved every key after it up by one.  The .kbm format also says:
    # "At the end, unmapped keys may be left out."  So a map may stop short
    # of its own size: that is a legal file, not a truncated one, and
    # refusing it turned away maps Scala itself reads.  The tail fills from
    # the nearest mapped position, like any other gap.
    entries = [ln for ln in raw[index:] if ln.strip()][:size]
    entries += [""] * (size - len(entries))
    degrees: list[int | None] = []
    for position, line in enumerate(entries):
        token = line.strip()
        if not token or token[0] in "xX":
            degrees.append(None)
            continue
        try:
            degree = int(token.split()[0])
        except ValueError:
            raise ValueError(
                f"{path.name}: position {position} is {token!r} — a scale "
                "degree or 'x' for unmapped") from None
        if not 0 <= degree <= degree_count:
            raise ValueError(
                f"{path.name}: position {position} names degree {degree}, but "
                f"the scale has degrees 0..{degree_count}")
        degrees.append(degree)

    mapped = [i for i, d in enumerate(degrees) if d is not None]
    if not mapped:
        raise ValueError(f"{path.name}: every position is unmapped")
    filled = []
    for position, degree in enumerate(degrees):
        if degree is not None:
            filled.append(degree)
            continue
        nearest = min(mapped, key=lambda i: (abs(i - position), i))
        filled.append(degrees[nearest])
    return filled, formal


def slot_scale(
        relative: str | list[str]
) -> tuple[Path, list[float], list[int] | None, float]:
    """The scale one [tuning].slots entry names: degrees, key map and period.

    A slot is a Scala file, or that file paired with a .kbm keyboard mapping.
    `options.check` also allows the pair to be written with the map left out,
    so the halves are taken by position rather than unpacked: a one-element
    ["scale.scl"] used to die on the unpack itself, with a ValueError about
    tuple sizes in front of someone who wrote a legal config.

    The twelve-degree rule lives here rather than beside the table it feeds,
    because the period probe reads every slot before any table is built.  A
    24-note scale with no .kbm was refused for disagreeing about the period,
    which is true of the numbers and says nothing about the file.
    """
    scale_name, map_name = (
        (relative, None) if isinstance(relative, str)
        else (relative[0], relative[1] if len(relative) > 1 else None))
    path = REPO / scale_name
    cents = parse_scala(path, mapped=True)
    if map_name is None:
        if len(cents) - 1 != 12:
            raise ValueError(
                f"{path.name}: {len(cents) - 1} degrees — the key table "
                "gives one entry per key, so without a .kbm to map them "
                "a 12-note scale is required")
        return path, cents, None, cents[12]
    degrees, formal = parse_kbm(REPO / map_name, cents)
    return path, cents, degrees, cents[formal]


def key_pitch(cents: list[float], degrees: list[int], period: float, key: int) -> float:
    """Where a key sounds, in cents above the bottom key."""
    size = len(degrees)
    return period * (key // size) + cents[degrees[key % size]]


def factory_tuning() -> list[int]:
    """The factory temperament's 32 key-table entries, 485 + round(484k/12)."""
    return EXACT_KEY_TABLE[:32]


def anchor_offset(cents: list[float], reference_key: int,
                  degrees: list[int] | None = None,
                  period: float = 1200.0) -> float:
    """Cents to shift a scale so `reference_key` lands on the 12-TET grid.

    A scale's degree 0 sits on the bottom key, but its degrees do not otherwise
    agree with equal temperament, so each scale puts a given key at its own
    pitch.  Shifting by this offset pins one chosen key -- the note you tune the
    instrument to -- to the same place in every scale, so switching slots never
    moves it and one trim on the 208 serves all three.
    """
    if not isinstance(reference_key, int) or isinstance(reference_key, bool):
        raise ValueError(f"[tuning].reference_key must be a whole number, got {reference_key!r}")
    if not 0 <= reference_key <= 11:
        raise ValueError(
            f"[tuning].reference_key is {reference_key}; it is a semitone above the "
            "bottom key (a C), so it must be 0..11 — 0 = C, 9 = A"
        )
    if degrees is None:
        # reference_key is 0..11, inside the first period, so the period does
        # not enter here.
        return 100.0 * reference_key - cents[reference_key]
    # With a map the reference key's degree is whatever the map gives it, so
    # the pitch has to be looked up rather than indexed.  The target stays the
    # 12-TET grid: that is where the factory table puts the key, and it is
    # what the 208 was trimmed against.
    return 100.0 * reference_key - key_pitch(cents, degrees, period, reference_key)


def tuning_table(cents: list[float], base: int, per_octave: int,
                 offset: float = 0.0, degrees: list[int] | None = None,
                 period: float = 1200.0) -> list[int]:
    """32 key-table entries: octave-periodic, `per_octave` units per octave.

    `offset` shifts the whole table by a number of cents, for the anchoring
    above.  It is applied before quantising, so it costs no extra resolution:
    the table's own step is 1200/`per_octave` cents either way.
    """
    if degrees is None:
        # cents[12] is the scale's own octave.  Every scale that was legal
        # before declares 1200 there, so this is the same table it always
        # produced - but a scale that repeats somewhere else now says so.
        span = cents[12] if len(cents) > 12 else 1200.0
        return [
            base + math.floor(
                (span * (k // 12) + cents[k % 12] + offset) * per_octave / 1200 + 0.5)
            for k in range(32)
        ]
    return [
        base + math.floor(
            (key_pitch(cents, degrees, period, k) + offset) * per_octave / 1200 + 0.5)
        for k in range(32)
    ]


# The 29 keys the instrument actually has.  Entries 29..31 exist because the
# table is 32 long, but no key reaches them, so they say nothing about what two
# notes the player can sound together.
REAL_KEYS = 29

# The factory's trn transposes by ([state+0x6b] - 2) periods: nine positions,
# -2 to +6.  A latched note keeps the transpose it was pressed at, so two
# sounding notes can sit up to eight periods apart, and the arp's own octave
# randomiser adds one more either way.
#
# The exact width stops mattering well before that.  A transpose only brings
# two keys together while it is smaller than the span of the table itself;
# past that every pair is further apart than it started, so widening the sweep
# cannot lower the answer.  Measured: every shipped tuning and every fixture
# below gives the same number at +-2 as at +-32.  Eight is chosen to cover the
# instrument's real range with room to spare, not because the edge is delicate.
TRANSPOSE_STEPS = range(-8, 9)

# What the runtime transpose can differ by between the press that latches a
# note and the press meant to release it, in DAC units.  The transpose itself
# is an exact multiple of the period, but the two paths that publish it to
# 0x60A0 do not agree to the unit - one carries base_units, one octave_units,
# and base_units is octave_units plus one.  A probe measured exactly that: 485
# stored against 484 live.  So the gap the player actually gets is up to this
# much smaller than the gap in the table, and a spacing has to clear the
# tolerance by it.
TRANSPOSE_SLACK = 1


def ideal_key_pitches(cents: list[float], degrees: list[int] | None,
                      period: float, offset: float) -> list[float]:
    """The 29 real keys' pitches in cents, before the table quantises them."""
    if degrees is None:
        return [period * (k // 12) + cents[k % 12] + offset for k in range(REAL_KEYS)]
    return [key_pitch(cents, degrees, period, k) + offset for k in range(REAL_KEYS)]


def min_key_spacing(slots) -> int | None:
    """How close two DIFFERENT sounding pitches ever get, in DAC units.

    `slots` holds one (ideal, table, period_cents, period_units) per tuning
    slot: `ideal` the real keys' unquantised pitches from ideal_key_pitches,
    `table` the key table actually emitted.

    Every pair is compared at every transpose difference the instrument can put
    between them, not just at the same one.  The latch matches
    `table[key] + transpose`, and a latched note keeps the transpose it was
    pressed at, so a map can be comfortably spaced across the keyboard and
    still put two notes within the tolerance once one of them is an octave
    away.  Reading only the untransposed table missed that entirely.

    A pair whose IDEAL pitches coincide under some transpose is the same note -
    an octave-equivalent alias, or a degree a map deliberately doubles up - and
    is skipped.  That test is made on the cents, not on the emitted units,
    because rounding can leave such a pair a unit or two apart in the table;
    absorbing exactly that is what the tolerance is for.

    None when no slot carries a key table, which is the factory temperament's
    ~40-unit semitone.
    """
    closest = None
    for ideal, table, period_cents, period_units in slots:
        for a, pitch_a in enumerate(ideal):
            for step in TRANSPOSE_STEPS:
                shifted = pitch_a + step * period_cents
                emitted = table[a] + step * period_units
                for b, pitch_b in enumerate(ideal):
                    if abs(shifted - pitch_b) < 1e-9:
                        continue          # the same note, on purpose
                    gap = abs(emitted - table[b])
                    if closest is None or gap < closest:
                        closest = gap
    return closest


# The instrument's own transpose, in periods.  The factory's trn steps
# ([state+0x6b] - 2) of them, so the reach above an untransposed table entry is
# six periods.  The downward direction is not checked here: the table's base is
# one period above nothing so the lowest switch position still lands above
# zero, and below that the factory's own range checks hold it.
TRANSPOSE_UP = 6

# A pitch is carried through signed 16-bit storage and loads.  Above this it
# comes back negative and falls to the DAC floor - the bottom of the range
# rather than the top, which no clamp can correct.
MAX_PITCH = 0x7FFF


# Two faults at the two ends, and they are not the same fault.  Below zero the
# entry is stored as a halfword and the latch match and the pitch ranking read
# it back with LD.UH, so -39 becomes 65497 and they compare a pitch 65,536
# units from the one that sounds.  Above MAX_PITCH the signed load turns the
# pitch negative and the note drops to the floor.  Between the DAC ceiling and
# MAX_PITCH there is no fault at all: the pitch path clamps, so the note is
# flat rather than wrong.
def check_table_range(name: str, table: list[int], period_units: int) -> None:
    # Only the keys that exist.  Entries 29..31 are emitted because the table
    # is 32 long, and no key reaches them, so a pitch they hold is not one the
    # instrument can be made to play.
    table = table[:REAL_KEYS]
    low = min(table)
    if low < 0:
        raise ValueError(
            f"{name}: key table entry {low} is below zero — the anchor has "
            f"pushed the bottom of this scale under the instrument's lowest "
            f"pitch.  The firmware reads the table unsigned, so that entry "
            f"would come back as {low & 0xFFFF} and the latch would compare a "
            f"note that never sounds.  Use a scale or mapping whose keys stay "
            f"above the bottom, or an anchor key the map does not carry more "
            f"than an octave above it.")
    # The transpose is what makes this more than a check on the table: an entry
    # can sit under the limit and cross it the moment the player steps the
    # octave up, which is a note that plays at the bottom of the range instead
    # of the top.
    reach = max(table) + TRANSPOSE_UP * period_units
    if reach > MAX_PITCH:
        top = max(table)
        raise ValueError(
            f"{name}: key {table.index(top)} reaches {reach} once the octave "
            f"controls are stepped up ({top} in the table, plus "
            f"{TRANSPOSE_UP} periods of {period_units}), and the firmware "
            f"carries a pitch as a signed 16-bit value — past {MAX_PITCH} it "
            f"comes back negative and the note drops to the bottom of the "
            f"range instead of the top.  This scale's period spans "
            f"{period_units} units, so the keyboard runs out of pitch before "
            f"it runs out of keys: use a mapping with more degrees to the "
            f"period, or a smaller period.")
    # And the table as emitted stops at 0x3fff, the fourteen bits a record
    # carries, so every key past it is stored as that one value.  Two or more
    # of them are one pitch to the latch, which matches the table as emitted.
    # Judged on the table before the clamp this passed, and the latch spacing
    # check that caught it gave advice for a scale too fine.  The owner's
    # words (2026-09-28); web/buildlib.js says the same.
    past = [k for k, v in enumerate(table) if v > 0x3FFF]
    if len(past) > 1:
        raise ValueError(
            f"{name}: keys {past[0]} to {past[-1]} sit past 16383, the most a "
            f"table entry carries, and would all be stored there, one pitch the "
            f"latch cannot tell apart. This scale’s period spans "
            f"{period_units} units, so the keyboard runs out of table before it "
            f"runs out of keys: use a mapping with more degrees to the period, "
            f"or a smaller period.")


def pressure_curve(span: int, onset_db: float, fade: int = 0) -> list[int]:
    """218r-style response: 0 at the floor, an onset step, then a smooth rise.

    v(0) = 0; v(x) = span * 10**((x/span - 1) * -onset_db/20), clamped
    monotone and to `span`.  onset_db = -10 gives the 218r's ~32 % onset.

    `fade` linearises the first `fade` counts up to the curve, so the onset
    is a short ramp instead of a cliff — releases cross the floor smoothly
    while attacks still reach the onset level almost immediately.
    """
    out, previous = [], 0
    exponent = -onset_db / 20.0
    for x in range(span + 1):
        if x == 0:
            value = 0.0
        else:
            value = span * 10.0 ** ((x / span - 1.0) * exponent)
        # The fade scales the curve itself, and the result is rounded once.
        # Rounded to a count first and the scaled count floored, 38 of the
        # 59 faded entries came out a count low.  web/buildlib.js does the
        # same arithmetic in the same order.
        if fade and 0 < x < fade:
            value = value * x / fade
        value = max(previous, min(span, math.floor(value + 0.5)))
        out.append(value)
        previous = value
    return out


def read_calibration(path: Path) -> dict[int, float]:
    """Read the pitch calibration table: semitone -> offset in cents.

    One row per semitone above the 208's 0 V pitch.  Offset_Cents is measured
    against an ideal 1 V/octave ramp, positive raising the pitch; it absorbs
    both the coarse octave scaling and each key's own tracking error, so this
    is the only pitch calibration data there is.
    """
    lines = [ln for ln in read_lines(path) if not ln.lstrip().startswith("#")]
    if not lines:
        raise ValueError(f"{path.name}: empty calibration table")
    delimiter = ";" if lines[0].count(";") else ","
    offsets: dict[int, float] = {}
    for row in csv.DictReader(lines, delimiter=delimiter):
        raw = (row.get("Offset_Cents") or "").strip()
        if not raw:
            raise ValueError(f"{path.name}: semitone {row.get('Semitone')} has no Offset_Cents")
        semitone = int(row["Semitone"])
        if semitone in offsets:
            raise ValueError(
                f"{path.name}: semitone {semitone} appears twice - a stale row "
                "from a hand edit would silently win")
        offsets[semitone] = float(raw)
    if not offsets:
        raise ValueError(f"{path.name}: no rows")
    missing = set(range(max(offsets) + 1)) - set(offsets)
    if missing:
        raise ValueError(
            f"{path.name}: semitones must run 0..N with no gaps; missing {sorted(missing)[:8]}"
        )
    # A table that stops at semitone 78, D#6, as every table before 3.2 did,
    # gets E6 the way the firmware fills in a 79-entry table: the row under
    # it plus the step to it, in cents, which is the same line as in DAC
    # counts before rounding.  web/buildlib.js extendCalibration adds the
    # same row, so the page and this build the same image from such a file.
    if len(offsets) == PITCH_TABLE_ENTRIES - 1:
        last = PITCH_TABLE_ENTRIES - 1
        offsets[last] = 2 * offsets[last - 1] - offsets[last - 2]
    if len(offsets) < PITCH_TABLE_ENTRIES:
        raise ValueError(
            f"{path.name}: {len(offsets)} rows, but the firmware reads {PITCH_TABLE_ENTRIES} "
            "(semitones 0..79); a shorter table leaves assembler padding to be read as pitch"
        )
    return offsets


def counts_per_volt(cfg: dict) -> float:
    pitch = cfg["pitch"]
    return pitch["dac_counts"] / (pitch["dac_vref"] * pitch["dac_gain"])


# The volts/octave the pitch table has always produced.  Measured at the jack:
# 4096 counts / (2.5 V * 4.09) = 400.59 counts per volt, and the table puts one
# octave 400.59 counts apart — 1.000 V/oct, confirmed flat across the bottom
# five octaves of the shipped calibration.  (The top octave measures 1.216 V,
# but that is the 208's own tracking error being corrected, not a scaling.)
#
# So this is the reference: volts_per_octave = 1.0 leaves the ramp untouched,
# and any other value scales it uniformly — changing the octave span while
# keeping every relative pitch exactly where it was, because the calibration is
# stored in cents, a ratio.
CALIBRATION_VOLTS_PER_OCTAVE = 1.0


def pitch_table(cfg: dict, offsets: dict[int, float]) -> list[int]:
    """Per-semitone pitch curve, in DAC counts.

    counts(s) = counts_per_volt * vpo/1.2 * (s/12 + offset(s)/1200): an ideal
    1 V/octave ramp displaced by the measured calibration, then scaled from the
    1.2 V/oct the calibration assumes to the configured volts_per_octave.

    Entry BOTTOM_KEY_INDEX is what the bottom key reads at the lowest octave
    position, and [pitch].bottom_key_semitone says which calibration semitone
    belongs there.  3 - a 208, 208r or 208p, which start from A - puts the
    table's 0 V pitch at entry 0, three semitones under the bottom C.  0 is
    the 208c, which starts from C: the curve is laid out three entries later
    so the bottom key reads the 0 V pitch, and the entries under it sit at
    0 V.  Only a bend or the vibrato reaches under the bottom key, and the
    firmware holds them at entry 0: three semitones of room with the offset,
    none without it.
    """
    vpo = cfg["pitch"].get("volts_per_octave", CALIBRATION_VOLTS_PER_OCTAVE)
    scale = counts_per_volt(cfg) * (vpo / CALIBRATION_VOLTS_PER_OCTAVE)
    bottom = cfg["pitch"].get("bottom_key_semitone", BOTTOM_KEY_INDEX)
    if bottom not in (0, BOTTOM_KEY_INDEX):
        raise ValueError(
            f"[pitch].bottom_key_semitone must be {BOTTOM_KEY_INDEX} or 0, got {bottom!r}")
    shift = BOTTOM_KEY_INDEX - bottom
    table = [0] * shift + [
        math.floor(scale * (s / 12.0 + offsets[s] / 1200.0) + 0.5)
        for s in range(max(offsets) + 1 - shift)
    ]
    if len(table) != PITCH_TABLE_ENTRIES:
        raise ValueError(
            f"Pitch curve has {len(table)} entries, firmware needs {PITCH_TABLE_ENTRIES}.")
    # Strictly increasing, not merely non-descending.  Two adjacent entries at
    # the same DAC count is a semitone that plays the pitch of its neighbour,
    # and the remap has no way to say so; the real tables step by 25 counts at
    # the closest, so a repeat is a corrupt table rather than a fine one.  The
    # entries under the 0 V pitch are 0 V on purpose and are not read as one.
    flat = [i for i in range(shift + 1, len(table)) if table[i] == table[i - 1]]
    if flat:
        raise ValueError(
            f"Pitch curve repeats a DAC count at semitone{'s' if len(flat) > 1 else ''} "
            f"{', '.join(str(i - shift) for i in flat[:6])}"
            f"{'...' if len(flat) > 6 else ''} - that semitone would play its "
            f"neighbour's pitch. Check the calibration table.")
    if table != sorted(table):
        raise ValueError("Pitch curve is not monotonic. Check the calibration table.")
    if table[shift] < 0 or table[-1] > 4095:
        raise ValueError("Pitch curve leaves the 12-bit DAC range.")
    return table


def octave_width_volts(offsets: dict[int, float], semitone: int) -> float:
    """Volts per octave the 208 actually needs around this semitone.

    A cent of pitch costs more voltage where the oscillator's scaling is
    stretched, so folding a tuner reading into the table has to use the local
    width rather than a nominal 1 V.
    """
    top = max(offsets)
    low = min(semitone, max(0, top - 12))
    high = min(low + 12, top)
    span = high - low
    if span == 0:
        return 1.0
    volts = (high / 12.0 + offsets[high] / 1200.0) - (low / 12.0 + offsets[low] / 1200.0)
    return volts * 12.0 / span


# A key at the oscillator's ceiling steps by nothing, and a step of nothing
# would make its correction infinite.  A quarter of a semitone quadruples it
# at most, which is as far as one pass should go on the say-so of two readings.
GAIN_FLOOR = 0.25


def measured_gain(readings: dict[int, float], semitone: int) -> float:
    """How much pitch the oscillator gave for the semitone the table asked for.

    The step the readings show to each measured neighbour, over the 100 cents
    the table meant by it: 1.0 tracks, 0.6 gives 60 cents for the semitone.
    The correction is divided by it.  Without that the fold assumed 100 cents
    of CV would answer with 100 cents of pitch, which is what stops being true
    at the top of a 208's range - a replaced expo converter (2026-09-17) gave
    146 cents for 240 of CV at the top key, so every pass recovered ~60% of
    what was left and less as the ceiling came closer.  Dividing by the step
    the sweep already measured is a Newton step on that secant; where tracking
    is normal it is 1 to within the noise of two readings.  The page's
    measuredGain() in web/buildlib.js is a port of this, and has to stay one.
    """
    steps = []
    if semitone + 1 in readings:
        steps.append(100.0 + readings[semitone + 1] - readings[semitone])
    if semitone - 1 in readings:
        steps.append(100.0 + readings[semitone] - readings[semitone - 1])
    if not steps:
        return 1.0
    return max(GAIN_FLOOR, sum(steps) / len(steps) / 100.0)


# What a saved table records about the round that wrote it, per row: the
# reading each key was pushed from, and the offset that reading was taken
# against.  Two readings a few cents apart over a push of five say nothing
# about a slope, so the pair counts only when the push was at least this.
READ_COL = "Read_Cents"
AGAINST_COL = "Read_Against"
MIN_SECANT_STEP = 30.0


def read_calibration_history(path: Path) -> tuple[dict[int, float], dict[int, float]]:
    """The record columns of a calibration table: semitone -> (read, against).

    Blank cells, and tables written before the columns existed, record nothing.
    """
    lines = [ln for ln in read_lines(path) if not ln.lstrip().startswith("#")]
    delimiter = ";" if lines[0].count(";") else ","
    read: dict[int, float] = {}
    against: dict[int, float] = {}
    for row in csv.DictReader(lines, delimiter=delimiter):
        r = (row.get(READ_COL) or "").strip()
        a = (row.get(AGAINST_COL) or "").strip()
        if r and a:
            semitone = int(row["Semitone"])
            read[semitone] = float(r)
            against[semitone] = float(a)
    return read, against


def key_delta(offsets: dict[int, float], readings: dict[int, float], semitone: int,
              history: tuple[dict[int, float], dict[int, float]]) -> float:
    """The push one key needs, in ramp-cents.

    With the previous round on record the key's own slope is in hand: pitch
    gained over CV added between that round and this one.  Dividing the
    reading by that is a Newton step on the key itself rather than on the
    semitone below it, and near an oscillator's ceiling that is the difference
    between one round and three: the step below E5 said 0.58 when the slope at
    E5 was already 0.5 and falling (2026-09-17).  The record counts only when
    the last push was at least MIN_SECANT_STEP and the pitch moved the way the
    CV did; otherwise, and on a first round, the step to the neighbours stands
    in.  The page's keyDelta() in web/buildlib.js is a port of this, and has
    to stay one.
    """
    r = readings[semitone]
    read, against = history
    if semitone in read and semitone in against:
        pushed = offsets[semitone] - against[semitone]     # ramp-cents
        gained = r - read[semitone]                        # cents of pitch
        if abs(pushed) >= MIN_SECANT_STEP and gained / pushed > 0:
            return -r / max(GAIN_FLOOR, gained / pushed)
    return -r * octave_width_volts(offsets, semitone) / measured_gain(readings, semitone)


def fold_measurement(cfg: dict, calibration: Path, measurement: Path) -> None:
    """Fold fresh tuner readings into the calibration table.

    The measurement file needs a Semitone (or Key) column and a Measured_Cents
    column, positive when the note played sharp.  Corrections accumulate: the
    reading is relative to firmware that already applies the existing table.
    """
    offsets = read_calibration(calibration)
    lines = [ln for ln in read_lines(measurement) if not ln.lstrip().startswith("#")]
    delimiter = ";" if lines[0].count(";") else ","
    updates: dict[int, float] = {}
    # Where the bottom key sits in the table: three semitones above the 0 V
    # pitch with the offset, on it for a 208c build - see pitch_table().
    bottom = cfg.get("pitch", {}).get("bottom_key_semitone", BOTTOM_KEY_INDEX)
    for row in csv.DictReader(lines, delimiter=delimiter):
        raw = (row.get("Measured_Cents") or "").strip()
        if not raw:
            continue
        # Three accepted ways to say which note was measured.  "Semitone" is an
        # index into the calibration table (0 = the 208's 0 V pitch);
        # "Semitones" and "Key" are relative to the bottom key, a C, which the
        # build puts `bottom` semitones above that.  Keys are numbered from 1.
        if (row.get("Semitone") or "").strip():
            semitone = int(row["Semitone"])
        elif (row.get("Semitones") or "").strip():
            semitone = int(row["Semitones"]) + bottom
        elif (row.get("Key") or "").strip():
            semitone = int(row["Key"]) - 1 + bottom
        else:
            raise SystemExit(f"{measurement.name}: rows need a Semitone, Semitones or Key column")
        if semitone not in offsets:
            raise SystemExit(f"{measurement.name}: semitone {semitone} is outside the table")
        updates[semitone] = float(raw)

    if not updates:
        raise SystemExit(f"{measurement.name}: no Measured_Cents values")

    # Extrapolated rows above the highest measured note only ever held that
    # note's correction, so they follow it rather than keeping a stale
    # value.  Only the rows that actually hold it, though: a tail beyond a
    # measured row the reading never reached holds THAT row's correction,
    # and a partial sweep of the lower keys used to drag it anyway.
    highest = max(updates)
    history = read_calibration_history(calibration)
    tail_delta = key_delta(offsets, updates, highest, history)

    text = read_lines(calibration)
    # The reader detects the delimiter and reads columns by header name; the
    # rewrite used to hard-code ';' and columns 3/4, so a comma-delimited
    # table that every build path accepts crashed the fold with a traceback.
    header_line = next(ln for ln in text
                       if not ln.lstrip().startswith("#") and ln.strip())
    cal_delim = ";" if header_line.count(";") else ","
    columns = [c.strip() for c in header_line.split(cal_delim)]
    try:
        cents_col = columns.index("Offset_Cents")
        source_col = columns.index("Source")
    except ValueError:
        raise SystemExit(
            f"{calibration.name}: the fold needs Offset_Cents and Source "
            "columns to rewrite") from None
    # A table written before the record columns existed gets them now, at
    # the end, so it loads everywhere it did and records from this round on.
    for name in (READ_COL, AGAINST_COL):
        if name not in columns:
            columns.append(name)
    read_col = columns.index(READ_COL)
    against_col = columns.index(AGAINST_COL)
    # A comment, the header or a blank line carries no reading and is copied
    # through untouched.  The blank is the one worth stating: csv.DictReader
    # skips it, so read_calibration above accepts a table with one in it and
    # every other reader of the format does too - the rewrite used to split it
    # anyway and die on int("") with a traceback, on a file the same command
    # had just read.
    def fields(line: str) -> list[str] | None:
        if (line.lstrip().startswith("#") or line.startswith("Semitone")
                or not line.strip()):
            return None
        parts = line.split(cal_delim)
        return parts + [""] * (len(columns) - len(parts))

    rows = [(int(parts[0]), parts)
            for parts in map(fields, text) if parts is not None]
    # The tail ends at the first row above the reading that was measured
    # (or set by the octave calibration) rather than extrapolated.
    tail_end = min((s for s, parts in rows
                    if s > highest and parts[source_col] != "extrapolated"),
                   default=None)
    out, applied, trailing = [], 0, 0
    for line in text:
        parts = fields(line)
        if parts is None:
            out.append(cal_delim.join(columns) if line is header_line else line)
            continue
        semitone = int(parts[0])
        if semitone in updates:
            error = updates[semitone]
            # a sharp note needs less voltage: by the key's own slope when a
            # round is on record, else by the local octave width and the
            # step this oscillator gives for a semitone
            delta = key_delta(offsets, updates, semitone, history)
            parts[cents_col] = f"{offsets[semitone] + delta:.6f}"
            parts[source_col] = "measured"
            parts[read_col] = f"{error:.6f}"
            parts[against_col] = f"{offsets[semitone]:.6f}"
            applied += 1
        elif (semitone > highest and parts[source_col] == "extrapolated"
              and (tail_end is None or semitone < tail_end)):
            parts[cents_col] = f"{offsets[semitone] + tail_delta:.6f}"
            # moved without a reading: nothing to record a slope from
            parts[read_col] = parts[against_col] = ""
            trailing += 1
        out.append(cal_delim.join(parts))
    calibration.write_text("\n".join(out) + "\n")
    print(f"folded {applied} reading(s) into {display_path(calibration)}")
    if trailing:
        print(f"  {trailing} extrapolated row(s) above semitone {highest} followed it")
    print("  rebuild to apply them")


# ---------------------------------------------------------------------------
# Intel HEX
# ---------------------------------------------------------------------------
def parse_hex(path: Path) -> tuple[dict[int, int], int]:
    return parse_hex_text(path.read_text(), path.name)


def parse_hex_text(text: str, name: str) -> tuple[dict[int, int], int]:
    memory: dict[int, int] = {}
    upper = 0
    start_linear = 0x80002000
    for number, line in enumerate(text.splitlines(), 1):
        if not line.startswith(":"):
            raise ValueError(f"{name} line {number}: missing Intel HEX colon")
        record = bytes.fromhex(line[1:])
        if sum(record) & 0xFF:
            raise ValueError(f"{name} line {number}: bad checksum")
        length, kind = record[0], record[3]
        # The checksum cannot catch a wrong partition - the byte sum is zero
        # however the bytes are split - so the declared length is held to the
        # bytes actually present: 4 of header, the payload, 1 of checksum.
        if len(record) != 5 + length:
            raise ValueError(
                f"{name} line {number}: declares {length} data bytes, "
                f"carries {len(record) - 5}")
        address = (record[1] << 8) | record[2]
        data = record[4 : 4 + length]
        if kind == 0:
            for offset, value in enumerate(data):
                location = upper + address + offset
                if location in memory:
                    raise ValueError(f"duplicate byte at 0x{location:08X}")
                memory[location] = value
        elif kind == 4:
            upper = int.from_bytes(data, "big") << 16
        elif kind == 5:
            start_linear = int.from_bytes(data, "big")
        elif kind == 1:
            break
        else:
            raise ValueError(f"{name} line {number}: record type {kind}")
    return memory, start_linear


def render_hex(memory: dict[int, int], start_linear: int) -> str:
    def record(kind: int, address: int, data: bytes = b"") -> str:
        body = bytes([len(data), (address >> 8) & 0xFF, address & 0xFF, kind]) + data
        return ":" + (body + bytes([(-sum(body)) & 0xFF])).hex().upper()

    lines: list[str] = []
    addresses = sorted(memory)
    index = 0
    current_upper = None
    while index < len(addresses):
        start = addresses[index]
        upper = start >> 16
        if upper != current_upper:
            lines.append(record(4, 0, upper.to_bytes(2, "big")))
            current_upper = upper
        chunk = bytearray([memory[start]])
        index += 1
        while index < len(addresses) and len(chunk) < 16:
            expected = start + len(chunk)
            if addresses[index] != expected or (expected >> 16) != upper:
                break
            chunk.append(memory[expected])
            index += 1
        lines.append(record(0, start & 0xFFFF, bytes(chunk)))
    lines.append(record(5, 0, start_linear.to_bytes(4, "big")))
    lines.append(record(1, 0))
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# Assembler driver
# ---------------------------------------------------------------------------
def resolve_flags(cfg: dict) -> tuple[dict[str, bool], dict[str, bool], list[str]]:
    blocks: dict[str, bool] = {}
    features: dict[str, bool] = {}
    summary: list[str] = []
    for setting, (block_names, feature_names) in FEATURE_MAP.items():
        value = get(cfg, setting)
        expected = ENABLED_WHEN[setting]
        enabled = value == expected
        if setting == "pressure.multi_key":
            enabled = value in ("mean", "max")
        if not enabled and isinstance(expected, bool) is False and value != "factory":
            raise ValueError(
                f"{setting}: {value!r} is not a known setting "
                f"(expected {expected!r} or 'factory')"
            )
        # A block can carry more than one behaviour: the key-table rotation
        # serves the jack transposer and the quantised preset voltage alike.
        # Accumulate rather than assign, or whichever setting the map happens
        # to visit last switches off a cave the other one asked for.
        for name in block_names:
            blocks[name] = blocks.get(name, False) or enabled
        for name in feature_names:
            features[name] = features.get(name, False) or enabled
        summary.append(f"  {setting:28s} {value!r}{'' if enabled else '  (factory)'}")
    return blocks, features, summary


def write_properties(path: Path, cfg: dict, blocks, features, tables) -> None:
    lines = [
        "# Generated by tools/build.py. Do not edit.",
        f"# Source: {cfg['_config_name']}",
    ]
    for name, enabled in sorted(blocks.items()):
        lines.append(f"block.{name}={1 if enabled else 0}")
    for name, enabled in sorted(features.items()):
        lines.append(f"feature.{name}={1 if enabled else 0}")
    for name, value in sorted(cfg.get("_numbers", {}).items()):
        lines.append(f"number.{name}={value}")
    for name, values in sorted(tables.items()):
        lines.append(f"table.{name}=" + ",".join(str(v) for v in values))
    path.write_text("\n".join(lines) + "\n")


def run_ghidra(cfg: dict, properties: Path, log: Path) -> str:
    configured = cfg.get("tools", {}).get("ghidra_home", "")
    ghidra_home = Path(os.environ.get("GHIDRA_HOME") or configured)
    headless = ghidra_home / "support" / "analyzeHeadless"
    if not str(ghidra_home) or not headless.exists():
        raise SystemExit(
            f"Ghidra not found at {headless}\n"
            "Set GHIDRA_HOME, or put ghidra_home under [tools] in "
            "config/local.toml (untracked)."
        )
    project_dir = BUILD / "ghidra_project"
    project_dir.mkdir(parents=True, exist_ok=True)
    factory = REPO / cfg["firmware"]["factory_hex"]
    imported = (project_dir / "buchla218.rep").exists()

    command = [str(headless), str(project_dir), "buchla218"]
    if imported:
        command += ["-process", factory.name, "-noanalysis"]
    else:
        command += ["-import", str(factory), "-processor", "avr32:BE:32:default",
                    "-noanalysis"]
    command += [
        "-readOnly",
        "-scriptPath", str(REPO / "src"),
        "-postScript", "AssemblePressureFix.java", str(properties),
    ]
    result = subprocess.run(command, capture_output=True, text=True)
    output = result.stdout + result.stderr
    log.write_text(output)
    if result.returncode != 0 or "IllegalStateException" in output or "ERROR REPORT SCRIPT ERROR" in output:
        for line in output.splitlines():
            if "Exception" in line or "ERROR" in line:
                print(line, file=sys.stderr)
        raise SystemExit(f"Ghidra assembly failed — full log: {log}")
    return output



# The JavaScript assembler in tools/avr32/, used instead of Ghidra when
# --no-ghidra is given.  It reproduces Ghidra's encoding exactly; see
# tools/avr32/README.md for how that is established and checked.
AVR32 = REPO / "tools" / "avr32"

# jsc ships with macOS and needs nothing installed; node is the fallback.
JS_ENGINES = [
    Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/"
         "Helpers/jsc"),
]


def find_js_engine() -> tuple[list[str], str]:
    for engine in JS_ENGINES:
        if engine.exists():
            return [str(engine)], engine.name
    for name in ("node", "nodejs", "bun", "deno"):
        found = shutil.which(name)
        if found:
            return ([found, "run"] if name == "deno" else [found]), name
    raise SystemExit(
        "no JavaScript engine found for --no-ghidra.\n"
        "  macOS ships one at /System/Library/Frameworks/JavaScriptCore."
        "framework/Versions/A/Helpers/jsc\n"
        "  otherwise install Node.")


def run_javascript(properties: Path, log: Path) -> str:
    """Assemble the patch set without Ghidra.

    The sources are concatenated into one bundle rather than passed as
    separate files, because only jsc loads several scripts into a shared
    scope; Node would run just the first.  One code path for every engine, and
    the bundle is also exactly what a browser build would load.
    """
    # Regenerate program.js from the Java first, so it cannot go stale against
    # a source edit.
    subprocess.run([sys.executable, str(AVR32 / "transpile.py")],
                   check=True, cwd=REPO, capture_output=True)

    parts = ["shim.js", "encoder.js", "runtime.js", "program.js", "assemble.js"]
    bundle = BUILD / "assemble_bundle.js"
    bundle.write_text("\n".join((AVR32 / name).read_text() for name in parts))

    command, engine = find_js_engine()
    argv = command + [str(bundle)]
    # jsc needs `--` before script arguments; node takes them directly.
    argv += ["--", str(properties)] if engine == "jsc" else [str(properties)]

    result = subprocess.run(argv, capture_output=True, text=True, cwd=REPO)
    output = result.stdout + result.stderr
    log.write_text(output)
    if result.returncode != 0 or "ASSEMBLY FAILED" in output:
        for line in output.splitlines()[:20]:
            print(line, file=sys.stderr)
        raise SystemExit(f"JavaScript assembly failed — full log: {log}")
    print(f"  assembled with {engine} (no Ghidra)")
    return output


PATCH_RE = re.compile(r"^PATCH ([0-9a-f]{8}) ([0-9a-f]+)(?: ; (.*))?$")
EXTENT_RE = re.compile(r"^EXTENT ([0-9a-f]{8}) ([0-9a-f]{8}) (\S+)$")

# Every RAM region our code owns, as (start, end, name).  Declaring them here
# means the build fails on an overlap instead of the instrument misbehaving:
# a cave writing into another's state is invisible in the patch bytes, since
# the addresses only exist as immediates.
# What the image marker leaves out (see the fingerprint in main): the option
# cells that are runtime since stage 2 phase B, and the pattern bank they
# alone read.  Mirrored by MARKER_EXCLUDES in web/buildlib.js.
MARKER_EXCLUDES = frozenset({
    "knob1", "knob2", "knob3", "knob4", "pattern_count",
    "arp_pattern_bank", "arp_pattern_len",
    "latching_arp", "sequencer", "quantize_presets", "portamento_in",
    "pressure_fix", "pressure_portamento", "clock_divide", "alternate_tunings",
    # And the record's own data, since 2026-09-23 (the owner's criterion:
    # every setting over MIDI): the record bounds-checks all of it, the
    # period included, which is number cell 10 and read by every octave
    # site since the same evening.
    "octave_units", "pitch_remap", "tuning_slot0", "tuning_slot1", "tuning_slot2", "tuning_period_keys",
    "tie_glide_rate", "strip_halfway_units", "clock_min_ms", "clock_rearm_us",
    "clock_lock_pulses", "transpose_cv_period", "transpose_cv_zero",
    "transpose_cv_hysteresis", "chord_hold_scans", "latch_state_hold_scans",
})

RAM_REGIONS = [
    # These used to sit inside the factory's own 16-tap pressure history at
    # 0x3216..0x3235, which was only free because pitch_clamp_skip_1 jumped
    # over the filter that shifts it.  That made the skip load-bearing and
    # meant the factory filter could never come back, however the options
    # were set.  The block moved here whole, keeping its relative offsets:
    # the initialiser addresses it as base+2/+6/+a/+c.
    (0x60E4, 0x60E6, "tuning-apply guard"),
    (0x60E6, 0x60E8, "arp knob 2 latch"),
    # 0x60E8 and 0x60EC were "arp last countdown" and "arp gate threshold".
    # Nothing in the firmware reads or writes either any more - the audit
    # walked every base-plus-offset access in the built image and found none -
    # so they were removed rather than left looking like live state.  Both are
    # live again from 2026-09-12, for the jack transposer: 0x60E8 as the
    # filter pole, 0x60EC as the displacement carried across a table rebuild.
    # Only live with portamento_in.cv_filter_shift above zero, which is not
    # the default: the pole was audible as a slew and the hysteresis does the
    # steadying instead.  The bootstrap clears this unconditionally anyway, so
    # turning the option back on cannot start from a retained value.
    (0x60E8, 0x60EA, "jack CV filter, one pole on the raw count (option, off)"),
    (0x60EA, 0x60EC, "arp knob 3 latch"),
    # How far the sounding base stands from its key's table entry - the arp's
    # random octave, a latched slot's stamp, a step's pitch left standing -
    # measured before a rebuild and put back after it, so the refresh moves
    # the note by the interval its key moved instead of re-reading the table
    # and flattening it.  Written and read inside one rebuild, so neither
    # this nor the key below is first-use initialised.
    (0x60EC, 0x60EE, "jack transposer: the sounding base's displacement"),
    (0x60EE, 0x60EF, "deferred-pulse countdown, in scans"),
    (0x60EF, 0x60F0, "previous switch position"),
    (0x60F0, 0x60F2, "knob 4 latch: vibrato raw value or transpose zone"),
    # Our own cell, not the factory's state+0x38c: that byte is the factory
    # weighted-random selector's bias parameter, and borrowing it meant a
    # factory-knobs build still had knob 1 writing over a live factory
    # setting.
    (0x60F2, 0x60F3, "arp knob 1 latch"),
    # Published by preset_degrees every scan and read by preset_entry: the
    # preset's own contribution in degrees, kept apart from the jack's so the
    # recorder can bake one in and normalise the other out.
    (0x60F3, 0x60F4, "the preset voltage's shift, in degrees"),
    # The preset degrees a take was born under, adopted by the first note into
    # an empty one exactly as 0x62f4 adopts the transpose.  Playback works
    # against this, not the live count, or the preset cancels out and a
    # playing take cannot be transposed at all.
    (0x6091, 0x6092, "the preset degrees a take was born under"),
    (0x6092, 0x6093, "the preset degrees the last rebuild saw, for the latch"),
    (0x6000, 0x6021, "arp press-order list"),
    (0x6024, 0x6026, "vibrato LFO phase"),
    (0x6026, 0x6028, "vibrato smoothed depth"),
    (0x6028, 0x602A, "vibrato output offset"),
    (0x602A, 0x602C, "power-up marker"),
    (0x602C, 0x602E, "interpolator target snapshot"),
    (0x602E, 0x6030, "interpolator ticks remaining"),
    (0x6032, 0x6036, "profiler reports"),
    (0x6036, 0x6038, "interpolator target"),
    (0x6038, 0x6044, "profiler accumulators"),
    (0x6044, 0x6046, "clock-latency edge-to-claim age"),
    (0x6046, 0x604C, "octave-switch shadow"),
    (0x604C, 0x604E, "octave-switch boot counter"),
    (0x604E, 0x6050, "jack transposer: the slot's own pitch of the key being recorded"),
    (0x6050, 0x6080, "pressure history taps"),
    (0x6080, 0x6082, "filter sample count"),
    (0x6082, 0x6084, "filter depth"),
    (0x6084, 0x6086, "interpolator step count"),
    (0x6086, 0x6088, "filter ring index"),
    (0x6088, 0x608C, "filter running sum"),
    (0x608C, 0x608E, "filter newest sample"),
    # The pitch the DAC was showing when a beat claimed the step, republished
    # every unclaimed scan.  A claimed beat's scan puts it back, so the new
    # note's pitch cannot reach the output before the gate it belongs to.
    (0x609C, 0x609E, "held pitch, published for a claimed beat"),
    # What the latch toggle stamps a press with and the hold re-bases to,
    # republished every scan by latch_hold: the live transpose while each
    # latched note keeps the transpose it was entered at, the set's
    # reference (0x6580) while the whole set follows the pad.
    (0x609E, 0x60A0, "latch transpose term for the toggle"),
    (0x60A0, 0x60A2, "live transpose offset"),
    (0x60A2, 0x60DC, "latch pitch stamps"),
    # The gate's absolute COUNT target.  Declared, so that the next cell to be
    # picked out of this page collides here instead of silently inside the
    # stamps above - which is what 0x60A8 did: slot 3.
    (0x60DC, 0x60E0, "claimed beat's gate target, absolute COUNT"),
    (0x60E0, 0x60E2, "blend offset target"),
    (0x60E2, 0x60E4, "blend applied offset"),
    (0x60F4, 0x60F6, "blend previous base"),
    (0x60F6, 0x60F8, "blend target filter"),
    (0x60F8, 0x60FA, "blend hysteresis hold"),
    # The jack transposer: 0xA000 | slot << 8 | degrees, so an unseeded cell
    # reads as invalid; then the shifted table's first entry as written, so a
    # warm restart's unshifted .data copy is noticed and redone.
    (0x60FA, 0x60FC, "jack transposer state: slot and degree shift"),
    (0x60FC, 0x60FE, "jack transposer: table entry 0 as last written"),
    (0x60FE, 0x60FF, "jack transposer: the degree shift frozen for the sounding MIDI note"),
    # Which key that displacement belongs to; 0xFF while the sequencer owns
    # the base, and the refresh then leaves it alone.
    (0x60FF, 0x6100, "jack transposer: the key the refresh belongs to"),
    # Decoupled preset voltages.  The stored value is what the preset output
    # and the pitch adder both read; the snapshot and the flag are what stop a
    # pad hold from snatching the stored value to wherever the knob happens to
    # be standing.
    (0x613A, 0x6142, "preset voltage store"),
    (0x6142, 0x614A, "preset knob snapshot"),
    (0x614A, 0x614E, "preset following flags"),
    # Which way the mirror order is travelling; it turns at the ends.
    (0x614E, 0x614F, "arp mirror direction"),
    # Where knob 2's pattern has got to, wrapped at that pattern's length.
    (0x6150, 0x6152, "arp pattern step"),
    # Which half of the swung pair the next step is - or, with knob 2
    # quantized instead, which half of the beat the last hit fell on.
    (0x6152, 0x6153, "arp swing parity / quantized beat half"),
    # What the last quantized reload's division left, so a beat that is not
    # an even number of scans still keeps the grid over a run of hits.
    (0x6153, 0x6154, "quantized rhythm: halves of a scan carried between reloads"),
    # The sequencer's pad chord: hold counter, armed, selected, mode, the pad
    # the selection is frozen at, last scan's touch levels, the octave shadow
    # (+9: the active pad while pads 2-4 are all up, which a completed chord
    # or latch-state toggle restores), and the blink counter every light this
    # firmware adds shares.
    (0x6154, 0x6160, "sequencer chord and mode"),
    # 64 recorded pitches, then how many there are, where play has got to,
    # and the pitch the step about to sound carries.
    (0x6160, 0x61E6, "sequencer steps"),
    # The external clock: diagnostic milliseconds / dispatch stamp, measured
    # period, acquisition confidence, and divide phase. The active-divider
    # latch and physical edge timestamps are separate, below.
    (0x61E6, 0x61EE, "external clock divider"),
    # The key each recorded step was played on.  The pitch beside it is what
    # the CV plays; this is what MIDI names the note by.
    (0x61EE, 0x622E, "sequencer step keys"),
    # The strip's own mode, plus one, for as long as record has it aside.
    # Zero means nothing is being held and a restore cannot fire twice.
    (0x622E, 0x6230, "strip mode borrowed by record"),
    # The key a note-on left for record to sound, plus one, so that the
    # cleared state is "nothing waiting" rather than key zero.
    (0x6230, 0x6232, "the key record has yet to sound"),
    (0x6232, 0x6233, "unconsumed low interval, GPIO ISR"),
    (0x6233, 0x6234, "acquired divider latch"),
    (0x6234, 0x6236, "clock FIFO producer and consumer indices"),
    (0x6236, 0x6238, "input-present and output-step-in-flight flags"),
    (0x6238, 0x6244, "low, accepted and consumed COUNT timestamps"),
    (0x6244, 0x6254, "cycles/ms, low qualification, refractory and release"),
    (0x6254, 0x6258, "last physical output COUNT timestamp"),
    # A bare pad press has to be HELD to mean preview or backspace: a quick
    # tap still belongs to whatever else the pad does, which is how octave 3
    # became impossible to choose without deleting a note.
    (0x6258, 0x625A, "saturating capture FIFO overrun count"),
    (0x625A, 0x625B, "physical output timestamp valid"),
    # Set beside the scan's countdown when a clock is present, cleared by
    # whichever context takes the step. Inside the 0x6232..0x62E0 block the
    # startup initialiser zeroes, so a warm restart cannot fire a stale one.
    (0x625B, 0x625C, "the step's trigger is claimable by the 1 kHz flush"),
    (0x625C, 0x625D, "which pad a bare hold is counting, plus one"),
    (0x625D, 0x625E, "how many scans it has been held"),
    (0x625E, 0x6260, "gate-off threshold set by the last pulse that fired a step"),
    (0x6260, 0x62E0, "32-entry clock timestamp FIFO (31 usable)"),
    # Completed edit gestures commit immediately. A failed
    # lap is latched, not retried on every scan: 0 clean, 1 pending, 2 failed.
    (0x62E0, 0x62E1, "persistence request/result"),
    (0x62E1, 0x62E2, "which rotation page holds the newest record"),
    # Both inside the block the boot wrapper zeroes before the record is
    # restored: the state comes back from the record's byte 0x19 - the
    # tuning slot comes back from 0x1a in the same pass - and a stale
    # countdown would flash the pads at power-up.
    (0x62E2, 0x62E3, "latch transpose state, persisted: 0 hold, 1 transpose"),
    (0x62E3, 0x62E4, "pads 2 & 3 acknowledgment countdown, in scans"),
    (0x62E4, 0x62E8, "the sequence number that record carries"),
    # One stamp per knob, the raw ADC value plus one; zero means no edit has
    # parked anything and the knob's other job may follow it live.
    (0x62E8, 0x62F0, "where each preset edit left its knob, plus one"),
    (0x62F0, 0x62F4, "clock-latency internal-beat claim stamp"),
    (0x62F4, 0x62F6, "the transpose the take was born under (its reference)"),
    # The scan watches for two gestures ENDING, so it has to remember what
    # they looked like on the previous scan.
    (0x62F8, 0x62F9, "logical sequencer mode last scan, preview counts as WRITE"),
    (0x62F9, 0x62FD, "each preset was edited since its last full release"),
    (0x62FD, 0x62FE, "the stored record has been restored this power-up"),
    # A preview is a take being listened back to, not a take being
    # finished: it must not read as leaving record mode.
    (0x62FE, 0x62FF, "a one-shot preview of the take is playing"),
    (0x62FF, 0x6300, "explicit CLEAR event awaiting persistence scan"),
    # The release is timed from the 1 ms task, not from COUNT: COUNT is
    # scaled by the CPU-frequency word, and on the instrument a nominal
    # 2600 ms release expired in well under a second.
    (0x62F6, 0x62F8, "the millisecond count at the last accepted edge"),
    # The record staged for writing, 8-byte aligned and a multiple of 8 long,
    # so the flash driver takes its simple aligned path - the same reason the
    # factory stages its own record rather than writing from scattered state.
    (0x6300, 0x6420, "canonical v4 record, staged for body then marker commit"),
    (0x6640, 0x674C, "canonical musical payload from completed edit gestures"),
    # The take's octave reference in the same snapshot, apart from the block
    # above because the block is full: persist_capture's sequence bit writes
    # it (zero for an empty take) and persist_pack stages it at record offset
    # 0x11c.  persist_boot's capture initialises it before anything reads it.
    (0x6DD0, 0x6DD2, "the take's octave reference, completed-edit snapshot for record 0x11c"),
    # blend_goal writes it every time the adder runs, and option_boot_blend
    # zeroes it at every boot.  The deficit is what the adder's clamp took
    # from the target, spent from the applied offset by blend_deficit on the
    # scan it changes.
    (0x6E10, 0x6E12, "the blend target's deficit under the adder's clamp"),
    # The settings mirror: the record's payload from 0x20, in RAM, which is
    # what every table reader and the ten runtime numbers address.  Filled
    # at boot from the image's own tables, then from the newer valid slot at
    # 0x8003d000/0x8003d800.  See docs/PLAN-SETTINGS.md and tools/settings.py.
    (0x6800, 0x6840, "settings mirror: 32 number cells"),
    (0x6840, 0x68E0, "settings mirror: pitch curve, 80 halfwords (the 80th was the pad until 3.2)"),
    (0x68E0, 0x69A0, "settings mirror: three tuning tables"),
    (0x69A0, 0x69A8, "settings mirror: keys per period"),
    (0x69A8, 0x6A28, "settings mirror: pattern masks, two halfwords each"),
    (0x6A28, 0x6A68, "settings mirror: pattern lengths"),
    (0x6A68, 0x6A6B, "settings NRPN state: parameter MSB/LSB, data MSB"),
    # Calibration mode (NRPN 0x3f05), 1 while it is on.  The byte that was
    # the pad after the data MSB, so the boot's store that clears the data
    # byte clears it too: SRAM survives the 0x3f04 restart.
    (0x6A6B, 0x6A6C, "calibration mode: on while 1, cleared at every boot"),
    (0x6A6C, 0x6A70, "settings NRPN state: the dump cursor"),
    (0x6A70, 0x6A78, "settings loader state: commit state, slot loaded, generation"),
    (0x6A80, 0x6D28, "settings record staged for a commit, marker erased"),
    # The low byte of option cells 16..31, copied by settings_boot after the
    # record load and read by every option's dispatcher, shim and gate: an
    # NRPN write changes the mirror and not these, so a code path never
    # switches under live state.  The page sends a restart (0x3f04) to
    # apply them, which is a power cycle by way of the watchdog.
    (0x6D28, 0x6D38, "live option bytes: cells 16..31 as booted"),
    # Knob 1's value while knob 1 blends, zero while it picks orders or is
    # factory: what the sequencer's shuffle reads, so a recorded order is
    # kept unless the blend is the knob's job.  Written beside the knob-1
    # latch every scan; zeroed at boot with the live bytes.
    (0x6D38, 0x6D39, "knob 1 blend latch"),
    # The boot guard (2026-09-26): whether this boot armed ISP_FORCE and
    # still owes the confirmation, and the image marker the confirmation
    # writes.  boot_guard_arm writes both at every boot before anything
    # reads them.
    (0x6D3A, 0x6D3B, "boot guard: confirmation owed"),
    (0x6D3C, 0x6D40, "boot guard: the image marker to confirm"),
    # Calibration mode's two cells, both written by the 0x3f05 that turns it
    # on before anything reads them, so neither needs clearing at boot.
    (0x6D40, 0x6D44, "calibration mode: the millisecond count at the last note-on"),
    (0x6D44, 0x6D45, "calibration mode: the pitch-table entry it plays, 0..79"),
    # midi_clock_stamp and midi_start_stamp write it before the factory sets
    # the MIDI-running byte, so midi_clock_release never reads it unwritten.
    (0x6D46, 0x6D48, "MIDI clock: the millisecond count at the last clock or Start"),
    # midi_thru_boot empties it at every boot, before the UART or USB can fill it.
    (0x6D48, 0x6D52, "MIDI thru: queue head, tail and eight realtime bytes for MIDI out"),
    # Above the declared map, in RAM nothing else reaches: measured on
    # 2026-09-13, the deepest stack across a sounding scan, preset and jack
    # movement, a completed take with its flash save and a cold boot came to
    # 140 bytes below 0x7800, and no byte between 0x6586 and 0x77a3 was
    # written at all.  The pad octave mode took 0x6586..0x6591 on
    # 2026-10-06.
    (0x6600, 0x6640, "per-step preset degrees: the count each step was recorded under"),
    (0x608E, 0x608F, "latch-position mirror"),
    (0x6090, 0x6091, "tuning slot, persisted: 0..2"),
    (0x6094, 0x6098, "output error accumulator"),
    (0x6098, 0x609A, "vibrato error accumulator"),
    # Two bytes, not four: the second halfword was reserved for a pressed-
    # pitch snapshot that was never implemented.
    (0x609A, 0x609C, "latch probe snapshot"),
    (0x6100, 0x613A, "corrected-pressure cache"),
    # The recording audition's pinned pitch and the delete-pad flash, with
    # the pressure-ownership maps, above the persistence staging and
    # snapshot blocks.  Every cell is written before it is read or
    # validated before it is trusted, so none of this needs the first-use
    # fill.  The flash countdown is also cleared by the startup wrapper,
    # because SRAM survives a same-image warm restart.
    (0x6500, 0x6502, "the audition's pinned pitch, biased by 0x8000; zero for none"),
    (0x6502, 0x6503, "delete-pad flash countdown, in scans"),
    # Written by seq_select as it fires a step, read by seq_gate_length for
    # the length of that step; the cursor is already on the next one.
    (0x6503, 0x6504, "the sequencer step sounding now"),
    (0x6504, 0x6521, "owner: which key's press made each slot's note, plus one"),
    (0x6521, 0x653E, "current: the slot each key's note lives in, plus one"),
    (0x6540, 0x657A, "slot-indexed pressure weights, rebuilt per scan"),
    # The strip lamps' cave.  The shadow is where the factory's own DAC slot 5
    # store was redirected, so it is written every scan whether or not a take
    # is running; the other three only mean anything inside one.
    (0x657A, 0x657C, "strip DAC slot 5, redirected out of the factory store"),
    (0x657C, 0x657D, "strip lamp acknowledgment countdown, in scans"),
    (0x657D, 0x657E, "which lamp it is: 1 a rest, 2 a tie"),
    (0x657E, 0x657F, "last scan's step count, for spotting an append"),
    # The latch's transpose state: the reference is the transpose the state
    # was entered under, set by the toggle; the count only means anything
    # while both pads are down.  All three cells are zeroed by the boot
    # wrapper (persist_boot), which every shipped build carries.
    (0x6580, 0x6582, "latch transpose reference"),
    (0x6582, 0x6584, "pads 2 & 3 hold count, in scans"),
    # Beside the octave shadow at 0x615d: the transpose that octave stands
    # for, which is what the toggle's reference is measured from once the
    # gesture's own pad choice is undone.
    (0x6584, 0x6586, "live transpose shadowed while pads 2-4 are up"),
    # The pad octave mode: the top key held for latch_state_hold_scans and
    # pad 4 tapped puts one period under the octave pads; the bottom key and
    # pad 1 take it away.  The mode comes back from the record's byte 0x1b;
    # persist_boot zeroes the whole block beside the latch's cells above.
    (0x6586, 0x6587, "pad octave mode, persisted: 0 the pads as the factory has them, 1 a period up"),
    (0x6587, 0x6588, "pad octave mode: the pad its acknowledgment flashes"),
    (0x6588, 0x658A, "pad octave mode: pad 1's window, the scans left for a second tap"),
    (0x658A, 0x658C, "pad octave mode: pad 4's window, the scans left for a second tap"),
    (0x658C, 0x658E, "pad octave mode: last scan's touch levels of pads 1 and 4"),
    (0x658E, 0x658F, "pad octave mode: acknowledgment countdown, in scans"),
    (0x658F, 0x6590, "pad octave mode: the tap in progress, the pad's index plus one, bit 7 the second tap"),
    (0x6590, 0x6592, "pad octave mode: the tap's length so far, in scans"),
]

# Factory-owned RAM the patches address absolutely.  Not ours to initialise —
# the factory already does — but listed so that a new cell of our own cannot
# be placed on top of one without the coverage check noticing.
FACTORY_CELLS = [
    (0x29CC, 0x29D0, "CPU frequency, also used by the factory COUNT delay"),
    # Advanced by the factory's 1 kHz timer from main's init on; the main
    # loop times its once-a-second work off it, the boot guard its
    # confirmation.
    (0x2EFC, 0x2F00, "the factory millisecond count"),
    # The two cells preset_degrees reads to decide what the preset voltage is
    # worth: which pad is active, and whether the add-to-pitch switch is in
    # the middle position - the only one that adds the preset to the pitch.
    # ControlRegression drives both directly; 0x342/0x343 read 1/0 in every
    # other position the suite sets up.
    (0x384F, 0x3850, "state+0x2ef: the active preset pad"),
    # The factory's pressure gain, which pitch_clamp_2 replays from the
    # factory's own pair while the fix is off (stage 2 phase F).
    (0x389C, 0x38A0, "state+0x33c: the factory pressure gain"),
    # The two cells pressure_fix's floors read and write by address
    # (2026-09-28): the note-on velocity floor configuration knob 3 sets,
    # which knob4_curve also writes its curve level into, and the
    # conditioner's peak-hold countdown, which peak_hold reloads.
    (0x383B, 0x383C, "state+0x2db: the note-on velocity floor, or knob4_curve's level"),
    (0x3726, 0x3727, "state+0x1c6: the conditioner's peak-hold countdown"),
    # The two cells the edit keys' caves address by the state base since
    # cell 27 (2026-09-23): the remote-enable flag the factory's key 28
    # toggles and the guards read, and the dirty flag both keys set.
    (0x3562, 0x3563, "state+0x2: the factory remote-enable flag"),
    (0x359A, 0x359B, "state+0x3a: the factory settings dirty flag"),
    # The switch byte preset_degrees reads lives inside the region below at
    # 0x38A0, so it needs no entry of its own.
    # 32 halfwords - the tuning applier loop counts MOV R9,0x20 - so the
    # cell ends at 0x894.  It was declared 6 bytes short, which left the
    # last three entries outside the overlap protection this map exists
    # to provide.
    (0x0854, 0x0894, "key pitch table"),
    # The note the arp step sounded, and the flag saying one is sounding.
    # Both are read by the release that stop and clear now do for themselves.
    (0x2EE4, 0x2EE6, "the note the arp is sounding"),
    # table[knob] + CV/2, clamped - written at 0x80002b62.  The divisor must
    # NOT read this: the knob half is the tempo table's OUTPUT, not the knob
    # position, and the CV half is the arp-rate CV input (the 218K+'s own
    # jack; a reassigned input on a modified V3).  The knob alone, as a
    # position, is state+0x2fc raw.
    (0x2EE6, 0x2EE8, "arp rate knob and CV, combined"),
    (0x2EED, 0x2EEE, "arp active-note flag"),
    # Read before the 208-bus note-off and before every bend send.  Named for
    # what it is seen to do, not for a writer this repo has found.
    (0x2EFA, 0x2EFB, "send-enable flag"),
    (0x2EEE, 0x2EF0, "glide rate"),
    (0x3212, 0x3214, "pitch mirror"),
    # The pads' own touch states, the same shape as the keys' array: one byte
    # each, 2 meaning held.  Read only - the factory owns the writing.
    (0x46F0, 0x46F4, "pad touch state"),
    # LUFA's endpoint wait (0x8000d9c4) sets this byte when it times out and
    # clears it when a wait succeeds.  Read only: the settings dump ends on it.
    (0x4718, 0x4719, "USB endpoint wait timed out"),
    # Live again whenever pressure_fix is off: the clamp skips are gated now,
    # so the factory 16-tap pressure history shifts through here in that
    # build.  Declared so no region of ours can ever move back in.
    (0x3216, 0x3236, "factory 16-tap pressure history"),
    (0x3490, 0x34AD, "per-key touch state"),
    # "The keyboard owns a sounding note" - set only inside the mono section
    # of the contact handler, cleared by its lift and by the release the
    # transport now does on the way into PLAY.
    (0x33C5, 0x33C6, "keyboard active-note flag"),
    # One byte per MIDI note: the lift sets a note's byte when the sustain
    # holds it, the port-two note-off clears it, and the sustain's release
    # (0x80005864) drops the gate for every byte still set.  key_midi_live
    # clears it for a note-off it keeps off the wire.
    (0x32D0, 0x3350, "the keyboard's sustained-note marks"),
    # The poly handler's own record of each key's note, and the channel it
    # went out on.  poly_note_path marks a key's channel byte (bit 7) when
    # the handler sends the key's note, and ends that note at the key's
    # lift whatever the switch; the C runtime zeroes both at every reset.
    # It reads the ports' active-note records at 0x3924, declared below.
    (0x3350, 0x336D, "the poly handler's note per key"),
    (0x33C8, 0x33E5, "the poly handler's channel per key, bit 7 its note sounding"),
    # What restart_quiet reads before the watchdog restart.  The factory
    # keeps a record per MIDI note it has sent: a word, 1 while the note
    # sounds, and the channel byte after it, eight bytes a note, set by the
    # note-on sender at 0x80008170 and cleared by the note-off at 0x800081f0.
    # Its panic walks notes 0..126, and restart_quiet reads note 127's.
    (0x3924, 0x3D24, "the factory's active-note table: 128 notes, 8 bytes each"),
    # Port one's transmit ring: 32 three-byte packets, then the read index
    # the USART interrupt advances and the write index 0x80009a64 advances.
    (0x465C, 0x46C4, "port one MIDI transmit ring and its two indices"),
    # The USART interrupt sends a packet a byte an interrupt; this word is
    # its place in the packet, 0 between packets.
    (0x2F74, 0x2F78, "port one transmit interrupt: byte of the packet in flight"),
    # The byte parser's (0x80008db4) count of the message in progress, and
    # its running status: +0x90 of the receive ring at 0x34B0 is set while
    # the status at +0x92 stands.  midi_system_common clears both.
    (0x2F2C, 0x2F2D, "the MIDI byte parser's count of the message in progress"),
    (0x3540, 0x3543, "the MIDI byte parser's running status: valid, taken, status"),
    # The poly-MIDI setting and the arpeggiator mirror beside it.  The
    # contact and lift handlers fork on the pair; key_midi_live reads the
    # setting beside the switch at state+0x340, which PLAY does not set.
    (0x35E4, 0x35E6, "state+0x84/0x85: poly MIDI setting and arp mirror"),
    (0x3599, 0x359A, "state+0x39: global edit mode"),
    (0x35CA, 0x35CC, "state+0x6a/0x6b: transpose enable and knob zone"),
    (0x3686, 0x36C0, "per-key raw pressure"),
    (0x377B, 0x3798, "state+0x21b: per-slot held flags"),
    # The touch scan's own per-key flags: true to the fingers in every arp
    # position, where the pair above is the latch's.  The pad octave mode's
    # key holds counted off them until the double tap (2026-10-07).
    (0x3799, 0x37B6, "state+0x239: per-key touch-scan held flags"),
    # state+0x306: the PORTAMENTO knob, 0..1023.  Six knobs are conditioned
    # together at 0x80007ad8 - portamento, arp rate, and the four preset
    # voltage knobs at 0x30a/0x30c/0x30e/0x310.  The strip is not among them:
    # it is a seven-segment capacitive sensor, and its position is a centroid
    # (0x8000aa98) mapped to state+0x1fe.
    (0x3866, 0x3868, "portamento knob mirror"),
    (0x386A, 0x3872, "state+0x30a..0x310: the four preset knob mirrors"),
    (0x38A0, 0x38AE, "state+0x340: latch, mode and last arp key"),
    (0x38B0, 0x38B2, "state+0x350: transpose"),
    # The pitch the 1 kHz flush transfers.  Declared now that a patch names it
    # by an address the map can see: clock_settle captures it at an external
    # claim and clock_output restores it until completion, so a held beat's
    # gate and pitch leave on one transfer.
    (0x38B8, 0x38BA, "state+0x358: DAC slot 2, the pitch"),
    # The slot the strip's three lamps follow.  The factory wrote it
    # every scan at 0x80003120; strip_dac_redirect sends that store to a
    # shadow of ours and seq_strip_led becomes the only writer of the slot.
    (0x38BE, 0x38C0, "state+0x35e: DAC slot 5, the strip"),
    # Read by seq_strip_led for the finger-down preview: where the finger is
    # (written by the strip watch at 0x8000ad00 while touched) and whether it
    # is down at all.  seq_strip reads the same two through a pool word.
    (0x375E, 0x3760, "state+0x1fe: strip position, raw"),
    (0x3766, 0x3767, "state+0x206: strip touch flag"),
]

# Immediates that are values rather than addresses, so the coverage check does
# not mistake them for a cell.  Anything new landing here deserves a look.
NON_ADDRESS_IMMEDIATES = {0xFFF}


def declared_ram() -> list[tuple[int, int, str]]:
    return sorted(RAM_REGIONS + FACTORY_CELLS)


def check_ram_coverage() -> None:
    """Every RAM cell the assembler addresses must be declared somewhere.

    The patches reach their own state by building the address with `MOV Rn,imm`
    and then loading or storing through it, so that idiom is the inventory.
    Anything it turns up that no region covers is a cell someone added without
    putting it on the map — which is how the vibrato latch came to sit
    undeclared inside the factory's dead filter array.
    """
    source = (REPO / "src" / "AssemblePressureFix.java").read_text()
    # Ordered, and begin() is a barrier: a register does not survive a cave
    # boundary, and pretending it does invents cells.  Carrying one across
    # 2,700 lines resolved `LD.SH R11,R10[0x216]` - the bend offset, off the
    # global state base - to 0x644A, which nothing addresses; the snapshot's
    # old region covered it, so the check passed on a number it made up.
    emits = []
    for token in re.finditer(
            r'begin\(0x[0-9a-fA-F]+L?\)|emit\((?:String\.format\()?"([^"]+)"', source):
        emits.append(token.group(1) if token.group(1) else None)
    movi = re.compile(r"^MOV (R\d+|LR),0x([0-9a-f]+)$")
    addx = re.compile(r"^ADD (R\d+),(R\d+),(R\d+) << 0x\d$")
    # Stores carry no signedness, so ST.H must be accepted alongside LD.SH.
    mem = re.compile(
        r"^(LD|ST)\.(?:UB|SB|UH|SH|W|D|B|H) (?:(R\d+|LR),)?(R\d+|LR)"
        r"\[(?:(-?0x[0-9a-fA-F]+)\])?")

    known: dict[str, int] = {}
    used: dict[int, str] = {}
    for text in emits:
        if text is None:
            known.clear()
            continue
        match = movi.match(text)
        if match:
            known[match.group(1)] = int(match.group(2), 16)
            continue
        match = addx.match(text)
        if match:
            if match.group(2) in known:
                known[match.group(1)] = known[match.group(2)]
            else:
                known.pop(match.group(1), None)
            continue
        match = mem.match(text)
        if match:
            kind, dst, base, disp = match.groups()
            if base in known:
                # The cell actually touched is base plus the literal
                # displacement; recording only the base let a store through a
                # declared base land in undeclared RAM unnoticed.  Indexed
                # accesses keep the base, the only static fact about them.
                value = known[base] + (int(disp, 16) if disp else 0)
                if 0x800 <= value < 0x10000 and value not in NON_ADDRESS_IMMEDIATES:
                    used.setdefault(value, text)
            if kind == "LD" and dst:
                known.pop(dst, None)
            continue
        # A call clobbers the scratch registers, so anything this scan thinks
        # it knows about them is stale afterwards.  Without this the bend
        # offset's `LD.SH R11,R10[0x216]` was attributed to an R10 set before
        # a call 100 lines earlier and resolved to a cell nobody addresses.
        if text.startswith(("MCALL", "RCALL")):
            for scratch in ("R8", "R9", "R10", "R11", "R12", "LR"):
                known.pop(scratch, None)
            continue
        match = re.match(r"^\w[\w.{}]*\s+(R\d+|LR)\b", text)
        if match and not text.startswith(("ST.", "CP.", "BR", "TST")):
            known.pop(match.group(1), None)

    regions = declared_ram()
    stray = [(a, t) for a, t in sorted(used.items())
             if not any(start <= a < end for start, end, _ in regions)]
    if stray:
        raise SystemExit(
            "RAM addressed by the patches but declared nowhere:\n"
            + "\n".join(f"  0x{a:04X}  first used by: {t}" for a, t in stray)
            + "\nAdd it to RAM_REGIONS (ours) or FACTORY_CELLS (theirs) in "
              "tools/build.py.")
    print(f"  {len(used)} addressed RAM cells, all declared")


def check_alignment() -> None:
    """Every constant-address load and store must suit its width.

    The chip takes an address exception on a word or doubleword access that
    is not word-aligned and on a halfword access at an odd address.  The
    Ghidra emulator the suites run on does not, so one ST.W to 0x622e passed
    every suite and hung the first 3.0 image at boot (2026-09-26).  This
    reads the emit stream check_ram_coverage reads, knowing a register only
    while it holds a MOV immediate, and checks every access through one -
    across the whole source, so every configuration at once.
    """
    source = (REPO / "src" / "AssemblePressureFix.java").read_text()
    emits = [token.group(1) for token in re.finditer(
        r'begin\(0x[0-9a-fA-F]+L?\)|emit\((?:String\.format\()?"([^"]+)"', source)]
    movi = re.compile(r"^MOV (R\d+|LR),(-?0x[0-9a-f]+)$")
    mem = re.compile(r"^(LD|ST)\.(UB|SB|UH|SH|W|D|B|H) (?:(R\d+|LR),)?(R\d+|LR)"
                     r"\[(-?0x[0-9a-fA-F]+)\]")
    width = {"W": 4, "D": 4, "UH": 2, "SH": 2, "H": 2}
    known: dict[str, int] = {}
    bad: list[tuple[int, str]] = []
    checked = 0
    for text in emits:
        if text is None:
            known.clear()
            continue
        match = movi.match(text)
        if match:
            known[match.group(1)] = int(match.group(2), 16)
            continue
        match = mem.match(text)
        if match:
            kind, size, dst, base, disp = match.groups()
            if base in known:
                checked += 1
                cell = known[base] + int(disp, 16)
                if cell % width.get(size, 1):
                    bad.append((cell, text))
            if kind == "LD" and dst:
                known.pop(dst, None)
            continue
        if text.startswith(("MCALL", "RCALL", "ICALL")):
            for scratch in ("R8", "R9", "R10", "R11", "R12", "LR"):
                known.pop(scratch, None)
            continue
        match = re.match(r"^\w[\w.{}]*\s+(R\d+|LR)\b", text)
        if match and not text.startswith(("ST.", "CP.", "BR", "TST")):
            known.pop(match.group(1), None)
    if bad:
        raise SystemExit(
            "Accesses the chip would fault on - not aligned to their width:\n"
            + "\n".join(f"  0x{a & 0xFFFFFFFF:08X}  {t}" for a, t in bad))
    print(f"  {checked} constant-address accesses, all aligned to their width")


def check_ram_regions() -> None:
    ordered = declared_ram()
    for (a1, b1, n1), (a2, b2, n2) in zip(ordered, ordered[1:]):
        if a2 < b1:
            raise SystemExit(
                f"RAM regions overlap: {n1} [0x{a1:04X}..0x{b1-1:04X}] and "
                f"{n2} [0x{a2:04X}..0x{b2-1:04X}]")


def check_extents(output: str) -> None:
    """No two blocks may claim the same flash, emitted or not."""
    extents = []
    for raw in output.splitlines():
        line = re.sub(r"^INFO\s+\S+>\s*", "", raw.rstrip())
        line = re.sub(r"\s*\(GhidraScript\)\s*$", "", line)
        match = EXTENT_RE.match(line)
        if match:
            extents.append((int(match.group(1), 16), int(match.group(2), 16), match.group(3)))
    extents.sort()
    for (a1, b1, n1), (a2, b2, n2) in zip(extents, extents[1:]):
        if a2 < b1:
            raise SystemExit(
                f"blocks overlap in flash: {n1} [0x{a1:08X}..0x{b1:08X}] and "
                f"{n2} [0x{a2:08X}..0x{b2:08X}] — even a disabled block must "
                "have its own address")
    print(f"  {len(extents)} block extents, no flash collisions")


CONTROL_FLOW = REPO / "tools" / "factory_control_flow.txt"


def check_factory_entry_points(patches, factory_sha: str) -> None:
    """No patch may bury a factory branch target that is still branched to.

    Overwriting factory code is normal here — most patches do.  What is not
    safe is overwriting an address some *other* piece of factory code still
    jumps to, because the jump then lands in the middle of our instructions.
    A target inside a patch whose only sources are inside the same patch is
    fine: we replaced the branch and its destination together.
    """
    if not CONTROL_FLOW.exists():
        raise SystemExit(f"missing {CONTROL_FLOW} — cannot verify patch entry points")
    lines = CONTROL_FLOW.read_text().splitlines()
    recorded = next((l.split()[1] for l in lines if l.startswith("factory_sha256 ")), None)
    if recorded != factory_sha:
        raise SystemExit(
            f"{CONTROL_FLOW.name} was generated from a different base image\n"
            f"  recorded {recorded}\n  current  {factory_sha}\n"
            "Regenerate it (see the header of that file) before building.")
    # "source target", or "source target pool" for a call through a pool
    # word: tools/factory_control_flow.py decodes those from the image.
    transfers = []
    for line in lines:
        if re.match(r"^[0-9a-f]{8} [0-9a-f]{8}( [0-9a-f]{8})?$", line):
            fields = [int(f, 16) for f in line.split()]
            transfers.append((fields[0], fields[1], fields[2] if len(fields) == 3 else None))
    # A pool call whose pool word a patch rewrites has been redirected: the
    # factory target is no longer live from that source.
    patched = {start + i for start, payload, _ in patches for i in range(len(payload))}
    transfers = [(s, t, p) for s, t, p in transfers
                 if p is None or not any(p + i in patched for i in range(4))]

    problems = []
    for start, payload, description in patches:
        end = start + len(payload)
        # The patch's own start is a legitimate entry point: callers are meant
        # to keep reaching it.  Anything past it is interior.
        for source, target, _ in transfers:
            if start < target < end and not (start <= source < end):
                problems.append(
                    f"  {description or 'patch'} [0x{start:08X}..0x{end:08X}) buries "
                    f"0x{target:08X}, still branched to from 0x{source:08X}")
    if problems:
        raise SystemExit("patch overwrites a live factory branch target:\n"
                         + "\n".join(sorted(set(problems))))
    print(f"  {len(transfers)} factory control transfers checked, no buried entry points")


def parse_patches(output: str) -> list[tuple[int, bytes, str]]:
    patches, skipped = [], []
    for raw in output.splitlines():
        line = re.sub(r"^INFO\s+\S+>\s*", "", raw.rstrip())
        line = re.sub(r"\s*\(GhidraScript\)\s*$", "", line)
        if line.startswith("SKIP "):
            skipped.append(line[5:].split(" ")[0])
            continue
        match = PATCH_RE.match(line)
        if match:
            patches.append(
                (int(match.group(1), 16), bytes.fromhex(match.group(2)), match.group(3) or "")
            )
    if not patches:
        raise SystemExit("assembler produced no PATCH records")
    if skipped:
        print(f"  skipped {len(skipped)} patch(es): {', '.join(sorted(set(skipped)))}")
    return patches


def apply_patches(memory: dict[int, int], patches) -> tuple[int, int]:
    """Apply every patch, returning (bytes changed, bytes newly programmed).

    Code caves sit in erased flash that the factory image never programs, so a
    patch may legitimately add addresses.  Anything landing outside the span of
    the application image is a bug and stops the build — in particular nothing
    may reach the protected DFU bootloader.
    """
    low, high = min(memory), max(memory)
    claimed: dict[int, tuple[int, str]] = {}
    changed = added = 0
    for index, (address, data, note) in enumerate(patches):
        for offset, value in enumerate(data):
            location = address + offset
            if not low <= location <= high:
                raise SystemExit(
                    f"patch at 0x{location:08X} lies outside the application image "
                    f"(0x{low:08X}..0x{high:08X})"
                )
            if location in claimed and claimed[location][0] != index:
                raise SystemExit(
                    f"patches overlap at 0x{location:08X}: "
                    f"{claimed[location][1]!r} and {note!r}"
                )
            claimed[location] = (index, note)
            if location not in memory:
                added += 1
            elif memory[location] != value:
                changed += 1
            memory[location] = value
    return changed, added


def replace_atomically(path: Path, text: str) -> None:
    """Write via a sibling temporary file so the replacement cannot tear.

    The replacement carries the temporary file's permissions, so the original
    mode has to be copied across first — otherwise this silently strips the
    execute bit from the updater and Finder refuses to launch it.

    Bytes are written exactly as given: text mode would translate newlines on
    a Windows host, which would corrupt the line endings this deliberately
    preserves.
    """
    mode = path.stat().st_mode if path.exists() else None
    temporary = path.with_name(path.name + ".new")
    temporary.write_bytes(text.encode())
    if mode is not None:
        os.chmod(temporary, stat.S_IMODE(mode))
    os.replace(temporary, path)



def version_code(text):
    """major.minor.patch as the 14-bit number the identity block carries."""
    parts = str(text).split(".")
    if len(parts) != 3 or not all(p.isdigit() for p in parts):
        raise SystemExit(f"[firmware].version must be major.minor.patch, got {text!r}")
    major, minor, patch = (int(p) for p in parts)
    if major > 63 or minor > 15 or patch > 15:
        raise SystemExit(f"[firmware].version {text!r} does not fit 6.4.4 bits")
    return major * 256 + minor * 16 + patch
def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default="config/218e.toml")
    parser.add_argument("--tables-only", action="store_true")
    parser.add_argument("--expect-sha")
    parser.add_argument("--no-ghidra", action="store_true",
                        help="assemble with the JavaScript toolchain in "
                             "tools/avr32/ instead of Ghidra")
    parser.add_argument("--fold-measurement", metavar="CSV",
                        help="fold tuner readings into the pitch calibration table, then exit")
    args = parser.parse_args()

    config_path = (REPO / args.config) if not Path(args.config).is_absolute() else Path(args.config)
    raw = tomllib.loads(config_path.read_text())
    # A misspelled table name - [option], [Options] - or an option line that
    # drifted below a later section header used to vanish without a word,
    # and the build proceeded on defaults.
    import options
    stray = sorted(set(raw) - {"options", "firmware", "tools"})
    if stray:
        hints = [k for k in stray if k in options.OPTION_TYPES]
        raise SystemExit(
            f"{config_path.name}: unknown table(s) {', '.join(stray)}"
            + (f" - {', '.join(hints)} belong(s) under [options]" if hints
               else " - only [options], [firmware] and [tools] are read"))
    # The config holds seven user options plus [firmware]/[tools] paths.
    # options.expand() turns those into the full internal settings this script
    # has always consumed, so everything below is unchanged.
    cfg = options.expand(raw.get("options", {}))
    cfg["firmware"] = raw["firmware"]
    if "tools" in raw:
        cfg["tools"] = raw["tools"]
    # config/local.toml (untracked) overrides machine-specific settings, so the
    # committed configuration stays portable.  Only [tools] is merged.
    local = config_path.parent / "local.toml"
    if local.exists():
        for key, value in tomllib.loads(local.read_text()).get("tools", {}).items():
            cfg.setdefault("tools", {})[key] = value
    cfg["_config_name"] = display_path(config_path)
    BUILD.mkdir(exist_ok=True)
    calibration = REPO / cfg["pitch"]["calibration_csv"]

    if args.fold_measurement:
        # With pitch_correction off, the calibration target is the generated
        # all-zero file that options.expand() rewrites on every run - this
        # very invocation regenerated it a few lines up.  Folding readings
        # into it would print success and lose them on the next build.
        if calibration.resolve() == options.FLAT_CALIBRATION.resolve():
            raise SystemExit(
                "pitch_correction is false, so the pitch table is built from a generated\n"
                "all-zero calibration that every build rewrites - readings folded into it\n"
                "would be lost.  Set pitch_correction to your calibration CSV (for example\n"
                "pitch_correction = \"calibration/218e-pitch-calibration.csv\") and run\n"
                "this again.")
        fold_measurement(cfg, calibration, Path(args.fold_measurement))
        return

    print(f"config: {cfg['_config_name']}")

    # --- factory image ----------------------------------------------------
    factory = REPO / cfg["firmware"]["factory_hex"]
    if not factory.exists():
        raise SystemExit(
            f"factory image not found: {cfg['firmware']['factory_hex']}\n"
            "\n"
            "  No firmware image ships with this repository — the factory image\n"
            "  is Buchla's, and the patched one is that firmware with our\n"
            "  changes in it, so neither is ours to redistribute.\n"
            "\n"
            "  Copy your own 218eV3_v369_DFU.hex to that path.  It comes with\n"
            "  the official Buchla flashing kit; the build checks it against\n"
            f"  SHA-256 {cfg['firmware']['factory_sha256']}\n"
            "  before touching it, so a wrong or altered file is rejected.")
    digest = hashlib.sha256(factory.read_bytes()).hexdigest()
    if digest != cfg["firmware"]["factory_sha256"]:
        raise SystemExit(
            f"factory image mismatch\n  expected {cfg['firmware']['factory_sha256']}"
            f"\n  found    {digest}"
        )
    memory, start_linear = parse_hex(factory)
    print(f"factory image verified: {factory.name}")

    # --- tables -----------------------------------------------------------
    tuning = cfg["tuning"]
    tables = {
        "pressure_curve": pressure_curve(
            cfg["pressure"]["curve"]["span"],
            cfg["pressure"]["curve"]["onset_db"],
            cfg["pressure"]["curve"].get("onset_fade", 0),
        ),
        "pitch_remap": pitch_table(cfg, read_calibration(calibration)),
    }
    print("  pitch offset: " + (
        "three semitones - for a 208 tuned to 55 Hz"
        if cfg["pitch"].get("bottom_key_semitone", BOTTOM_KEY_INDEX)
        else "none - for a 208 tuned to 32.7 Hz"))
    print("  preset voltages: " + (
        "quantised to the selected tuning when added to the pitch"
        if cfg.get("presets", {}).get("quantize") else "added to the pitch as they are"))
    print("  portamento jack: " + (
        "transposes the keyboard by degrees of the selected tuning"
        if cfg.get("portamento_in", {}).get("transpose") else "adds to the portamento time"))
    reference_key = tuning.get("reference_key", 9)
    # What one step of the octave controls should be, in DAC units.  The
    # factory temperament and every 2/1 scale make this 484.
    periods = set()
    for relative in tuning["slots"]:
        if relative == "factory":
            periods.add(tuning["units_per_octave"])
            continue
        try:
            span = slot_scale(relative)[3]
        except ValueError as error:
            raise SystemExit(str(error))
        periods.add(int(math.floor(span * tuning["units_per_octave"] / 1200 + 0.5)))
    if len(periods) > 1:
        raise SystemExit(
            "[tuning].slots disagree about the period: "
            + ", ".join(f"{p} units" for p in sorted(periods))
            + " — the octave controls step one period, and there is one set of "
              "them for the whole instrument, so every slot must repeat at the "
              "same interval (the factory temperament repeats at 484)")
    # The bottom key sits one period above nothing, so the switch's lowest
    # position still lands above zero.  485 for a 2/1, which is what every
    # octave build already has.
    tuning["base_units"] = max(periods) + 1
    periods = set()
    # One (ideal, table, period_cents, period_units) per slot that carries a
    # scale, for the latch-spacing check below.  The factory temperament is not
    # among them: its semitones are 40 or 41 units apart.
    spacing_slots = []
    # How many keys each slot repeats over: twelve, or the .kbm's map size.
    # The jack transposer wraps its shift by this.
    period_keys: list[int] = []
    for index, relative in enumerate(tuning["slots"]):
        if relative == "factory":
            periods.add(tuning["units_per_octave"])
            tables[f"tuning_slot{index}"] = factory_tuning()
            period_keys.append(12)
            print(f"  tuning slot {index}: factory temperament (485 + round(484k/12), "
                  "so the anchor does not apply)")
            continue
        map_name = None if isinstance(relative, str) else (
            relative[1] if len(relative) > 1 else None)
        try:
            path, cents, degrees, period = slot_scale(relative)
            offset = anchor_offset(cents, reference_key, degrees, period or 1200.0)
        except ValueError as error:
            raise SystemExit(str(error))
        # The anchor keeps one key where equal temperament puts it, so one trim
        # on the 208 serves every slot.  That is a statement about a 12-TET
        # grid, and a scale that does not repeat at the octave has no place on
        # one: pinning its ninth key to A's pitch only transposes the whole
        # scale by whatever the difference happens to be, and spends the
        # headroom the octave switch needs.  Degree 0 keeps the bottom key.
        if abs((period or 1200.0) - 1200.0) > 0.001:
            offset = 0.0
        table = tuning_table(
            cents, tuning["base_units"], tuning["units_per_octave"], offset,
            degrees, period or 1200.0
        )
        period_units = int(math.floor(
            (period or 1200.0) * tuning["units_per_octave"] / 1200 + 0.5))
        try:
            check_table_range(path.name, table, period_units)
        except ValueError as error:
            raise SystemExit(str(error))
        # A settings record carries fourteen bits, so the table stops at
        # 0x3fff - an entry up there, or one no key reaches, is far past the
        # DAC's 0xfff, where the pitch path clamps it anyway.
        emitted = [max(0, min(v, 0x3FFF)) for v in table]
        tables[f"tuning_slot{index}"] = emitted
        period_keys.append(12 if degrees is None else len(degrees))
        periods.add(period_units)
        # The latch compares the table as emitted, so the spacing is judged
        # on that: keys the clamp stacks at 0x3fff are one note to it.
        # Judged on the table before the clamp, a scale whose top keys ran
        # past 0x3fff a period apart was passed, and pressing one of them
        # released another.  The range check above stays on the table as
        # computed: an entry under zero is 0 once clamped, and it is still a
        # key the scale puts below the instrument's lowest pitch.
        spacing_slots.append((
            ideal_key_pitches(cents, degrees, period or 1200.0, offset),
            emitted, period or 1200.0, period_units))
        anchor = (NOTE_NAMES[reference_key] if abs((period or 1200.0) - 1200.0) <= 0.001
                  else "bottom key")
        shape = ("" if degrees is None else
                 f", {Path(map_name).name}: {len(degrees)} keys per octave")
        print(f"  tuning slot {index}: {path.name}"
              f"  ({anchor} anchored, {offset:+.2f} cents{shape})")
    cfg["_min_key_spacing"] = min_key_spacing(spacing_slots)
    tables["tuning_period_keys"] = period_keys
    # The octave controls - the panel switch, the arpeggiator's random octave,
    # knob 3's span - are one setting for the whole build, so every slot has to
    # agree about how big an octave is.  Mixing a 2/1 scale with one that
    # repeats somewhere else would leave the controls right for one slot and
    # wrong for the others; the factory temperament counts as a 2/1.
    if len(periods) > 1:
        raise SystemExit(
            "[tuning].slots disagree about the period: "
            + ", ".join(f"{p} units" for p in sorted(periods))
            + " — the octave controls step one period, and there is one set of "
              "them for the whole instrument, so every slot must repeat at the "
              "same interval (the factory temperament repeats at 484)")
    cfg["_octave_units"] = periods.pop() if periods else tuning["units_per_octave"]
    if len(tuning["slots"]) != 3:
        raise SystemExit("[tuning].slots must list exactly three scales")

    # Per-key black-key correction as a Q8 excess: 0 for white keys, and
    # round(scale*256)-256 for black ones.  A table makes the correction
    # branchless at every use site and lets the same numbers serve the
    # pressure aggregate and the portamento weighting.
    #
    # Rounded half up, here and at black_key_scale_32 and trim_min below,
    # because the page rounds that way (floorHalf, Math.round) and Python's
    # round() takes a tie to the even neighbour: at a scale of 1.197265625,
    # 306.5 in 1/256ths, the two builders emitted 50 and 51.
    black_mask = 0x0A54A54A
    excess = math.floor(cfg["pressure"]["black_key_scale"] * 256 + 0.5) - 256
    if not 0 <= excess <= 0x400:
        raise SystemExit("[pressure].black_key_scale must be between 1.0 and 5.0")
    tables["black_key_excess"] = [excess if (black_mask >> k) & 1 else 0 for k in range(32)]

    (BUILD / "tables.txt").write_text(
        "\n".join(f"{name} ({len(v)}):\n  " + ", ".join(map(str, v)) for name, v in sorted(tables.items()))
        + "\n"
    )

    # --- settings ---------------------------------------------------------
    calib = cfg["pressure"]["calibration"]
    cfg["_numbers"] = {
        # What the keyboard reports over MIDI as its firmware version:
        # major.minor.patch packed as 6, 4 and 4 bits, the same number
        # web/buildlib.js derives from GEN.version.
        "firmware_version_code": version_code(cfg["firmware"].get("version", "0.0.0")),
        "pressure_floor_default": calib["floor"],
        "pressure_ceiling_default": calib["ceiling"],
        "scan_period_ms": cfg["timing"]["scan_period_ms"],
        "proximity_reference": cfg["pressure"].get("proximity_reference", 300),
        "octave_units": cfg.get("_octave_units", cfg["tuning"]["units_per_octave"]),
        "factory_gain_shift": cfg["diagnostics"].get("factory_gain_shift", 3),
        # Direct indexing, as above at the excess table: the two dead
        # fallbacks here used to disagree (1.0 vs 1.35), which would have
        # split one correction across its two consumers had the key ever
        # gone missing from the frozen defaults.
        "black_key_scale_32": math.floor(cfg["pressure"]["black_key_scale"] * 32 + 0.5),
        "smoothing_taps": cfg["pressure"].get("smoothing_taps", 8),
        "curve_default_level": cfg["pressure"]["curve"].get("default_level", 31),
        # One more than the top level, because the knob maps adc*steps>>10.
        "curve_knob_steps": cfg["pressure"]["curve"].get("knob_max_level", 31) + 1,
        "resolution_bits": cfg["pressure"].get("resolution_bits", 4),
        "multi_key_max": 1 if cfg["pressure"].get("multi_key", "max") == "max" else 0,
        # The jack transposer: one period of the tuning per
        # cv_volts_per_period of CV, at the jack's 4095 counts over 20 V
        # (10 V reads about half scale - see tools/options.py for the evidence).
        # Not volts_per_octave any more - see tools/options.py: tying it to
        # the OUTPUT's scaling spent the jack's range on a transposition the
        # output cannot render.
        "transpose_cv_period": int(math.floor(
            cfg["portamento_in"]["cv_counts_per_volt"]
            * cfg["portamento_in"]["cv_volts_per_period"] + 0.5)),
        "transpose_cv_zero": cfg["portamento_in"]["cv_zero"],
        "transpose_cv_hysteresis": cfg["portamento_in"]["cv_hysteresis"],
        "transpose_cv_filter_shift": cfg["portamento_in"]["cv_filter_shift"],
    }
    # The hysteresis steadies the rotation's answer, and one degree has to be
    # able to cross it or the shift never changes.  The firmware's band is
    # period/2 + hysteresis x keys, in the same units a degree is worth
    # `period`, so a degree moves the answer only while
    # hysteresis x keys < period - period/2.  At the defaults - 819 counts and
    # twelve keys - the limit is 34 and nothing is near it; a 32-position map
    # brings it down to 12, which the default hysteresis sits exactly on.  The
    # preset voltage used to add its offset outright, with no hysteresis at
    # all, so this pairing is only reachable since the rotation carries it.
    # web/build.js applies the same rule, word for word.  Every image since
    # stage 2 phase E, since either input can be turned on over MIDI; a map
    # wider than 32 is refused further down whatever its hysteresis, so it
    # is not measured here.
    if max(tables["tuning_period_keys"]) <= 32:
        cv_period = cfg["_numbers"]["transpose_cv_period"]
        widest = max(tables["tuning_period_keys"])
        hyst = cfg["portamento_in"]["cv_hysteresis"]
        headroom = cv_period - cv_period // 2
        if hyst > rotation_hysteresis_limit(cv_period, widest):
            raise SystemExit(
                f"portamento_in.cv_hysteresis: {hyst} is too wide beside a "
                f"keyboard map of {widest} positions - one degree of the "
                f"rotation moves the reading {cv_period} counts and the "
                f"hysteresis band is {cv_period // 2 + hyst * widest}, so a "
                f"single-degree shift would be ignored.  Use a hysteresis of "
                f"at most {rotation_hysteresis_limit(cv_period, widest)}, "
                f"or a map with fewer positions.")
    period = cfg["timing"]["scan_period_ms"]
    if period != 5:
        print(f"  scan period {period} ms ({1000/period:.0f} Hz) — NON-DEFAULT.")
        print(f"    glide, vibrato and the pressure attack ramp all run "
              f"{5/period:.2f}x faster; scan CPU load is {5/period:.2f}x.")
        print("    Verify the instrument keeps up before trusting it "
              "(see docs/BUILD.md).")
    span = calib["trim_span"]
    if span not in (128, 256, 512):
        raise SystemExit("[pressure.calibration].trim_span must be 128, 256 or 512")
    # The knob centres on the configured default and reaches +/- half the span,
    # so changing a default carries its trim range along with it.  The bases
    # only exist in independent mode; scale mode multiplies the defaults.
    cfg["_numbers"]["trim_shift"] = {512: 1, 256: 2, 128: 3}[span]
    cfg["_numbers"]["floor_knob_base"] = max(calib["floor"] - span // 2, 128)
    cfg["_numbers"]["ceiling_knob_base"] = max(calib["ceiling"] - span // 2, 128)
    if calib.get("trim_mode", "independent") == "independent":
        for what in ("floor", "ceiling"):
            base = calib[what] - span // 2
            if base < 128:
                raise SystemExit(
                    f"[pressure.calibration]: {what} {calib[what]} with trim_span {span} "
                    f"puts the knob base at {base}; raise the default or narrow the span")
    if not calib["floor"] + 32 <= calib["ceiling"]:
        raise SystemExit("[pressure.calibration]: ceiling must exceed floor by at least 32")

    check_ram_regions()
    check_ram_coverage()
    check_alignment()
    blocks, features, summary = resolve_flags(cfg)
    # The factory's own octave arithmetic reads the period out of number cell
    # 10 in every image (2026-09-23): its five sites are hooks, not blocks.
    claims = [n for n in ("scan_profiler", "telemetry_smoothing", "latch_probe",
                          "clock_latency")
              if features.get(n)]
    if len(claims) > 1:
        raise SystemExit(
            "diagnostics: " + " and ".join(claims) + " all claim the same two "
            "telemetry fields; enable one at a time")
    if features.get("scan_profiler") and features.get("telemetry_smoothing"):
        raise SystemExit(
            "diagnostics: scan_profiler and telemetry_smoothing both claim the "
            "scan-component telemetry fields — enable only one"
        )
    # Pressure response fix off: return every pointer that reaches the reworked
    # pressure path to its factory value, and drop the one hook that overwrites
    # factory code outright.  The caves are still assembled into unused flash —
    # nothing reaches them, so the original curve, filter and single-key
    # sourcing run exactly as they shipped.
    #
    # note_on_pool / active_key_pool are deliberately NOT gated here: those
    # wrappers also carry the arp latch toggle and the press-order append, and
    # their filter-reset stores land on a cell the factory path never reads.
    # The arp gate hook exists to latch knobs 1-3 for the replacement arp
    # behaviours.  With all three left factory nothing consumes the latches,
    # and a hook that only feeds our own RAM would still replace factory
    # code the config promised to keep - so it stays out entirely.
    # Stage 2 phase B: the knob roles are decided at boot from the option
    # cells, so every knob cave is in every image and the hooks that reach
    # them always stand.  The gate hook latches knobs 1-3 into our own RAM
    # whatever the roles, which nothing else reads.
    blocks["arp_gate_hook"] = True
    for name in ("arp_selector_pool", "arp_rhythm_hook", "arp_octave_hook",
                 "vibrato_engine", "vibrato_sine", "pressure_vibrato_scale",
                 "pressure_vibrato_pool", "knob4_early_pool",
                 # Phase C: the latch, likewise.  release_count_guard is a
                 # factory fix and stays whatever the latch does.
                 "noteoff_pool_1", "noteoff_pool_2", "latch_pitch_toggle",
                 "release_count_guard", "latch_owner", "latch_hold",
                 "latch_state_toggle", "factory_pad_latch_off"):
        blocks[name] = True
    features["knob4_vibrato"] = True
    features["arp_latch"] = True
    # Phase E: the jack transposer and the quantised preset voltage.  The
    # key-table rotation and everything that follows it are in every image
    # and idle at zero degrees; the live bytes decide where the degrees
    # come from (jack_read, preset_degrees_gate) and give the factory its
    # two jobs back with a byte off (glide_cv_shim, preset_quantize's own
    # dispatch to the factory's float-to-int).
    for name in ("preset_quantize", "preset_quantize_pool", "glide_cv_addend", *TABLE_ROTATION):
        blocks[name] = True
    features["cv_transpose"] = True
    features["cv_jack"] = True
    features["preset_rotate"] = True

    # Phase F: the pressure path is decided at boot from its two option
    # cells, so every pressure cave is in every image.  The fix's pool
    # words (the curve, knob 1 and knob 4 - the edit-mode curve selector is
    # pressure work) are dispatchers, its three 2-byte patches are hooks
    # with caves that do the factory's work or ours, and the interpolator
    # copies straight through with the fix off.  The blend's route word
    # dispatches and the glide clamp's value follows the live byte, so the
    # blend hook and the zero-snap hook stand in every image.
    blocks["glide_rate_hook"] = True
    blocks["pitch_target_blend_hook"] = True
    blocks["blend_offset_apply"] = True
    blocks["blend_target_conditioner"] = True
    features["pressure_blend"] = True

    # No Scala file supplied means no tuning to switch between, so the edit
    # keys and their LEDs stay factory.  Both key blocks overwrite factory code
    # in place — key 27 was the transpose-mode toggle, key 28 the remote-enable
    # toggle — and the applier asserts the LEDs and zeroes the old
    # transpose-mode byte, so all three have to go, not just the keys.
    # Since 2026-09-23 that is option cell 27 (alternate_tunings), decided at
    # boot: the two keys, the applier and the remote-enable guards are in
    # every image and follow the live byte, so a keyboard built without a
    # tuning takes tables over MIDI and its keys become the slot selectors.
    factory_tunings = all(slot == "factory" for slot in cfg["tuning"]["slots"])
    features["alternate_tunings"] = True

    # Transpose mode survives whenever cell 27 is off: the tuning applier
    # zeroes its byte, and nothing else touches it.  Knob 4's roles leave it
    # working (knob4_early_dispatch hands vibrato and factory the factory's
    # zones; trn writes the same two bytes).  The three patches once named
    # transpose_force_* were never transpose mode's (audit 038711a, F14):
    # velocity_floor_contact and velocity_floor_handback are the keyboard's
    # note-on velocity floors over state+0x2db, the byte pressure_fix's edit
    # knob 4 writes its curve level into, and peak_hold_reload is the peak
    # hold's reload.  All three follow pressure_fix's live byte since
    # 2026-09-28, in every image.  See docs/BUILD.md.

    # Arp latch reads the live octave offset through the blend hook, so the
    # blend *caves* have to exist whenever latch is on — but the pressure
    # *following* inside them (feature.pressure_blend) is independent, and can
    # be off.  Forcing the blocks on here decouples "latch" from "pressure
    # portamento": each is its own switch.
    # The latch may be live in any image now, so the blend caves it reads
    # the live octave offset through are in every image too.
    blocks["pitch_target_blend_hook"] = True
    blocks["blend_offset_apply"] = True
    # The conditioner ends in a call to the apply shim, so the two exist
    # together - with neither the blend nor the latch, that call would
    # name erased flash.  Dead today (the pitch pool routes around the
    # conditioner when the blend is off), but not something to leave
    # where a future route could reach it.
    blocks["blend_target_conditioner"] = True
    # The factory's long-hold on the arp switch toggles polyphonic MIDI.
    # poly_arp_independence suppresses it so the edit-mode setting has one
    # owner, in every image since the latch went runtime: a build with the
    # factory switch used to get the long-hold back, and giving it back at
    # runtime would mean relocating 32 bytes of factory code with a pool
    # call inside; the single owner is the better contract anyway.

    # How far apart two derived pitches may be and still count as the same
    # note.  Both sides of the toggle's match are built from the transpose at
    # 0x60A0, which rounds: the probe measured it moving by one unit between a
    # latch and the press meant to release it.  Semitones are ~40 units apart,
    # so anything well under 20 cannot reach the neighbouring note.  The
    # assembler compares against tolerance+1, which must stay inside imm6.
    tolerance = cfg["arp"].get("latch_match_tolerance", 8)
    if isinstance(tolerance, bool) or not isinstance(tolerance, int) or not 0 <= tolerance <= 30:
        raise SystemExit("[arp].latch_match_tolerance must be an integer from 0 to 30")
    closest = cfg.get("_min_key_spacing")
    if closest is not None:
        # The table's gap is the nominal one, and the runtime's is up to a unit
        # smaller: the note that was latched keeps the transpose it was pressed
        # at, and the two paths that publish it do not always agree to the unit
        # - one carries the base, one the period, and those differ by exactly
        # the one the base adds.  So a nominal 9 is an 8 under the fingers,
        # which a tolerance of 8 matches.  Comparing the nominal gap alone
        # emitted an image where the second note cleared the first.
        if tolerance + TRANSPOSE_SLACK >= closest:
            raise SystemExit(
                f"[arp].latch_match_tolerance is {tolerance}, but the closest two "
                f"different keys get in this build is {closest} units "
                f"({closest * 2.48:.0f} cents), and the transpose the latch "
                f"compares against can move by {TRANSPOSE_SLACK} between the "
                f"press that latches a note and the press meant to release it "
                f"— so the latch would treat them as one note.  Use less than "
                f"{closest - TRANSPOSE_SLACK}.")
        if tolerance * 2 > closest:
            print(f"  note: latch_match_tolerance {tolerance} is over half the "
                  f"{closest}-unit gap between the closest keys; {closest // 2 - 1} "
                  "or less keeps the margin the semitone default has")
    cfg["_numbers"]["latch_match_tolerance"] = tolerance
    gap = ("semitone is ~40 units" if closest is None
           else f"closest keys are {closest} units apart")
    summary.append(f"  {'arp.latch_match_tolerance':28s} "
                   f"{tolerance}  (+-{tolerance * 2.48:.0f} cents, "
                   f"{'exact match' if tolerance == 0 else gap})")
    # The key-table rotation shifts a 32-entry table and wraps by the map's
    # size, so a map wider than the table cannot be shifted: index 32 less
    # 36 keys is -4, and the rebuild read the flash before the table as
    # pitches.  Since stage 2 phase E the rotation is in every image - the
    # jack and the preset quantiser are option cells that can be turned on
    # over MIDI - so the map is refused outright, after the latch spacing
    # above so a mapping that is also too fine is told about that first.
    # web/build.js applies the same rule, word for word.
    widest = max(tables["tuning_period_keys"])
    if widest > 32:
        raise SystemExit(
            f"alternate_tunings: a keyboard map of {widest} positions "
            "cannot be shifted by the key-table rotation, whose table holds "
            "32 entries - use a map of up to 32")

    mode = calib.get("trim_mode", "independent")
    if mode not in ("independent", "scale"):
        raise SystemExit("[pressure.calibration].trim_mode must be 'independent' or 'scale'")
    features["pressure_trim_scale"] = mode == "scale"
    if mode == "scale":
        # Knob 1 owns the whole calibration; knob 3 goes back to the factory so
        # nothing else can write an endpoint behind its back.
        blocks["knob3_pressure_floor"] = False
        blocks["knob3_pool"] = False
    # Scale mode multiplies both endpoints by k/256.  The pressure path treats
    # a ceiling above 1023 as invalid, so cap the multiplier at the value that
    # keeps the scaled ceiling inside that limit: the knob then stays
    # proportional across its whole travel instead of pinning the ceiling and
    # narrowing the window as it climbs.
    # The bottom of the trim range, as a multiplier in 1/256ths.  It is a
    # setting rather than a constant because it decides what the knob can still
    # reach: capacitive coupling falls by about a third when the player's feet
    # leave the floor, and a range that starts above that cannot get back to it.
    k_min = math.floor(calib.get("trim_min", 0.70) * 256 + 0.5)
    k_max = min(0x180, (0x3FF * 256) // calib["ceiling"])
    if mode == "scale" and k_max <= k_min:
        raise SystemExit(
            f"[pressure.calibration]: ceiling {calib['ceiling']} leaves no room to "
            "scale up (the pressure path rejects a ceiling above 1023)")
    if mode == "scale" and k_max - k_min < 0x10:
        raise SystemExit(
            f"[pressure.calibration]: trim_min {calib.get('trim_min', 0.70)} "
            f"leaves only {k_max - k_min} of the 16 steps the knob encoding "
            "needs below the ceiling cap - lower trim_min or the ceiling")
    cfg["_numbers"]["trim_scale_span"] = max(k_max - k_min, 0x10)
    cfg["_numbers"]["trim_scale_base"] = k_min
    # Where the configured calibration lands on the knob, which is what anyone
    # setting these numbers actually wants to know.
    if mode == "scale" and k_max > k_min:
        # The knob is reversed - clockwise lowers the multiplier - so the
        # position counts down from the top of the range, not up from k_min.
        at = 10 - (256 - k_min) * 10 / (k_max - k_min)
        summary.append(f"  {'pressure.trim_unity_at':28s} {at:.1f} of 10")
    if mode == "scale":
        # Printed in the order the knob sweeps them.
        summary.append(f"  {'pressure.trim_mode':28s} {mode!r}  "
                       f"({k_max/256:.2f}x..{k_min/256:.2f}x clockwise)")
    else:
        summary.append(f"  {'pressure.trim_mode':28s} {mode!r}")


    # Output smoothing is a finite interpolation length in 1 kHz DAC ticks.
    # Zero turns it off, and the three patches that implement it stand or fall
    # together — the scan's store is redirected to a target only the
    # interpolator reads.
    smoothing = cfg["pressure"]["output_smoothing"]
    if isinstance(smoothing, bool) or not isinstance(smoothing, int) or not 0 <= smoothing <= 8:
        raise SystemExit("[pressure].output_smoothing must be an integer from 0 to 8")
    if smoothing:
        cfg["_numbers"]["output_interpolation_steps"] = smoothing

    # Extra scans the trigger waits after the pitch reaches the DAC, so the CV
    # has time to arrive.  The output stage is a single pole of tau ~= 0.9 ms,
    # so one scan (5.6 tau at the default period) lands within 0.4% of target.
    settle = cfg["timing"].get("gate_settle_scans", 1)
    if isinstance(settle, bool) or not isinstance(settle, int) or not 0 <= settle <= 3:
        raise SystemExit("[timing].gate_settle_scans must be an integer from 0 to 3")
    cfg["_numbers"]["gate_settle_scans"] = settle
    period = cfg["timing"]["scan_period_ms"]
    summary.append(f"  {'timing.gate_settle_scans':28s} {settle}  "
                   + ("fire as soon as the pitch lands" if settle == 0 else
                      f"trigger held up to {settle * period} ms longer "
                      f"(total up to {(settle + 1) * period} ms after the event)"))

    # Bend slew: 1/2^n of the remaining gap per scan, 0 meaning no smoothing.
    slew = cfg["portamento"].get("blend_slew_shift", 2)
    if isinstance(slew, bool) or not isinstance(slew, int) or not 0 <= slew <= 4:
        raise SystemExit("[portamento].blend_slew_shift must be an integer from 0 to 4")
    cfg["_numbers"]["blend_slew_shift"] = slew
    summary.append(f"  {'portamento.blend_slew_shift':28s} "
                   f"{slew}  ({'no smoothing' if slew == 0 else f'1/{1 << slew} of the gap per scan'})")
    # Vibrato output rounding.  Diffusion keeps the average exact at the cost
    # of ~100 Hz toggling between adjacent pitch units; truncation is coarser
    # and silent.
    dither = cfg.get("vibrato", {}).get("dither", 1)
    if isinstance(dither, bool) or not isinstance(dither, int) or dither not in (0, 1):
        raise SystemExit("[vibrato].dither must be 0 or 1")
    cfg["_numbers"]["vibrato_dither"] = dither
    summary.append(f"  {'vibrato.dither':28s} "
                   f"{dither}  ({'error diffusion' if dither else 'truncate'})")
    # Blend target conditioning: an EMA (1/2^n per scan) and a backlash band
    # (in pitch units, 2.48 cents each) between the published offset target
    # and the slew that chases it.  0/0 reproduces the unconditioned chain.
    filt = cfg["portamento"].get("blend_filter_shift", 2)
    if isinstance(filt, bool) or not isinstance(filt, int) or not 0 <= filt <= 4:
        raise SystemExit("[portamento].blend_filter_shift must be an integer from 0 to 4")
    cfg["_numbers"]["blend_filter_shift"] = filt
    hyst = cfg["portamento"].get("blend_hysteresis", 3)
    if isinstance(hyst, bool) or not isinstance(hyst, int) or not 0 <= hyst <= 8:
        raise SystemExit("[portamento].blend_hysteresis must be an integer from 0 to 8")
    cfg["_numbers"]["blend_hysteresis"] = hyst
    summary.append(f"  {'portamento.blend_filter_shift':28s} "
                   f"{filt}  ({'off' if filt == 0 else f'1/{1 << filt} of the gap per scan'})")
    summary.append(f"  {'portamento.blend_hysteresis':28s} "
                   f"{hyst}  ({'off' if hyst == 0 else f'+-{hyst * 2.48:.1f} cents of backlash'})")
    # Knob-scaled slew: the portamento knob picks the glide's smoothing rate
    # (1/2..1/16 of the gap per scan across the travel).  0 keeps the fixed
    # blend_slew_shift rate at every knob position.
    staper = cfg["portamento"].get("blend_slew_taper", 1)
    if isinstance(staper, bool) or not isinstance(staper, int) or staper not in (0, 1):
        raise SystemExit("[portamento].blend_slew_taper must be 0 or 1")
    cfg["_numbers"]["blend_slew_taper"] = staper
    summary.append(f"  {'portamento.blend_slew_taper':28s} "
                   f"{staper}  ({'knob picks the rate' if staper else 'fixed rate'})")
    # Knob 1: 0 keeps the 1.x blend from press order into randomness, 1 cuts
    # the travel into six zones - ascending, descending, mirror, press order,
    # reverse press order, random.
    orders = cfg.get("arp_order", {}).get("knob1_orders", 0)
    if isinstance(orders, bool) or not isinstance(orders, int) or orders not in (0, 1):
        raise SystemExit("[arp_order].knob1_orders must be 0 or 1")
    blocks["arp_order_zones"] = True
    summary.append(f"  {'arp.knob1_orders':28s} "
                   f"{orders}  ({'six zones' if orders else 'press-to-random blend'})")
    # Knob 4: vibrato as in 1.x, or an octave switch.  Both cannot run - they
    # would each want RAM 0x6028, which is the offset the pitch remap adds -
    # so choosing the octave switch takes the vibrato engine out of the build.
    k4 = cfg.get("knob4", {}).get("octaves", 0)
    if isinstance(k4, bool) or not isinstance(k4, int) or k4 not in (0, 1):
        raise SystemExit("[knob4].octaves must be 0 or 1")
    # How far knob 4 reaches.  The factory has nine positions: three that
    # mean no transpose, then six steps up.  Six OCTAVES is the reach, so a
    # scale whose period is wider gets proportionally fewer steps rather than
    # a knob whose top half pushes everything past the DAC and the
    # oscillator.  The firmware divides this by number cell 10, the period,
    # when it reads the knob, so the step count follows a record with
    # another period; only the reach is built in.
    cfg["_numbers"]["knob4_reach_units"] = 6 * cfg["tuning"]["units_per_octave"]
    blocks["knob4_octave_switch"] = True
    summary.append(f"  {'knob4.octaves':28s} "
                   f"{k4}  ({'octave switch' if k4 == 1 else 'vibrato'}, the baked default)")
    # Knob 2: randomness as in 1.x, or a bank of step patterns the knob
    # selects from.  A pattern says whether a step sounds at all, which is a
    # different question from how long the step is, so it is gated at the note
    # selector rather than in the rhythm randomiser.
    k2 = cfg.get("knob2", {}).get("mode", "randomness")
    if k2 not in ("randomness", "quantized", "patterns", "swing"):
        raise SystemExit("[knob2].mode must be 'randomness', 'quantized', 'swing' or 'patterns'")
    bank = list(cfg.get("knob2", {}).get("patterns") or [])
    lens = list(cfg.get("knob2", {}).get("lengths") or [])
    if k2 == "patterns":
        if not bank:
            import clix
            bank, lens = list(clix.CLIX), [32] * len(clix.CLIX)
        if not lens:
            lens = [32] * len(bank)
        if len(lens) != len(bank):
            raise SystemExit("[knob2].lengths must have one entry per pattern")
        if not 1 <= len(bank) <= 32:
            raise SystemExit("[knob2].patterns: give one to 32 patterns")
        for i, (m, n) in enumerate(zip(bank, lens)):
            if not isinstance(m, int) or isinstance(m, bool) or not 0 <= m <= 0xFFFFFFFF:
                raise SystemExit(f"[knob2].patterns[{i}] must be a 32-bit mask")
            if not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 32:
                raise SystemExit(f"[knob2].lengths[{i}] must be 1..32")
            if m == 0:
                raise SystemExit(f"[knob2].patterns[{i}] is empty — it would "
                                 "never sound a note")
        tables["arp_pattern_bank"] = [h for m in bank
                                      for h in (m & 0xFFFF, (m >> 16) & 0xFFFF)]
        tables["arp_pattern_len"] = list(lens)
        cfg["_numbers"]["pattern_count"] = len(bank)
    else:
        tables["arp_pattern_bank"] = [0, 0]
        tables["arp_pattern_len"] = [32]
        cfg["_numbers"]["pattern_count"] = 1
    blocks["arp_pattern_gate"] = True
    blocks["arp_pattern_tables"] = True
    if k2 == "patterns":
        # The rhythm randomiser reads the SAME knob latch, so leaving it in
        # would mean a denser pattern also bought more jitter in the step
        # interval - the hits land unevenly and the pattern is unreadable.
        # A pattern is about which steps sound, and the steps have to be
        # evenly spaced for that to mean anything, so the randomiser goes and
        # the factory's own reload stands.
        pass
    cfg["_numbers"]["chord_hold_scans"] = int(cfg.get("sequencer", {}).get("chord_hold_scans", 200))
    cfg["_numbers"]["strip_halfway_units"] = int(
        cfg.get("sequencer", {}).get("strip_halfway_units", 2048))
    cfg["_numbers"]["tie_glide_rate"] = int(cfg.get("sequencer", {}).get("tie_glide_rate", 60))
    cfg["_numbers"]["strip_ack_scans"] = int(
        cfg.get("sequencer", {}).get("strip_ack_scans", 20))
    cfg["_numbers"]["strip_led_rest_units"] = int(
        cfg.get("sequencer", {}).get("strip_led_rest_units", 0))
    cfg["_numbers"]["strip_led_tie_units"] = int(
        cfg.get("sequencer", {}).get("strip_led_tie_units", 4095))
    cfg["_numbers"]["strip_led_idle_units"] = int(
        cfg.get("sequencer", {}).get("strip_led_idle_units", 2048))
    cfg["_numbers"]["clock_min_ms"] = int(cfg.get("sequencer", {}).get("clock_min_ms", 4))
    cfg["_numbers"]["clock_lock_pulses"] = int(
        cfg.get("sequencer", {}).get("clock_lock_pulses", 5))
    cfg["_numbers"]["clock_settle_scans"] = int(
        cfg.get("sequencer", {}).get("clock_settle_scans", 0))
    cfg["_numbers"]["clock_deadline_ms"] = int(
        cfg.get("sequencer", {}).get("clock_deadline_ms", 4))
    cfg["_numbers"]["clock_rearm_us"] = int(
        cfg.get("sequencer", {}).get("clock_rearm_us", 250))
    cfg["_numbers"]["clock_max_ms"] = int(
        cfg.get("sequencer", {}).get("clock_max_ms", 2400))
    cfg["_numbers"]["clock_release_ms"] = int(
        cfg.get("sequencer", {}).get("clock_release_ms", 2600))
    cfg["_numbers"]["seq_edit_hold_scans"] = int(
        cfg.get("sequencer", {}).get("seq_edit_hold_scans", 60))
    cfg["_numbers"]["persist_page_count"] = int(
        cfg.get("persist", {}).get("page_count", 8))
    # The trigger spike's length, in scheduler units of (n - 1) milliseconds:
    # the factory's 3 measured 2 ms on the jack. 5 is the ~4 ms Buchla spike
    # the owner asked for, and the ceiling the attack-age guards cover.
    cfg["_numbers"]["trigger_spike_units"] = int(
        cfg.get("sequencer", {}).get("trigger_spike_units", 5))
    seq = bool(cfg.get("sequencer", {}).get("on"))
    div = bool(cfg.get("clock", {}).get("divide"))
    # Stage 2 phase G: the divider is decided at boot from its option cell,
    # so every clock cave is in every image.  It engages only through edges
    # its ISR cave captures; with the byte off the ISR hook runs the
    # factory's own body, event 10 reaches the factory's arp step again and
    # the pulse pools go back to pulse_defer_set.  trigger_spike_units
    # stays at its configured value either way.
    for name in ("clock_scan", "clock_pulse", "clock_hook",
                 "clock_tempo", "clock_tempo_hook",
                 "clock_ms_tick", "clock_ms_pool",
                 "clock_gate", "clock_gate_hook", "clock_settle",
                 "clock_capture", "clock_irq_hook",
                 "clock_edge_mode", "clock_init", "clock_init_pool", "clock_thresholds",
                 "clock_service", "clock_output", "clock_low_age", "clock_attack_guard",
                 "clock_spike_units", "clock_fast_trigger", "clock_remap_bare",
                 "clock_deadline", "clock_pitch_target"):
        blocks[name] = True
    blocks["profiler_pool"] = True
    summary.append(f"  {'clock.divide':28s} {'on' if div else 'off'}  (option cell; every cave built)")
    keep = bool(cfg.get("persist", {}).get("on"))
    for name in ("persist_crc", "persist_record_crc", "persist_pack",
                 "persist_valid", "persist_newest", "persist_load",
                 "persist_same", "persist_verify", "persist_save", "persist_tick",
                 "persist_capture", "persist_capture_ref", "persist_boot",
                 "persist_scan_shim", "persist"):
        blocks[name] = keep
    # The settings mirror is in every image: the boot chain starts at
    # settings_boot whatever else is built, and its record validator
    # shares persist_crc, so both stay on with persistence off.
    for name in ("settings_copy", "settings_valid", "settings_newest",
                 "settings_boot", "settings_defaults", "settings_reload",
                 "settings_target", "settings_apply", "settings_nrpn",
                 "settings_send", "settings_value", "settings_scan",
                 "settings_commit", "settings_verify", "settings_cc_hook",
                 "settings_cc_pool", "clock_init_pool", "persist_crc"):
        blocks[name] = True
    # The boot guard is in every image: an image that never finishes
    # booting has to come back in DFU whatever it was built with.
    for name in ("boot_guard_arm", "boot_guard_arm_pool", "boot_guard_confirm"):
        blocks[name] = True
    summary.append(f"  {'persist':28s} {'on' if keep else 'off'}")
    # Stage 2 phase D: the sequencer is decided at boot from its option
    # cell, so every sequencer cave is in every image.  Each one already
    # asks the mode at 0x6158 before doing anything of its own, and the
    # mode only leaves 0 through the pad-4 chord, whose arm seq_arm_gate
    # refuses while the live byte is off - so an image with the cell 0
    # behaves as this build always did with the chord unused.
    blocks["seq_chord"] = True
    blocks["seq_arm_gate"] = True
    for name in ("seq_enter", "seq_record", "seq_select", "seq_pitch",
                 "seq_clock_enabled", "seq_transport", "seq_clock_rate_hook",
                 "seq_clock_change_hook", "seq_clock_setup_hook", "seq_clock_tick_hook",
                 "seq_clock_input_hook", "seq_clock_midi_hook",
                 "seq_strip", "seq_gate", "seq_glide", "strip_pool",
                 "seq_gate_clear", "seq_gate_clear_hook",
                 "seq_pulse_drop", "pulse_drop_pool", "seq_next_step",
                 "seq_noteoff", "seq_noteoff_hook",
                 "seq_trigger_led", "seq_trigger_led_hook",
                 "seq_strip_led", "strip_dac_redirect",
                 "seq_edit", "seq_preview_step", "seq_command",
                 "seq_preview_next", "seq_preview_start", "seq_preview_transport",
                 "seq_record_pitch", "seq_preview_pin", "seq_hold", "seq_flash",
                 "seq_restart_init", "seq_boot"):
        blocks[name] = True
    # The factory's physical-clock event path for the sequencer: reached only
    # when the factory ISR posts the event, which since phase G is whenever
    # the divider's byte is off, so the hook stands in every image.
    blocks["seq_clock_input_hook"] = True
    # transpose_capture lives inside the blend hook, and it is what keeps
    # 0x60a0 - the live transpose - current.  The sequencer reads that cell as
    # the take's reference and as the term every recorded step is stored
    # relative to, so the hook has to exist whenever the sequencer does.  This
    # is the same decoupling the latch gets above and for the same reason:
    # the pressure *following* inside these caves (feature.pressure_blend)
    # stays independently switchable.  Without it, sequencer = true with
    # latching_arp = false and pressure_portamento = false silently dropped
    # every per-note octave change from a take - measured two octaves apart
    # sounding, both steps stored identical (audit 2026-09-13).  Since
    # phase D the sequencer is in every image, so the hook is too.
    blocks["pitch_target_blend_hook"] = True
    blocks["blend_offset_apply"] = True
    blocks["blend_target_conditioner"] = True
    summary.append(f"  {'sequencer':28s} {'on' if seq else 'off'}  (option cell; every cave built)")
    summary.append(f"  {'presets.quantize':28s} {bool(get(cfg, 'presets.quantize'))!r}  (option cell; every cave built)")
    summary.append(f"  {'portamento_in.transpose':28s} {bool(get(cfg, 'portamento_in.transpose'))!r}  (option cell; every cave built)")
    summary.append(f"  {'pressure_fix':28s} {not cfg.get('_pressure_factory')!r}  (option cell; every cave built)")
    summary.append(f"  {'portamento.pressure_blend':28s} {bool(get(cfg, 'portamento.pressure_blend'))!r}  (option cell; every cave built)")
    blocks["arp_swing"] = True
    # Quantized randomness takes the randomiser's hook the way swing does;
    # the pool word at 0x80019d40 names whichever of the three is built.
    blocks["arp_quantized"] = True
    # The option cells, 16..27 of the settings mirror (docs/PLAN-SETTINGS-2.md):
    # the config's own choices, baked into the image as its defaults the way
    # a table is, and written into the record beside the numbers.  Stage 2
    # phase A: the cells exist, load, dump and commit; nothing reads them
    # yet, so every option is still decided by the blocks above.  The
    # encodings are SETTINGS.OPTION_LIST's, the page's values in the page's
    # order, and buildlib.js's computeNumbers derives the same twelve.
    knobs = cfg["knobs"]
    cfg["_numbers"].update(SETTINGS.option_cells({
        "latching_arp": get(cfg, "arp.switch") == "latch",
        "knob1": "factory" if knobs["knob1"] == "factory" else ("orders" if orders == 1 else "order"),
        "knob2": "factory" if knobs["knob2"] == "factory"
                 else {"randomness": "spacing"}.get(k2, k2),
        "knob3": "factory" if knobs["knob3"] == "factory" else "octaves",
        "knob4": "factory" if knobs["knob4"] == "factory" else ("trn" if k4 == 1 else "vibrato"),
        "sequencer": seq,
        "clock_divide": div,
        "pressure_fix": not cfg.get("_pressure_factory"),
        "pressure_portamento": bool(get(cfg, "portamento.pressure_blend")),
        "quantize_presets": bool(get(cfg, "presets.quantize")),
        "portamento_in": "transpose" if get(cfg, "portamento_in.transpose") else "portamento",
        "alternate_tunings": not factory_tunings,
    }))
    summary.append(f"  {'knob2.mode':28s} {k2!r}"
                   + (f"  ({len(bank)} patterns)" if k2 == "patterns" else ""))
    # The event-17 wrapper is shared: pressure smoothing runs its
    # interpolation there, and clock division raises the trigger there. It has
    # to exist for either. `dac_interpolate` is the pressure half alone -
    # pressure_fix off sets smoothing to zero while clock division stays on,
    # and gating the whole wrapper on smoothing left that build's trigger back
    # on the 5 ms scan with the fast-trigger cave unreachable.
    for name in ("dac_interpolator", "dac_flush_pool"):
        blocks[name] = bool(smoothing) or True   # the divider is in every image since phase G
    for name in ("dac_interpolate", "pressure_target_redirect"):
        blocks[name] = bool(smoothing)
    summary.append(f"  {'pressure.output_smoothing':28s} "
                   f"{smoothing if smoothing else 'off'!r}")
    print("settings:")
    print("\n".join(summary))

    if args.tables_only:
        print(f"tables written to {BUILD / 'tables.txt'} (Ghidra skipped)")
        return

    # The power-up marker is derived from everything that shapes the build, so
    # any change to the initialised set (or to what it initialises to) produces
    # a different marker and forces a fresh init on the next power-up — SRAM
    # survives a DFU update, and a fixed marker would let an older build's
    # value suppress newly added initialisation.
    # The option cells that are decided at runtime, and the data that only
    # they read, do not shape the code: two builds that differ only in them
    # produce one marker, so a record made on the page for either is right
    # for both - which is what lets the knobs change over MIDI without a
    # flash.  buildlib.js's initMarker leaves out the same keys.
    fingerprint = hashlib.sha256(
        repr(sorted(blocks.items())).encode()
        + repr(sorted(features.items())).encode()
        + repr(sorted(i for i in cfg["_numbers"].items() if i[0] not in MARKER_EXCLUDES)).encode()
        + repr(sorted(i for i in tables.items() if i[0] not in MARKER_EXCLUDES)).encode()
        + (REPO / "src" / "AssemblePressureFix.java").read_bytes()
    ).digest()
    cfg["_numbers"]["init_marker"] = 0x1000 + (int.from_bytes(fingerprint[:2], "big") % 0xDFFE)

    properties = BUILD / "build.properties"
    write_properties(properties, cfg, blocks, features, tables)
    # The record this image's own tables make, stamped with its marker: what
    # a fresh boot mirrors, and what the regressions plant to prove a load.
    try:
        record = SETTINGS.record(
            cfg["_numbers"], tables, blocks["arp_pattern_tables"],
            cfg["_numbers"]["init_marker"], cfg["_numbers"]["octave_units"])
    except ValueError as error:
        raise SystemExit(str(error))
    (BUILD / "settings.bin").write_bytes(record)

    # --- assemble ---------------------------------------------------------
    if args.no_ghidra:
        output = run_javascript(properties, BUILD / "assemble.js.log")
    else:
        output = run_ghidra(cfg, properties, BUILD / "assemble.log")
    check_extents(output)
    patches = parse_patches(output)
    print(f"  {len(patches)} patch record(s) assembled")
    check_factory_entry_points(patches, cfg["firmware"]["factory_sha256"])

    # --- apply ------------------------------------------------------------
    original = dict(memory)
    changed, added = apply_patches(memory, patches)

    out_path = REPO / cfg["firmware"]["output_hex"]

    # Nothing is written until every check has passed: render the image to a
    # string, verify it round-trips and matches --expect-sha, and only then
    # touch the working tree.  A failed build must never leave an unexpected
    # image or a rewritten updater behind.
    rendered = render_hex(memory, start_linear)
    reread, reread_start = parse_hex_text(rendered, out_path.name)
    if reread != memory or reread_start != start_linear:
        raise SystemExit("round-trip check failed — rendered hex does not read back")
    digest = hashlib.sha256(rendered.encode()).hexdigest()
    if args.expect_sha and digest != args.expect_sha:
        raise SystemExit(
            f"output SHA mismatch — expected {args.expect_sha}, built {digest}"
            "\n  nothing was written"
        )

    version = cfg["firmware"].get("version", "0.0.0")
    version_string = f"Rewired {version} ({digest[:8]})"
    (BUILD / "VERSION").write_text(version_string + "\n")

    # Every difference between the factory image and what the hex on disk
    # will read back as must be inside a declared patch.  Compared on the
    # re-parsed rendering, not on the memory the patches were applied to:
    # that comparison could only ever see addresses the patches wrote, so
    # it was a tautology, and it skipped addresses a patch added.
    covered = {a + i for a, data, _ in patches for i in range(len(data))}
    stray = [a for a in set(original) | set(reread)
             if original.get(a) != reread.get(a) and a not in covered]
    if stray:
        raise SystemExit(f"{len(stray)} byte(s) changed outside any patch")

    manifest = [
        f"{'address':10s} {'bytes':>6s}  description",
        *(f"0x{a:08X} {len(d):6d}  {n}" for a, d, n in sorted(patches)),
    ]
    (BUILD / "patch_manifest.txt").write_text("\n".join(manifest) + "\n")

    # Stage the updater's edits too, so a malformed updater cannot leave a new
    # image paired with an old flasher.  Both tracked outputs are validated
    # first, then written together.
    staged_updaters: list[tuple[Path, str, str]] = []
    names = cfg["firmware"].get("updaters") or (
        [cfg["firmware"]["updater"]] if cfg["firmware"].get("updater") else [])
    for updater_name in names:
        updater = REPO / updater_name
        if not updater.exists():
            raise SystemExit(f"{updater_name}: listed in [firmware].updaters but missing")
        # cmd.exe scripts are CRLF; keep whatever the file already uses so the
        # rewrite does not flip line endings underneath it.
        raw = updater.read_bytes().decode()
        # Matches both quoting styles: the shell's EXPECTED_SHA256="..." and
        # cmd's SET "EXPECTED_SHA256=...", replacing only the digest so each
        # file keeps its own syntax.
        patched, count = re.subn(
            r'(EXPECTED_SHA256="?)[0-9a-f]{64}',
            lambda m: m.group(1) + digest, raw)
        if count != 1:
            raise SystemExit(f"{updater_name}: expected exactly one EXPECTED_SHA256 line")
        # The factory digest travels with the build too, so a flasher can name
        # Buchla's stock image in the list instead of showing it as unknown.
        patched, count = re.subn(
            r'(FACTORY_SHA256="?)[0-9a-f]{64}',
            lambda m: m.group(1) + cfg["firmware"]["factory_sha256"], patched)
        if count != 1:
            raise SystemExit(f"{updater_name}: expected exactly one FACTORY_SHA256 line")
        # The version travels with the checksum so a flasher can never announce
        # one build while installing another.
        # Only the declared line, whose value is a literal "Rewired ...".  The
        # flashers also assign FIRMWARE_VERSION at runtime for a custom image
        # ("custom image (...)"), and the build must leave those alone.
        patched, count = re.subn(
            r'(FIRMWARE_VERSION="?)Rewired [^"\r\n]*',
            lambda m: m.group(1) + version_string, patched)
        if count != 1:
            raise SystemExit(f"{updater_name}: expected exactly one declared FIRMWARE_VERSION line")
        # The .bat is committed LF-only and cmd runs it fine; this branch
        # normalised to CRLF only when CRLF was already present, so for the
        # whole life of the LF file it never fired.  Kept for the day the
        # file is converted, with its trigger stated honestly.
        if "\r\n" in raw:
            patched = patched.replace("\r\n", "\n").replace("\n", "\r\n")
        staged_updaters.append((updater, patched, raw))

    # Each replacement is atomic (sibling file, then os.replace), so no reader
    # sees a half-written file.  The pair is still written in sequence: an
    # interruption between them can leave a new image beside an old updater,
    # which the flasher's checksum then refuses to flash.
    replace_atomically(out_path, rendered)
    for updater, patched, text in staged_updaters:
        if patched != text:
            replace_atomically(updater, patched)
            print(f"updated {updater.name} checksum and summary")

    print(f"wrote {display_path(out_path)}")
    print(f"  {changed} bytes changed, {added} newly programmed into erased flash")
    print("  all differences from the factory image lie inside declared patches")
    print(f"  SHA-256 {digest}")
    print(f"  {version_string}")

    if args.expect_sha:
        print("  matches --expect-sha")


if __name__ == "__main__":
    main()
