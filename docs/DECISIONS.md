# Decisions

What changed and why, newest first. The firmware's behaviour is described in
the technical docs (CLOCK.md, BUILD.md, SETTINGS.md); the reasoning and the
evidence behind each change are here and in the commit that made it.

## 2026-12-02: 3.3.0

**MIDI clock is released after 2.6 s of silence.** Reported by a player:
after restarting the MIDI clock, swing stopped working until a power cycle,
and pulling the MIDI cable then stopped the arp altogether, with RATE doing
nothing. Both are the factory's behaviour, unchanged through 3.2. A Start or
Continue sets `state+0x2da`, which turns the internal tick off, and only a
Stop clears it. Steps on MIDI clock call the arp step with interval -1, which
skips the countdown reload where swing and the spacing randomness act, so
swing never applies on MIDI clock; a source that stops without a Stop leaves
the arp waiting for ticks. The fix treats `clock_release_ms` (the clock
jack's 2600 ms) with no clock and no Start as a Stop, on both inputs. The
owner chose 2.6 s.

- Both inputs reach the realtime routines through the byte parser
  (0x80008db4): DIN from the UART interrupt, USB from the main loop's USB
  task. The USB packet parser's own realtime words (0x8000f14c..f154) are
  dead factory code, masked to the status byte's high nibble before the
  compare; the release audit found that a first version had patched them
  too, and they were left alone.
- Evidence: `SettingsRegression.midiClockRelease`, 260 assertions. It feeds
  the byte parser the realtime bytes, runs the factory clock routine and
  counts the arp steps it posts (some while following, none after a release
  without a Start), and checks that the 1 ms task advances the count and
  that event 17 reaches the arm. It fails on the 3.2.0 image and on eight
  neutered builds: no Stop, interrupts left open, the byte read before
  masking, a clock that does not stamp, a release at 2600 ms, no 16-bit
  wrap, RATE's external-only byte ignored, SR not restored.
- Not reached by any check: the UART interrupt and the USB task delivering
  real bytes, the sequencer playing on MIDI clock, and the internal tick
  past its first instruction (swing coming back is covered only by the
  controls suite's swing check on the internal tempo). Nothing here has run
  on the instrument.
- The check and the Stop run with interrupts masked: the UART interrupt can
  set the byte and the stamp between them.
- Open: after a release, clock that comes back is followed only from the
  next Start or Continue, as after a Stop. A cable pulled for more than
  2.6 s and plugged back into a source still playing leaves the arp on its
  own tempo until the source is restarted. Following clock again on its
  own after a release, but not after a Stop, is the alternative.
- Not done: swing on MIDI-clocked steps. It would mean moving alternate
  steps by whole ticks (two of the six ticks in a sixteenth at full
  travel). Left for the owner to decide.

**MIDI clock goes out of MIDI out.** Asked by the same player: clocking the
218e, the clock should carry on to what is plugged into its MIDI out. The
factory sends nothing it receives. The owner chose all four transport bytes
(Clock, Start, Continue, Stop), always, built in rather than an option.

- midi_thru_in sits on the byte parser's two words, so it sees every byte of
  both inputs, and queues those four (eight places, seven usable, a full
  queue drops the newest). midi_thru_out, behind the MIDI-out sender's state
  dispatch, sends a waiting byte on the next TX-empty interrupt and leaves
  the sender's state alone, so a realtime byte can go between the bytes of a
  queued message. midi_thru_boot empties the queue at boot: SRAM survives a
  DFU and a restart, and a stale Start sent at power-up would start
  whatever is downstream. The emulation harness zeroes RAM before every
  check, so only the check that plants a queue and runs the boot clear can
  see that.
- Rejected: putting the bytes on the factory's own queue, which holds 2- and
  3-byte messages (a clock would go out with two stray bytes) and makes a
  clock wait behind up to 32 messages, about a millisecond each.
- Evidence: `SettingsRegression.midiThru`, 72 assertions: the words, the
  boot clear, both inputs' bytes (the four queued, a note's status and
  other system bytes not, each still parsed), a full queue, the USART's
  handler run one interrupt at a time with a clock first and a Stop between
  a queued note's bytes, and the interrupt turned off when both queues are
  empty. It fails on the image without thru and on seven neutered builds:
  nothing queued, too much queued, the interrupt not enabled, the queue not
  popped, no boot clear, no full check, the queue skipped.
- Not reached: the USART itself, a downstream device, and timing on the
  instrument.

**USB MIDI is read on every pass of the main loop** (cdbe64f, 2026-10-29).
The factory skipped its whole USB task while a packet the host had not
taken stood, so the keyboard went deaf to USB MIDI until it next sent
something. The reasoning, the bench before and after, and its audit are in
HANDOFF.md and docs/audits/USB-STALL-AUDIT-2026-10-29.md. On the
instrument: the bench run and one of the three cold power-ons the owner
asked for (2026-10-29).

**The default image's pitch offset is none.** The builder page has opened on
none since 3.2.0; the golden image followed in this release, in the
same repin, as the owner asked then. A configuration that names no offset now
builds none in both builders. The controls suite's configurations were
relabelled, not re-chosen: the old default is `offset`, the old `offset-off`
is `default`, and every other configuration keeps the three-semitone offset
its checks were written against. The sweep's and test_configs' other rows
follow the default, so their coverage mirrors 3.2's: no offset at 1 V/oct
is built, and the offset at 1 V/oct on a flat ramp is not. Their E6 rows
(`pitch_correction_79`, `pitch_correction_0913`) set the offset, the one
layout whose image reaches the top rows, and the clock suite's floor check
lays an offset curve, since without one the entries under the bottom key are
all 0 and cannot tell where the clamp lands. The owner's own instrument
(`historical_config` in `tools/avr32/sweep.py`) keeps three semitones. Four tests had taken the
offset from the default without saying so and failed without it: test.py's
208c-table check, and cases in web/test_sweep.js, test_settings.js and
test_unsent.js. Each now names the layout it is about.
