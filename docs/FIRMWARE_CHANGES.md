# What this firmware changes

Custom firmware for the **Buchla 218e V3**, built from your own copy of
Buchla's v36.9 image. Everything below except the MIDI section is optional — the builder page turns
each part on or off, and anything left off should (hopefully) behave exactly as the factory
firmware does.

---

## Pressure

The factory response is effectively flat until about 85% of the way down, so
most of the travel does nothing and the last fraction does everything. This
replaces it with a linear response across a calibrated window.

- **Calibration.** Floor and ceiling are set in the build (561 and 847 by
  default).
- **Edit-mode knob 1** re-ranges the whole calibration. Capacitive sensing
  couples through you to ground, and something as ordinary as lifting your
  feet off the floor shrinks the signal by about 30% — that is a different
  calibration, not a different pressure. The knob multiplies floor and
  ceiling together, so the response stays identical and simply moves to where
  your body puts it.
- **Edit-mode knob 4** adds an optional curve on top, levels 0 to 4. **The
  default is 0 — off.** 

## Pitch

- **Scaling options** 1V/oct or 1.2V/oct.
- **Alternate tunings.** Up to three Scala files are compiled into the image
  and selected from the front panel. Switching tuning does not send you back
  to the trimmer — the shift is computed so the reference key stays put.
- **Per-note calibration** Correcting the 208's own tracking
  error.
- **Quantized preset voltages.** Optional: with the add-to-pitch switch in
  the middle, the preset voltage transposes the keyboard to a degree of the
  selected tuning, shifting it by whole degrees so every key still plays a
  note of the scale. On a scale whose steps are uneven, the intervals between
  the keys move with the shift, as they do for the banana jack. The per-note
  calibration applies to the result, and the preset voltage output itself is
  unchanged.
- **Octave pads one octave up.** Tap pad 4 twice, quickly: the octave pads
  play one octave higher. Tap pad 1 twice to go back. The pad flashes to
  confirm; the choice is remembered.

## Portamento

Pitch moves between held notes as their relative pressure moves, not over a
time. The knob sets how much pressure a second held note needs to pull the
pitch toward it; at zero it is off.

## Arpeggiator

- **Latching** — the arpeggio holds after you lift your hands. Hold **pads 2
  and 3** together to change if “add to pitch” is applied before or after a
  note is entered in latch mode; both pads flash to confirm. The default state
  is “before”, which sets where each new note goes in; “after” moves
  everything already held.
- **Knob 1** sets note order, from strict press order through to fully
  random.
- **Knob 2** sets rhythm, from even pulses to increasingly irregular
  spacing.
- **Knob 3** sets the octave span.

## Vibrato

- **Knob 4** adds global vibrato, depth and rate rising together, up to
  about a third of a semitone.

## MIDI

The keyboard keeps reading USB MIDI and answering the computer even when the
computer leaves something the keyboard sent uncollected, which can happen at
power-on. Every build carries this; it is not an option.

The factory firmware stops listening in that case until the keyboard next
sends something the computer takes, so notes and settings sent to it go
unheard. If a MIDI program asked the keyboard anything meanwhile, the factory
firmware can also freeze when it starts listening again, until it is switched
off and on.

When MIDI clock stops without a Stop message, for example when the cable is
pulled, the arpeggiator goes back to its own tempo after 2.6 seconds, and a
Stop goes out of MIDI out. Clock, Start, Continue and Stop received over USB
or MIDI in also go out of MIDI out, so gear plugged into it follows the same
clock. Swing and knob 2's random spacing shape the keyboard's own tempo, not
MIDI clock; trigger patterns follow MIDI clock too.

---

## After flashing

**Press the reset button before you play.** Flashing replaces the firmware but
does not clear the instrument's own memory, so a held note or a stuck gate from
before the update survives it — the keyboard can come up sounding latched when
nothing is being held. Reset clears that, and recalibrates the keys as well, so
it is worth doing before any session. Keep your hands off the keyboard for the
few seconds the pad LEDs stay lit.

Pads 2 and 3 no longer set the instrument's own latch; they choose the
octave pads' behaviour instead. Leaving the arpeggiator's latch position
still releases everything held.

## Going back

The download that built your firmware also carries the stock v36.9 image you
uploaded, and the flasher offers it in the same list. Choosing it removes
every change described here.

---

Build instructions, the option reference, and how each patch is applied are in
[BUILD.md](BUILD.md).
