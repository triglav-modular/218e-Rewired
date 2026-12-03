# Decisions

What changed and why, newest first. The firmware's behaviour is described in
the technical docs (CLOCK.md, BUILD.md, SETTINGS.md); the reasoning and the
evidence behind each change are here and in the commit that made it.

## 2026-12-03: 3.3.1

**A USB packet's padding is kept from the parser.** The third 3.3 audit
found it and left it for a decision (see 3.3.0's second audit); the owner
chose to fix it, as 3.3.1. The factory's USB task (0x80007476..0x800074bc)
hands the byte parser all three bytes of every packet except a channel
pressure's third, and the parser takes a data byte after a channel message
as running status, so the two zero padding bytes of a clock, Start, Stop or
active sensing packet completed the last channel message with zero data.
On 3.3.0, through the real USB task and parser in emulation: a pitch bend
then a clock stored a second bend `e0 00 00`, the bend at its bottom; a note
`90 00 00`, a note-on for note 0 at velocity 0; a controller `b0 00 00`; a
channel pressure two pressures of 0, which with the pressure fix on pull the
pressure jack to 0 at every clock; a Start and a Stop, two bends.
usb_packet_length, from the task's feed of the second byte on, hands the
parser the second and third bytes only where the packet's code index
carries them (USB MIDI 1.0, table 4-1). Code indexes 0 and 1 are reserved
and keep the factory's three bytes.

**A system common message ends running status.** Found while fixing the
padding; the owner chose to fix it in the same release. The parser dropped
0xF0..0xF7 as it drops a realtime byte, leaving running status standing,
so their data bytes completed the last channel message, on DIN and USB
alike. On 3.3.0: a note then a Song Position Pointer `f2 10 20` stored a
note-on `90 10 20` (note 16, velocity 32) that nothing turns off, and DAWs
send Song Position when playback starts from a position; two MTC quarter
frames after a bend made a bend `e0 23 45`; a Song Select's data a note; a
SysEx over DIN after a note played `90 7e 7f` and `90 06 01`; a note cut
short by a Song Position took the position's bytes as its own.
midi_system_common, on the parser's mark for those bytes (0x80008e30),
clears running status (0x3540) and the count of the message in progress
(0x2f2c) for 0xF0..0xF7, as MIDI 1.0 has it, and leaves the realtime bytes
0xF9..0xFF as they were. The USB SysEx routine (0x8000922c) buffers its own
bytes and never reaches the parser.

- Evidence: `SettingsRegression.usbPacketBytes`, 53 assertions: seven runs
  of packets through the real USB task and parser, every code index byte by
  byte (two with a cable number), a packet's second byte reaching MIDI thru
  inside the task's masked section and the task ending unmasked, and the
  hook's words. It fails on 3.3.0 and on eight neutered builds: the second
  byte always fed, the third always, the third by the second's mask, the
  masks swapped, the code index read from the cable's nibble, the second
  byte read from the first's place, the cave returning past the unmask, no
  hook. `SettingsRegression.systemCommon`, 94: eleven DIN byte runs through
  the real parser (Song Position, MTC, Song Select, SysEx, Tune Request, a
  note cut short, a full message after a Song Position, and four realtime
  runs that keep running status), two USB runs, the hook's word. It fails on
  3.3.0 and on six neutered builds: no hook, the limit at 0xF0, realtime
  clearing as well, the count kept, running status kept, the handled mark
  dropped.
- Not reached: a host or a DAW on the instrument.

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
- A release also sends a Stop out of MIDI out (the owner's choice, after the
  second audit noted that gear following through the thru was otherwise
  left waiting, as the 218e had been).
  The third audit pointed out its cost: a source that sends Start and Stop
  without clock (some masters send transport and clock separately) has its
  Start passed through, then a Stop 2.6 s later stops the gear downstream
  while the source plays on. The 218e itself has no clock to follow from
  such a source either way.
- A sequence playing with the arp switch off stood still under MIDI clock,
  a defect of 2.0's independent transport found by the second audit: the
  factory's clock step gate (0x800089ee) asked only the arp switch while the
  MIDI-running byte held the internal tick off. The gate asks
  seq_clock_enabled, as event 9 already did. The owner chose to fix it in
  3.3; it is not in the changelog. A sequence then steps on the MIDI grid
  from wherever it is; MIDI Start and Stop do not start or stop it, and with
  the clock jack also running both step it, as they already did the arp.
  Each step on DIN clock runs the factory's DAC transfer inside the UART
  interrupt (0x80002440 from 0x80008b40), as the arp's always did; a
  transfer interleaved with the main loop's would be put right by the next
  1 kHz flush (inferred, not measured).
- Evidence: `SettingsRegression.midiClockRelease`, 459 assertions. It feeds
  the byte parser the realtime bytes, runs the factory clock routine and
  counts the arp steps it posts (some while following, with the arp switch
  on or a sequence playing; none after a release without a Start, or with
  neither), checks that the release queues a Stop for MIDI out, that the
  1 ms task advances the count and that event 17 reaches the arm. It fails
  on the 3.2.0 image and on ten neutered builds: no Stop, interrupts left
  open, the byte read before masking, a clock that does not stamp, a release
  at 2600 ms, no 16-bit wrap, RATE's external-only byte ignored, SR not
  restored, no Stop out, the factory's step gate.
- Not reached by any check: the UART interrupt or the USB task delivering
  real bytes into the real parser, a sequence playing on MIDI clock end to
  end (the check counts the steps the clock posts; event 9's own handler is
  checked by SequenceTransportRegression), and the internal tick past its
  first instruction (swing coming back is covered only by the controls
  suite's swing check on the internal tempo). The second audit's own probes
  ran the first three end to end and found the release sound, but the suite
  cannot repeat them. Nothing here has run on the instrument.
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

- midi_thru_in sits on the byte parser's two words, so it sees every byte the
  parser gets from either input (not those the factory drops when its
  receive ring is nearly full), and queues those four through
  midi_thru_put: eight places, seven usable; a full queue drops its oldest,
  so a Stop behind a burst of clocks is kept (the first version dropped the
  newest). midi_thru_put masks interrupts round the store whoever calls: the
  USB task's masked section is opened partway through a packet by the
  factory clock routine, which clears the mask after posting a step
  (0x80008d12..0x80008d1e), and the second audit showed that lets a
  non-conforming packet's second realtime byte reach the queue unmasked.
  Head and tail are read through 7, in the store and in the sender, so no
  value indexes outside the queue. midi_thru_out, behind the MIDI-out sender's state
  dispatch, sends a waiting byte on the next TX-empty interrupt and leaves
  the sender's state alone, so a realtime byte can go between the bytes of a
  queued message. midi_thru_boot empties the queue at boot: SRAM survives a
  DFU and a restart, and a stale Start sent at power-up would start
  whatever is downstream. The emulation harness zeroes RAM before every
  check, so only the check that plants a queue and runs the boot clear can
  see that.
- A receive error on the DIN input (overrun, framing, parity) makes the
  factory re-initialise the USART, which cuts the byte being sent and turns
  every interrupt off; the handler then turns receive back on alone, so both
  queues used to wait for the next Clock, Start, Continue or Stop in, or the
  keyboard's next message.
  midi_thru_rx_error turns TX empty back on after the re-initialisation. The
  reset stops the transmitter mid-character, as it did the factory's own
  bytes, and a receiver can read the rest of that frame as 1s: a cut clock
  can arrive as 0xFF, 0xFE or 0xFC.
- Thru goes in only with persist_boot, whose call empties the queue: a
  volatile build (unsupported) gets no thru rather than a queue SRAM left
  full of garbage.
- Known and accepted: a device on MIDI out that echoes realtime bytes back
  into a MIDI input makes a loop, each clock going round again; the factory
  could not loop, since it sent nothing it received. Thru is always on (the
  owner's choice), so such a loop has to be broken in the wiring. A settings
  restart arms the watchdog with thru still
  sending, so a clock arriving in the last 2 ms can be cut mid-byte
  (about 1.5 % of restarts at 120 BPM) and read downstream as another
  byte, as above. A stream of thru bytes goes ahead of
  the keyboard's own messages; at real clock rates (120 bytes a second at
  300 BPM against 3125 the wire carries) that delays them by a byte at most.
- Rejected: putting the bytes on the factory's own queue, which holds 2- and
  3-byte messages (a clock would go out with two stray bytes) and makes a
  clock wait behind up to 32 messages, about a millisecond each.
- Evidence: `SettingsRegression.midiThru`, 89 assertions: the words, the
  boot clear going on into the clock's initialiser, both inputs' bytes (the
  four queued, a note's status and other system bytes not, each still
  parsed), a Stop arriving at a full queue kept, head and tail out of range
  in the store and in the sender, the store masked for an unmasked caller
  and a masked caller kept masked, a clock packet through the real USB
  task, the USART's handler run one
  interrupt at a time with a clock first and a Stop between a queued note's
  bytes, the interrupt turned off when both queues are empty, and a framing
  error followed by TX empty back on (from a log of every write to the
  interrupt registers). It fails on the image without thru and on fifteen
  neutered builds: nothing queued, too much queued, the interrupt not
  enabled, the queue not popped, no boot clear, the queue skipped, the
  store unmasked, the newest dropped, unbounded indexes, no TX empty after
  a receive error, and five the third audit built for gaps it found: the
  boot clear not going on into the clock's initialiser, the sender's
  indexes unbounded, a full queue dropping the Stop as well, the store's
  tail unbounded, the store returning a masked caller unmasked.
- Not reached: the USART itself, a downstream device, and timing on the
  instrument.

**Second audit (2026-12-02).** Three independent read-only reviewers, one per
MIDI change, each also checking the other two, before 3.3 went to main. The
fixes above came from it, and a third round of three audited those fixes:
it found no defect in the firmware, and the gaps in the checks and the
wording it found are closed above. Also found and left as they are, all factory
behaviour: while a host leaves a packet untaken, each USB message the
keyboard sends still costs one or two USB frames, so a host that sends clock
without reading makes each arp step's gate 2 to 4 ms late (only the
instrument can measure it); a transfer whose length is not a multiple of 4
can block the receive for up to 100 ms; and the USB task feeds every
packet's three bytes to the parser, so a clock's two padding bytes complete
whatever channel message the host sent last, with zero data: a note-off for
note 0 after a note, a controller set to 0 after a controller, a pitch bend
to its bottom after a bend. Read from the code, not run, and left for a
decision of its own.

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
