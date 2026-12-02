// The build pipeline, ported from tools/build.py and tools/options.py.
//
// Everything from the seven options down to build.properties.  The assembler
// that consumes those properties is tools/avr32/{encoder,runtime,program}.js,
// already proven against Ghidra; this is the other half, and getting a
// byte-identical build.properties is what makes the resulting image identical
// too.
var BUILDLIB = (function () {
    'use strict';

    // --- Python repr, replicated ---------------------------------------
    // The init marker hashes repr(sorted(dict.items())) for the flags, the
    // numbers and the tables.  The digest only matches Python's if the text
    // being hashed matches exactly, down to True/False capitalisation and the
    // ", " between items.  Every key here is a plain identifier, so simple
    // single-quoting is enough.
    function pyRepr(v) {
        if (v === true) return 'True';
        if (v === false) return 'False';
        if (typeof v === 'number') return String(v);
        if (typeof v === 'string') return "'" + v + "'";
        if (Array.isArray(v)) return '[' + v.map(pyRepr).join(', ') + ']';
        throw new Error('pyRepr: unsupported ' + typeof v);
    }

    function reprSortedItems(obj) {
        var keys = Object.keys(obj).sort();
        return '[' + keys.map(function (k) {
            return '(' + pyRepr(k) + ', ' + pyRepr(obj[k]) + ')';
        }).join(', ') + ']';
    }

    function deepCopy(o) { return JSON.parse(JSON.stringify(o)); }

    // --- option expansion (tools/options.py) ----------------------------
    function flatCalibration() {
        var rows = [];
        for (var i = 0; i < 80; i++) rows.push({ semitone: i, cents: 0.0 });
        return rows;
    }

    function expand(options) {
        var cfg = deepCopy(GEN.internalDefaults);
        function want(name, fallback) {
            return Object.prototype.hasOwnProperty.call(options, name)
                ? options[name] : fallback;
        }
        cfg.arp.switch = want('latching_arp', true) ? 'latch' : 'factory';

        var live = { knob1: 'arp_order', knob2: 'arp_rhythm',
                     knob3: 'arp_octaves', knob4: 'vibrato' };
        cfg.knobs = {};

        // Pitch correction arrives as rows, not a file path: the browser has
        // no filesystem and the UI edits the offsets directly.
        cfg._calibration = want('pitch_correction', null) || flatCalibration();

        // Entries are either a {name, text} Scala file or the string
        // 'factory', so an empty slot between two filled ones keeps its place.
        var tunings = want('alternate_tunings', null);
        cfg._tunings = ['factory', 'factory', 'factory'];
        if (tunings && tunings.length) {
            if (tunings.length > 3) throw new Error('at most three tuning slots');
            tunings.forEach(function (t, i) { cfg._tunings[i] = t || 'factory'; });
        }

        // Timing numbers read back from a keyboard, which the page has no
        // controls for: carried into the record as read, so a read and a
        // build do not put an NRPN sender's values back to this page's.
        // Page-only, like a tuning slot read back as a table.
        cfg._timing_numbers = timingNumbersOf(want('settings_numbers', null));

        // A hardware limit, not a shortlist: 6.5 octaves against a 10.22 V
        // DAC caps the scaling at 1.573 V/oct.  2 V/oct would need 13.00 V
        // and strand the top 17 keys at the ceiling.  See tools/options.py.
        var vpo = want('volts_per_octave', 1.2);
        if (vpo !== 1.0 && vpo !== 1.2) {
            throw new Error('volts_per_octave must be 1.0 or 1.2');
        }
        cfg.pitch.volts_per_octave = vpo;

        // Same rule as tools/options.py: the firmware reads the bottom key
        // three entries up the table, so a 208, 208r or 208p - which start
        // from A - keep the 0 V pitch at entry 0 and the bottom C three above
        // it; the 208c starts from C, and its table is laid out three entries
        // later so the bottom key reads the 0 V pitch.
        cfg.pitch.bottom_key_semitone = want('pitch_offset', false) ? 3 : 0;

        // Same rule as tools/options.py: the offset the add-to-pitch middle
        // position adds snaps to the selected tuning's intervals; the preset
        // voltage output is untouched.
        // Default ON: the config, this fallback and tools/options.py all
        // carry a default and they have to agree.
        cfg.presets.quantize = !!want('quantize_presets', true);

        // Same rule as tools/options.py: the portamento jack either adds to
        // the knob's glide time (factory) or transposes the keyboard by
        // degrees of the selected tuning; the knob is untouched either way.
        var jack = want('portamento_in', 'transpose');
        if (jack !== 'portamento' && jack !== 'transpose') {
            throw new Error('portamento_in = ' + JSON.stringify(jack)
                            + " is not one of 'portamento', 'transpose'");
        }
        cfg.portamento_in.transpose = jack === 'transpose';

        // Same rule as tools/options.py: since stage 2 phase F the fix is an
        // option cell and the whole path is in every image, so the switch
        // only sets the cell; the path's own settings stay.
        if (!want('pressure_fix', true)) {
            cfg._pressure_factory = true;
        }

        // Same rule as tools/options.py: the blend's pressure source is the
        // corrected-pressure cache, which only the reworked pressure pass
        // fills.  Without it the option builds and then silently does nothing.
        var blend = want('pressure_portamento', true);
        if (blend && !want('pressure_fix', true)) {
            throw new Error('Pressure-based portamento needs the pressure response ' +
                            'fix: the blend weights pitch by per-key pressure, and ' +
                            'only the reworked pressure path measures it.');
        }
        cfg.portamento.pressure_blend = blend;
        cfg.portamento.zero_snap = blend;

        // Each knob's role, expanded the same way tools/options.py does: a
        // knob left out takes the first entry, 'factory' is the None row.
        var ROLES = { knob1: ['order', 'orders', 'factory'],
                      knob2: ['spacing', 'quantized', 'swing', 'patterns', 'factory'],
                      knob3: ['octaves', 'factory'],
                      knob4: ['vibrato', 'trn', 'factory'] };
        var roles = {};
        Object.keys(ROLES).forEach(function (k) {
            var role = want(k, ROLES[k][0]);
            if (ROLES[k].indexOf(role) < 0) {
                throw new Error(k + ' = ' + JSON.stringify(role) + ' is not one of '
                                + ROLES[k].join(', '));
            }
            roles[k] = role;
            cfg.knobs[k] = role === 'factory' ? 'factory' : live[k];
        });
        // The sequencer's controls live on a pad chord, so it needs the pads.
        cfg.sequencer = { on: !!want('sequencer', true), strip_halfway_units: 2048,
                          tie_glide_rate: 60, chord_hold_scans: 200,
                          strip_ack_scans: 20, strip_led_rest_units: 0,
                          strip_led_tie_units: 4095, strip_led_idle_units: 2048,
                          clock_min_ms: 4, clock_lock_pulses: 5,
                          clock_settle_scans: 0, clock_deadline_ms: 4,
                          clock_rearm_us: 250,
                          clock_max_ms: 2400, clock_release_ms: 2600,
                          trigger_spike_units: 5, seq_edit_hold_scans: 60 };
        cfg.persist = { on: !!want('persist', true), page_count: 8 };
        // Mirrors VOLATILE_ENV in tools/options.py: persistence is not a
        // choice.  The page never sends the option at all; the matrix in
        // test_matrix.js asks for the unsupported build by name.
        if (!cfg.persist.on && !want('unsupported_volatile', false)) {
            throw new Error('persist = false is not a supported configuration - '
                + 'set it to true, or leave it out.');
        }
        cfg.clock = { divide: !!want('clock_divide', true) };
        cfg.arp_order.knob1_orders = roles.knob1 === 'orders' ? 1 : 0;
        cfg.knob4.octaves = roles.knob4 === 'trn' ? 1 : 0;
        cfg.knob2.mode = (roles.knob2 === 'patterns' || roles.knob2 === 'swing'
                          || roles.knob2 === 'quantized')
            ? roles.knob2 : 'randomness';
        var patterns = want('arp_patterns', null);
        if (patterns) {
            if (patterns.length) {
                var masks = [], lengths = [];
                patterns.forEach(function (entry, i) {
                    var text = entry, length = null;
                    if (Object.prototype.toString.call(entry) === '[object Array]') {
                        if (entry.length !== 2) {
                            throw new Error('arp_patterns[' + i + '] as a pair must be '
                                            + '["x.x.x...", length]');
                        }
                        text = entry[0]; length = entry[1];
                    }
                    if (typeof text !== 'string') {
                        throw new Error('arp_patterns[' + i + '] must be a string of steps');
                    }
                    var steps = text.replace(/\s+/g, '');
                    if (!(steps.length >= 1 && steps.length <= 32)) {
                        throw new Error('arp_patterns[' + i + '] has ' + steps.length
                                        + ' steps; it must have 1 to 32');
                    }
                    if (length === null) length = steps.length;
                    if (!(length >= 1 && length <= 32 && length === Math.floor(length))) {
                        throw new Error('arp_patterns[' + i
                                        + '] length must be a whole number 1..32');
                    }
                    // Only the steps inside the length ever play, as
                    // tools/options.py says: a hit past it made a pattern
                    // that rests on every step it plays look like one.
                    var mask = 0;
                    for (var k = 0; k < Math.min(steps.length, length); k++) {
                        if (steps[k] !== '.') mask += Math.pow(2, k);
                    }
                    if (mask === 0) {
                        throw new Error('arp_patterns[' + i + '] is all rests — '
                                        + 'it would never sound');
                    }
                    masks.push(mask); lengths.push(length);
                });
                cfg.knob2.patterns = masks;
                cfg.knob2.lengths = lengths;
            }
        }
        return cfg;
    }

    // --- generators (tools/build.py) ------------------------------------
    // mapped: any degree count, and the whole list including the final degree,
    // because a .kbm then says which degree each key takes and which one is
    // the period.  Mirrors parse_scala(mapped=) in tools/build.py.
    function parseScala(text, name, mapped) {
        // Same shape as tools/build.py parse_scala: comments out first,
        // then the first remaining line is the description BY POSITION -
        // the format allows it to be blank, so it must never be filtered.
        var raw = text.split('\n').filter(function (l) {
            return l.replace(/^\s+/, '').charAt(0) !== '!';
        });
        var body = raw.slice(1).map(function (l) { return l.trim(); })
            .filter(function (l) { return l; });
        if (!raw.length || !body.length) {
            throw new Error(name + ': not a Scala file');
        }
        var head = body[0].split(/\s+/)[0];
        // Number(), not parseInt: '12x' must be refused, not read as 12,
        // or the page accepts files the CLI build rejects.
        var count = Number(head);
        if (!isFinite(count) || count !== Math.floor(count)) {
            throw new Error(name + ': degree count ' + JSON.stringify(head) +
                            ' is not a number');
        }
        // Same guard as tools/build.py, word for word: nothing below reads a
        // scale with no degrees in it, and a .kbm chosen where the .scl belongs
        // lands here rather than anywhere recognisable - its map size is
        // consumed as the description and its first MIDI note, normally 0,
        // becomes the count.
        if (count < 1) {
            throw new Error(name + ': declares ' + count + ' degrees, so there ' +
                'is no scale to read; if this is a .kbm, the two halves of the ' +
                'slot are the wrong way round');
        }
        var pitches = body.slice(1, 1 + count);
        if (pitches.length !== count) {
            throw new Error(name + ': declares ' + count + ' degrees, found ' + pitches.length);
        }
        var cents = [0.0];
        pitches.forEach(function (tok, index) {
            tok = tok.split(/\s+/)[0];
            var value;
            // Number(), not parseFloat: parseFloat takes any numeric prefix,
            // so '700.0!fifth' built an image here that tools/build.py
            // refuses.  Number() returns NaN for trailing text, and the
            // finiteness check below turns that into the same refusal the
            // CLI gives.
            if (tok.indexOf('.') >= 0) value = Number(tok);
            else {
                // The .scl format: "Ratios are written with a slash, and only
                // one", an integer with neither is that integer over 1, and
                // "negative ratios are meaningless and should give a read
                // error".  This used to divide the first two parts and drop
                // the rest, so "3/2/9" built a fifth here while tools/build.py
                // refused the file outright.
                var parts = tok.split('/');
                var whole = parts.length <= 2 && parts.every(function (t) {
                    return /^[+-]?[0-9]+$/.test(t);
                });
                var ratio = whole
                    ? (parts.length > 1 ? Number(parts[0]) / Number(parts[1])
                                        : Number(parts[0]))
                    : NaN;
                if (!(ratio > 0) || !isFinite(ratio)) {
                    throw new Error(name + ': degree ' + (index + 1) + ' is ' +
                        JSON.stringify(tok) + ' — a ratio is one whole number, ' +
                        'or two separated by a single slash, and must be above zero');
                }
                value = 1200.0 * Math.log(ratio) / Math.LN2;
            }
            // Every check below this is a comparison, and every comparison
            // with NaN is false - so an interior NaN is ascending, is an
            // octave, is anything asked of it.  It reaches the assembler and
            // becomes a zero halfword, which is a semitone silently retuned.
            if (!isFinite(value)) {
                throw new Error(name + ': degree ' + (index + 1) + ' is ' +
                                JSON.stringify(tok) + ', which is not a number');
            }
            cents.push(value);
        });
        if (count !== 12 && !mapped) {
            throw new Error(name + ': ' + count + ': the key table repeats every ' +
                            'octave, so a 12-note scale is required, or a .kbm to map it');
        }
        for (var i = 1; i < cents.length; i++) {
            if (cents[i] <= cents[i - 1]) {
                throw new Error(name + ': degrees are not strictly ascending');
            }
        }
        if (mapped) return cents;
        return cents.slice(0, 12);
    }

    // One tuning slot, resolved the way tools/build.py resolves it: the whole
    // scale, the map's degree list when the slot has a .kbm, and which degree
    // is the period.  Both the octave arithmetic and the key tables read the
    // slot through here, so they cannot disagree about where a scale repeats.
    //
    // parseScala is asked for the FULL scale either way.  Truncating an
    // unmapped one to twelve entries threw degree 12 - the period - away, and
    // every reader then fell back to 1200 cents: a twelve-note scale that
    // repeats somewhere else built a descending jump at each twelve-key
    // boundary and octave controls that stepped the wrong interval.  The
    // twelve-degree requirement is a separate rule; tablesFor in build.js
    // applies it, the way tools/build.py applies it beside its own call.
    function slotScale(slot) {
        var cents = parseScala(slot.text, slot.name, true);
        if (!slot.kbmText) return { cents: cents, degrees: null, formal: 12 };
        var map = parseKbm(slot.kbmText, slot.kbmName, cents);
        return { cents: cents, degrees: map.degrees, formal: map.formal };
    }

    // A slot read back from a keyboard: its 32-entry table as the keyboard
    // holds it, its keys per period and the period in DAC units, with no
    // scale behind it - a table does not turn back into one.  The page
    // builds it as it came, so reading a keyboard and building again keeps
    // its tunings; every other slot is a Scala file or 'factory'.
    function isTableSlot(slot) {
        return !!slot && slot !== 'factory' && Array.isArray(slot.table);
    }

    // A slot read back from a keyboard: its 32-entry table as the keyboard
    // holds it, its keys per period and the period in DAC units, with no
    // scale behind it - a table does not turn back into one.  The page
    // builds it as it came, so reading a keyboard and building again keeps
    // its tunings; every other slot is a Scala file or 'factory'.
    function isTableSlot(slot) {
        return !!slot && slot !== 'factory' && Array.isArray(slot.table);
    }

    // The interval one step of the octave controls covers, in cents.  The
    // 1200 fallback is tools/build.py's probe, not a default: it stands in
    // for a scale too short to declare a period, which the twelve-degree
    // rule refuses a moment later with a message about the real fault.
    function slotPeriod(slot) {
        var scale = slotScale(slot);
        return scale.cents.length > scale.formal ? scale.cents[scale.formal] : 1200.0;
    }

    // The 29 keys the instrument actually has.  Entries 29..31 exist because
    // the table is 32 long, but no key reaches them.
    var REAL_KEYS = 29;

    // The factory's trn transposes by ([state+0x6b] - 2) periods: nine
    // positions, -2 to +6.  A latched note keeps the transpose it was pressed
    // at, so two sounding notes can sit up to eight periods apart, and the
    // arp's octave randomiser adds one more either way.  The exact width stops
    // mattering well before that: a transpose only brings two keys together
    // while it is smaller than the span of the table, so widening the sweep
    // cannot lower the answer.  Same value in tools/build.py, and every
    // shipped tuning measures the same at +-2 as at +-32.
    var TRANSPOSE_STEPS = 8;

    // What the runtime transpose can differ by between the press that latches
    // a note and the press meant to release it, in DAC units.  The transpose
    // is an exact multiple of the period, but the two paths that publish it to
    // 0x60A0 do not agree to the unit - one carries base_units, one
    // octave_units, and base_units is octave_units plus one.  A probe measured
    // exactly that: 485 stored against 484 live.  Same value, same reason, in
    // tools/build.py.
    var TRANSPOSE_SLACK = 1;

    // The instrument's own transpose, in periods: the factory's trn steps
    // ([state+0x6b] - 2) of them, so an untransposed entry can be carried six
    // periods up.  The downward direction is not checked - the base sits one
    // period above nothing, and the factory's range checks hold it below that.
    var TRANSPOSE_UP = 6;

    // A pitch is carried through signed 16-bit storage and loads.  Above this
    // it comes back negative and falls to the DAC floor - the bottom of the
    // range rather than the top, which no clamp can correct.
    var MAX_PITCH = 0x7FFF;

    // The real keys' pitches in cents, before the table quantises them.
    function idealKeyPitches(cents, degrees, period, offset) {
        var out = [];
        for (var k = 0; k < REAL_KEYS; k++) {
            out.push((degrees ? keyPitch(cents, degrees, period, k)
                              : period * Math.floor(k / 12) + cents[k % 12]) + offset);
        }
        return out;
    }

    // How close two DIFFERENT sounding pitches ever get, in DAC units, over
    // every slot; null when no slot carries a key table.  Mirrors
    // min_key_spacing in tools/build.py, including the transpose sweep: the
    // latch matches table[key] + transpose and a latched note keeps the
    // transpose it was pressed at, so a map can be comfortably spaced across
    // the keyboard and still put two notes within the tolerance once one of
    // them is an octave away.  A pair whose IDEAL pitches coincide under some
    // transpose is the same note and is skipped - that test is on the cents,
    // not the emitted units, because rounding can leave such a pair a unit or
    // two apart, which is what the tolerance is there to absorb.
    function minKeySpacing(slots) {
        var closest = null;
        slots.forEach(function (slot) {
            var ideal = slot.ideal, table = slot.table;
            for (var a = 0; a < ideal.length; a++) {
                for (var n = -TRANSPOSE_STEPS; n <= TRANSPOSE_STEPS; n++) {
                    var shifted = ideal[a] + n * slot.periodCents;
                    var emitted = table[a] + n * slot.periodUnits;
                    for (var b = 0; b < ideal.length; b++) {
                        if (Math.abs(shifted - ideal[b]) < 1e-9) continue;
                        var gap = Math.abs(emitted - table[b]);
                        if (closest === null || gap < closest) closest = gap;
                    }
                }
            }
        });
        return closest;
    }

    // The same refusal tools/build.py makes: a tuning whose notes sit closer
    // together than the latch can tell apart builds an instrument where
    // pressing one note releases another.  The page has no field for the
    // tolerance, so the message names what the page user can actually change.
    function checkLatchSpacing(cfg, slots) {
        // The latch may be live in any image (stage 2 phase C), so the
        // spacing is held to the tolerance whatever the page's checkbox says.
        var tolerance = cfg.arp.latch_match_tolerance;
        var closest = minKeySpacing(slots);
        // The table's gap is the nominal one and the runtime's is up to
        // TRANSPOSE_SLACK smaller, so the spacing has to clear the tolerance by
        // that much.  Comparing the nominal gap alone built an image where the
        // second note cleared the first.
        if (closest === null || tolerance + TRANSPOSE_SLACK < closest) return;
        throw new Error('the closest two different keys in this tuning are ' +
            closest + ' units apart (' + Math.round(closest * 2.48) + ' cents), ' +
            'and the latching arpeggiator treats anything within ' + tolerance +
            ' units as the same note — with the transpose moving by up to ' +
            TRANSPOSE_SLACK + ' unit between the press that latches a note and ' +
            'the press meant to release it, pressing one of them would release ' +
            'the other. Use a coarser scale, or a .kbm that maps fewer degrees ' +
            'onto the keyboard.');
    }

    // Two faults at the two ends, and they are not the same fault.  Below zero
    // the entry is stored as a halfword and the latch match and the pitch
    // ranking read it back unsigned, so -39 comes back as 65497 and they
    // compare a pitch 65,536 units from the one that sounds.  Above MAX_PITCH
    // the signed load turns the pitch negative and the note drops to the
    // floor.  Between the DAC ceiling and MAX_PITCH there is no fault: the
    // pitch path clamps, so the note is flat rather than wrong.
    function checkTableRange(name, table, periodUnits) {
        // Only the keys that exist.  Entries 29..31 are emitted because the
        // table is 32 long, and no key reaches them, so a pitch they hold is
        // not one the instrument can be made to play.
        table = table.slice(0, REAL_KEYS);
        var low = Math.min.apply(null, table);
        if (low < 0) {
            throw new Error(name + ': key table entry ' + low + ' is below ' +
                'zero — the anchor has pushed the bottom of this scale under ' +
                'the instrument\'s lowest pitch. The firmware reads the table ' +
                'unsigned, so that entry would come back as ' + (low >>> 0 & 0xFFFF) +
                ' and the latch would compare a note that never sounds. Use a ' +
                'scale or mapping whose keys stay above the bottom, or an ' +
                'anchor key the map does not carry more than an octave above it.');
        }
        // The transpose is what makes this more than a check on the table: an
        // entry can sit under the limit and cross it the moment the player
        // steps the octave up, which is a note that plays at the bottom of the
        // range instead of the top.
        var top = Math.max.apply(null, table);
        var reach = top + TRANSPOSE_UP * periodUnits;
        if (reach > MAX_PITCH) {
            throw new Error(name + ': key ' + table.indexOf(top) + ' reaches ' +
                reach + ' once the octave controls are stepped up (' + top +
                ' in the table, plus ' + TRANSPOSE_UP + ' periods of ' +
                periodUnits + '), and the firmware carries a pitch as a signed ' +
                '16-bit value — past ' + MAX_PITCH + ' it comes back negative ' +
                'and the note drops to the bottom of the range instead of the ' +
                'top. This scale\'s period spans ' + periodUnits + ' units, so ' +
                'the keyboard runs out of pitch before it runs out of keys: use ' +
                'a mapping with more degrees to the period, or a smaller period.');
        }
        // And the table as emitted stops at 0x3fff, so every key past it is
        // stored as that one value: two or more are one pitch to the latch.
        // The same words as tools/build.py, character for character.
        var past = [];
        table.forEach(function (v, k) { if (v > 0x3FFF) past.push(k); });
        if (past.length > 1) {
            throw new Error(name + ': keys ' + past[0] + ' to ' + past[past.length - 1] +
                ' sit past 16383, the most a table entry carries, and would all be ' +
                'stored there, one pitch the latch cannot tell apart. This scale’s ' +
                'period spans ' + periodUnits + ' units, so the keyboard runs out of ' +
                'table before it runs out of keys: use a mapping with more degrees to ' +
                'the period, or a smaller period.');
        }
    }

    // Python's round() is banker's rounding, but every call site here adds 0.5
    // and floors, so plain Math.floor(x + 0.5) is the same operation.
    function floorHalf(x) { return Math.floor(x + 0.5); }

    // The factory temperament, the slot a build puts in any tuning slot left
    // at it: twelve equal steps of 484 counts above 485, each rounded to the
    // nearest count, 485 + round(484k/12).  Same as tools/build.py's
    // EXACT_KEY_TABLE, and the numbers the image carries in its own key
    // table since 3.0.2, so the record needs nothing from the factory image.
    var FACTORY_KEY_TABLE = [];
    for (var fk = 0; fk < 32; fk++) FACTORY_KEY_TABLE.push(485 + Math.floor((484 * fk + 6) / 12));
    // The factory image's own table, which a build copied into those slots
    // until 3.0.2.  Its steps are 40 and 41 counts in no rule a period
    // repeats, a count over the rule on every third key from key 4, which
    // put those keys a count sharp of their pitch table entries.  Kept only
    // so a keyboard on 3.0.1 or earlier reads back as holding the factory
    // temperament; test_readback holds it to the factory image.
    var LEGACY_KEY_TABLE = [485, 525, 566, 606, 647, 687, 727, 768, 808, 848, 889, 929,
                            969, 1010, 1050, 1090, 1131, 1171, 1211, 1252, 1292, 1332, 1373, 1413,
                            1453, 1494, 1534, 1574, 1615, 1655, 1695, 1736];
    function factoryTuningDefault() { return FACTORY_KEY_TABLE.slice(); }
    // Whether a slot's table is the factory temperament, as this build makes
    // it or as a build before 3.0.2 copied it from the factory image.
    function isFactoryTuning(table) {
        function same(ref) {
            return table.length === ref.length && table.every(function (v, k) { return v === ref[k]; });
        }
        return same(FACTORY_KEY_TABLE) || same(LEGACY_KEY_TABLE);
    }
    // The 32 entries an image holds at the key table's flash address.
    function keyTableIn(memory) {
        var out = [], base = GEN.factoryKeyTable;
        for (var k = 0; k < 32; k++) {
            var hi = memory[base + 2 * k], lo = memory[base + 2 * k + 1];
            if (hi === undefined || lo === undefined) {
                throw new Error('key table missing. Wrong base image?');
            }
            out.push((hi << 8) | lo);
        }
        return out;
    }

    // Scala keyboard mapping.  Same contract as parse_kbm in tools/build.py:
    // seven header values then one line per map position, 'x' or blank for a
    // position that sounds nothing.  The four MIDI-keyboard fields are read
    // to prove the file is well formed and then ignored - this instrument has
    // no note numbers and takes its absolute pitch from the 208's trimmer.
    // Unmapped positions take the nearest mapped position's degree, ties low.
    function parseKbm(text, name, cents) {
        var degreeCount = cents.length - 1;
        var raw = text.split('\n').filter(function (l) {
            return l.replace(/^\s+/, '').charAt(0) !== '!';
        });
        var header = [], index = 0;
        while (index < raw.length && header.length < 7) {
            var token = raw[index].trim();
            index += 1;
            if (token) header.push(token.split(/\s+/)[0]);
        }
        if (header.length < 7) {
            throw new Error(name + ': not a Scala keyboard mapping — needs seven ' +
                            'header values, found ' + header.length);
        }
        var names = ['map size', 'first MIDI note', 'last MIDI note', 'middle note',
                     'reference note', 'reference frequency', 'formal octave degree'];
        var values = [];
        for (var h = 0; h < 7; h++) {
            var value = Number(header[h]);
            var wantsInt = h !== 5;
            if (!isFinite(value) || (wantsInt && value !== Math.floor(value))) {
                throw new Error(name + ': ' + names[h] + ' is ' +
                                JSON.stringify(header[h]) + ', which is not a number');
            }
            values.push(value);
        }
        var size = values[0], refHz = values[5], formal = values[6];
        if (!(refHz > 0)) {
            throw new Error(name + ': reference frequency must be above zero');
        }
        if (size < 0) {
            throw new Error(name + ': map size is ' + size + ', which is negative');
        }
        if (!(formal >= 1 && formal <= degreeCount)) {
            throw new Error(name + ': formal octave degree is ' + formal +
                            ', but the scale has ' + degreeCount +
                            ' degrees — it must name one of them');
        }
        if (size === 0) {
            var linear = [];
            for (var d = 0; d < degreeCount; d++) linear.push(d);
            return { degrees: linear, formal: formal };
        }
        // The .kbm format: "At the end, unmapped keys may be left out."  A map
        // may stop short of its own size and the positions after it are
        // unmapped, so a short map is a legal file, not a truncated one.  Both
        // builders refused these; the counts they reported did not even agree,
        // because splitting on newlines leaves the browser a trailing empty
        // line the CLI never sees.  Padding removes the count from the picture.
        // Only 'x' marks an unmapped position; a blank line is skipped, as
        // in the header and as parse_kbm does, or every key after it moved
        // up by one.
        var entries = raw.slice(index).filter(function (l) { return l.trim(); })
                         .slice(0, size);
        while (entries.length < size) entries.push('');
        var degrees = [];
        for (var position = 0; position < size; position++) {
            var line = entries[position].trim();
            if (!line || line.charAt(0) === 'x' || line.charAt(0) === 'X') {
                degrees.push(null);
                continue;
            }
            var degree = Number(line.split(/\s+/)[0]);
            if (!isFinite(degree) || degree !== Math.floor(degree)) {
                throw new Error(name + ': position ' + position + ' is ' +
                                JSON.stringify(line) +
                                " — a scale degree or 'x' for unmapped");
            }
            if (!(degree >= 0 && degree <= degreeCount)) {
                throw new Error(name + ': position ' + position + ' names degree ' +
                                degree + ', but the scale has degrees 0..' + degreeCount);
            }
            degrees.push(degree);
        }
        var mappedAt = [];
        degrees.forEach(function (d, i) { if (d !== null) mappedAt.push(i); });
        if (!mappedAt.length) throw new Error(name + ': every position is unmapped');
        var filled = degrees.map(function (d, position) {
            if (d !== null) return d;
            var best = mappedAt[0];
            mappedAt.forEach(function (i) {
                if (Math.abs(i - position) < Math.abs(best - position)) best = i;
            });
            return degrees[best];
        });
        return { degrees: filled, formal: formal };
    }

    // Where a key sounds, in cents above the bottom key.
    function keyPitch(cents, degrees, period, key) {
        return period * Math.floor(key / degrees.length) +
               cents[degrees[key % degrees.length]];
    }

    // Cents to shift a scale so reference_key lands on the 12-TET grid, so the
    // note the 208 is tuned to sits in the same place in every slot.
    function anchorOffset(cents, referenceKey, degrees, period) {
        if (!(referenceKey >= 0 && referenceKey <= 11)) {
            throw new Error('reference_key must be 0..11 (0 = C, 9 = A)');
        }
        if (!degrees) return 100.0 * referenceKey - cents[referenceKey];
        return 100.0 * referenceKey - keyPitch(cents, degrees, period, referenceKey);
    }

    // offset is added inside the expression, in the same position as build.py:
    // floating-point addition is not associative, so shifting the cents array
    // beforehand could differ in the last bit and move a quantised entry.
    function tuningTable(cents, base, perOctave, offset, degrees, period) {
        offset = offset || 0.0;
        var out = [];
        for (var k = 0; k < 32; k++) {
            // cents[12] is the scale's own octave; every scale that was legal
            // before declares 1200 there, so unmapped tables do not move.
            var span = cents.length > 12 ? cents[12] : 1200.0;
            var pitch = degrees ? keyPitch(cents, degrees, period, k)
                                : span * Math.floor(k / 12) + cents[k % 12];
            out.push(base + Math.floor((pitch + offset) * perOctave / 1200 + 0.5));
        }
        return out;
    }

    function pressureCurve(span, onsetDb, fade) {
        var out = [], previous = 0, exponent = -onsetDb / 20.0;
        for (var x = 0; x <= span; x++) {
            var value;
            if (x === 0) value = 0;
            else value = span * Math.pow(10.0, (x / span - 1.0) * exponent);
            // The fade scales the curve itself, and the result is rounded
            // once, as tools/build.py does.
            if (fade && x > 0 && x < fade) value = value * x / fade;
            value = Math.max(previous, Math.min(span, floorHalf(value)));
            out.push(value);
            previous = value;
        }
        return out;
    }

    function countsPerVolt(cfg) {
        return cfg.pitch.dac_counts / (cfg.pitch.dac_vref * cfg.pitch.dac_gain);
    }

    // Volts per octave the 208 actually needs around this semitone.
    //
    // A port of octave_width_volts() in tools/build.py, and it has to stay one:
    // a cent of pitch costs more voltage where the oscillator's scaling is
    // stretched, so folding a reading into an existing table scales it by the
    // local width rather than by a nominal 1 V.  On a flat table the width is
    // exactly 1.000 and the fold reduces to minus the reading, which is what
    // the page did when a table could only start flat.
    function octaveWidth(offsets, semitone) {
        var top = Math.max.apply(null, Object.keys(offsets).map(Number));
        var low = Math.min(semitone, Math.max(0, top - 12));
        var high = Math.min(low + 12, top);
        var span = high - low;
        if (span === 0) return 1.0;
        var volts = (high / 12.0 + offsets[high] / 1200.0) -
                    (low / 12.0 + offsets[low] / 1200.0);
        return volts * 12.0 / span;
    }

    // Whether row `n` of the base table holds a correction of its own, and so
    // stops the tail rather than following it.  Anything the file says that is
    // not the word "extrapolated" counts, an empty Source cell included: blank
    // means unknown, and unknown is not extrapolated.  This used to test the
    // cell for truthiness, which made a blank fall the other way and shifted
    // rows tools/build.py leaves alone - nine of 79 entries apart on a
    // hand-edited table, at the top of the curve where the correction is
    // largest.  A row the caller says nothing about at all is still treated as
    // extrapolated: that is the no-table-loaded path, where the whole tail
    // follows the reading.
    function holdsItsOwn(sources, n) {
        return !!sources && Object.prototype.hasOwnProperty.call(sources, n)
            && sources[n] !== 'extrapolated';
    }

    // Fold fresh readings into the table that is already on the instrument.
    //
    // `base` is what is flashed, as Offset_Cents per semitone.  `readings` is
    // how sharp each note played against it, positive for sharp, for whatever
    // subset was measured.  `sources` says which of the base rows were
    // extrapolated rather than measured, and matters only above the highest
    // reading: those rows never held anything but that note's correction, so
    // they follow it - but only up to the first row that was measured, which
    // holds its own.
    //
    // Corrections accumulate, because the instrument being measured is already
    // applying `base`.  This is fold_measurement() in tools/build.py, minus its
    // CSV rewriting, and web/test_fold.py pins the two together.
    // How much pitch the oscillator gave for the semitone the table asked
    // for, around one key: the step the readings show to each measured
    // neighbour, over the 100 cents the table meant by it.  1.0 is an
    // oscillator that tracks; 0.6 is one giving 60 cents for the semitone.
    //
    // The correction is divided by it.  Without that the fold assumed the
    // oscillator would answer 100 cents of CV with 100 cents of pitch, which
    // is what stops being true at the top of a 208's range: a replaced expo
    // converter (2026-09-17) gave 146 cents for 240 of CV at the top key, so
    // each pass recovered ~60% of what was left and less as the ceiling came
    // closer - four or five sweep-build-flash rounds for what one should do.
    // Dividing by the measured step is a Newton step on the secant the sweep
    // already measured; where tracking is normal it is 1 to within the noise
    // of two readings and changes nothing.  A port of measured_gain() in
    // tools/build.py, and it has to stay one.
    //
    // Floored: a key at the oscillator's ceiling steps by nothing, and a
    // step of nothing would make the correction infinite.  A quarter of a
    // semitone quadruples it at most, which is as far as one pass should go
    // on the say-so of two readings.
    var GAIN_FLOOR = 0.25;
    function measuredGain(readings, n) {
        var steps = [];
        if (readings.hasOwnProperty(n + 1)) steps.push(100 + readings[n + 1] - readings[n]);
        if (readings.hasOwnProperty(n - 1)) steps.push(100 + readings[n] - readings[n - 1]);
        if (!steps.length) return 1.0;
        var sum = 0;
        steps.forEach(function (st) { sum += st; });
        return Math.max(GAIN_FLOOR, sum / steps.length / 100);
    }

    // The push one key needs, in ramp-cents.
    //
    // With the previous round on record - the offset this key was measured
    // against then, and what it read - the key's own slope is in hand: pitch
    // gained over CV added between that round and this one.  Dividing the
    // reading by that is a Newton step on the key itself rather than on the
    // semitone below it, and near an oscillator's ceiling that is the
    // difference between one round and three: the step below E5 said 0.58
    // when the slope at E5 was already 0.5 and falling (2026-09-17).  The
    // record counts only when the last push was at least MIN_SECANT_STEP -
    // two readings a few cents apart over a push of five say nothing about a
    // slope - and only when the pitch moved the way the CV did.  Otherwise,
    // and on a first round, the step to the neighbours stands in.  A port of
    // key_delta() in tools/build.py, and it has to stay one.
    var MIN_SECANT_STEP = 30;
    function keyDelta(base, readings, n, history) {
        var r = readings[n];
        if (history && history.read && history.against &&
            history.read.hasOwnProperty(n) && history.against.hasOwnProperty(n)) {
            var pushed = base[n] - history.against[n];      // ramp-cents
            var gained = r - history.read[n];                // cents of pitch
            if (Math.abs(pushed) >= MIN_SECANT_STEP && gained / pushed > 0) {
                return -r / Math.max(GAIN_FLOOR, gained / pushed);
            }
        }
        return -r * octaveWidth(base, n) / measuredGain(readings, n);
    }

    function foldOffsets(base, readings, sources, history) {
        var out = {}, s;
        for (s in base) if (base.hasOwnProperty(s)) out[s] = base[s];
        var measured = Object.keys(readings).map(Number).sort(function (a, b) { return a - b; });
        if (!measured.length) return out;
        measured.forEach(function (n) {
            out[n] = base[n] + keyDelta(base, readings, n, history);
        });
        var highest = measured[measured.length - 1];
        var tailDelta = keyDelta(base, readings, highest, history);
        var tailEnd = null;
        Object.keys(base).map(Number).sort(function (a, b) { return a - b; })
            .forEach(function (n) {
                if (tailEnd === null && n > highest &&
                    holdsItsOwn(sources, n)) tailEnd = n;
            });
        Object.keys(base).map(Number).forEach(function (n) {
            if (n <= highest || (n in readings)) return;
            if (holdsItsOwn(sources, n)) return;
            if (tailEnd !== null && n >= tailEnd) return;
            out[n] = base[n] + tailDelta;
        });
        return out;
    }

    // The offsets a build reads: the table on the instrument with this round's
    // readings folded in, and the ends filled in where there is no table to
    // carry them.
    //
    // This lives here rather than in the page because every build goes through
    // it, and the page's copy could not be tested without a browser.  The ends
    // are the part worth stating: with a table loaded, rows below the bottom
    // key and above the top one already have values and the fold shifts them.
    // With nothing loaded there is nothing up there to accumulate onto, so
    // they are invented as they always were - zero below, and above the top
    // key the correction keeps climbing at the slope it ended on, which is
    // what the shipped calibration does.
    function calibrationRows(base, sources, measured, low, high, entries, hasBase, history) {
        var readings = {}, n;
        for (n = low; n <= high; n++) {
            if (measured[n]) readings[n] = measured[n];
        }
        var folded = foldOffsets(base, readings, sources, history);
        var out = [];
        for (n = 0; n < entries; n++) out.push(folded[n] || 0);
        if (!hasBase) {
            for (n = low - 1; n >= 0; n--) out[n] = 0;
            var slope = out[high] - out[high - 1];
            for (n = high + 1; n < entries; n++) out[n] = out[n - 1] + slope;
        }
        return out;
    }

    // What a saved table records about the round that wrote it, per row: the
    // reading each key was pushed from and the offset that reading was taken
    // against - the pair keyDelta() needs next time.  A key heard this round
    // records this round; a key left alone keeps what the loaded table said
    // about it; a key moved without being heard - the tail above the top
    // key, a bridged gap - records nothing, because a slope needs a reading.
    function historyToSave(base, folded, measured, interpolated, loaded) {
        var out = { read: {}, against: {} };
        Object.keys(folded).forEach(function (k) {
            var n = Number(k);
            if (measured[n] && !interpolated[n]) {
                out.read[n] = measured[n];
                out.against[n] = base[n];
            } else if (loaded && loaded.read && loaded.against &&
                       loaded.read.hasOwnProperty(n) && loaded.against.hasOwnProperty(n) &&
                       folded[n] === base[n]) {
                out.read[n] = loaded.read[n];
                out.against[n] = loaded.against[n];
            }
        });
        return out;
    }

    // A calibration or measurement file, as the page loads one.  Semitone
    // is the first column.  The rest are read by name from the header, as
    // tools/build.py reads them: the cents from Offset_Cents, or from
    // Measured_Cents in a measurement, then Source and the two record
    // columns.  A file with no header, or a header that does not name the
    // cents or Source, has them read by position - the cents fourth, Source
    // fifth - which is what the page always did; a table written before the
    // record columns existed has no header for them and loads as it did.
    // `found` counts semitones, not lines, and `twice` is the first
    // semitone a second row named, or null: tools/build.py refuses such a
    // table, because a stale row from a hand edit would silently win.
    // `top` is the highest semitone a row names, -1 for none, counting the
    // rows at `entries` and past it, which are not read.
    function parseCalibration(text, entries) {
        var rows = {}, sources = {}, history = { read: {}, against: {} };
        var found = 0, twice = null, readCol = -1, againstCol = -1, top = -1;
        var centsCol = 3, sourceCol = 4;
        // Split on any line ending: CRLF from Windows, and CR alone, which
        // Excel can still write.
        text.split(/\r\n|\r|\n/).forEach(function (line) {
            if (!line.trim() || line.charAt(0) === '#') return;
            var semi = line.indexOf(';') >= 0;
            var q = line.split(semi ? ';' : ',');
            if (/^Semitone/i.test(line)) {
                var names = q.map(function (name) { return name.trim(); });
                var cents = names.indexOf('Offset_Cents');
                if (cents < 0) cents = names.indexOf('Measured_Cents');
                centsCol = cents >= 0 ? cents : 3;
                sourceCol = names.indexOf('Source') >= 0 ? names.indexOf('Source') : 4;
                q.forEach(function (name, i) {
                    if (name.trim() === 'Read_Cents') readCol = i;
                    if (name.trim() === 'Read_Against') againstCol = i;
                });
                return;
            }
            function num(raw) {
                raw = raw || '';
                // Excel in a comma-decimal locale re-saves a semicolon file
                // with '12,5' where this wrote '12.5'; parseFloat stops at
                // the comma and every fraction was silently dropped.
                if (semi && /^\s*-?\d+,\d+\s*$/.test(raw)) raw = raw.replace(',', '.');
                return parseFloat(raw);
            }
            var n = parseInt(q[0], 10), c = num(q[centsCol]);
            if (isNaN(n) || isNaN(c) || n < 0) return;
            if (n > top) top = n;
            if (n >= entries) return;
            if (rows.hasOwnProperty(n)) { if (twice === null) twice = n; }
            else found++;
            rows[n] = c;
            sources[n] = (q[sourceCol] || '').trim();
            if (readCol >= 0 && againstCol >= 0) {
                var rd = num(q[readCol]), ag = num(q[againstCol]);
                if (!isNaN(rd) && !isNaN(ag)) { history.read[n] = rd; history.against[n] = ag; }
            }
        });
        return { rows: rows, sources: sources, history: history, found: found, twice: twice,
                 top: top };
    }

    // A table of offsets, semitone -> cents, that stops one row short of
    // `entries`, as every table before 3.2 stopped at D#6: its last row is
    // the row under it plus the step to it.  That is extendPitchTable's rule
    // for a 79-entry table, in cents rather than DAC counts, which is the
    // same line before rounding.  In place; true when it added the row, and
    // false for a table that already has it or is not whole up to it.
    function extendOffsets(offsets, entries) {
        var last = entries - 1, has = Object.prototype.hasOwnProperty;
        if (has.call(offsets, last)) return false;
        for (var n = 0; n < last; n++) if (!has.call(offsets, n)) return false;
        offsets[last] = 2 * offsets[last - 1] - offsets[last - 2];
        return true;
    }

    // A table file that runs to semitone 78, D#6, and stops there, as every
    // table before 3.2 did, given the row E6 needs (extendOffsets), marked
    // extrapolated.  tools/build.py read_calibration adds the same row, so
    // the two builders build the same image from such a file.  A table that
    // stops anywhere else, has a gap or names a row past E6 is left as it
    // is, to be refused.  In place, on what parseCalibration returned; true
    // when it added the row.
    function extendCalibration(parsed, entries) {
        if (parsed.top !== entries - 2 || !extendOffsets(parsed.rows, entries)) return false;
        parsed.sources[entries - 1] = 'extrapolated';
        parsed.found++;
        return true;
    }

    // tools/build.py read_calibration's refusal of a table that names a
    // semitone twice, in its words, so the two builders say the same thing.
    function calibrationTwice(name, semitone) {
        return name + ': semitone ' + semitone +
               ' appears twice - a stale row from a hand edit would silently win';
    }

    function pitchTable(cfg, rows) {
        var vpo = cfg.pitch.volts_per_octave;
        var scale = countsPerVolt(cfg) * (vpo / GEN.calibrationVoltsPerOctave);
        var offsets = {};
        rows.forEach(function (r) { offsets[r.semitone] = r.cents; });
        var top = Math.max.apply(null, Object.keys(offsets).map(Number));
        for (var i = 0; i <= top; i++) {
            if (!(i in offsets)) throw new Error('calibration has a gap at semitone ' + i);
        }
        if (top + 1 < GEN.pitchTableEntries) {
            throw new Error('calibration has ' + (top + 1) + ' rows, the firmware reads ' +
                            GEN.pitchTableEntries);
        }
        // Entry 3 is what the bottom key reads; bottom_key_semitone says
        // which calibration semitone goes there.  A 208c build lays the
        // curve out three entries later, and the entries under the 0 V
        // pitch - reachable only by a vibrato dipping below the lowest
        // note - sit at 0 V.  Same layout as tools/build.py pitch_table().
        var bottom = cfg.pitch.bottom_key_semitone;
        if (bottom !== 3 && bottom !== 0) {
            throw new Error('bottom_key_semitone must be 3 or 0, got ' + bottom);
        }
        var shift = GEN.bottomKeyIndex - bottom;
        var table = [];
        for (i = 0; i < shift; i++) table.push(0);
        for (var s = 0; s <= top - shift; s++) {
            table.push(floorHalf(scale * (s / 12.0 + offsets[s] / 1200.0)));
        }
        if (table.length !== GEN.pitchTableEntries) {
            throw new Error('Pitch curve has ' + table.length + ' entries, firmware needs ' +
                            GEN.pitchTableEntries + '.');
        }
        for (i = 1; i < table.length; i++) {
            // <=, not <: two adjacent entries at the same DAC count is a
            // semitone that plays its neighbour's pitch, and nothing further
            // down can tell.  The real tables step by 25 counts at the closest.
            // The zeroed entries under the 0 V pitch are exempt: they repeat
            // on purpose.
            if (table[i] < table[i - 1]) throw new Error('Pitch curve is not monotonic. Check the calibration table.');
            if (i > shift && table[i] === table[i - 1]) throw new Error('Pitch curve repeats a DAC count at semitone ' + (i - shift) + ' - that semitone would play its neighbour\'s pitch. Check the calibration table.');
        }
        if (table[shift] < 0 || table[table.length - 1] > 4095) {
            throw new Error('Pitch curve leaves the 12-bit DAC range.');
        }
        return table;
    }


    // The two settings a pitch table was built with, read off the table
    // itself, because the record does not say.  The layout gives the
    // offset: without it the table is laid out three entries later and the
    // entries under the bottom key sit at 0 V; with it entry 1 is a
    // semitone up the ramp, never zero, since two equal entries are refused
    // above.  The mean step gives the scaling: 33 counts a semitone at
    // 1 V/oct, 40 at 1.2, and a calibration moves an entry by a count or
    // two, never by seven.
    function pitchTableSettings(table) {
        if (table.length !== GEN.pitchTableEntries) {
            throw new Error('a pitch table has ' + GEN.pitchTableEntries + ' entries, got ' + table.length);
        }
        var offset = !(table[1] === 0 && table[2] === 0);
        var shift = offset ? 0 : GEN.bottomKeyIndex;
        var step = (table[table.length - 1] - table[shift]) / (table.length - 1 - shift);
        var p = GEN.internalDefaults.pitch;
        var perSemitone = p.dac_counts / (p.dac_vref * p.dac_gain) / GEN.calibrationVoltsPerOctave / 12;
        var vpo = step / perSemitone;
        return { pitch_offset: offset,
                 volts_per_octave: Math.abs(vpo - 1.2) < Math.abs(vpo - 1.0) ? 1.2 : 1.0 };
    }

    // The inverse of pitchTable: the offsets, in cents against the ramp cfg
    // describes, that build exactly this table again.  The entries under
    // the shift are not offsets, and the rows above what the table encodes
    // carry on at the last slope, as the tail of a saved table does; the
    // firmware reads neither.
    function pitchCents(cfg, table) {
        if (table.length !== GEN.pitchTableEntries) {
            throw new Error('a pitch table has ' + GEN.pitchTableEntries + ' entries, got ' + table.length);
        }
        var vpo = cfg.pitch.volts_per_octave;
        var scale = countsPerVolt(cfg) * (vpo / GEN.calibrationVoltsPerOctave);
        var shift = GEN.bottomKeyIndex - cfg.pitch.bottom_key_semitone;
        var rows = [];
        for (var s = 0; s + shift < table.length; s++) {
            rows.push({ semitone: s, cents: 1200 * (table[s + shift] / scale - s / 12) });
        }
        while (rows.length < table.length) {
            var n = rows.length;
            rows.push({ semitone: n, cents: 2 * rows[n - 1].cents - rows[n - 2].cents });
        }
        return rows;
    }

    // DAC counts per cent of the ramp cfg describes: the scale pitchTable
    // and pitchCents work in, per cent.  About 0.40 at 1.2 V/oct and 0.33 at
    // 1 V/oct.  Calibration mode moves an entry by a reading times this.
    function pitchCountsPerCent(cfg) {
        return countsPerVolt(cfg) * (cfg.pitch.volts_per_octave / GEN.calibrationVoltsPerOctave) / 1200;
    }

    // --- Intel HEX ------------------------------------------------------
    function parseHexText(text, name) {
        var memory = {}, upper = 0, startLinear = 0x80002000;
        var lines = text.split('\n');
        for (var n = 0; n < lines.length; n++) {
            var line = lines[n].replace(/[\r\s]+$/, '');
            if (!line) continue;
            if (line.charAt(0) !== ':') {
                throw new Error(name + ' line ' + (n + 1) + ': missing Intel HEX colon');
            }
            var raw = line.slice(1), rec = [];
            for (var i = 0; i + 1 < raw.length; i += 2) rec.push(parseInt(raw.substr(i, 2), 16));
            var sum = 0;
            for (i = 0; i < rec.length; i++) sum += rec[i];
            if (sum & 0xFF) throw new Error(name + ' line ' + (n + 1) + ': bad checksum');
            var length = rec[0], kind = rec[3];
            // Same rule as tools/build.py: the checksum cannot catch a wrong
            // partition, so the declared length is held to the bytes present.
            if (rec.length !== 5 + length) {
                throw new Error(name + ' line ' + (n + 1) + ': declares ' +
                                length + ' data bytes, carries ' + (rec.length - 5));
            }
            var address = (rec[1] << 8) | rec[2];
            var data = rec.slice(4, 4 + length);
            if (kind === 0) {
                for (i = 0; i < data.length; i++) {
                    var loc = upper + address + i;
                    if (loc in memory) {
                        throw new Error('duplicate byte at 0x' + loc.toString(16));
                    }
                    memory[loc] = data[i];
                }
            } else if (kind === 4) {
                upper = ((data[0] << 8) | data[1]) * 0x10000;
            } else if (kind === 5) {
                startLinear = ((data[0] << 24) | (data[1] << 16) |
                               (data[2] << 8) | data[3]) >>> 0;
            } else if (kind === 1) {
                break;
            } else {
                throw new Error(name + ' line ' + (n + 1) + ': record type ' + kind);
            }
        }
        return { memory: memory, startLinear: startLinear };
    }

    function renderHex(memory, startLinear) {
        function record(kind, address, data) {
            data = data || [];          // the end-of-file record carries none
            var body = [data.length, (address >> 8) & 0xFF, address & 0xFF, kind].concat(data);
            var sum = 0;
            for (var i = 0; i < body.length; i++) sum += body[i];
            body.push((-sum) & 0xFF);
            var out = ':';
            for (i = 0; i < body.length; i++) {
                var h = (body[i] & 0xFF).toString(16).toUpperCase();
                out += h.length < 2 ? '0' + h : h;
            }
            return out;
        }
        var addresses = Object.keys(memory).map(Number).sort(function (a, b) { return a - b; });
        var lines = [], index = 0, currentUpper = null;
        while (index < addresses.length) {
            var start = addresses[index], upper = Math.floor(start / 0x10000);
            if (upper !== currentUpper) {
                lines.push(record(4, 0, [(upper >> 8) & 0xFF, upper & 0xFF]));
                currentUpper = upper;
            }
            var chunk = [memory[start]];
            index++;
            while (index < addresses.length && chunk.length < 16) {
                var expected = start + chunk.length;
                if (addresses[index] !== expected || Math.floor(expected / 0x10000) !== upper) break;
                chunk.push(memory[expected]);
                index++;
            }
            lines.push(record(0, start & 0xFFFF, chunk));
        }
        lines.push(record(5, 0, [(startLinear >>> 24) & 0xFF, (startLinear >>> 16) & 0xFF,
                                 (startLinear >>> 8) & 0xFF, startLinear & 0xFF]));
        lines.push(record(1, 0));
        return lines.join('\n') + '\n';
    }

    // --- flags and numbers ----------------------------------------------
    function get(cfg, dotted) {
        return dotted.split('.').reduce(function (n, part) { return n[part]; }, cfg);
    }

    function resolveFlags(cfg) {
        var blocks = {}, features = {};
        Object.keys(GEN.featureMap).forEach(function (setting) {
            var entry = GEN.featureMap[setting];
            var value = get(cfg, setting), expected = GEN.enabledWhen[setting];
            var enabled = value === expected;
            if (setting === 'pressure.multi_key') {
                enabled = (value === 'mean' || value === 'max');
            }
            // Accumulate, as tools/build.py does: one block can carry more
            // than one behaviour - the key-table rotation serves the jack
            // transposer and the quantised preset voltage alike - and the
            // setting visited last must not switch off what another asked for.
            entry[0].forEach(function (n) { blocks[n] = blocks[n] || enabled; });
            entry[1].forEach(function (n) { features[n] = features[n] || enabled; });
        });
        return { blocks: blocks, features: features };
    }

    // How big one step of the octave controls is, in DAC units: the period
    // every slot repeats at.  Mirrors tools/build.py, including the refusal
    // when the slots disagree - there is one set of octave controls.
    function octaveUnits(cfg) {
        var per = cfg.tuning.units_per_octave, seen = {};
        (cfg._tunings || []).forEach(function (slot) {
            if (slot === 'factory') { seen[per] = true; return; }
            // A keyboard's table already is in units: the period it was read with.
            if (isTableSlot(slot)) { seen[slot.octaveUnits] = true; return; }
            seen[floorHalf(slotPeriod(slot) * per / 1200)] = true;
        });
        var keys = Object.keys(seen);
        if (keys.length > 1) {
            throw new Error('the tuning slots disagree about the period: ' +
                keys.join(' and ') + ' units — the octave controls step one ' +
                'period, and there is one set of them for the whole instrument');
        }
        return keys.length ? Number(keys[0]) : per;
    }

    // The bottom key sits one period above nothing, so the switch's lowest
    // position still lands above zero.  485 for a 2/1, which is what every
    // octave build already has.
    function baseUnits(cfg) { return octaveUnits(cfg) + 1; }

    // Knob 2's bank, the same choice tools/build.py makes: whatever the config
    // names, or the CLIX fills when it names nothing.
    function patternBank(cfg) {
        if (cfg.knob2.mode !== 'patterns') return { masks: [0], lengths: [32] };
        var masks = (cfg.knob2.patterns && cfg.knob2.patterns.length)
            ? cfg.knob2.patterns.slice() : GEN.clix.slice();
        var lengths = (cfg.knob2.lengths && cfg.knob2.lengths.length)
            ? cfg.knob2.lengths.slice() : masks.map(function () { return 32; });
        if (lengths.length !== masks.length) {
            throw new Error('knob2.lengths must have one entry per pattern');
        }
        // Same limit tools/build.py sets.  Without it the only thing stopping
        // a 33rd pattern was the assembler running out of table, which says
        // "Code crossed target" at the page user instead of what is wrong.
        if (!(masks.length >= 1 && masks.length <= 32)) {
            throw new Error('knob2.patterns: give one to 32 patterns');
        }
        masks.forEach(function (m, i) {
            if (!(m >= 0 && m <= 0xFFFFFFFF)) {
                throw new Error('knob2.patterns[' + i + '] must be a 32-bit mask');
            }
            if (m === 0) {
                throw new Error('knob2.patterns[' + i + '] is empty — it would never sound');
            }
            if (!(lengths[i] >= 1 && lengths[i] <= 32)) {
                throw new Error('knob2.lengths[' + i + '] must be 1..32');
            }
        });
        return { masks: masks, lengths: lengths };
    }

    function computeNumbers(cfg) {
        var calib = cfg.pressure.calibration;
        var numbers = {
            pressure_floor_default: calib.floor,
            pressure_ceiling_default: calib.ceiling,
            scan_period_ms: cfg.timing.scan_period_ms,
            proximity_reference: cfg.pressure.proximity_reference,
            factory_gain_shift: cfg.diagnostics.factory_gain_shift,
            black_key_scale_32: floorHalf(cfg.pressure.black_key_scale * 32),
            smoothing_taps: cfg.pressure.smoothing_taps,
            curve_default_level: cfg.pressure.curve.default_level,
            // One more than the top level: the knob maps adc*steps>>10, so the
            // configured default lands at twelve o'clock.
            curve_knob_steps: (cfg.pressure.curve.knob_max_level === undefined
                               ? 31 : cfg.pressure.curve.knob_max_level) + 1,
            resolution_bits: cfg.pressure.resolution_bits,
            multi_key_max: cfg.pressure.multi_key === 'max' ? 1 : 0,
            octave_units: octaveUnits(cfg),
            // What the keyboard reports over MIDI as its firmware version;
            // tools/build.py derives the same number from the config.
            firmware_version_code: versionCode(GEN.version),
            // The option cells, 16..27 of the settings mirror: the config's
            // choices, as tools/build.py derives them from the same fields.
            latching_arp: 0, knob1: 0, knob2: 0, knob3: 0, knob4: 0, sequencer: 0,
            clock_divide: 0, pressure_fix: 0, pressure_portamento: 0, quantize_presets: 0,
            portamento_in: 0,
            // The jack transposer, as tools/build.py derives it: one period
            // per cv_volts_per_period of CV at 4095 counts over 20 V.
            transpose_cv_filter_shift: cfg.portamento_in.cv_filter_shift,
            transpose_cv_period: floorHalf(cfg.portamento_in.cv_counts_per_volt
                                           * cfg.portamento_in.cv_volts_per_period),
            transpose_cv_zero: cfg.portamento_in.cv_zero,
            transpose_cv_hysteresis: cfg.portamento_in.cv_hysteresis,
            // Six octaves; the firmware divides it by the period cell.
            knob4_reach_units: 6 * cfg.tuning.units_per_octave,
            strip_halfway_units: (cfg.sequencer && cfg.sequencer.strip_halfway_units) || 2048,
            tie_glide_rate: (cfg.sequencer && cfg.sequencer.tie_glide_rate) || 60,
            strip_ack_scans: (cfg.sequencer && cfg.sequencer.strip_ack_scans) || 20,
            // Not `|| 0`: zero is the leftmost lamp, read off the panel, and
            // the truthiness default would quietly discard it.
            strip_led_rest_units: (cfg.sequencer
                                   && cfg.sequencer.strip_led_rest_units !== undefined)
                                ? cfg.sequencer.strip_led_rest_units : 0,
            strip_led_tie_units: (cfg.sequencer && cfg.sequencer.strip_led_tie_units) || 4095,
            strip_led_idle_units: (cfg.sequencer
                                   && cfg.sequencer.strip_led_idle_units !== undefined)
                                ? cfg.sequencer.strip_led_idle_units : 2048,
            clock_min_ms: (cfg.sequencer && cfg.sequencer.clock_min_ms) || 4,
            clock_lock_pulses: (cfg.sequencer && cfg.sequencer.clock_lock_pulses) || 5,
            clock_settle_scans: (cfg.sequencer && cfg.sequencer.clock_settle_scans) || 0,
            // Not `|| 4`: zero is a real setting here -- it turns the deadline
            // off -- and the truthiness default would quietly turn it back on.
            clock_deadline_ms: (cfg.sequencer
                                && cfg.sequencer.clock_deadline_ms !== undefined)
                               ? cfg.sequencer.clock_deadline_ms : 4,
            clock_rearm_us: (cfg.sequencer && cfg.sequencer.clock_rearm_us) || 250,
            clock_max_ms: (cfg.sequencer && cfg.sequencer.clock_max_ms) || 2400,
            clock_release_ms: (cfg.sequencer && cfg.sequencer.clock_release_ms) || 2600,
            trigger_spike_units: (cfg.sequencer && cfg.sequencer.trigger_spike_units) || 5,
            seq_edit_hold_scans: (cfg.sequencer && cfg.sequencer.seq_edit_hold_scans) || 60,
            persist_page_count: (cfg.persist && cfg.persist.page_count) || 8,
            chord_hold_scans: (cfg.sequencer && cfg.sequencer.chord_hold_scans) || 200,
            pattern_count: patternBank(cfg).masks.length
        };
        var span = calib.trim_span;
        if (span !== 128 && span !== 256 && span !== 512) {
            throw new Error('trim_span must be 128, 256 or 512');
        }
        numbers.trim_shift = { 512: 1, 256: 2, 128: 3 }[span];
        numbers.floor_knob_base = Math.max(calib.floor - Math.floor(span / 2), 128);
        numbers.ceiling_knob_base = Math.max(calib.ceiling - Math.floor(span / 2), 128);
        if (calib.floor + 32 > calib.ceiling) {
            throw new Error('ceiling must exceed floor by at least 32');
        }
        numbers.latch_match_tolerance = cfg.arp.latch_match_tolerance;
        // The bottom of the trim range, as a multiplier in 1/256ths - a
        // setting, because it decides whether the knob can still reach the
        // coupling an instrument has when the player's feet leave the floor.
        var kMin = Math.round((calib.trim_min === undefined ? 0.70 : calib.trim_min) * 256);
        var kMax = Math.min(0x180, Math.floor((0x3FF * 256) / calib.ceiling));
        // Same rule as tools/build.py: a range that cannot fit is refused,
        // not floored past the cap that keeps the scaled ceiling under 1023.
        if (kMax - kMin < 0x10) {
            throw new Error('trim_min leaves fewer than the 16 steps the ' +
                            'knob encoding needs below the ceiling cap');
        }
        numbers.trim_scale_span = Math.max(kMax - kMin, 0x10);
        numbers.trim_scale_base = kMin;
        numbers.gate_settle_scans = cfg.timing.gate_settle_scans;
        numbers.blend_slew_shift = cfg.portamento.blend_slew_shift;
        numbers.blend_filter_shift = cfg.portamento.blend_filter_shift;
        numbers.blend_hysteresis = cfg.portamento.blend_hysteresis;
        numbers.blend_slew_taper = cfg.portamento.blend_slew_taper;
        numbers.vibrato_dither = cfg.vibrato.dither;
        var smoothing = cfg.pressure.output_smoothing;
        if (smoothing) numbers.output_interpolation_steps = smoothing;
        var cells = optionCells({
            latching_arp: cfg.arp.switch === 'latch',
            knob1: cfg.knobs.knob1 === 'factory' ? 'factory' : (cfg.arp_order.knob1_orders === 1 ? 'orders' : 'order'),
            knob2: cfg.knobs.knob2 === 'factory' ? 'factory' : (cfg.knob2.mode === 'randomness' ? 'spacing' : cfg.knob2.mode),
            knob3: cfg.knobs.knob3 === 'factory' ? 'factory' : 'octaves',
            knob4: cfg.knobs.knob4 === 'factory' ? 'factory' : (cfg.knob4.octaves === 1 ? 'trn' : 'vibrato'),
            sequencer: !!(cfg.sequencer && cfg.sequencer.on),
            clock_divide: !!(cfg.clock && cfg.clock.divide),
            pressure_fix: !cfg._pressure_factory,
            pressure_portamento: !!cfg.portamento.pressure_blend,
            quantize_presets: !!cfg.presets.quantize,
            portamento_in: cfg.portamento_in.transpose ? 'transpose' : 'portamento',
            alternate_tunings: (cfg._tunings || []).some(function (t) { return t !== 'factory'; })
        });
        Object.keys(cells).forEach(function (k) { numbers[k] = cells[k]; });
        var timing = cfg._timing_numbers || {};
        Object.keys(timing).forEach(function (k) { numbers[k] = timing[k]; });
        return numbers;
    }

    // The ten timing numbers by name, each inside the bounds the keyboard's
    // loader enforces, or null for none.  Not the period: cell 10 is the
    // tunings' to decide.
    function timingNumbersOf(v) {
        if (v === null || v === undefined) return null;
        if (typeof v !== 'object') throw new Error('settings_numbers must name timing numbers');
        var out = {};
        Object.keys(v).forEach(function (k) {
            var spec = null;
            SETTINGS_NUMBERS.forEach(function (n) { if (n[0] === k && k !== 'octave_units') spec = n; });
            if (!spec) throw new Error('settings_numbers: ' + k + ' is not a timing number');
            var x = v[k];
            if (typeof x !== 'number' || x % 1 !== 0 || x < spec[2] || x > spec[3]) {
                throw new Error('settings_numbers.' + k + ' must be a whole number from ' +
                                spec[2] + ' to ' + spec[3]);
            }
            out[k] = x;
        });
        return out;
    }
    // The ten as this page builds them with nothing read back: what the
    // record carries, so what a read is compared with.
    function timingDefaults() {
        var numbers = computeNumbers(expand({})), out = {};
        SETTINGS_NUMBERS.forEach(function (n) {
            if (n[0] === 'octave_units') return;
            out[n[0]] = numbers[n[0]] === undefined ? n[1] : numbers[n[0]];
        });
        return out;
    }

    // --- the settings record --------------------------------------------
    // tools/settings.py is the reference; docs/PLAN-SETTINGS.md the layout.
    // The payload from offset 0x20 is the firmware's RAM mirror at 0x6800,
    // so the ten numbers here sit in the order of their RAM cells, with the
    // fallback and bounds the assembler enforces at each site.
    var SETTINGS_NUMBERS = [
        ['tie_glide_rate', 60, 1, 1024],
        ['strip_halfway_units', 2048, 128, 3968],
        ['clock_min_ms', 4, 1, 4],
        ['clock_rearm_us', 250, 1, 1000],
        ['clock_lock_pulses', 5, 2, 32],
        ['transpose_cv_period', 123, 1, 1023],
        ['transpose_cv_zero', 0, 0, 1023],
        ['transpose_cv_hysteresis', 2, 0, 64],
        ['chord_hold_scans', 300, 20, 2000],
        ['latch_state_hold_scans', 200, 20, 2000],
        // Cell 10 since 2026-09-23: the period the octave controls step.
        ['octave_units', 484, 100, 2000]
    ];
    // The option cells, 16..26 (docs/PLAN-SETTINGS-2.md): the page's own
    // option values in the page's order, the cell holding the index; the
    // default is the page's and config/218e.toml's.  A build bakes its
    // config's choices into the image the way it bakes a table, and the
    // firmware copies the low byte of cells 16..31 to its live option
    // bytes at boot, which its code paths read until the next power-up.
    var SETTINGS_OPTIONS = [
        ['latching_arp', [false, true], true],
        ['knob1', ['order', 'orders', 'factory'], 'order'],
        ['knob2', ['spacing', 'quantized', 'swing', 'patterns', 'factory'], 'spacing'],
        ['knob3', ['octaves', 'factory'], 'octaves'],
        ['knob4', ['vibrato', 'trn', 'factory'], 'vibrato'],
        ['sequencer', [false, true], true],
        ['clock_divide', [false, true], true],
        ['pressure_fix', [false, true], true],
        ['pressure_portamento', [false, true], true],
        ['quantize_presets', [false, true], true],
        ['portamento_in', ['portamento', 'transpose'], 'transpose'],
        ['alternate_tunings', [false, true], false]
    ];
    var SETTINGS_OPTION_CELL = 16;
    // Every cell: [name or null for a reserved one, default, low, high] -
    // tools/settings.py's CELL_LIST, and the firmware's bounds table.
    var SETTINGS_CELLS = (function () {
        var cells = SETTINGS_NUMBERS.slice();
        while (cells.length < SETTINGS_OPTION_CELL) cells.push([null, 0, 0, 0]);
        SETTINGS_OPTIONS.forEach(function (o) {
            cells.push([o[0], o[1].indexOf(o[2]), 0, o[1].length - 1]);
        });
        while (cells.length < 32) cells.push([null, 0, 0, 0]);
        return cells;
    })();
    // The option cells' values for a page option set: name -> index.
    function optionCells(options) {
        var out = {};
        SETTINGS_OPTIONS.forEach(function (o) {
            var value = options[o[0]] === undefined ? o[2] : options[o[0]];
            var i = o[1].indexOf(value);
            if (i < 0) throw new Error(o[0] + ' must be one of ' + JSON.stringify(o[1]) + ', got ' + JSON.stringify(value));
            out[o[0]] = i;
        });
        return out;
    }
    // And back: the page's values out of the cells, name -> value.
    function optionsOf(cells) {
        var out = {};
        SETTINGS_OPTIONS.forEach(function (o) { out[o[0]] = o[1][cells[o[0]]]; });
        return out;
    }
    // pressure_portamento needs pressure_fix, on the record as on the page:
    // the blend weights pitch by a pressure only the reworked path measures.
    function checkPair(cells) {
        if (cells.pressure_portamento && !cells.pressure_fix) {
            throw new Error('pressure_portamento needs pressure_fix');
        }
    }
    var SETTINGS_LAYOUT = {
        marker: 0x32313853, version: 2, header: 0x10, payload: 0x298, length: 0x2a8,
        slots: [0x8003d000, 0x8003d800], mirror: 0x6800, live: 0x6d28,
        imageMarker: 0x10, octaveUnits: 0x12, numbers: 0x20, pitch: 0x60,
        tuning: 0x100, periodKeys: 0x1c0, bank: 0x1c8, lengths: 0x248,
        reserved: 0x288
    };

    var CRC_TABLE = null;
    // CRC-32/ISO-HDLC, the one zlib and the firmware's persist_crc compute.
    // `previous` continues a checksum the way zlib.crc32(data, value) does,
    // so a record's two covered ranges make one stream.
    function crc32(bytes, start, end, previous) {
        if (!CRC_TABLE) {
            CRC_TABLE = [];
            for (var n = 0; n < 256; n++) {
                var c = n;
                for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
                CRC_TABLE.push(c >>> 0);
            }
        }
        var crc = ((previous === undefined ? 0 : previous) ^ 0xFFFFFFFF) >>> 0;
        for (var i = start; i < end; i++) {
            crc = (CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8)) >>> 0;
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    // A committed record, marker set: an array of 0x2a8 bytes.  Throws on
    // anything the firmware's validator would refuse, so the page cannot
    // hand the instrument a record it will ignore.
    function settingsRecord(numbers, tables, patternTables, initMarker, octaveUnits, generation) {
        var L = SETTINGS_LAYOUT;
        var out = [];
        for (var i = 0; i < L.length; i++) out.push(0);
        function halfword(offset, value) {
            out[offset] = (value >>> 8) & 0xFF; out[offset + 1] = value & 0xFF;
        }
        function word(offset, value) {
            halfword(offset, (value / 65536) & 0xFFFF); halfword(offset + 2, value & 0xFFFF);
        }
        function halfwords(offset, values, name, low, high) {
            values.forEach(function (v, i) {
                if (typeof v !== 'number' || v !== Math.floor(v) || v < low || v > high) {
                    throw new Error(name + '[' + i + '] must be ' + low + '..' + high + ', got ' + v);
                }
                halfword(offset + 2 * i, v);
            });
        }
        generation = generation === undefined ? 1 : generation;
        if (!(generation >= 1 && generation <= 0xFFFFFFFF)) {
            throw new Error('generation must be 1..0xffffffff');
        }
        word(0, L.marker); halfword(4, L.version); halfword(6, L.payload); word(8, generation);
        halfword(L.imageMarker, initMarker & 0xFFFF);
        halfword(L.octaveUnits, octaveUnits & 0xFFFF);
        var cells = {};
        var values = SETTINGS_CELLS.map(function (n) {
            var value = n[0] === null || numbers[n[0]] === undefined ? n[1] : numbers[n[0]];
            if (typeof value !== 'number' || value !== Math.floor(value) || !(value >= n[2] && value <= n[3])) {
                throw new Error((n[0] || 'a reserved cell') + ' must be ' + n[2] + '..' + n[3] + ', got ' + value);
            }
            if (n[0] !== null) cells[n[0]] = value;
            return value;
        });
        checkPair(cells);
        halfwords(L.numbers, values, 'numbers', 0, 0xFFFF);
        if (tables.pitch_remap.length !== 80) {
            throw new Error('pitch_remap must have 80 entries, got ' + tables.pitch_remap.length);
        }
        halfwords(L.pitch, tables.pitch_remap, 'pitch_remap', 0, 0xFFF);
        for (var slot = 0; slot < 3; slot++) {
            var table = tables['tuning_slot' + slot];
            if (table.length !== 32) throw new Error('tuning_slot' + slot + ' must have 32 entries');
            // Fourteen bits, what an NRPN value carries: the builders clamp there.
            halfwords(L.tuning + 64 * slot, table, 'tuning_slot' + slot, 0, 0x3FFF);
        }
        if (tables.tuning_period_keys.length !== 3) {
            throw new Error('tuning_period_keys must have 3 entries');
        }
        // Up to a .kbm's 127 positions; the rotation's 32 is the build's rule.
        halfwords(L.periodKeys, tables.tuning_period_keys, 'tuning_period_keys', 1, 127);
        // Same rule as tools/settings.py: the bank is only in the image, and
        // only mirrored at boot, when knob 2 plays patterns.
        if (patternTables) {
            var bank = tables.arp_pattern_bank, lengths = tables.arp_pattern_len;
            if (bank.length !== 2 * lengths.length || lengths.length < 1 || lengths.length > 32) {
                throw new Error('arp_pattern_bank must hold two halfwords per length, 1..32 patterns');
            }
            halfwords(L.bank, bank, 'arp_pattern_bank', 0, 0xFFFF);
            halfwords(L.lengths, lengths, 'arp_pattern_len', 1, 32);
        }
        word(12, crc32(out, L.header, L.length, crc32(out, 4, 12)));
        return out;
    }

    // --- settings over MIDI: the NRPN side ------------------------------
    // The firmware's parameter map, as settings_target has it: where each
    // 14-bit NRPN parameter number lives in the record.  A mask is three
    // parameters - bits 0..13, 14..27 and 28..31 - because a 32-bit value
    // has to ride on 14-bit ones.  The identity block at 0x3f78..0x3f7f is
    // what the instrument sends back at the end of every dump.
    var NRPN_CHANNEL = 15;          // channel 16, the telemetry's
    var NRPN_SECTIONS = [
        { base: 0x0000, count: 32, offset: 0x20, kind: 'half' },
        { base: 0x0080, count: 80, offset: 0x60, kind: 'half' },
        { base: 0x0100, count: 96, offset: 0x100, kind: 'half' },
        { base: 0x0160, count: 3, offset: 0x1c0, kind: 'half' },
        { base: 0x0180, count: 96, offset: 0x1c8, kind: 'mask' },
        { base: 0x01e0, count: 32, offset: 0x248, kind: 'half' }
    ];
    // calibrate: calibration mode, on with its key and off with any other
    // value (web/calibrate.js says what the mode does).
    var NRPN_COMMANDS = {
        commit: 0x3f00, commitKey: 0x2a2a, reload: 0x3f01, defaults: 0x3f02,
        dump: 0x3f03, restart: 0x3f04, restartKey: 0x2a2a, identity: 0x3f7f,
        calibrate: 0x3f05, calibrateKey: 0x2a2a
    };
    // 0x0020..0x002f: the live option bytes - cells 16..31 as the keyboard
    // booted them - which a dump sends and a write cannot reach.  Not a
    // section of the record: a push never sends them.
    var NRPN_LIVE = { base: 0x0020, count: 16 };
    // The image marker is sixteen bits and a value fourteen, so it rides
    // as two: its top two bits at 0x3f77, its low fourteen at 0x3f7e.  The
    // block's parameter numbers are frozen: a keyboard says what it runs
    // to any page, whatever the layout version says about the map.
    var NRPN_IDENTITY = {
        firmwareVersion: 0x3f76,
        imageMarkerHigh: 0x3f77, octaveUnits: 0x3f78, slotLoaded: 0x3f79, commitState: 0x3f7a,
        generationHigh: 0x3f7b, generationMid: 0x3f7c, generationLow: 0x3f7d,
        imageMarker: 0x3f7e, layoutVersion: 0x3f7f
    };

    function nrpnSection(param) {
        for (var i = 0; i < NRPN_SECTIONS.length; i++) {
            var s = NRPN_SECTIONS[i];
            if (param >= s.base && param < s.base + s.count) return s;
        }
        return null;
    }
    function halfAt(bytes, off) { return ((bytes[off] & 0xFF) << 8) | (bytes[off + 1] & 0xFF); }
    function setHalfAt(bytes, off, v) { bytes[off] = (v >>> 8) & 0xFF; bytes[off + 1] = v & 0xFF; }
    function maskAt(bytes, off) {
        // Low halfword first, as the table and the gate have it.
        return (halfAt(bytes, off + 2) * 65536) + halfAt(bytes, off);
    }
    function setMaskAt(bytes, off, m) {
        setHalfAt(bytes, off, m & 0xFFFF); setHalfAt(bytes, off + 2, Math.floor(m / 65536) & 0xFFFF);
    }
    var THIRD = [0, 14, 28];

    // A parameter's value out of a record (or a record-shaped array).
    function nrpnValueOf(bytes, param) {
        var s = nrpnSection(param);
        if (!s) return null;
        var i = param - s.base;
        if (s.kind === 'half') return halfAt(bytes, s.offset + 2 * i);
        var m = maskAt(bytes, s.offset + 4 * Math.floor(i / 3));
        return Math.floor(m / Math.pow(2, THIRD[i % 3])) & 0x3FFF;
    }
    // A value into a record-shaped array, the way the firmware applies it:
    // a third of a mask replaces its own bits and leaves the rest.  Returns
    // false for a parameter that names nothing.  Bounds are not enforced
    // here; settingsRecord refuses what the instrument would.
    function nrpnApply(bytes, param, value) {
        var s = nrpnSection(param);
        if (!s) return false;
        var i = param - s.base;
        if (s.kind === 'half') { setHalfAt(bytes, s.offset + 2 * i, value & 0xFFFF); return true; }
        var off = s.offset + 4 * Math.floor(i / 3), shift = THIRD[i % 3];
        var width = i % 3 === 2 ? 4 : 14;
        var keep = Math.pow(2, shift), field = Math.pow(2, width);
        var m = maskAt(bytes, off);
        var below = m % keep, above = Math.floor(m / (keep * field)) * (keep * field);
        setMaskAt(bytes, off, above + ((value % field) * keep) + below);
        return true;
    }
    // Every parameter of a record, in the order the instrument dumps them.
    function nrpnParamsOf(bytes) {
        var out = [];
        NRPN_SECTIONS.forEach(function (s) {
            for (var i = 0; i < s.count; i++) out.push([s.base + i, nrpnValueOf(bytes, s.base + i)]);
        });
        return out;
    }
    // The four Control Changes that carry one parameter, as [status, cc, value].
    function nrpnMessages(param, value, channel) {
        var st = 0xB0 | ((channel === undefined ? NRPN_CHANNEL : channel) & 15);
        return [[st, 99, (param >>> 7) & 0x7F], [st, 98, param & 0x7F],
                [st, 6, (value >>> 7) & 0x7F], [st, 38, value & 0x7F]];
    }
    // The receiving state machine, the firmware's mirrored: each of the four
    // controllers sets its byte, and the data LSB completes a value.
    function nrpnDecoder(channel) {
        var ch = (channel === undefined ? NRPN_CHANNEL : channel) & 15;
        var pMsb = 0, pLsb = 0, dMsb = 0;
        return {
            feed: function (status, cc, value) {
                if ((status & 0xF0) !== 0xB0 || (status & 0x0F) !== ch) return null;
                if (cc === 99) { pMsb = value & 0x7F; return null; }
                if (cc === 98) { pLsb = value & 0x7F; return null; }
                if (cc === 6) { dMsb = value & 0x7F; return null; }
                if (cc === 38) return { param: (pMsb << 7) | pLsb, value: (dMsb << 7) | (value & 0x7F) };
                return null;
            }
        };
    }
    // A version string as the 14-bit number the identity block carries,
    // major.minor.patch packed as 6, 4 and 4 bits, and back.
    function versionCode(text) {
        var m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text));
        if (!m) throw new Error('version must be major.minor.patch, got ' + JSON.stringify(text));
        var major = +m[1], minor = +m[2], patch = +m[3];
        if (major > 63 || minor > 15 || patch > 15) throw new Error('version ' + text + ' does not fit 6.4.4 bits');
        return major * 256 + minor * 16 + patch;
    }
    function versionText(code) {
        return (code >>> 8) + '.' + ((code >>> 4) & 15) + '.' + (code & 15);
    }
    // Negative when a is the older, positive when the newer, zero when equal.
    function compareVersions(a, b) {
        var x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
        for (var i = 0; i < 3; i++) {
            if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
        }
        return 0;
    }

    // The identity block out of decoded pairs, or null until the layout
    // version - sent last - has arrived.  firmwareVersion is the text, or
    // null from a keyboard that does not send one.
    function nrpnIdentity(pairs) {
        var got = {};
        pairs.forEach(function (p) { got[p[0]] = p[1]; });
        if (got[NRPN_IDENTITY.layoutVersion] === undefined) return null;
        return {
            firmwareVersion: got[NRPN_IDENTITY.firmwareVersion] === undefined
                ? null : versionText(got[NRPN_IDENTITY.firmwareVersion]),
            layoutVersion: got[NRPN_IDENTITY.layoutVersion],
            imageMarker: got[NRPN_IDENTITY.imageMarker] + (got[NRPN_IDENTITY.imageMarkerHigh] || 0) * 16384,
            generation: got[NRPN_IDENTITY.generationLow]
                + got[NRPN_IDENTITY.generationMid] * 16384
                + got[NRPN_IDENTITY.generationHigh] * 268435456,
            commitState: got[NRPN_IDENTITY.commitState],
            slotLoaded: got[NRPN_IDENTITY.slotLoaded],
            octaveUnits: got[NRPN_IDENTITY.octaveUnits]
        };
    }

    // The parameters a reply was due to carry and did not, in the order the
    // instrument sends them.  A dump is every parameter of the record, the
    // sixteen live bytes and the identity block; with `identityOnly`, the
    // block alone, which is what an identity request answers.  A reply that
    // lost part of itself on the wire still ends with the layout version, so
    // it looks finished, and decoding it would read the lost values as zeros
    // - a pitch table of zeros, every option at its first choice, and live
    // bytes that cannot be compared, which is how a send used to skip a
    // restart it needed.  So a reply with anything missing is refused whole.
    // A keyboard on firmware before 3.2 dumps the 79 pitch entries its table
    // has (nrpnPitchEntries), and only those are due from it.
    function nrpnMissing(pairs, identityOnly) {
        var got = {}, want = [];
        pairs.forEach(function (p) { got[p[0]] = true; });
        if (!identityOnly) {
            var id = nrpnIdentity(pairs);
            var pitch = nrpnPitchEntries(id && id.firmwareVersion);
            NRPN_SECTIONS.forEach(function (s) {
                var count = s.base === PITCH_BASE ? pitch : s.count;
                for (var i = 0; i < count; i++) want.push(s.base + i);
            });
            for (var v = 0; v < NRPN_LIVE.count; v++) want.push(NRPN_LIVE.base + v);
        }
        Object.keys(NRPN_IDENTITY).forEach(function (k) { want.push(NRPN_IDENTITY[k]); });
        return want.filter(function (q) { return !got[q]; });
    }

    // How many pitch-table entries a keyboard reporting `version` holds and
    // dumps: 79 before 3.2.0, whose table stopped at D#6, and 80 since, with
    // E6.  Every 3.0 and later sends its version; one that sends none is
    // taken to hold all 80.  The map is layout 2 either way: the 80th entry
    // went into a halfword the record already had.
    var PITCH_BASE = 0x0080, PITCH_ENTRIES_SINCE = '3.2.0';
    function nrpnPitchEntries(version) {
        return version && compareVersions(version, PITCH_ENTRIES_SINCE) < 0 ? 79 : 80;
    }
    // A 79-entry table's 80th entry, as 3.2's settings_copy_top fills it in
    // when a record saved by an earlier image left it zero: entry 78 plus
    // the step from 77 to 78, at most 0xfff.  In place; returns the table.
    function extendPitchTable(table) {
        if (table.length >= 80 && table[79]) return table;
        table[79] = Math.max(0, Math.min(0xFFF, 2 * table[78] - table[77]));
        return table;
    }

    // The live option bytes out of a dump's pairs, all sixteen or null.
    function nrpnLiveOf(pairs) {
        var got = {};
        pairs.forEach(function (p) { got[p[0]] = p[1]; });
        var out = [];
        for (var i = 0; i < NRPN_LIVE.count; i++) {
            if (got[NRPN_LIVE.base + i] === undefined) return null;
            out.push(got[NRPN_LIVE.base + i]);
        }
        return out;
    }
    // The options whose cell in a record differs from the keyboard's live
    // byte: what a restart would change.  By name; a reserved cell by number.
    function pendingOptions(record, live) {
        var out = [];
        if (!live) return out;
        for (var i = 0; i < NRPN_LIVE.count; i++) {
            var cell = SETTINGS_CELLS[SETTINGS_OPTION_CELL + i];
            if ((halfAt(record, SETTINGS_LAYOUT.numbers + 2 * (SETTINGS_OPTION_CELL + i)) & 0xFF) !== live[i]) {
                out.push(cell[0] || ('cell ' + (SETTINGS_OPTION_CELL + i)));
            }
        }
        return out;
    }

    // A dump's pairs back into a record-shaped array: the payload the
    // instrument holds, with the header left zero - what the header would
    // say is in the identity block, decoded on its own.
    function nrpnRecordOf(pairs) {
        var out = [];
        for (var i = 0; i < SETTINGS_LAYOUT.length; i++) out.push(0);
        pairs.forEach(function (p) { nrpnApply(out, p[0], p[1]); });
        return out;
    }
    // A record-shaped array by name: the numbers keyed as SETTINGS_NUMBERS
    // has them, the tables as the build has them, and the pattern bank as
    // 32 masks and 32 lengths, a zero length being an unused pattern.
    function settingsFields(bytes) {
        var L = SETTINGS_LAYOUT, i;
        var out = { numbers: {}, cells: {}, pitch_remap: [], tuning_period_keys: [], masks: [], lengths: [] };
        SETTINGS_NUMBERS.forEach(function (n, k) { out.numbers[n[0]] = halfAt(bytes, L.numbers + 2 * k); });
        SETTINGS_OPTIONS.forEach(function (o, k) {
            out.cells[o[0]] = halfAt(bytes, L.numbers + 2 * (SETTINGS_OPTION_CELL + k));
        });
        // The page's values, where the cells are inside their ranges; a
        // cell past its range (which the firmware would never hold) reads
        // as undefined rather than as some other choice.
        out.options = optionsOf(out.cells);
        for (i = 0; i < 80; i++) out.pitch_remap.push(halfAt(bytes, L.pitch + 2 * i));
        for (var slot = 0; slot < 3; slot++) {
            var table = [];
            for (i = 0; i < 32; i++) table.push(halfAt(bytes, L.tuning + 64 * slot + 2 * i));
            out['tuning_slot' + slot] = table;
        }
        for (i = 0; i < 3; i++) out.tuning_period_keys.push(halfAt(bytes, L.periodKeys + 2 * i));
        for (i = 0; i < 32; i++) {
            out.masks.push(maskAt(bytes, L.bank + 4 * i));
            out.lengths.push(halfAt(bytes, L.lengths + 2 * i));
        }
        return out;
    }

    // --- properties -----------------------------------------------------
    // What the marker leaves out, as tools/build.py's MARKER_EXCLUDES: the
    // option cells decided at runtime and the pattern bank only they read,
    // so a record made here is right for a keyboard that differs only in them.
    var MARKER_EXCLUDES = { knob1: 1, knob2: 1, knob3: 1, knob4: 1, pattern_count: 1,
                            arp_pattern_bank: 1, arp_pattern_len: 1, latching_arp: 1,
                            sequencer: 1, quantize_presets: 1, portamento_in: 1,
                            pressure_fix: 1, pressure_portamento: 1, clock_divide: 1,
                            alternate_tunings: 1,
                            // And the record's own data, as tools/build.py: the
                            // keyboard bounds-checks it, the period included, so
                            // a record with other tables is right for the same code.
                            octave_units: 1, pitch_remap: 1, tuning_slot0: 1, tuning_slot1: 1, tuning_slot2: 1,
                            tuning_period_keys: 1, tie_glide_rate: 1, strip_halfway_units: 1,
                            clock_min_ms: 1, clock_rearm_us: 1, clock_lock_pulses: 1,
                            transpose_cv_period: 1, transpose_cv_zero: 1,
                            transpose_cv_hysteresis: 1, chord_hold_scans: 1,
                            latch_state_hold_scans: 1 };
    function withoutExcluded(obj) {
        var out = {};
        Object.keys(obj).forEach(function (k) { if (!MARKER_EXCLUDES[k]) out[k] = obj[k]; });
        return out;
    }
    function initMarker(blocks, features, numbers, tables) {
        // Same concatenation order as build.py: flags, numbers, tables, then
        // the raw bytes of the assembler source.
        var text = reprSortedItems(blocks) + reprSortedItems(features) +
                   reprSortedItems(withoutExcluded(numbers)) + reprSortedItems(withoutExcluded(tables));
        var bytes = SHA256.utf8(text);
        var bin = atobShim(GEN.javaSourceBase64);
        for (var i = 0; i < bin.length; i++) bytes.push(bin.charCodeAt(i) & 0xFF);
        var digest = SHA256.hash(bytes);
        var first16 = parseInt(digest.substr(0, 4), 16);
        return 0x1000 + (first16 % 0xDFFE);
    }

    function atobShim(b64) {
        if (typeof atob === 'function') return atob(b64);
        var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        var out = '', buffer = 0, bits = 0;
        for (var i = 0; i < b64.length; i++) {
            var c = b64.charAt(i);
            if (c === '=') break;
            var v = chars.indexOf(c);
            if (v < 0) continue;
            buffer = (buffer << 6) | v; bits += 6;
            if (bits >= 8) { bits -= 8; out += String.fromCharCode((buffer >> bits) & 0xFF); }
        }
        return out;
    }

    // --- what the page remembers between visits ---------------------------
    //
    // Two different problems wearing one name.  The options are a
    // RECOMMENDATION the page makes, re-tuned per release and deliberately
    // separate from config/218e.toml - so a snapshot of them would freeze a
    // returning visitor on the defaults of whatever version they first saw,
    // and an option added default-on later would come back off from an older
    // save.  Only the DEVIATIONS are kept: a control nobody touched follows
    // the page.  The tunings, the pattern bank, the calibration and the
    // factory image are the visitor's own data and are kept whole, by the
    // page rather than here.
    //
    // Both halves are here rather than in app.js so a test can reach them;
    // the page holds the DOM half.

    function settingsDiff(now, base) {
        var out = {};
        Object.keys(now).forEach(function (k) {
            if (!base.hasOwnProperty(k) ||
                    JSON.stringify(now[k]) !== JSON.stringify(base[k])) {
                out[k] = now[k];
            }
        });
        return out;
    }

    // The page's own defaults, overridden only where the save holds a value
    // of the same shape.  A key the page no longer offers is ignored rather
    // than restored; a key the save does not carry keeps today's default,
    // which is what lets a new option's default reach someone who saved
    // before it existed.  Nothing here is trusted: a saved blob is
    // script-writable storage and can be anything at all.
    function settingsShape(v, like) {
        if (typeof like === 'boolean') return typeof v === 'boolean';
        if (typeof like === 'number') return typeof v === 'number' && isFinite(v);
        if (typeof like === 'string') return typeof v === 'string';
        return false;
    }
    function settingsPick(stored, base) {
        var out = {};
        Object.keys(base).forEach(function (k) {
            var has = stored && typeof stored === 'object' &&
                      Object.prototype.hasOwnProperty.call(stored, k);
            out[k] = has && settingsShape(stored[k], base[k]) ? stored[k] : base[k];
        });
        return out;
    }

    // The order a restore applies things in, and the page walks exactly this
    // list - so the dependencies below are enforced by the array rather than
    // by the order somebody happened to write the handlers in.  Three of
    // these pairs are load-bearing:
    //
    //   pitch_offset before anything calibration.  Changing the offset
    //   renumbers every semitone, so setPitchOffset DROPS a loaded table by
    //   design.  Restore them the other way round and the table that was just
    //   restored is thrown away, with a red message on a page the visitor has
    //   only just opened.  volts_per_octave too: a table belongs to the
    //   scaling it was taken at, and switching it drops a loaded one as well.
    //
    //   patterns before knob2.  Setting knob 2 to patterns seeds the bank
    //   with the CLIX default when the bank is empty, so a saved bank has to
    //   already be there or it is overwritten by the seed.
    //
    //   pressure_fix before pressure_portamento.  Portamento needs the fix
    //   for its data and syncPortamento force-clears it when the fix is off,
    //   so restoring portamento first loses it.
    var SETTINGS_ORDER = [
        'pitch_offset', 'volts_per_octave',
        'patterns',
        'knob1', 'knob2', 'knob3', 'knob4',
        'latching_arp', 'sequencer', 'clock_divide',
        'pressure_fix', 'pressure_portamento',
        'quantize_presets', 'portamento_transpose',
        'slots', 'use_tunings',
        'numbers',
        'calibration', 'use_cal',
        'factory'
    ];

    function writeProperties(configName, blocks, features, numbers, tables) {
        var lines = ['# Generated by tools/build.py. Do not edit.',
                     '# Source: ' + configName];
        Object.keys(blocks).sort().forEach(function (n) {
            lines.push('block.' + n + '=' + (blocks[n] ? 1 : 0));
        });
        Object.keys(features).sort().forEach(function (n) {
            lines.push('feature.' + n + '=' + (features[n] ? 1 : 0));
        });
        Object.keys(numbers).sort().forEach(function (n) {
            lines.push('number.' + n + '=' + numbers[n]);
        });
        Object.keys(tables).sort().forEach(function (n) {
            lines.push('table.' + n + '=' + tables[n].join(','));
        });
        return lines.join('\n') + '\n';
    }

    return {
        pyRepr: pyRepr, reprSortedItems: reprSortedItems, expand: expand,
        parseScala: parseScala, parseKbm: parseKbm, keyPitch: keyPitch,
        factoryTuningDefault: factoryTuningDefault, isFactoryTuning: isFactoryTuning,
        keyTableIn: keyTableIn, LEGACY_KEY_TABLE: LEGACY_KEY_TABLE,
        tuningTable: tuningTable, anchorOffset: anchorOffset, pressureCurve: pressureCurve,
        countsPerVolt: countsPerVolt, pitchTable: pitchTable,
        octaveWidth: octaveWidth, measuredGain: measuredGain, keyDelta: keyDelta,
        foldOffsets: foldOffsets, calibrationRows: calibrationRows,
        historyToSave: historyToSave, parseCalibration: parseCalibration,
        extendOffsets: extendOffsets, extendCalibration: extendCalibration,
        calibrationTwice: calibrationTwice,
        floorHalf: floorHalf, parseHexText: parseHexText, renderHex: renderHex,
        resolveFlags: resolveFlags, computeNumbers: computeNumbers,
        baseUnits: baseUnits, patternBank: patternBank,
        slotScale: slotScale, slotPeriod: slotPeriod, isTableSlot: isTableSlot, isTableSlot: isTableSlot,
        idealKeyPitches: idealKeyPitches,
        minKeySpacing: minKeySpacing, checkLatchSpacing: checkLatchSpacing,
        checkTableRange: checkTableRange,
        initMarker: initMarker, writeProperties: writeProperties, get: get,
        settingsRecord: settingsRecord, crc32: crc32,
        timingNumbersOf: timingNumbersOf, timingDefaults: timingDefaults,
        SETTINGS_NUMBERS: SETTINGS_NUMBERS, SETTINGS_LAYOUT: SETTINGS_LAYOUT,
        NRPN_CHANNEL: NRPN_CHANNEL, NRPN_SECTIONS: NRPN_SECTIONS,
        NRPN_COMMANDS: NRPN_COMMANDS, NRPN_IDENTITY: NRPN_IDENTITY,
        nrpnValueOf: nrpnValueOf, nrpnApply: nrpnApply, nrpnParamsOf: nrpnParamsOf,
        nrpnMessages: nrpnMessages, nrpnDecoder: nrpnDecoder, nrpnIdentity: nrpnIdentity,
        nrpnRecordOf: nrpnRecordOf, nrpnLiveOf: nrpnLiveOf, pendingOptions: pendingOptions,
        nrpnMissing: nrpnMissing, nrpnPitchEntries: nrpnPitchEntries, extendPitchTable: extendPitchTable,
        NRPN_LIVE: NRPN_LIVE, SETTINGS_OPTIONS: SETTINGS_OPTIONS, SETTINGS_CELLS: SETTINGS_CELLS,
        SETTINGS_OPTION_CELL: SETTINGS_OPTION_CELL, optionCells: optionCells, optionsOf: optionsOf, settingsFields: settingsFields,
        versionCode: versionCode, versionText: versionText, compareVersions: compareVersions,
        pitchTableSettings: pitchTableSettings, pitchCents: pitchCents,
        pitchCountsPerCent: pitchCountsPerCent,
        settingsDiff: settingsDiff, settingsPick: settingsPick,
        SETTINGS_ORDER: SETTINGS_ORDER
    };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = BUILDLIB;
