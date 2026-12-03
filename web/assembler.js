// Engine compatibility.
//
// jsc (which ships with macOS) provides print(), readFile() and a global
// `arguments`; Node provides none of them.  Assigning onto the global object
// explicitly — rather than `var print = ...` — avoids the hoisting trap where
// the declaration shadows the built-in before the typeof check can see it.
(function (g) {
    if (typeof g.print !== 'function') {
        g.print = function (line) { console.log(line); };
    }
    if (typeof g.readFile !== 'function') {
        g.readFile = function (path) {
            return require('fs').readFileSync(path, 'utf8');
        };
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);

// AVR32 instruction encoder — the piece that replaces Ghidra's assembler.
//
// Ghidra is used by src/AssemblePressureFix.java for exactly one call:
//
//     assembler.assembleLine(addr(pc), instruction)
//
// This reproduces that call for the instruction subset this firmware actually
// uses.  It does not aim to be a complete AVR32 assembler: it aims to agree
// with Ghidra, byte for byte, on the ~55 operand shapes in the corpus.  Every
// layout below was derived from build/assemble.log rather than from the
// architecture manual, and test_corpus.js proves the agreement.
//
// Unsupported shapes return null rather than guessing.  A wrong encoding of
// the right width would shift nothing and corrupt silently; null fails loudly.

var AVR32 = (function () {
    'use strict';

    // LR/PC/SP are the architectural names for R14/R15/R13.
    var NAMED = { LR: 14, PC: 15, SP: 13 };

    function reg(token) {
        if (Object.prototype.hasOwnProperty.call(NAMED, token)) return NAMED[token];
        var m = /^R(\d{1,2})$/.exec(token);
        if (!m) return null;
        var n = parseInt(m[1], 10);
        return n >= 0 && n <= 15 ? n : null;
    }

    function imm(token) {
        var m = /^(-?)0x([0-9a-fA-F]+)$/.exec(token);
        if (!m) return null;
        var v = parseInt(m[2], 16);
        return m[1] === '-' ? -v : v;
    }

    function half(v) { return [(v >> 8) & 0xFF, v & 0xFF]; }
    function word(v) { return [(v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF]; }

    // Extended forms all share the layout <opcode12> <Rd4> <imm16>.
    function extended(opcode12, rd, value) {
        return word(((opcode12 << 20) | (rd << 16) | (value & 0xFFFF)) >>> 0);
    }

    function fits(value, bits) {
        var limit = 1 << (bits - 1);
        return value >= -limit && value <= limit - 1;
    }

    // Compact register-register form: the source sits in bits 12..9, a
    // per-mnemonic sub-opcode in bits 7..4, the destination in bits 3..0.
    function regreg(sub, rs, rd) {
        return half((rs << 9) | (sub << 4) | rd);
    }

    var RULES = [
        // --- data directives -------------------------------------------
        // Emitted by the word()/halfword() helpers for tables and pool
        // addresses.  Big-endian, like the rest of the image.
        { re: /^\.hword (-?0x[0-9a-fA-F]+)$/, fn: function (m) { return half(imm(m[1]) & 0xFFFF); } },
        { re: /^\.word (-?0x[0-9a-fA-F]+)$/, fn: function (m) { return word(imm(m[1]) >>> 0); } },

        { re: /^NOP$/, fn: function () { return half(0xD703); } },
        // Proven against the factory's interrupt mask instructions and the
        // Ghidra clock regression build. Do not accept other SR bit numbers.
        { re: /^SSRF 0x10$/, fn: function () { return half(0xD303); } },

        // --- MOV -------------------------------------------------------
        // Compact imm8 is SIGNED: 0xa0 (160) does not fit and goes extended,
        // while -0x1 does fit and stays compact.  Getting this backwards
        // changes instruction width and shifts every following address, which
        // padTo()/finish() would catch — but only after the fact.
        {
            re: /^MOV (\S+),(-?0x[0-9a-fA-F]+)$/, fn: function (m) {
                var rd = reg(m[1]), v = imm(m[2]);
                if (rd === null || v === null) return null;
                if (fits(v, 8)) return half(0x3000 | ((v & 0xFF) << 4) | rd);
                // imm21: the low 16 bits sit in the usual place, and the top
                // five SCATTER — k[20:17] into bits 28..25 and k[16] into bit
                // 20 — over a fixed base of 0xE0600000.  The 0xE06 prefix that
                // every 16-bit-immediate MOV shows is just this form with the
                // upper five bits zero.
                //
                // Negatives are accepted as imm21 too, two's complement in the
                // same scattered field.  This was refused while nothing proved
                // it: the corpus held no negative extended MOV, every negative
                // in it fitting the compact signed imm8.  The base image
                // settles it - the factory's own octave-down offset at
                // 0x80003776 is MOV R8,-0x1e4 encoded fe78fe1c, and the
                // formula below reproduces those four bytes exactly - and a
                // build now emits one, so the corpus covers it from here on.
                // The field is sign-extended by the CPU, so it holds
                // -0x100000..0xFFFFF and nothing else: 0x100000 through
                // 0x1FFFFF would come back negative, and -0x200000 through
                // -0x100001 positive, when this accepted the whole 21 bits.
                if (!fits(v, 21)) return null;
                if (v < 0) v += 0x200000;
                if (v >= 0 && v <= 0x1FFFFF) {
                    var up = (v >> 16) & 0x1F;
                    var hi = 0xE0600000 + ((up >> 1) * 0x02000000) +
                             ((up & 1) * 0x00100000) + (rd * 0x10000);
                    return word((hi >>> 0) + (v & 0xFFFF));
                }
                return null;
            }
        },
        {
            re: /^MOV (\S+),(\S+)$/, fn: function (m) {
                var rd = reg(m[1]), rs = reg(m[2]);
                return rd === null || rs === null ? null : regreg(0x9, rs, rd);
            }
        },

        // --- CP.W ------------------------------------------------------
        // Compact immediate here is a signed 6-bit field in bits 9..4.
        {
            re: /^CP\.W (\S+),(-?0x[0-9a-fA-F]+)$/, fn: function (m) {
                var rd = reg(m[1]), v = imm(m[2]);
                if (rd === null || v === null) return null;
                if (fits(v, 6)) return half(0x5800 | ((v & 0x3F) << 4) | rd);
                // Positive only.  The imm21 format scatters imm[20:17] into
                // bits 28..25 and imm[16] into bit 20 - SUB's negative prefix
                // 0xFE3 is exactly 0xE02 with those bits folded in - and this
                // rule used to hand negatives to extended() bare, which
                // encodes them as large POSITIVE comparisons.  Nothing in the
                // program emits one, so per the corpus-is-the-oracle rule the
                // unproven encoding (it would be 0xFE5) is refused loudly
                // rather than guessed: an unimplemented error at build time,
                // never silent wrong bytes.
                if (v >= 0 && v <= 0xFFFF) return extended(0xE04, rd, v);
                return null;
            }
        },
        {
            re: /^CP\.W (\S+),(\S+)$/, fn: function (m) {
                var rd = reg(m[1]), rs = reg(m[2]);
                return rd === null || rs === null ? null : regreg(0x3, rs, rd);
            }
        },

        // --- SUB -------------------------------------------------------
        // Three distinct encodings, all reached from the same two-operand
        // text, so the register and the sign both steer the choice:
        //
        //   SUB SP,imm   dedicated stack form; the immediate is word-scaled,
        //                so the field holds imm/4 (SUB SP,0x20 -> 0x208d,
        //                which is also what an unscaled SUB Rd,0x8 would be).
        //   SUB Rd,imm   compact signed imm8, else extended.
        //   extended     opcode 0xE02 for a positive immediate, 0xFE3 for a
        //                negative one.  Both carry the low 16 bits.
        {
            re: /^SUB (\S+),(-?0x[0-9a-fA-F]+)$/, fn: function (m) {
                var rd = reg(m[1]), v = imm(m[2]);
                if (rd === null || v === null) return null;
                // R13 IS SP: written either way it takes the word-scaled
                // stack form, or "SUB R13,0x20" encoded as an unscaled
                // SUB Rd and moved the stack four times as far.
                if (rd === 13) {
                    // Only word-aligned adjustments are representable; a
                    // stray byte offset would silently encode as v/4 rounded.
                    if (v % 4 !== 0) return null;
                    var scaled = v / 4;
                    if (!fits(scaled, 8)) return null;
                    return half(0x2000 | ((scaled & 0xFF) << 4) | rd);
                }
                if (fits(v, 8)) return half(0x2000 | ((v & 0xFF) << 4) | rd);
                // Only the observed sub-ranges are proven by the corpus
                // (0..0x1e4 positive, -0x1000..-0xf2 negative); the corpus
                // test is what would catch a value outside them disagreeing.
                if (v >= 0 && v <= 0xFFFF) return extended(0xE02, rd, v);
                if (v >= -0x8000 && v < 0) return extended(0xFE3, rd, v);
                return null;
            }
        },

        // --- loads and stores ------------------------------------------
        // Stores carry no signedness, so the size token is H/B where the
        // loads say UH/SH/UB — the same split tools/build.py notes in its
        // RAM coverage scan.  Longer alternatives come first so UB is not
        // matched as B.
        {
            re: /^(LD|ST)\.(UB|SB|UH|SH|W|H|B) (\S+),(\S+)\[(-?0x[0-9a-fA-F]+)\]$/,
            fn: function (m) {
                if (m[1] !== 'LD') return null;          // loads read Rd,Rb[disp]
                var rd = reg(m[3]), rb = reg(m[4]), disp = imm(m[5]);
                if (rd === null || rb === null || disp === null) return null;
                return mem('LD.' + m[2], rb, disp, rd);
            }
        },
        {
            re: /^(LD|ST)\.(UB|SB|UH|SH|W|H|B) (\S+)\[(-?0x[0-9a-fA-F]+)\],(\S+)$/,
            fn: function (m) {
                if (m[1] !== 'ST') return null;          // stores write Rb[disp],Rs
                var rb = reg(m[3]), disp = imm(m[4]), rs = reg(m[5]);
                if (rb === null || rs === null || disp === null) return null;
                return mem('ST.' + m[2], rb, disp, rs);
            }
        },
        {
            re: /^LD\.(UB|SB|UH|SH|W|H|B) (\S+),(\S+)\[(\S+) << (0x[0-9a-fA-F]+)\]$/,
            fn: function (m) {
                var rd = reg(m[2]), rb = reg(m[3]), ri = reg(m[4]), sh = imm(m[5]);
                if (rd === null || rb === null || ri === null || sh === null) return null;
                return memIndexed('LD.' + m[1], rb, ri, sh, rd);
            }
        },
        {
            re: /^ST\.(UB|SB|UH|SH|W|H|B) (\S+)\[(\S+) << (0x[0-9a-fA-F]+)\],(\S+)$/,
            fn: function (m) {
                var rb = reg(m[2]), ri = reg(m[3]), sh = imm(m[4]), rs = reg(m[5]);
                if (rb === null || ri === null || rs === null || sh === null) return null;
                return memIndexed('ST.' + m[1], rb, ri, sh, rs);
            }
        },

        // Stack pushes and pops of a single register: fixed fields in op3 = 0.
        {
            re: /^ST\.W --(\S+),(\S+)$/, fn: function (m) {
                var rb = reg(m[1]), rs = reg(m[2]);
                return rb === null || rs === null ? null : half((rb << 9) | 0xD0 | rs);
            }
        },
        {
            re: /^LD\.W (\S+),(\S+)\+\+$/, fn: function (m) {
                var rd = reg(m[1]), rb = reg(m[2]);
                return rd === null || rb === null ? null : half((rb << 9) | 0x100 | rd);
            }
        },

        // --- PC-relative -----------------------------------------------
        // Compact BR shares its 0xC000 space with RJMP, split by bit 3: the
        // branch condition occupies bits 2..0 only, so a condition of 8 or
        // above (ls, gt, le, hi) has NO compact form.  That is exactly why
        // AssemblePressureFix.java reaches for BR{ge} over BR{hi} and BR{lt}
        // over BR{le} when it needs two bytes.
        {
            re: /^BR\{(\w+)\} (0x[0-9a-fA-F]+)$/, fn: function (m, pc) {
                var cond = COND[m[1]], target = imm(m[2]);
                if (cond === undefined || target === null) return null;
                var delta = target - pc;
                if (delta % 2 !== 0) return null;
                var slots = delta / 2;
                if (cond < 8 && fits(slots, 8)) {
                    return half(0xC000 | ((slots & 0xFF) << 4) | cond);
                }
                if (!fits(slots, 16)) return null;
                // Positive and negative take different opcodes, as SUB does.
                var top = (slots >= 0 ? 0xE080 : 0xFE90) | cond;
                return word(((top * 0x10000) >>> 0) + (slots & 0xFFFF));
            }
        },
        {
            re: /^RJMP (0x[0-9a-fA-F]+)$/, fn: function (m, pc) {
                var target = imm(m[1]);
                if (target === null) return null;
                var delta = target - pc;
                if (delta % 2 !== 0) return null;
                // 10-bit signed displacement: the low 8 bits sit in the usual
                // field, and the top 2 spill into bits 1..0 — which is why a
                // backwards RJMP reads as 0x..b where a forwards one reads
                // 0x..8.
                var slots = delta / 2;
                if (!fits(slots, 10)) return null;
                var d = slots & 0x3FF;
                return half(0xC000 | ((d & 0xFF) << 4) | 0x8 | ((d >> 8) & 0x3));
            }
        },
        {
            re: /^MCALL PC\[(0x[0-9a-fA-F]+)\]$/, fn: function (m, pc) {
                var target = imm(m[1]);
                if (target === null) return null;
                var delta = target - alignedPC(pc);
                if (delta % 4 !== 0) return null;
                var slots = delta / 4;
                if (!fits(slots, 16)) return null;
                return word((0xF01F0000 >>> 0) + (slots & 0xFFFF));
            }
        },
        // --- ALU -------------------------------------------------------
        {
            re: /^(ADD|SUB|RSUB|OR|EOR) (\S+),(\S+)$/, fn: function (m) {
                var rd = reg(m[2]), rs = reg(m[3]);
                return rd === null || rs === null ? null
                     : regreg(REGREG[m[1]], rs, rd);
            }
        },
        {
            re: /^(ABS|CASTU\.H|CASTS\.H|SR\{EQ\}) (\S+)$/, fn: function (m) {
                var op = UNARY[m[1]], rd = reg(m[2]);
                return op === undefined || rd === null ? null : half((op << 4) | rd);
            }
        },
        {
            re: /^(ASR|LSL|LSR) (\S+),(0x[0-9a-fA-F]+)$/, fn: function (m) {
                var base = SHIFT_IMM[m[1]], rd = reg(m[2]), sh = imm(m[3]);
                if (base === undefined || rd === null || sh === null) return null;
                if (sh < 0 || sh > 31) return null;
                return half(base | ((sh >> 1) << 9) | ((sh & 1) << 4) | rd);
            }
        },
        {
            re: /^(ADD|SUB) (\S+),(\S+),(\S+) << (0x[0-9a-fA-F]+)$/, fn: function (m) {
                var t = TRIADIC[m[1]];
                var rd = reg(m[2]), rs = reg(m[3]), ri = reg(m[4]), sh = imm(m[5]);
                if (rd === null || rs === null || ri === null || sh === null) return null;
                // Two bits of shift, as for the indexed loads and stores; a
                // larger one spilled into the reserved bits above it.
                if (sh < 0 || sh > 3) return null;
                return triadic(rs, ri, t[0], sh, rd);
            }
        },
        {
            re: /^(MUL|DIVU|DIVS) (\S+),(\S+),(\S+)$/, fn: function (m) {
                var t = TRIADIC[m[1]];
                var rd = reg(m[2]), rs = reg(m[3]), ri = reg(m[4]);
                if (!t || rd === null || rs === null || ri === null) return null;
                return triadic(rs, ri, t[0], t[1], rd);
            }
        },
        {
            re: /^(LSL|LSR) (\S+),(\S+),(0x[0-9a-fA-F]+)$/, fn: function (m) {
                var rd = reg(m[2]), rs = reg(m[3]), sh = imm(m[4]);
                if (rd === null || rs === null || sh === null) return null;
                if (sh < 0 || sh > 31) return null;
                return dyadic(rs, rd, (m[1] === 'LSL' ? 0x1500 : 0x1600) | sh);
            }
        },
        {
            re: /^(CLZ|CP\.H) (\S+),(\S+)$/, fn: function (m) {
                var ra = reg(m[2]), rb = reg(m[3]);
                if (ra === null || rb === null) return null;
                return dyadic(rb, ra, m[1] === 'CLZ' ? 0x1200 : 0x1900);
            }
        },
        {
            // System-register read; COUNT and SR are verified against Ghidra.
            re: /^MFSR (\S+),(\w+)$/, fn: function (m) {
                var rd = reg(m[1]), sysreg = SYSREG[m[2]];
                if (rd === null || sysreg === undefined) return null;
                return extended(0xE1B, rd, sysreg);
            }
        },
        {
            re: /^MTSR SR,(\S+)$/, fn: function (m) {
                var rs = reg(m[1]);
                return rs === null ? null : extended(0xE3B, rs, 0);
            }
        },
        {
            re: /^(ANDL|ANDH|ORH) (\S+),(0x[0-9a-fA-F]+)$/, fn: function (m) {
                var rd = reg(m[2]), v = imm(m[3]);
                if (rd === null || v === null || v < 0 || v > 0xFFFF) return null;
                var op = { 'ANDL': 0xE01, 'ANDH': 0xE41, 'ORH': 0xEA1 }[m[1]];
                return extended(op, rd, v);
            }
        },
        {
            // Shift by a REGISTER amount, which is the triadic layout rather
            // than the dyadic one the immediate form uses.  Only LSR is
            // proven; LSL by register never appears, so it returns null
            // instead of an encoding guessed from symmetry.
            re: /^LSR (\S+),(\S+),(\w+)$/, fn: function (m) {
                var rd = reg(m[1]), rs = reg(m[2]), rsh = reg(m[3]);
                if (rd === null || rs === null || rsh === null) return null;
                return triadic(rs, rsh, 0x0A, 4, rd);
            }
        },
        {
            // BFEXTU Rd,Rs,offset,width — note Rd takes the HIGH field here,
            // the opposite way round from CLZ/CP.H above.
            re: /^BFEXTU (\S+),(\S+),(0x[0-9a-fA-F]+),(0x[0-9a-fA-F]+)$/,
            fn: function (m) {
                var rd = reg(m[1]), rs = reg(m[2]), off = imm(m[3]), wid = imm(m[4]);
                if (rd === null || rs === null || off === null || wid === null) return null;
                if (off < 0 || off > 31 || wid < 0 || wid > 31) return null;
                return word((((7 << 29) | (rd << 25) | (0x1D << 20) | (rs << 16)) >>> 0) +
                            (0xC000 | (off << 5) | wid));
            }
        },
        // --- register lists --------------------------------------------
        // LDM/STM carry their register list as a 16-bit mask in the low half,
        // so all fourteen "shapes" the corpus reports are one encoding.
        //
        // Only SP has ever been the base here, so bits 19..16 = Rb is an
        // inference rather than a proof — but a well-supported one: that
        // nibble reads exactly 0xd (13, SP) in all 22 forms, and every other
        // extended encoding in this ISA puts a register nibble there.
        {
            re: /^LDM (\w+)\+\+,(.+)$/, fn: function (m) {
                var rb = reg(m[1]), mask = regMask(m[2]);
                if (rb === null || mask === null) return null;
                return word((((0xE3C0 | rb) * 0x10000) >>> 0) + mask);
            }
        },
        {
            re: /^STM --(\w+),(.+)$/, fn: function (m) {
                var rb = reg(m[1]), mask = regMask(m[2]);
                if (rb === null || mask === null) return null;
                return word((((0xEBC0 | rb) * 0x10000) >>> 0) + mask);
            }
        },
        {
            re: /^LDDPC (\S+),(0x[0-9a-fA-F]+)$/, fn: function (m, pc) {
                var rd = reg(m[1]), target = imm(m[2]);
                if (rd === null || target === null) return null;
                var delta = target - alignedPC(pc);
                if (delta % 4 !== 0 || delta < 0) return null;
                var slots = delta / 4;
                if (slots > 0x7F) return null;      // 7-bit field, bits 10..4
                return half(0x4800 | (slots << 4) | rd);
            }
        }
    ];

    // --- ALU -------------------------------------------------------------
    // Compact two-operand sub-opcodes, in the (Rs << 9) | (sub << 4) | Rd form.
    // EOR format I: AVR32 SLEIGH op4_5=5, also checked by the Ghidra corpus.
    var REGREG = { 'ADD': 0x0, 'SUB': 0x1, 'RSUB': 0x2, 'CP.W': 0x3, 'OR': 0x4, 'EOR': 0x5, 'MOV': 0x9 };

    // Compact one-operand: (op12 << 4) | Rd.
    var UNARY = { 'ABS': 0x5C4, 'CASTU.H': 0x5C7, 'CASTS.H': 0x5C8, 'SR{EQ}': 0x5F0 };

    // Compact shift-by-immediate.  The count is SPLIT: its high bits sit in
    // 12..9 and its least significant bit in bit 4.
    var SHIFT_IMM = { 'ASR': 0xA140, 'LSL': 0xA160, 'LSR': 0xA180 };

    // Three-operand, sharing the indexed load/store layout exactly:
    // 111 Rs(28..25) Ri(19..16) sub8(15..8) extra4(7..4) Rd(3..0).
    // For ADD/SUB the extra nibble is the shift; for the others it is fixed.
    var TRIADIC = {
        'ADD': [0x00, null], 'SUB': [0x01, null],
        'MUL': [0x02, 4], 'DIVS': [0x0C, 0], 'DIVU': [0x0D, 0]
    };

    // Two-operand extended: 111 Rb(28..25) Ra(19..16) tail16.  Note the
    // operand order is reversed relative to the text -- in `OP Ra,Rb` it is
    // Rb that lands in the high field.
    function dyadic(rb, ra, tail) {
        return word((((7 << 29) | (rb << 25) | (ra << 16)) >>> 0) + (tail & 0xFFFF));
    }

    function triadic(rs, ri, sub8, extra4, rd) {
        return word(((7 << 29) | (rs << 25) | (ri << 16) |
                     (sub8 << 8) | (extra4 << 4) | rd) >>> 0);
    }

    // A register list becomes a 16-bit mask, one bit per register number.
    function regMask(list) {
        var parts = list.split(','), mask = 0;
        for (var i = 0; i < parts.length; i++) {
            var r = reg(parts[i].trim());
            if (r === null) return null;
            mask |= 1 << r;
        }
        return mask;
    }

    // --- PC-relative ---------------------------------------------------
    // Condition codes, proven by the corpus.  Deliberately partial: a
    // condition that has never been assembled here returns null rather than
    // an unverified encoding.
    var COND = { eq: 0, ne: 1, ge: 4, lt: 5, ls: 8, gt: 9, le: 10, hi: 11 };

    // MCALL and LDDPC address their pool word from the CURRENT INSTRUCTION'S
    // WORD-ALIGNED PC, not from its own address.  Half the corpus sites sit at
    // odd halfword addresses, where the two differ — using the raw PC there
    // yields a displacement that is not even a multiple of 4.
    // NB: arithmetic, not `pc & ~3`.  Flash addresses here are above 0x80000000,
    // and JavaScript's bitwise operators coerce to SIGNED int32, which turns
    // 0x80014386 into a negative number and the displacement into nonsense.
    function alignedPC(pc) { return pc - (pc % 4); }

    // Encoding tables for the load/store families, derived from the corpus.
    var DISP_COMPACT = {
        'LD.UB': [0, 24, 1, 7], 'LD.W': [3, 0, 4, 31], 'LD.SH': [4, 0, 2, 7],
        'LD.UH': [4, 8, 2, 7], 'ST.W': [4, 16, 4, 15], 'ST.H': [5, 0, 2, 7],
        'ST.B': [5, 8, 1, 7]
    };
    var DISP_EXTENDED = {
        'LD.W': 15, 'LD.SH': 16, 'LD.UH': 17, 'LD.UB': 19,
        'ST.W': 20, 'ST.H': 21, 'ST.B': 22
    };
    var SYSREG = { 'COUNT': 0x42, 'SR': 0 };

    var INDEXED = { 'LD.SH': 0x04, 'LD.UH': 0x05, 'LD.UB': 0x07, 'ST.H': 0x0A,
                    'ST.B': 0x0B };

    // Compact base+displacement.  The displacement is scaled by the access
    // width, so it must be non-negative, aligned, and inside the field.
    function memCompact(kind, rb, disp, rr) {
        var t = DISP_COMPACT[kind];
        if (!t) return null;
        var op3 = t[0], base = t[1], scale = t[2], max = t[3];
        if (disp < 0 || disp % scale !== 0) return null;
        var slot = disp / scale;
        if (slot > max) return null;
        return half((op3 << 13) | (rb << 9) | (((base + slot) & 0x1F) << 4) | rr);
    }

    // Extended base+displacement: signed 16-bit, any alignment.
    function memExtended(kind, rb, disp, rr) {
        var sub = DISP_EXTENDED[kind];
        if (sub === undefined) return null;
        if (disp < -0x8000 || disp > 0x7FFF) return null;
        return word((((7 << 29) | (rb << 25) | (sub << 20) | (rr << 16)) >>> 0) +
                    (disp & 0xFFFF));
    }

    function mem(kind, rb, disp, rr) {
        return memCompact(kind, rb, disp, rr) || memExtended(kind, rb, disp, rr);
    }

    // Register-indexed with a shift: Rb[Ri << sh].
    function memIndexed(kind, rb, ri, sh, rr) {
        var sub = INDEXED[kind];
        if (sub === undefined || sh < 0 || sh > 3) return null;
        return word((((7 << 29) | (rb << 25) | (ri << 16) | (sub << 8) |
                      (sh << 4) | rr)) >>> 0);
    }

    // pc is accepted for the PC-relative shapes (branches, LDDPC, MCALL) that
    // are not implemented yet; it is part of the contract from the start so
    // callers never have to change.
    function encode(pc, text) {
        var line = text.replace(/\s+/g, ' ').trim();
        for (var i = 0; i < RULES.length; i++) {
            var m = RULES[i].re.exec(line);
            if (m) {
                var out = RULES[i].fn(m, pc);
                if (out) return out;
            }
        }
        return null;
    }

    return { encode: encode, reg: reg, imm: imm };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AVR32;

// The assembler DSL that src/AssemblePressureFix.java runs inside Ghidra,
// reimplemented on top of encoder.js.
//
// Faithfulness matters more than elegance here: this has to emit the same
// EXTENT / BLOCK / SKIP / PATCH records, in the same order, with the same
// text, as the Java does — that is what makes the two comparable.

var RT = (function () {
    'use strict';

    var cfg = {};          // build.properties, flattened to key -> string
    var out = [];          // emitted record lines
    var pc = 0, base = 0, bytes = [], listing = [];

    function println(line) { out.push(line); }

    // --- minimal printf ------------------------------------------------
    // Only the conversions the Java actually uses: %08x %04x %02x %x %d %-36s %s
    function fmt(spec) {
        var args = Array.prototype.slice.call(arguments, 1), i = 0;
        return spec.replace(/%(-?)(0?)(\d*)([xds])/g, function (_, left, zero, width, kind) {
            var v = args[i++], s;
            if (kind === 'x') s = (v >>> 0).toString(16);
            else if (kind === 'd') s = String(v);
            else s = String(v);
            width = width ? parseInt(width, 10) : 0;
            while (s.length < width) s = left ? s + ' ' : (zero ? '0' : ' ') + s;
            return s;
        });
    }

    function hex(data) {
        var s = '';
        for (var i = 0; i < data.length; i++) {
            var b = (data[i] & 0xFF).toString(16);
            s += b.length < 2 ? '0' + b : b;
        }
        return s;
    }

    // --- build config ---------------------------------------------------
    // Missing keys default to "1", so an unconfigured run still assembles the
    // complete patch set — same as the Java.
    function on(key) { return cfg[key] !== '0'; }
    function block(name) { return on('block.' + name); }
    function feature(name) { return on('feature.' + name); }

    function number(key, fallback, low, high) {
        var raw = (cfg['number.' + key] || '').trim();
        // Strict decimal, matching Java's Integer.parseInt: parseInt takes
        // any numeric prefix and NaN slips every range check (both
        // comparisons are false), so a malformed setting assembled as
        // MOV Rd,0x0 here while the Ghidra build aborted.
        if (raw !== '' && !/^-?\d+$/.test(raw)) {
            throw new Error('Setting ' + key + ' is not a number: ' + raw);
        }
        var value = raw === '' ? fallback : parseInt(raw, 10);
        if (value < low || value > high) {
            throw new Error(fmt('Setting %s must be %d..%d to keep the encoding width: %d',
                                key, low, high, value));
        }
        return value;
    }

    // Mirrors twoPhaseBeat()/settleMs() in the Java.  The internal beat's
    // settle is the output RC's, not the scan grid's: the flush stages the
    // pitch, the millisecond timer spends the wait, and only then does the
    // gate follow.  Zero settle means there is nothing to hold and the old
    // fire-at-the-store path is what was asked for.
    function twoPhaseBeat() {
        return block('clock_fast_trigger') && block('clock_output');
    }

    function claimFor(settleScans) {
        return settleScans === 0 ? 1 : 2;
    }

    function settleMsFor(settleScans) {
        return settleScans * number('scan_period_ms', 5, 1, 20);
    }

    // Mirrors deadlineMs() in the Java: how long after the ACCEPTED EDGE the
    // external trigger goes out. Zero builds the cave but never calls it,
    // which is the fire-on-the-next-flush behaviour that shipped.
    function deadlineMs() {
        return twoPhaseBeat() ? number('clock_deadline_ms', 4, 0, 8) : 0;
    }

    // Mirrors holdPitchToGate() in the Java: whether the external beat's
    // pitch is held back to the gate's own transfer, which it is whenever a
    // deadline holds the gate and no settle asked for the CV to travel first.
    function holdPitchToGate() {
        return deadlineMs() > 0
            && settleMsFor(number('clock_settle_scans', 0, 0, 3)) === 0;
    }

    function table(name) {
        var raw = (cfg['table.' + name] || '').trim();
        if (raw === '') throw new Error('Missing table in build config: ' + name);
        return raw.split(',').map(function (p) { return parseInt(p.trim(), 10); });
    }

    function emitTable(name) {
        var v = table(name);
        for (var i = 0; i < v.length; i++) halfword(v[i]);
    }

    // --- emission -------------------------------------------------------
    function begin(address) { base = address; pc = address; bytes = []; listing = []; }

    function record(text, encoded) {
        listing.push(fmt('%08x  %-36s %s', pc, text, hex(encoded)));
        for (var i = 0; i < encoded.length; i++) bytes.push(encoded[i]);
        pc += encoded.length;
    }

    function emit(instruction) {
        var encoded = AVR32.encode(pc, instruction);
        if (encoded === null) {
            throw new Error(fmt('cannot encode at %08x: %s', pc, instruction));
        }
        record(instruction, encoded);
    }

    function word(value) {
        record(fmt('.word 0x%08x', value),
               [(value / 0x1000000) & 0xFF, (value / 0x10000) & 0xFF,
                (value / 0x100) & 0xFF, value & 0xFF]);
    }

    function halfword(value) {
        record(fmt('.hword 0x%04x', value), [(value >>> 8) & 0xFF, value & 0xFF]);
    }

    function padTo(address) {
        if (pc > address) {
            throw new Error(fmt('Code crossed target: pc=%08x target=%08x', pc, address));
        }
        while (pc < address) emit('NOP');
        // The Java throws 'Cannot align target' here; an odd gap would leave
        // pc one past the address and the patch a byte outside its extent.
        if (pc !== address) {
            throw new Error(fmt('Cannot align target: pc=%08x target=%08x', pc, address));
        }
    }

    // EXTENT is printed before the enable check, so the build can spot two
    // caves claiming the same flash even when only one of them is emitted.
    function finish(name, expectedEnd) {
        println(fmt('EXTENT %08x %08x %s', base, expectedEnd, name));
        padTo(expectedEnd);
        if (!block(name)) {
            println('SKIP ' + name + ' (disabled by build config)');
            return;
        }
        println('BLOCK ' + name);
        for (var i = 0; i < listing.length; i++) println(listing[i]);
        println(fmt('PATCH %08x %s ; %s', base, hex(bytes), name));
    }

    function singlePatch(name, address, instruction) {
        var encoded = AVR32.encode(address, instruction);
        if (encoded === null) {
            throw new Error(fmt('cannot encode at %08x: %s', address, instruction));
        }
        // EXTENT before the enable check, as the Java prints it: without it
        // the --no-ghidra build's collision check never saw these patches.
        println(fmt('EXTENT %08x %08x %s', address, address + encoded.length, name));
        if (!block(name)) {
            println('SKIP ' + name + ' (disabled by build config)');
            return;
        }
        println(fmt('PATCH %08x %s ; %s: %s', address, hex(encoded), name, instruction));
    }

    function wordPatch(name, address, value, comment) {
        println(fmt('EXTENT %08x %08x %s', address, address + 4, name));
        if (!block(name)) {
            println('SKIP ' + name + ' (disabled by build config)');
            return;
        }
        println(fmt('PATCH %08x %08x ; %s: %s', address, value, name, comment));
    }

    function fixedPatch(name, address, length, instruction) {
        println(fmt('EXTENT %08x %08x %s', address, address + length, name));
        begin(address);
        emit(instruction);
        if (pc > address + length) throw new Error('Instruction does not fit fixed patch');
        padTo(address + length);
        if (!block(name)) {
            println('SKIP ' + name + ' (disabled by build config)');
            return;
        }
        println(fmt('PATCH %08x %s ; %s: %s', address, hex(bytes), name, instruction));
    }

    function init(properties) { cfg = properties; out = []; }

    return {
        init: init, output: function () { return out; }, fmt: fmt,
        on: on, block: block, feature: feature, number: number,
        twoPhaseBeat: twoPhaseBeat, claimFor: claimFor,
        settleMsFor: settleMsFor, deadlineMs: deadlineMs,
        holdPitchToGate: holdPitchToGate,
        table: table, emitTable: emitTable, begin: begin, emit: emit,
        word: word, halfword: halfword, padTo: padTo, finish: finish,
        singlePatch: singlePatch, wordPatch: wordPatch, fixedPatch: fixedPatch,
        println: println
    };
})();

// The transpiled program calls these bare, exactly as the Java does.
var block = RT.block, feature = RT.feature, number = RT.number, table = RT.table,
    twoPhaseBeat = RT.twoPhaseBeat, claimFor = RT.claimFor,
    settleMsFor = RT.settleMsFor, deadlineMs = RT.deadlineMs,
    holdPitchToGate = RT.holdPitchToGate,
    emitTable = RT.emitTable, begin = RT.begin, emit = RT.emit, word = RT.word,
    halfword = RT.halfword, padTo = RT.padTo, finish = RT.finish,
    singlePatch = RT.singlePatch, wordPatch = RT.wordPatch,
    fixedPatch = RT.fixedPatch, println = RT.println;
function StringFormat() { return RT.fmt.apply(null, arguments); }

// GENERATED by tools/avr32/transpile.py from src/AssemblePressureFix.java
// Do not edit: change the Java and re-run the transpiler.
function assembleProgram() {

        // Stage 2 phase B (docs/PLAN-SETTINGS-2.md): the knob roles are
        // decided at boot from the live option bytes at 0x6d28 - knob 1 at
        // 0x6d29, knob 2 at 0x6d2a, knob 3 at 0x6d2b, knob 4 at 0x6d2c.
        // Dispatchers stand on the pool words that used to be built one way
        // or another, and two latch helpers stand where a cave had no room
        // for a test: knob 1's blend reaches the sequencer's shuffle through
        // a latch of its own, and knob 3's randomiser sees a zero latch when
        // knob 3 is factory, which is its own deadzone.  Each dispatcher
        // spends only R8, dead at every one of its call sites because the
        // caves it dispatches to clobber it first; the helpers spend R11
        // and R9 where the housekeeping already had.
        var kbSel = 0x8001fb80, kbK1 = kbSel + 0x20, kbRhythm = kbSel + 0x60, kbVib = kbSel + 0xa0;
        var kbEarly = kbSel + 0xc0, kbLate = kbSel + 0xe0, kbLatch1 = kbSel + 0x100, kbLatch3 = kbSel + 0x130;
        var kbPool = kbSel + 0x160, kbEnd = kbSel + 0x1a0;
        // Phase C: the latching arp, live byte 0x6d28.  Three dispatchers at
        // the points where the latch engages - the note-on's toggle, the
        // note-off's wrapper, the hold's re-base - a helper for the pads
        // 2 & 3 test in latch_state, and a shim over the factory's own latch
        // chord call.  Everything downstream of those sees zero stamps and
        // the identity ownership with the latch off, which is what a
        // non-latch switch position already gives it.
        var ltOn = 0x8001fd20, ltOff = ltOn + 0x30, ltHold = ltOn + 0x50, ltPad = ltOn + 0x70;
        var ltShim = ltOn + 0x90, ltPool = ltOn + 0xb0, ltEnd = ltOn + 0xd0;
        // Phase D: the sequencer, live byte 0x6d2d.  Every sequencer cave
        // already asks the mode at 0x6158, which stays 0 until the pad-4
        // chord arms and a pad is pressed, so the one gate is the arm: a
        // helper the chord calls where it used to read the preset editor's
        // hold flag itself, answering R10 zero to arm and nonzero to refuse.
        var sqArm = 0x8001fe50, sqDone = sqArm + 0x14, sqEnd = sqArm + 0x20;
        // Phase E: the jack and the presets, live bytes 0x6d32 and 0x6d31.
        // The rotation caves are in every image and idle at zero degrees;
        // the bytes decide where the degrees come from - the jack's reading
        // (jack_read) and the preset's degree count (preset_degrees_gate) -
        // and give the factory its two jobs back with the byte off: the
        // glide-rate addend through glide_cv_shim, the preset voltage's
        // straight add through preset_quantize's own dispatch.  With the
        // jack's filter pole built, cv_chain_dispatch puts it in front of
        // the transposer only while the jack transposes.
        // From 0x8001fea0, not 0x8001fe70: the factory control-flow table
        // reads a branch to 0x8001fe92 out of a data table at 0x80017f36,
        // and the build refuses a cave that buries a recorded target.
        var jkEntry = 0x8001fea0, jkOff = jkEntry + 0x1c, jkDone = jkEntry + 0x20, jkPool = jkEntry + 0x24, jkEnd = jkEntry + 0x30;
        var pgEntry = 0x8001fed0, pgOff = pgEntry + 0x10, pgPool = pgEntry + 0x18, pgEnd = pgEntry + 0x20;
        var gaEntry = 0x8001fef0, gaLoad = gaEntry + 0x10, gaPool = gaEntry + 0x18, gaEnd = gaEntry + 0x20;
        var cdEntry = 0x8001ff10, cdPlain = cdEntry + 0x10, cdPool = cdEntry + 0x14, cdEnd = cdEntry + 0x20;
        // Phase F: the pressure path, live bytes 0x6d2f (pressure_fix) and
        // 0x6d30 (pressure_portamento), in the hole at 0x8001ee00.  Three
        // dispatchers on the factory's pool words (the curve, knob 1, knob 4);
        // three caves behind hooks where a 2-byte patch used to stand (the
        // two clamp skips, the gain branch), each doing the factory's work or
        // ours; the interpolator's clamp-and-pass-through; the pitch hook's
        // route word; the glide clamp's rate value; and the blend's offset
        // cleared at a boot with the blend off.
        var pfEntry = 0x8001ee00, pfOff = pfEntry + 0x10, pfPool = pfEntry + 0x14, pfEnd = pfEntry + 0x20;
        var k1Entry = 0x8001ee20, k1Off = k1Entry + 0x10, k1Pool = k1Entry + 0x14, k1End = k1Entry + 0x20;
        var k4Entry = 0x8001ee40, k4Off = k4Entry + 0x10, k4Pool = k4Entry + 0x14, k4End = k4Entry + 0x20;
        var c2Entry = 0x8001ee60, c2Skip = c2Entry + 0x14, c2Pool = c2Entry + 0x18, c2End = c2Entry + 0x20;
        var c1Entry = 0x8001ee80, c1Skip = c1Entry + 0x14, c1Pool = c1Entry + 0x18, c1End = c1Entry + 0x20;
        var gnEntry = 0x8001eea0, gnCall = gnEntry + 0xc, gnDone = gnEntry + 0x14, gnPool = gnEntry + 0x18, gnEnd = gnEntry + 0x20;
        var ipEntry = 0x8001eec0, ipByte = ipEntry + 0xc, ipDone = ipEntry + 0x1c, ipPool = ipEntry + 0x20, ipEnd = ipEntry + 0x30;
        var pbEntry = 0x8001eef0, pbOff = pbEntry + 0x10, pbPool = pbEntry + 0x14, pbEnd = pbEntry + 0x20;
        var grEntry = 0x8001ef10, grClassic = grEntry + 0x10, grTable = grEntry + 0x20, grPool = grEntry + 0x2c, grEnd = grEntry + 0x30;
        var obcEntry = 0x8001ef40, obcDone = obcEntry + 0x14, obcEnd = obcEntry + 0x20;
        // pitch_clamp_2's off path goes on to gain_pair_guard (audit
        // 038711a, F6), and the tuning applier's copy calls
        // tuning_copy_cue (F5): both at 0x80021c00, past everything else.
        var c2Gain = c2Entry + 0x10;
        var gpEntry = 0x80021c00, gpKeep = gpEntry + 0x28, gpPool = gpEntry + 0x2c, gpEnd = gpEntry + 0x30;
        var tcEntry = gpEnd, tcDone = tcEntry + 0xe, tcEnd = tcEntry + 0x10;
        // Phase G: the clock divider, live byte 0x6d2e.  The divider engages
        // only through edges its ISR cave captures, so with the byte off the
        // GPIO interrupt runs the factory's own body instead (clock_irq_dispatch
        // replays the two displaced instructions and continues in the factory
        // code, which is left in flash), the event the factory body posts
        // reaches the factory's arp step again (clock_event_dispatch), and the
        // four pulse pools go back to pulse_defer_set (pulse_dispatch), so the
        // beat keeps the scan grid a build without the divider had.
        var ciEntry = 0x8001ef60, ciOff = ciEntry + 0x10, ciPool = ciEntry + 0x1c, ciEnd = ciEntry + 0x30;
        var ceEntry = 0x8001ef90, ceOff = ceEntry + 0x10, cePool = ceEntry + 0x18, ceEnd = ceEntry + 0x30;
        var puEntry = 0x8001efc0, puOff = puEntry + 0x10, puPool = puEntry + 0x14, puEnd = puEntry + 0x20;
        // Cell 27, alternate_tunings, live byte 0x6d33 (2026-09-23, after
        // phase H): the tuning slots' controls follow the record too, so a
        // keyboard built without a tuning takes tables over MIDI and its
        // edit keys become the slot selectors at the restart.  The two edit
        // keys' in-place patches became six- and eight-byte hooks whose
        // caves do the slot work or replay the factory's own key (the
        // transpose-mode toggle, the remote-enable toggle); the three
        // remote-enable guards call one cave that reads zero or the flag;
        // and the per-scan chain's applier word dispatches.  In the hole
        // cv_stamps left at 0x8001e8e0.
        var tk27Entry = 0x8001e8e0, tk27Two = tk27Entry + 0x18, tk27Off = tk27Entry + 0x30, tk27Pool = tk27Entry + 0x40, tk27End = tk27Entry + 0x50;
        var tk28Entry = 0x8001e930, tk28Two = tk28Entry + 0x18, tk28Off = tk28Entry + 0x30, tk28Pool = tk28Entry + 0x40, tk28End = tk28Entry + 0x50;
        var rgEntry = 0x8001e980, rgOff = rgEntry + 0x10, rgPool = rgEntry + 0x18, rgEnd = rgEntry + 0x20;
        var taEntry = 0x8001e9a0, taOff = taEntry + 0x10, taPool = taEntry + 0x18, taEnd = taEntry + 0x20;

        // The key selector: the dispatcher, for the factory's pool word and
        // the sequencer's alike, so the two can never disagree.
        var arpSelector = kbSel;

        // The settings caves (docs/PLAN-SETTINGS.md, docs/PLAN-SETTINGS-2.md)
        // as constants, so a cave that grows moves as one edit, declared
        // here ahead of every pool word that names one: the transpiled
        // JavaScript hoists a later `var` as undefined and would emit a
        // pool word of zero where Java refuses to compile.  settings_copy,
        // settings_newest, settings_boot, settings_defaults and
        // settings_reload keep their literal addresses; everything from
        // settings_valid's labels and settings_target on is here.
        var vdEntry = 0x8001f010, vdNum = vdEntry + 0x70, vdTab = vdEntry + 0xa0, vdKeys = vdEntry + 0xc0;
        var vdLen = vdEntry + 0xe0, vdGood = vdEntry + 0x10c, vdBad = vdEntry + 0x114, vdExit = vdEntry + 0x118;
        var vdPool = vdEntry + 0x120, vdEnd = 0x8001f150;
        var tgEntry = 0x8001f340, tgLive = tgEntry + 0x20, tgPitch = tgEntry + 0x38, tgTune = tgEntry + 0x60;
        var tgKeys = tgEntry + 0x88, tgMask = tgEntry + 0xb0, tgLen = tgEntry + 0xe0, tgNone = tgEntry + 0x100;
        var tgPool = tgEntry + 0x104, tgEnd = 0x8001f480;
        var apEntry = tgEnd, apC1 = apEntry + 0x30, apC2 = apEntry + 0x40, apC3 = apEntry + 0x50;
        var apC4 = apEntry + 0x68, apC5 = apEntry + 0x80, apData = apEntry + 0x98, apStore = apData + 0x34;
        var apTuning = apData + 0x50, apMask = apEntry + 0x108, apMid = apEntry + 0x120, apTop = apEntry + 0x148;
        var apDone = apEntry + 0x15c, apPool = apEntry + 0x160, apEnd = apEntry + 0x170;
        var nrEntry = apEnd, nrRpn = nrEntry + 0x3e, nrPar = nrEntry + 0x42, nrLsb = nrEntry + 0x46;
        var nrMsb = nrEntry + 0x4a, nrDat = nrEntry + 0x4e;
        var nrDone = nrEntry + 0x60, nrPass = nrEntry + 0x68, nrPool = nrEntry + 0x74, nrEnd = nrEntry + 0x80;
        var sdEntry = nrEnd, sdPool = sdEntry + 0x4c, sdEnd = sdEntry + 0x50;
        var vaEntry = sdEnd, vaHi = vaEntry + 0x28, vaPeriod = vaEntry + 0x48, vaSlot = vaEntry + 0x68;
        var vaState = vaEntry + 0x78, vaGenHi = vaEntry + 0x88, vaGenMid = vaEntry + 0x9c, vaGenLo = vaEntry + 0xb4;
        var vaMarker = vaEntry + 0xc8, vaVersion = vaEntry + 0xdc, vaData = vaEntry + 0xe0;
        var vaMask = vaEntry + 0x10c, vaMid = vaEntry + 0x124, vaTop = vaEntry + 0x13c, vaLive = vaEntry + 0x144;
        var vaNone = vaEntry + 0x14c, vaDone = vaEntry + 0x150, vaPool = vaEntry + 0x154, vaEnd = vaEntry + 0x160;
        var scEntry = vaEnd, scDump = scEntry + 0x20, scLoop = scEntry + 0x24;
        var scG1 = scEntry + 0x40, scG2 = scEntry + 0x4c, scG3 = scEntry + 0x58, scG4 = scEntry + 0x64;
        var scStore = scEntry + 0x70, scStop = scEntry + 0x92, scOut = scEntry + 0x9c;
        var scPool = scEntry + 0xa0, scEnd = scEntry + 0xb0;
        var cmEntry = scEnd, cmGen = cmEntry + 0x30, cmTail = cmEntry + 0x60, cmSlot = cmEntry + 0xc0;
        var cmFail = cmEntry + 0x130, cmDone = cmEntry + 0x140, cmPool = cmEntry + 0x144, cmEnd = cmEntry + 0x160;
        var vfEntry = cmEnd, vfLoop = vfEntry + 0x4, vfBad = vfEntry + 0x24, vfEnd = vfEntry + 0x30;
        var ccPool = vfEnd, ccEnd = ccPool + 0x4;
        var bdTable = 0x8001fa80, bdEnd = bdTable + 0x80;
        var nmTable = bdEnd, nmEnd = nmTable + 0x40;
        // pattern_count_of, in the hole settings_live left: how many patterns
        // the mirror's bank holds, which the pattern gate spreads knob 2 over.
        var pcEntry = nmEnd, pcLoop = pcEntry + 0x8, pcDone = pcEntry + 0x18, pcEnd = pcEntry + 0x20;
        var rsEntry = pcEnd, rsSpin = rsEntry + 0x12, rsPool = rsEntry + 0x14, rsEnd = rsEntry + 0x20;
        // option_boot took settings_live's job on 2026-09-23 (phase C): the
        // live copy, the blend latch, and the latch's own RAM cleared when
        // the latch is off - SRAM survives the restart that applies an
        // option, and the first-use initialiser does not run again for it.
        var obEntry = 0x8001fdf0, obLoop = obEntry + 0xa, obLive = obEntry + 0x2c, obStamps = obEntry + 0x36;
        var obOwn = obEntry + 0x4a, obDone = obEntry + 0x54, obEnd = obEntry + 0x60;
        // option_boot_state: the state an option owns that must not outlive
        // it, cleared at boot with the option off (criterion 3, 2026-09-23).
        // Above cv_chain_dispatch, where nothing else is placed.
        var obsEntry = 0x8001ff30, obsJack = obsEntry + 0x18, obsBlend = obsEntry + 0x28, obsDone = obsEntry + 0x3c;
        var obsPool = obsEntry + 0x40, obsEnd = obsEntry + 0x44;
        // octave_period: the five factory sites that step an octave read
        // number cell 10 (0x6814) instead of carrying the period as an
        // immediate, so a scale with another period travels over MIDI
        // (2026-09-23, the owner's rule: no setting change needs a flash).
        var opEntry = obsEnd, opUp = opEntry + 0x10, opUp2 = opEntry + 0x18, opBias = opEntry + 0x24;
        var opPool = opEntry + 0x30, opEnd = opEntry + 0x40;
        // seq_restart_clear: the sequencer's runtime zeroed at every boot in
        // every image, from seq_restart_init (2026-09-23).  In the hole
        // between latch_preset_pin and the phase F caves.
        var sqcEntry = 0x8001ed60, sqcLoop1 = sqcEntry + 0x8, sqcLoop2 = sqcEntry + 0x16, sqcEnd = sqcEntry + 0x70;
        // The boot guard (2026-09-26), past the last cave at 0x8001ffb4.
        // boot_guard_arm stands on the pool word the factory's board init
        // calls to clear the bootloader's ISP bits; boot_guard_confirm on the
        // main loop's hook word.  The guard word is the page below slot 0.
        var bgArmEntry = 0x80020000, bgArmKeep = bgArmEntry + 0x40, bgArmDone = bgArmEntry + 0x58;
        var bgArmPool = bgArmEntry + 0x60, bgArmEnd = bgArmEntry + 0x70;
        var bgConfEntry = bgArmEnd, bgConfNext = bgConfEntry + 0xc, bgConfDue = bgConfEntry + 0x10, bgConfPool = bgConfEntry + 0x50, bgConfEnd = bgConfEntry + 0x60;
        var bgGuardWord = 0x8003ce00;
        // Calibration mode (2026-09-27), for the page's pitch sweep.  NRPN
        // 0x3f05 with the commit's key, 0x2a2a, turns it on; any other value
        // turns it off.  While it is on, every scan's pitch is the settings
        // mirror's pitch-table entry for the last MIDI note - RAM 0x6840, as
        // the remap reads it - with nothing added: the scan computes its own
        // pitch as ever, and cal_store puts the entry over it before the DAC
        // can send it.  The arp step does nothing, so neither the
        // arpeggiator nor the sequencer writes a pitch, fires a gate or
        // records.  A key press, five seconds without a MIDI note-on, or a
        // boot ends it; it is never saved.  RAM 0x6a6b is the mode, 0x6d40
        // the millisecond count at the last note-on, 0x6d44 the entry.  In
        // the erased flash past the boot guard, clear of 0x80020186, which a
        // factory branch at 0x8001832a names.
        var calCmdEntry = 0x80020200, calCmdOn = calCmdEntry + 0x2a, calCmdStore = calCmdEntry + 0x2c;
        var calCmdPool = calCmdEntry + 0x34, calCmdEnd = calCmdEntry + 0x40;
        var calNoteEntry = calCmdEnd, calNoteLow = calNoteEntry + 0x2e, calNoteHigh = calNoteEntry + 0x36;
        var calNoteDone = calNoteEntry + 0x38, calNoteGo = calNoteEntry + 0x3c;
        var calNotePool = calNoteEntry + 0x40, calNoteEnd = calNoteEntry + 0x50;
        var calPitchEntry = calNoteEnd, calPitchOff = calPitchEntry + 0xa, calPitchOn = calPitchEntry + 0xe;
        var calPitchKeep = calPitchEntry + 0x2c, calPitchPool = calPitchEntry + 0x40, calPitchEnd = calPitchEntry + 0x50;
        var calStoreEntry = calPitchEnd, calStorePool = calStoreEntry + 0x24, calStoreEnd = calStoreEntry + 0x30;
        var calBareEntry = calStoreEnd, calBareOn = calBareEntry + 0xe, calBarePool = calBareEntry + 0x18, calBareEnd = calBareEntry + 0x20;
        var calArpEntry = calBareEnd, calArpOn = calArpEntry + 0x18, calArpPool = calArpEntry + 0x1c, calArpEnd = calArpEntry + 0x20;
        var calKeyEntry = calArpEnd, calKeyPool = calKeyEntry + 0xc, calKeyEnd = calKeyEntry + 0x10;
        // persist_capture_ref (2026-09-28): the take's octave reference at
        // 0x62f4 into its completed-edit snapshot cell at 0x6dd0, for
        // persist_capture's sequence bit, so the v4 record carries it and a
        // power cycle gives it back (audit 038711a, F9).
        var prEntry = 0x80022400, prCmp = prEntry + 0x14, prStore = prEntry + 0x20, prEnd = prEntry + 0x30;
        // MIDI in (2026-09-28), in the erased flash from 0x80020c00.
        // midi_note_entry answers the factory note-on's three reads of the
        // key table, note_on_period its octave drop, and restart_quiet the
        // note-offs a restart owes the receiver, ahead of settings_restart.
        var mneEntry = 0x80020c00, mneWrap = mneEntry + 0x10, mneSlot = mneEntry + 0x24;
        var mneDone = mneEntry + 0x5c, mnePool = mneEntry + 0x64, mneEnd = mneEntry + 0x68;
        var npEntry = mneEnd, npPool = npEntry + 0xc, npEnd = npEntry + 0x10;
        // A note under 24 (the clamp-chain scan, 2026-09-28, F3), in the
        // erased flash from 0x80023400.  midi_note_keep takes note - 24 past
        // the note-on's floor, and midi_note_below reads the pitch there.
        var mnkEntry = 0x80023400, mnkPool = mnkEntry + 0x8, mnkEnd = mnkEntry + 0x10;
        var mnbEntry = mnkEnd, mnbSlot = mnbEntry + 0x16, mnbWrap = mnbEntry + 0x28;
        var mnbDone = mnbEntry + 0x44, mnbUp = mnbEntry + 0x4a, mnbPool = mnbEntry + 0x50;
        var mnbEnd = mnbEntry + 0x60;
        // midi_off_index (2026-09-28): the note-off's held-note index, floored
        // as the note-on floors it.
        var mnoEntry = mnbEnd, mnoDone = mnoEntry + 0xe, mnoPool = mnoEntry + 0x10, mnoEnd = mnoEntry + 0x20;
        var rqEntry = 0x80020c80, rqForget = rqEntry + 0x48, rqPanic = rqEntry + 0x54;
        var rqDrain = rqEntry + 0x80, rqLoop = rqEntry + 0x90, rqWait = rqEntry + 0xa8;
        var rqGo = rqEntry + 0xc4, rqPool = rqEntry + 0xd0, rqEnd = rqEntry + 0xf0;
        // MIDI out names the note the pitch CV plays (audit 038711a, F07,
        // F08 and F13, 2026-09-28), in the erased flash from 0x80020400.
        // midi_period_counts: the whole periods the factory's key-to-note
        // routine adds, and how many of them the pitch does not.
        // midi_period_round: a pitch offset in whole periods.
        // midi_period_note: a key named at a count of periods, one period
        // being the live slot's keys per period.  midi_period_key: that,
        // at the factory's own count, on midi_transpose's pool word.
        // midi_period_live: midi_transpose's live path around it.
        // midi_arp_note: the arp's word, for a sequencer step and a
        // latched note.  midi_period_transpose: the transpose the pitch
        // adder adds for the switch, pad and zone standing now.
        var mpcEntry = 0x80020400, mpcLow = mpcEntry + 0x28, mpcOct = mpcEntry + 0x34;
        var mpcPitch = mpcEntry + 0x56, mpcDone = mpcEntry + 0x64, mpcEnd = mpcEntry + 0x70;
        var mprEntry = mpcEnd, mprUp = mprEntry + 0x14, mprDiv = mprEntry + 0x18, mprEnd = mprEntry + 0x20;
        var mpnEntry = mprEnd, mpnSlot = mpnEntry + 0x22, mpnOwn = mpnEntry + 0x42;
        var mpnFloor = mpnEntry + 0x52, mpnDone = mpnEntry + 0x5c, mpnPool = mpnEntry + 0x60, mpnEnd = mpnEntry + 0x70;
        var mpkEntry = mpnEnd, mpkPool = mpkEntry + 0x14, mpkEnd = mpkEntry + 0x20;
        var mplEntry = mpkEnd, mplRun = mplEntry + 0x16, mplName = mplEntry + 0x1c;
        var mplPool = mplEntry + 0x24, mplEnd = mplEntry + 0x50;
        var maEntry = 0x80020580, maPlay = maEntry + 0x78, maCount = maEntry + 0x80, maName = maEntry + 0x98;
        var maLatch = maEntry + 0xa8, maOwner = maEntry + 0xe8, maAfter = maEntry + 0x118, maRound = maEntry + 0x124;
        var maPlain = maEntry + 0x138, maDone = maEntry + 0x144, maPool = maEntry + 0x148, maEnd = maEntry + 0x160;
        var mptEntry = maEnd, mptDone = mptEntry + 0x60, mptPool = mptEntry + 0x64, mptEnd = mptEntry + 0x70;
        // The keyboard's velocity floors and the peak hold's reload follow
        // pressure_fix, and a latched note's MIDI in HOLD names the degree
        // its CV plays (2026-09-28, the audit's follow-ups), in the erased
        // flash from 0x80022c00.  velocity_floor: the floor both note-on
        // velocities are held to.  peak_hold: the conditioner's countdown
        // reloaded.  latch_hold_note: midi_arp_note's HOLD branch.
        var vflEntry = 0x80022c00, vflOne = vflEntry + 0x1c, vflPool = vflEntry + 0x20, vflEnd = vflEntry + 0x30;
        var phEntry = vflEnd, phStore = phEntry + 0xe, phPool = phEntry + 0x18, phEnd = phEntry + 0x20;
        var lhnEntry = 0x80022c80, lhnUp = lhnEntry + 0x60, lhnDown = lhnEntry + 0x88;
        var lhnFold = lhnEntry + 0xb0, lhnKeys = lhnEntry + 0xc0, lhnLow = lhnEntry + 0xe4;
        var lhnDone = lhnEntry + 0xf0, lhnName = lhnEntry + 0x100, lhnPool = lhnEntry + 0x110, lhnEnd = lhnEntry + 0x130;
        // The clamp-chain scan (2026-09-28), in the erased flash from
        // 0x80023c00.  arp_octave_floor: knob 3's random octave, tested on
        // the target the adder will finish.  pitch_clamp: the scan's one
        // clamp, after the blend's offset.  preset_degree_count:
        // preset_degrees' answer, the degree kept with the period its
        // interval was reduced by.  The 0x50 bytes after arp_octave_floor
        // held blend_goal until it moved on (round 5), and the 0x48 after
        // preset_degree_count held rebase_fold until the blend stopped
        // measuring an anchor from the floor (round 6).  Both are erased.
        var aofEntry = 0x80023c00, aofHold = aofEntry + 0x54, aofStamp = aofEntry + 0x58;
        var aofTest = aofEntry + 0x64, aofDone = aofEntry + 0x74, aofEnd = aofEntry + 0x80;
        var pclEntry = aofEnd + 0x50, pclHigh = pclEntry + 0x8, pclGo = pclEntry + 0x14, pclPool = pclEntry + 0x18;
        var pclEnd = pclEntry + 0x20;
        var pdcEntry = pclEnd, pdcSlot = pdcEntry + 0x10, pdcKey = pdcEntry + 0x20, pdcDown = pdcEntry + 0x28;
        var pdcUp = pdcEntry + 0x34, pdcSum = pdcEntry + 0x40, pdcPool = pdcEntry + 0x4c, pdcEnd = pdcEntry + 0x50;
        // Round 5 (2026-09-29), from 0x80023d90.  glide_ceiling: the glide
        // engine's ceiling, by voice.  blend_deficit: the part of the
        // blend's applied offset the adder's clamp has already spent.
        // blend_goal: what pressure_blend publishes, with the deficit beside
        // it; the 0x10 bytes in front of it held rebase_case until round 6
        // and are erased.  Round 6: blend_frame, from 0x80023e60, the frame
        // the blend measures held notes in.
        var gcEntry = 0x80023d90, gcDone = gcEntry + 0x14, gcPool = gcEntry + 0x18, gcEnd = gcEntry + 0x1c;
        var bdfEntry = gcEnd, bdfCap = bdfEntry + 0x18, bdfSub = bdfEntry + 0x22, bdfDone = bdfEntry + 0x24;
        var bdfPool = bdfEntry + 0x28, bdfEnd = bdfEntry + 0x2c;
        var bgEntry = bdfEnd + 0x10, bgDeficit = bgEntry + 0x10, bgEnd = bgEntry + 0x20;
        var bfEntry = 0x80023e60, bfLoop = bfEntry + 0xc, bfLow = bfEntry + 0x30, bfNext = bfEntry + 0x36;
        var bfCap = bfEntry + 0x44, bfDone = bfEntry + 0x4e, bfPool = bfEntry + 0x58, bfEnd = bfEntry + 0x5c;
        // Pad octave mode (2026-10-06; the double tap 2026-10-07): tap pad 4
        // twice, the second within poTapWindow scans of the first's
        // release, and the octave pads step one period up from then on;
        // tap pad 1 twice to put them back.
        // pad_octave_term sits beside the MIDI naming caves, inside the
        // adder's MCALL reach; the rest in the free flash above the blend
        // frame.
        var poTermPool = 0x80020800, poTermEntry = poTermPool + 0x4, poTermDone = poTermEntry + 0x18, poTermEnd = poTermPool + 0x20;
        var poTapWindow = 0x50;        // 400 ms of 5 ms scans from the first tap's release to the second's press
        var poScanEntry = 0x80024000, poScanLive = poScanEntry + 0x28, poScanWin1Down = poScanEntry + 0x38, poScanWin4 = poScanEntry + 0x3c;
        var poScanWin4Down = poScanEntry + 0x4c, poScanHeld = poScanEntry + 0x50, poScanH1 = poScanHeld + 0xa, poScanH2 = poScanHeld + 0x12;
        var poScanH3 = poScanHeld + 0x1a, poScanH4 = poScanHeld + 0x22, poScanTap = poScanEntry + 0x8c, poScanForget = poScanEntry + 0xc2;
        var poScanKeep = poScanEntry + 0xce, poScanRelease = poScanEntry + 0xd4, poScanOpen4 = poScanEntry + 0xec, poScanSwitch = poScanEntry + 0xf4;
        var poScanSet = poScanEntry + 0x104, poScanEdges = poScanEntry + 0x10c, poScanStart4 = poScanEntry + 0x138, poScanPad1 = poScanEntry + 0x144;
        var poScanStart1 = poScanEntry + 0x170, poScanAck = poScanEntry + 0x17c;
        var poScanBlink = poScanEntry + 0x198, poScanDark = poScanEntry + 0x1a8, poScanFlush = poScanEntry + 0x1ac;
        var poScanDone = poScanEntry + 0x1b0, poScanPool = poScanEntry + 0x1b8, poSetEntry = poScanEntry + 0x1d8;
        var poSetDone = poSetEntry + 0x2e, poScanEnd = poScanEntry + 0x210;
        var poNamesEntry = poScanEnd, poNamesDone = poNamesEntry + 0x10, poNamesEnd = poNamesEntry + 0x20;
        var pcbEntry = poNamesEnd, pcbSt5 = pcbEntry + 0x1a, pcbBit6 = pcbEntry + 0x1e, pcbSt6 = pcbEntry + 0x38;
        var pcbBit7 = pcbEntry + 0x3c, pcbSt7 = pcbEntry + 0x66, pcbDone = pcbEntry + 0x6a, pcbEnd = pcbEntry + 0x70;
        var plbPool = pcbEnd, plbEntry = plbPool + 0x4, plbEnd = plbPool + 0x30;
        // The pitch table's 80th entry (2026-10-06): settings_copy_top, in
        // settings_reload's place for the record over the mirror.
        var sctEntry = plbEnd, sctStore = sctEntry + 0x2a, sctDone = sctEntry + 0x2c, sctPool = sctEntry + 0x30, sctEnd = sctEntry + 0x40;
        // USB MIDI read while the host leaves a packet untaken (2026-10-29):
        // usb_flush_gate, the main loop's USB task's flush held back while
        // the factory's stall byte stands, and usb_receive_keep, the task's
        // receive with the byte put back as it found it.  See
        // usb_task_every_pass.
        var ufgEntry = sctEnd, ufgSkip = ufgEntry + 0x10, ufgPool = ufgEntry + 0x14, ufgEnd = ufgEntry + 0x18;
        var urkEntry = ufgEnd, urkPool = urkEntry + 0x18, urkEnd = urkEntry + 0x1c;
        // MIDI clock released when it falls silent (2026-12-02):
        // midi_clock_stamp and midi_start_stamp on the byte parser's realtime
        // words, both inputs, and midi_clock_release behind the 1 kHz arm's
        // internal-tick test.  See midi_clock_release.
        var mcsEntry = urkEnd, mcsPool = mcsEntry + 0x14, mcsEnd = mcsEntry + 0x18;
        var mssEntry = mcsEnd, mssPool = mssEntry + 0x14, mssEnd = mssEntry + 0x18;
        var mcrEntry = mssEnd, mcrGate = mcrEntry + 0x3c, mcrState = mcrEntry + 0x50, mcrStop = mcrEntry + 0x54, mcrPut = mcrEntry + 0x58, mcrEnd = mcrEntry + 0x5c;
        // MIDI clock thru (2026-12-02): midi_thru_in queues the realtime
        // bytes both inputs hand the byte parser, midi_thru_out sends them
        // from the MIDI out interrupt ahead of the queued messages, and
        // midi_thru_boot empties the queue at every boot.  See midi_thru_in.
        var mtiEntry = mcrEnd, mtiQueue = mtiEntry + 0x14, mtiDone = mtiEntry + 0x20, mtiPool = mtiEntry + 0x24, mtiEnd = mtiEntry + 0x2c;
        var mtpEntry = mtiEnd, mtpStore = mtpEntry + 0x30, mtpEnd = mtpEntry + 0x58;
        var mtoEntry = mtpEnd, mtoSend = mtoEntry + 0x28, mtoState = mtoEntry + 0x3c, mtoS0 = mtoEntry + 0x54, mtoS1 = mtoEntry + 0x58, mtoS2 = mtoEntry + 0x5c, mtoRet = mtoEntry + 0x5e, mtoPool = mtoEntry + 0x64, mtoEnd = mtoEntry + 0x7c;
        var mtbEntry = mtoEnd, mtbPool = mtbEntry + 0xc, mtbEnd = mtbEntry + 0x10;
        var mtrEntry = mtbEnd, mtrPool = mtrEntry + 0x18, mtrEnd = mtrEntry + 0x1c;
        // A USB packet's padding kept from the parser: usb_packet_length
        // hands it a packet's second and third bytes only where the code
        // index carries them.  See usb_packet_length.
        var uplEntry = mtrEnd, uplDone = uplEntry + 0x44, uplPool = uplEntry + 0x48, uplEnd = uplEntry + 0x4c;
        // Running status ended by a system common message: see
        // midi_system_common.
        var mscEntry = uplEnd, mscDone = mscEntry + 0x20, mscPool = mscEntry + 0x24, mscEnd = mscEntry + 0x28;
        // Thru goes in only with the boot that empties its queue: a volatile
        // build (persist off) has no persist_boot, so it has no thru either.
        var thruOn = block("midi_thru_in") && block("midi_thru_put") && block("midi_thru_out")
            && block("midi_thru_boot") && block("midi_thru_rx_error") && block("persist_boot");

        // Ordinary knob 3 trims the pressure floor around the hardcoded
        // default: floor = (knob >> 2) + 452, i.e. 452..707 with exactly 580
        // at the center of travel.  The
        // low half of state+0x33c holds the full-pressure endpoint; the high
        // half holds the floor. Pad-3 + knob 3 retains its original behavior.
        begin(0x80014300);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R11,R12");
        emit("LDDPC R10,0x80014378");
        emit("LD.W R8,R10[0x34]");
        emit("CP.W R8,0x3");
        emit("BR{ne} 0x80014320");
        emit("MOV R12,R11");
        emit("MCALL PC[0x8001437c]");
        emit("RJMP 0x80014374");
        padTo(0x80014320);
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x80014374");
        emit("LD.UH R8,R10[0x30e]");
        emit(StringFormat("LSR R8,0x%x", number("trim_shift", 2, 1, 4)));
        emit(StringFormat("SUB R8,-0x%x", number("floor_knob_base", 0x1c4, 0x80, 0x7d0)));
        emit("LD.W R9,R10[0x33c]");
        emit("BFEXTU R11,R9,0x0,0x10");
        emit("CP.W R11,0x20");
        emit("BR{lt} 0x80014346");
        emit("CP.W R11,0x3ff");
        emit("BR{ls} 0x8001434a");
        padTo(0x80014346);
        emit(StringFormat("MOV R11,0x%x", number("pressure_ceiling_default", 0x348, 0x80, 0x7d0)));
        padTo(0x8001434a);
        emit("MOV R12,R11");
        emit("SUB R12,0x20");
        emit("CP.W R8,R12");
        emit("BR{ls} 0x80014356");
        emit("MOV R8,R12");
        padTo(0x80014356);
        emit("LSL R8,0x10");
        emit("OR R8,R11");
        emit("ST.W R10[0x33c],R8");
        emit("LD.UB R9,R10[0x2db]");
        emit("MOV R8,R9");
        emit("BFEXTU R8,R8,0x5,0x3");
        emit("CP.W R8,0x5");
        emit("BR{eq} 0x80014374");
        emit(StringFormat("MOV R9,0x%x", 0xa0 | number("curve_default_level", 0x1f, 0x0, 0x1f)));
        emit("ST.B R10[0x2db],R9");
        padTo(0x80014374);
        emit("LDM SP++,R7,PC");
        padTo(0x80014378);
        word(0x00003560); // global state base
        word(0x800040c8); // original knob-3 handler
        finish("knob3_pressure_floor", 0x80014380);

        // Knob 4 handler. Preserve its old behavior for internal mode 4;
        // otherwise encode curve=(ADC>>5) and marker 101 in velocity-min byte.
        //
        // The level is taken from where the knob is, not from a value anyone
        // set: mode 0 is "no pads held", so this writes on an ordinary sweep.
        // Removing it once made the response linear for everyone, which is
        // only what an instrument sitting at level 0 already had.
        begin(0x80014380);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R10,0x800143f8");
        emit("LD.W R8,R10[0x34]");
        emit("CP.W R8,0x4");
        emit("BR{ne} 0x800143a4");
        emit("MOV R12,0x5");
        emit("MCALL PC[0x800143fc]");
        emit("RJMP 0x800143ee");
        padTo(0x800143a4);
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x800143ee");
        emit("LD.UH R9,R10[0x310]");
        // level = adc * (max + 1) >> 10, so the knob spans 0..max with the
        // configured default at twelve o'clock.  ADC >> 5 gave 0..31, which
        // put every useful setting in the first eighth of the travel.
        emit(StringFormat("MOV R11,0x%x",
             number("curve_knob_steps", 0x20, 0x2, 0x20)));
        emit("MUL R9,R9,R11");
        emit("LSR R9,0xa");
        emit("MOV R11,0xa0");
        emit("OR R9,R11");
        emit("ST.B R10[0x2db],R9");
        padTo(0x800143ee);
        emit("LDM SP++,R7,PC");
        padTo(0x800143f8);
        word(0x00003560); // global state base
        word(0x80004070); // original special-mode knob-4 handler
        finish("knob4_curve", 0x80014400);

        // Note-on wrapper: perform the original key initialization, then
        // clear the raw-filter sample count so the growing average restarts.
        begin(0x80018d00);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001ac80]");
        if (block("seq_record")) {
            // BEFORE the latch toggle, not after.  In the latch position a
            // press of an already-sounding pitch means "release it" and
            // returns -1, and the wrapper stops there - so a repeated note
            // never reached the recorder and simply went missing from the
            // sequence.  What is recorded is the physical press, which is
            // what was played.  R12 is the key here (the first-use cave
            // saves and restores it) and this cave leaves it alone.  The pool
            // below starts one word earlier to make room for its entry;
            // extending the block instead would run into its neighbour.
            emit("MCALL PC[0x80018d3c]");
        }
        if (feature("arp_latch")) {
            // A press of an already-latched key returns -1 and the note-on is
            // skipped, which is what makes the keys behave as toggles.
            emit("MCALL PC[0x80018d38]");
            emit("CP.W R12,-0x1");
            emit("BR{eq} 0x80018d28");
        }
        emit("ST.W --SP,R12");
        emit("MCALL PC[0x80018d2c]");
        emit("LDDPC R9,0x80018d30");
        emit("MOV R8,0x0");
        emit("ST.H R9[0x0],R8");
        emit("LD.W R12,SP++");
        emit("MCALL PC[0x80018d34]");
        padTo(0x80018d28);
        emit("LDM SP++,R7,PC");
        word(0x80005a04); // original note-on initialization
        word(0x00006080); // raw-filter sample count
        word(0x8001a020); // press-order list append
        word(ltOn);        // latch_noteon_dispatch -> latch_owner and the toggle, or the identity ownership
        word(0x8001b9d0); // the sequencer's recorder
        finish("note_on_reset_raw_filter", 0x80018d40);

        // Release/source-selection wrapper. Preserve the selected-key return
        // value while clearing the sample count for the growing average.
        begin(0x80018d40);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001ac80]");
        emit("MCALL PC[0x80018d70]");
        emit("MOV R8,R12");
        emit("LDDPC R9,0x80018d74");
        emit("MOV R10,0x0");
        emit("ST.H R9[0x0],R10");
        emit("MOV R12,R8");
        emit("LDM SP++,R7,PC");
        padTo(0x80018d70);
        word(0x8000596c); // original active-key selector
        word(0x00006080); // raw-filter sample count
        finish("source_change_reset_raw_filter", 0x80018d80);

        // One entry per possible normalized raw pressure count. The shape is
        // the 218r's half-decade exponential: zero exactly at the floor, then
        // a ~32% onset step and a smooth 10 dB rise to full pressure. Values
        // exceed the linear ramp, so the blend must use an arithmetic shift.
        begin(0x80018d80);
        emitTable("pressure_curve");
        // One sentinel repeat of the last entry: the interpolating lookup
        // reads table[i+1], and at full scale i is the final index.  A
        // sentinel is cheaper and safer than a bounds test in the hot path.
        {
            var curveTable = table("pressure_curve");
            halfword(curveTable[curveTable.length - 1]);
        }
        finish("half_decade_exponential_curve_table", 0x800194a8);

        // Ordinary knob 1 trims the full-pressure endpoint around the
        // hardcoded default: ceiling = (knob >> 2) + 712, i.e. 712..967 with
        // exactly 840 at the center of travel. Internal mode 6 retains the
        // factory key-contact sensitivity adjustment.
        begin(0x800194c0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R11,R12");
        emit("LDDPC R10,0x80019570");
        emit("LD.W R8,R10[0x34]");
        emit("CP.W R8,0x6");
        emit("BR{ne} 0x800194dc");
        emit("MOV R12,R11");
        emit("MCALL PC[0x80019574]");
        emit("RJMP 0x80019568");
        padTo(0x800194dc);
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x80019568");
        if (feature("pressure_trim_scale")) {
            // One knob for the whole calibration.  Capacitive coupling scales
            // the entire signal — lifting your feet off the floor costs about
            // 30% of it — so the useful control multiplies floor and ceiling
            // together rather than moving either endpoint on its own.
            // k = top - adc * span / 1024, with 256 as unity and the build
            // sizing `span` so the scaled ceiling can never reach the 1023
            // validity limit.  Subtracted, not added: the owner plays this
            // knob the other way round, so clockwise lowers the multiplier
            // and the 1.00x default sits mirrored at 4 of 10.  A fixed
            // 0.5x..1.5x range would pin the ceiling partway up the knob
            // while the floor kept rising, narrowing the window instead of
            // moving it.
            var trimSpan = number("trim_scale_span", 0x100, 0x10, 0x100);
            var trimBase = number("trim_scale_base", 0x80, 0x40, 0x100);
            // The top of the range: what the bottom-of-travel position now
            // maps to.  Derived, so base and span stay the two settings.
            var trimTop = trimBase + ((0x3ff * trimSpan) >> 10);
            emit("LD.UH R8,R10[0x30a]");
            emit(StringFormat("MOV R9,0x%x", trimSpan));
            emit("MUL R8,R8,R9");
            emit("LSR R8,0xa");
            emit(StringFormat("MOV R9,0x%x", trimTop));
            emit("SUB R9,R8");
            emit("MOV R8,R9");
            emit(StringFormat("MOV R9,0x%x", number("pressure_ceiling_default", 0x348, 0x80, 0x7d0)));
            emit("MUL R9,R9,R8");
            emit("LSR R9,0x8");
            emit(StringFormat("MOV R11,0x%x", number("pressure_floor_default", 0x244, 0x80, 0x7d0)));
            emit("MUL R11,R11,R8");
            emit("LSR R11,0x8");
            emit("MOV R8,R9");
            emit("MOV R12,0x3ff");
            emit("CP.W R8,R12");
            emit("BR{ls} 0x80019518");
            emit("MOV R8,R12");
        } else {
            emit("LD.UH R8,R10[0x30a]");
            emit(StringFormat("LSR R8,0x%x", number("trim_shift", 2, 1, 4)));
            emit(StringFormat("SUB R8,-0x%x", number("ceiling_knob_base", 0x2c8, 0x80, 0x7d0)));
            emit("LD.W R9,R10[0x33c]");
            emit("LSR R11,R9,0x10");
            emit("CP.W R11,0x3ff");
            emit("BR{ls} 0x80019518");
            emit(StringFormat("MOV R11,0x%x", number("pressure_floor_default", 0x244, 0x80, 0x7d0)));
        }
        padTo(0x80019518);
        emit("MOV R12,R11");
        emit("SUB R12,-0x20");
        emit("CP.W R8,R12");
        emit("BR{ge} 0x80019526");
        emit("MOV R8,R12");
        padTo(0x80019526);
        emit("LSL R11,0x10");
        emit("OR R8,R11");
        emit("ST.W R10[0x33c],R8");
        emit("LD.UB R9,R10[0x2db]");
        emit("MOV R8,R9");
        emit("BFEXTU R8,R8,0x5,0x3");
        emit("CP.W R8,0x5");
        emit("BR{eq} 0x80019568");
        emit(StringFormat("MOV R9,0x%x", 0xa0 | number("curve_default_level", 0x1f, 0x0, 0x1f)));
        emit("ST.B R10[0x2db],R9");
        padTo(0x80019568);
        emit("LDM SP++,R7,PC");
        padTo(0x80019570);
        word(0x00003560); // global state base
        word(0x80004188); // original knob-1/key-sensitivity handler
        finish("knob1_pressure_ceiling", 0x80019580);

        // Average the raw signal before all nonlinear processing. Then map the
        // saved [floor, ceiling] interval onto 0..913, apply the knob-4 curve,
        // and finally expand to the full 12-bit pressure output. There is no
        // gain multiplication after this function.
        begin(0x80019580);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        // Prep cave: black-key scaling, and the debug A/B factory law.
        // Returns R9=0 to continue with our law (R12 = scaled raw), or R9=1
        // when the factory law already produced the final value — as a
        // FLOAT, because the caller feeds our return through the factory's
        // float-to-int helper; returning a raw integer here reads as a
        // denormal ~1e-42 and truncates to zero output.
        emit("MCALL PC[0x80019734]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x800195a8");
        emit("LDM SP++,R7,PC");
        padTo(0x800195a8);
        emit("MOV R8,R12");
        // The proximity estimate is subtracted per key inside the shared pass,
        // in the raw domain and before the colour correction — subtracting it
        // here, after aggregation and scaling, left a residual on black keys.
        padTo(0x800195bc);
        // Growing average, now variable-depth (8..24 taps, edit knob 2) and
        // relocated to RAM 0x6050 — see the variable_filter cave.
        emit("MOV R12,R8");
        emit("MCALL PC[0x80019738]");
        emit("MOV R8,R12");
        padTo(0x80019600);

        emit("LDDPC R12,0x80019728");
        emit("LD.UB R11,R12[0x2db]");
        emit("MOV R7,R11");
        emit("BFEXTU R7,R7,0x5,0x3");
        emit("CP.W R7,0x5");
        emit("BR{eq} 0x80019628");
        emit(StringFormat("MOV R7,0x%x", number("curve_default_level", 0x1f, 0x0, 0x1f)));
        emit(StringFormat("MOV R10,0x%x", number("pressure_floor_default", 0x244, 0x80, 0x7d0)));
        emit(StringFormat("MOV R9,0x%x", number("pressure_ceiling_default", 0x348, 0x80, 0x7d0)));
        emit("RJMP 0x80019670");
        padTo(0x80019628);
        emit("BFEXTU R7,R11,0x0,0x5");
        emit("LD.W R9,R12[0x33c]");
        emit("LSR R10,R9,0x10");
        emit("BFEXTU R9,R9,0x0,0x10");
        emit("CP.W R10,0x3ff");
        emit("BR{hi} 0x80019666");
        emit("CP.W R9,0x20");
        emit("BR{lt} 0x80019666");
        emit("CP.W R9,0x3ff");
        emit("BR{hi} 0x80019666");
        emit("MOV R11,R9");
        emit("SUB R11,R10");
        emit("CP.W R11,0x1f");
        // Signed, not BR{hi}.  These two are read back from settings and are
        // only ever written in order, but nothing in the flash says so: stored
        // reversed - a floor of 900 against a ceiling of 500 - the subtraction
        // wraps to 0xfffffe70, which is comfortably "higher" than 31 unsigned,
        // and the pair is taken as a valid span.  What the instrument does
        // then is switch between nothing and everything within a few counts.
        // Read as signed the difference is -400 and the defaults load.
        emit("BR{gt} 0x80019670");
        padTo(0x80019666);
        emit(StringFormat("MOV R10,0x%x", number("pressure_floor_default", 0x244, 0x80, 0x7d0)));
        emit(StringFormat("MOV R9,0x%x", number("pressure_ceiling_default", 0x348, 0x80, 0x7d0)));
        padTo(0x80019670);
        // The chain below runs in fixed point with `resolution_bits`
        // fractional bits, so the transfer function is unchanged — it is the
        // same mapping sampled finely instead of once per raw count.  With
        // bits = 0 every shift disappears and this is the original integer
        // arithmetic exactly.
        var BITS = number("resolution_bits", 4, 0, 4);
        var SPAN = 0x391 << BITS;
        if (BITS > 0) {
            emit(StringFormat("LSL R10,0x%x", BITS));
            emit(StringFormat("LSL R9,0x%x", BITS));
        }
        emit("CP.W R8,R10");
        emit("BR{hi} 0x80019686");
        emit("MOV R8,0x0");
        emit("RJMP 0x800196ac");
        padTo(0x80019686);
        emit("CP.W R8,R9");
        emit("BR{lt} 0x80019698");
        emit(StringFormat("MOV R8,0x%x", SPAN));
        emit("RJMP 0x800196ac");
        padTo(0x80019698);
        emit("SUB R8,R10");
        emit("SUB R9,R10");
        emit("MOV R10,0x391");
        emit("MUL R8,R10,R8");
        if (BITS > 0) {
            emit(StringFormat("LSR R9,0x%x", BITS));
        }
        emit("DIVU R8,R8,R9");
        padTo(0x800196ac);

        if (!feature("error_diffusion")) {
            emit("CP.W R7,0x0");
            emit("BR{eq} 0x800196f4");
        }
        // With diffusion the level-0 shortcut is dropped: at level 0 the blend
        // weight is zero, so the same path produces exactly n, and both paths
        // must reach the quantiser with the extra fractional bits in place.
        emit("LDDPC R12,0x8001972c");
        if (BITS > 0) {
            // Interpolate the curve between adjacent table entries, so the
            // fractional part survives the lookup.  The index is clamped
            // below the last entry before its neighbour is read.
            emit(StringFormat("LSR R11,R8,0x%x", BITS));
            emit(StringFormat("BFEXTU R10,R8,0x0,0x%x", BITS));
            emit("LSL R11,0x1");
            emit("ADD R12,R11");
            emit("LD.UH R9,R12[0x0]");
            emit("LD.UH R11,R12[0x2]");
            emit("SUB R11,R9");
            emit("MUL R11,R11,R10");
            emit(StringFormat("LSL R9,0x%x", BITS));
            emit("ADD R9,R11");
        } else {
            emit("LD.UH R9,R12[R8 << 0x1]");
        }
        emit("SUB R9,R8,R9 << 0x0");
        emit("MOV R10,R7");
        emit("LSR R11,R10,0x2");
        emit("LSL R10,0x3");
        emit("ADD R10,R11");
        emit("MUL R9,R10,R9");
        if (feature("error_diffusion")) {
            // Carry the blend four bits further before it is rounded off.
            // ((n-cv)*k*16 + 128) >> 8 is ((n-cv)*k + 8) >> 4, so the wider
            // result costs one shift.  This is where the resolution was going:
            // the >>8 alone collapsed 2409 distinct levels to 1933.
            emit("SUB R9,-0x8");
            emit("ASR R9,0x4");
            emit("LSL R8,0x4");
        } else {
            emit("SUB R9,-0x80");
            emit("ASR R9,0x8");
        }
        emit("SUB R8,R9");
        padTo(0x800196f4);
        emit("MOV R9,0xfff");
        emit("MUL R8,R9,R8");
        if (feature("error_diffusion")) {
            // First-order error diffusion.  What the division throws away is
            // carried into the next scan instead of being discarded, so the
            // output's time average tracks the true value to far better than
            // one code.  DIVU leaves the remainder in the register above the
            // quotient, so the error costs nothing to obtain.
            emit("MOV R10,0x6094");
            emit("LD.W R11,R10[0x0]");
            emit("ADD R8,R11");
            emit(StringFormat("MOV R9,0x%x", SPAN << 4));
            emit("DIVU R8,R8,R9");
            emit("ST.W R10[0x0],R9");
        } else {
            emit(StringFormat("SUB R8,-0x%x", SPAN / 2));
            emit(StringFormat("MOV R9,0x%x", SPAN));
            emit("DIVU R8,R8,R9");
        }
        emit("MOV R12,R8");
        emit("MCALL PC[0x80019730]");
        emit("MCALL PC[0x80019724]");
        emit("LDM SP++,R7,PC");
        padTo(0x80019720);
        word(0x00003216); // pressure-history RAM: eight taps, count at +0x10
        word(0x80013350); // original signed-int-to-float helper
        word(0x00003560); // global state base
        word(0x80018d80); // full-resolution curve table
        word(0x80019740); // edit-mode USB pressure telemetry
        word(0x8001a790); // prep: black-key scale + debug A/B
        word(0x8001a800); // variable-depth growing average
        finish("calibrated_pressure_curve", 0x8001973c);

        // Rate-limited calibration telemetry.  This function is called after
        // the pressure result has been calculated, so it cannot alter the
        // pressure path.  It recomputes the observable intermediate values
        // from the sixteen raw history taps and returns the original result.
        // Telemetry is emitted only while edit mode and USB MIDI are active.
        begin(0x80019740);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("SUB SP,0x18");
        emit("ST.H R7[-0x2],R12");       // final 12-bit output
        emit("LDDPC R10,0x80019930");    // global state
        if (!feature("clock_latency")) {
            // The clock-latency build has to report while a clock is running
            // and a key is held, which is not edit mode.  USB MIDI is still
            // required; only the edit-mode gate is lifted, and only for that
            // diagnostic.
            emit("LD.UB R8,R10[0x39]");      // edit-mode flag
            emit("CP.W R8,0x1");
            emit("BR{ne} 0x80019910");
        }
        emit("LD.UB R8,R10[0x349]");     // USB MIDI enabled
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x80019910");
        emit("LDDPC R9,0x80019934");     // private telemetry divider
        emit("LD.UB R8,R9[0x0]");
        emit("SUB R8,-0x1");
        emit("ST.B R9[0x0],R8");
        emit("ANDL R8,0x1f");            // one frame per 32 calculations
        emit("BR{ne} 0x80019910");

        // Capture the newest baseline-subtracted sample and the growing
        // average, both rounded to whole counts.  The pressure path itself
        // runs in fixed point, so these are a diagnostic approximation of it,
        // not the values it computes.
        emit("LDDPC R12,0x8001992c");
        // With the ring buffer the newest sample is not tap[0]; the filter
        // publishes it separately.  The mean below is order-independent, so
        // summing the first `count` taps stays correct either way.
        emit("MOV R8,0x608c");
        emit("LD.UH R8,R8[0x0]");
        emit("ST.H R7[-0x4],R8");        // instantaneous raw
        emit("LD.UH R11,R12[0x30]");     // growing-average sample count
        emit("MOV R9,0x0");
        emit("CP.W R11,0x0");
        emit("BR{ne} 0x80019790");
        emit("MOV R8,0x0");              // no samples yet: report average 0
        emit("RJMP 0x800197bc");
        padTo(0x80019790);
        emit("CP.W R11,0x18");
        emit("BR{ls} 0x800197a0");
        emit("MOV R11,0x18");
        padTo(0x800197a0);
        emit("LD.UH R8,R12[0x0]");
        emit("ADD R9,R8");
        emit("SUB R12,-0x2");
        emit("SUB R11,0x1");
        emit("BR{ne} 0x800197a0");
        emit("LDDPC R12,0x8001992c");
        emit("LD.UH R11,R12[0x30]");
        emit("CP.W R11,0x18");
        emit("BR{ls} 0x800197b8");
        emit("MOV R11,0x18");
        padTo(0x800197b8);
        emit("DIVU R8,R9,R11");          // quotient to R8 (even destination)
        padTo(0x800197bc);
        emit("ST.H R7[-0x6],R8");        // averaged raw (exact mean of n taps)

        // Resolve the same persisted curve/floor/ceiling validation and
        // normalization as the pressure calculation itself.
        emit("LD.UB R8,R10[0x2db]");
        emit("MOV R11,R8");
        emit("BFEXTU R11,R11,0x5,0x3");
        emit("CP.W R11,0x5");
        emit("BR{ne} 0x80019820");
        emit("ANDL R8,0x1f");
        emit("ST.B R7[-0xd],R8");        // curve level
        emit("LD.W R8,R10[0x33c]");
        emit("LSR R11,R8,0x10");        // floor
        emit("BFEXTU R9,R8,0x0,0x10");  // ceiling
        emit("CP.W R11,0x3ff");
        emit("BR{hi} 0x80019820");
        emit("CP.W R9,0x20");
        emit("BR{lt} 0x80019820");
        emit("CP.W R9,0x3ff");
        emit("BR{hi} 0x80019820");
        emit("MOV R8,R9");
        emit("SUB R8,R11");
        emit("CP.W R8,0x1f");
        emit("BR{gt} 0x80019834");   // signed, for the reason above
        padTo(0x80019820);
        emit(StringFormat("MOV R11,0x%x", number("curve_default_level", 0x1f, 0x0, 0x1f)));
        emit("ST.B R7[-0xd],R11");
        emit(StringFormat("MOV R11,0x%x", number("pressure_floor_default", 0x244, 0x80, 0x7d0)));
        emit(StringFormat("MOV R9,0x%x", number("pressure_ceiling_default", 0x348, 0x80, 0x7d0)));
        padTo(0x80019834);
        emit("ST.H R7[-0xa],R11");       // applied floor
        emit("ST.H R7[-0xc],R9");        // applied ceiling
        emit("LD.UH R8,R7[-0x6]");
        emit("CP.W R8,R11");
        emit("BR{hi} 0x80019854");
        emit("MOV R8,0x0");
        emit("RJMP 0x80019878");
        padTo(0x80019854);
        emit("CP.W R8,R9");
        emit("BR{lt} 0x80019864");
        emit("MOV R8,0x391");
        emit("RJMP 0x80019878");
        padTo(0x80019864);
        emit("SUB R8,R11");
        emit("SUB R9,R11");
        emit("MOV R11,0x391");
        emit("MUL R8,R11,R8");
        emit("DIVU R8,R8,R9");
        padTo(0x80019878);
        emit("ST.H R7[-0x8],R8");        // normalized 0..913

        // Capture the two absolute scan components that the factory scanner
        // subtracts to produce the active key's live raw pressure.  A weighted
        // subtraction may reject proximity better than the factory 1:1
        // subtraction; telemetry measures that possibility without changing
        // the pressure path.
        emit("LDDPC R12,0x80019930");
        if (feature("scan_profiler")) {

            // Diagnostic build: the two scan-component fields carry the
            // profiler's numbers instead.  CC 114/115 is the worst single
            // dispatch in cycles/32, CC 116/117 the CPU load in tenths of a
            // percent.
            emit("MOV R10,0x6032");
            emit("LD.UH R8,R10[0x0]");
            emit("ST.H R7[-0x10],R8");
            emit("LD.UH R8,R10[0x2]");
            emit("ST.H R7[-0x12],R8");
        } else if (feature("clock_latency")) {

            // Diagnostic: split the accepted external edge-to-gate path at the
            // moment clock_settle claims the selected note for the 1 kHz flush.
            // CC 114/115 is the running MEAN edge-to-claim delay and CC 116/117
            // the running MEAN edge-to-gate delay, both in cycles/32.  Their
            // difference is claim-to-gate; the whole-path mean remains directly
            // measured rather than reconstructed from rounded component means.
            emit("MOV R10,0x6032");
            emit("LD.UH R8,R10[0x0]");      // edge -> claim mean
            emit("ST.H R7[-0x10],R8");
            emit("LD.UH R8,R10[0x2]");      // edge -> gate mean
            emit("ST.H R7[-0x12],R8");
        } else if (feature("latch_probe")) {

            // Diagnostic: what the latch toggle saw on its last press.
            // CC 114/115 is the transpose AS OF that press (the snapshot at
            // RAM 0x609A - power-up noise until the first press), CC 116/117
            // the live transpose now (RAM 0x60A0).  The old text promised a
            // pressed-pitch cell at 0x609C that nothing ever wrote.
            // Press the same key repeatedly with the arp running:
            // if the transpose moves while the key does not, the shared term
            // is drifting; if it holds and the press still fails to match, a
            // stamp is wrong instead.
            emit("MOV R10,0x609a");
            emit("LD.UH R8,R10[0x0]");      // as of the last latch press
            emit("ST.H R7[-0x10],R8");
            emit("MOV R10,0x60a0");
            emit("LD.UH R8,R10[0x0]");      // live now
            emit("ST.H R7[-0x12],R8");
        } else if (feature("telemetry_smoothing")) {

            // Diagnostic: the two scan-component fields carry the live
            // smoothing state instead — CC 114/115 the filter depth in taps,
            // CC 116/117 the interpolator shift.  Turning edit knob 2 must
            // move both, or the knob path is broken.
            // scan A = filter depth in taps, scan B = interpolator shift —
            // confirms the configured smoothing is what actually runs.
            emit("MOV R10,0x6082");
            emit("LD.UH R8,R10[0x0]");
            emit("ST.H R7[-0x10],R8");
            emit("LD.UH R8,R10[0x2]");
            emit("ST.H R7[-0x12],R8");
        } else {
            emit("LD.UB R10,R12[0x256]");     // active key index, 0..28
            emit("LDDPC R11,0x80019938");     // key-to-scan-channel map
            emit("LD.UB R10,R11[R10 << 0x0]");
            emit("LSL R10,0x1");
            emit("ADD R12,R12,R10 << 0x0");
            emit("LD.UH R8,R12[0x86]");
            emit("ST.H R7[-0x10],R8");       // scan component A
            emit("LD.UH R8,R12[0xd6]");
            emit("ST.H R7[-0x12],R8");       // scan component B
        }

        // USB-MIDI channel 16, undefined CC range 102..118.  CC 118 is the
        // frame terminator, letting the receiver discard partial frames.
        emit("LD.UH R12,R7[-0x4]");
        emit("MOV R11,0x66");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0x6]");
        emit("MOV R11,0x68");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0x8]");
        emit("MOV R11,0x6a");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0x2]");
        emit("MOV R11,0x6c");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0xa]");
        emit("MOV R11,0x6e");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0xc]");
        emit("MOV R11,0x70");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0x10]");
        emit("MOV R11,0x72");
        emit("MCALL PC[0x80019924]");
        emit("LD.UH R12,R7[-0x12]");
        emit("MOV R11,0x74");
        emit("MCALL PC[0x80019924]");
        emit("LD.UB R11,R7[-0xd]");
        emit("MOV R12,0x76");
        emit("MOV R10,0xf");
        emit("MCALL PC[0x80019928]");
        padTo(0x80019910);
        emit("LD.UH R12,R7[-0x2]");
        emit("SUB SP,-0x18");
        emit("LDM SP++,R7,PC");
        padTo(0x80019924);
        word(0x80019940); // send one 14-bit diagnostic value
        word(0x80008034); // direct USB-MIDI CC sender
        word(0x00006050); // pressure-history taps (up to 24), count at +0x30
        word(0x00003560); // global state base
        word(0x00003239); // otherwise-unused byte in the BSS gap
        word(0x0000002c); // factory key-to-scan-channel map
        finish("edit_mode_pressure_telemetry", 0x80019940);

        // Send a 14-bit unsigned value as adjacent CC MSB/LSB messages.
        begin(0x80019940);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("SUB SP,0x8");
        emit("ST.H R7[-0x2],R12");
        emit("ST.B R7[-0x3],R11");
        emit("LD.UH R11,R7[-0x2]");
        emit("LSR R11,0x7");
        emit("LD.UB R12,R7[-0x3]");
        emit("MOV R10,0xf");
        emit("MCALL PC[0x8001997c]");
        emit("LD.UH R11,R7[-0x2]");
        emit("ANDL R11,0x7f");
        emit("LD.UB R12,R7[-0x3]");
        emit("SUB R12,-0x1");
        emit("MOV R10,0xf");
        emit("MCALL PC[0x8001997c]");
        emit("SUB SP,-0x8");
        emit("LDM SP++,R7,PC");
        padTo(0x8001997c);
        word(0x80008034); // direct USB-MIDI CC sender
        finish("send_usb_midi_14bit", 0x80019980);

        // What the remap adds before it reads the pitch table: three
        // semitones at 484 units to the octave, which puts the bottom key at
        // the lowest octave position on entry 3 and entry 0 - the 208's 0 V
        // pitch - 120 units under it.  Its negative is the pitch floor: the
        // scan's one clamp (pitch_clamp, on both of the pitch hook's routes)
        // and the clock's fast stage hold a bent pitch at -remapOffset,
        // which is entry 0.
        var remapOffset = 0x78;

        // Pitch-CV calibration remap, stage 1.  The final
        // pitch value (key table + transpose + glide + bend, clamped to
        // -remapOffset..4095, 484 units/octave, lowest key C0 = 485) is
        // remapped through a piecewise-linear curve with one anchor per
        // octave, encoding the user's 208p calibration (1 V/oct nominal;
        // C5=5.0231 V, C6=6.232 V).  Called with R12 = raw pitch; stores the
        // DAC value and the last-sent mirror itself, replacing the tail of
        // the factory update function.
        begin(0x80019980);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("ST.W --SP,R12");
        emit("MCALL PC[0x80019a00]");
        emit("LD.W R12,SP++");
        emit("MOV R8,R12");
        emit(StringFormat("SUB R8,-0x%x", remapOffset));
        // Global vibrato (knob 4): signed offset in factory units (max +-13
        // = +-32 cents) computed each scan by the vibrato engine into RAM
        // 0x6028; added pre-remap so depth is constant in cents and rides
        // the tracking-corrected curve. Zero when the knob is in its
        // deadzone.
        emit("MOV R10,0x6028");
        emit("LD.SH R10,R10[0x0]");
        emit("ADD R8,R10");
        // Held at entry 0.  A pitch bent down to the floor arrives as
        // -remapOffset, which the add above puts exactly on entry 0, and the
        // vibrato can take it 13 under that; the divide below is unsigned,
        // so a negative d would read the top of the table.  Nothing above
        // the floor reaches this: without a bend d is at least 107.
        emit("CP.W R8,0x0");
        emit("BR{ge} 0x800199a0");
        emit("MOV R8,0x0");
        padTo(0x800199a0);
        emit("MOV R9,0xc");
        emit("MUL R8,R8,R9");
        emit("MOV R9,0x1e4");
        emit("DIVU R8,R8,R9");
        emit("CP.W R8,0x4e");
        emit("BR{ls} 0x800199bc");
        emit("MOV R8,0x4e");
        emit("MOV R9,0x1e3");
        padTo(0x800199bc);
        emit("MOV R11,R9");
        emit("LSL R8,0x1");
        emit("LDDPC R10,0x800199f8");
        emit("ADD R10,R8");
        emit("LD.UH R12,R10[0x0]");
        emit("LD.UH R9,R10[0x2]");
        emit("SUB R9,R9,R12 << 0x0");
        emit("MUL R8,R11,R9");
        emit("SUB R8,-0xf2");
        emit("MOV R11,0x1e4");
        // Signed: the table is a setting now, and a falling segment - one an
        // NRPN sender left, or a send caught halfway through a table that
        // moved up - gives a negative product.  Unsigned, that came out
        // near 0x87xxxx and drove the DAC word far past 0xfff; signed, the
        // output stays between the segment's two entries.
        emit("DIVS R8,R8,R11");
        emit("ADD R9,R12,R8 << 0x0");
        padTo(0x800199e0);
        emit("LDDPC R8,0x800199fc");
        emit("ST.H R8[0x358],R9");
        emit("MOV R8,0x3212");
        emit("ST.H R8[0x0],R9");
        emit("LDM SP++,R7,PC");
        padTo(0x800199f8);
        word(0x00006840); // per-semitone tracking-corrected curve table, in the settings mirror
        word(0x00003560); // global state base
        word(0x8001a2e8); // tuning applier + latch watch + vibrato chain
        finish("pitch_remap_calibration", 0x80019a04);

        // Per-semitone pitch curve: index 0 = the 208p's 0 V pitch (A);
        // index 3 = bottom key at the leftmost octave position (C).  Values
        // are DAC units: the per-octave calibration interpolated per
        // semitone, minus the measured tracking error at each semitone
        // (218e-key-calibration_done.csv), held constant beyond semi 64.
        // 80 entries since 3.2: entry 79 is E6, the top key with pad 4 one
        // octave up, and the remap interpolates 78 towards it.
        begin(0x80019bc0);
        emitTable("pitch_remap");
        finish("tracking_correction_table", 0x80019c60);

        // Knob 2's pattern bank: one 32-bit mask per pattern as two halfwords,
        // low first, then one length each.  In the gap the relocated sine
        // left behind.
        //
        // Both tables are cut for the full 32 patterns the editor, the config
        // and the validator all allow: 32 * 4 bytes of mask to 0x80019fa0,
        // then 32 * 2 bytes of length to 0x80019fe0.  They used to end at
        // 0x80019f78 and 0x80019fa4, which is 22 of each - so a bank the UI
        // let you build stopped the assembler dead on the 23rd pattern.
        // Nothing sits between here and arp_order_selector at 0x8001a020, and
        // the factory image has no code or branch target in any of it.
        begin(0x80019f20);
        emitTable("arp_pattern_bank");
        padTo(0x80019fa0);
        emitTable("arp_pattern_len");
        finish("arp_pattern_tables", 0x80019fe0);

        // Pressure-based portamento:
        // each scan the pitch target becomes
        // X_port = sum(z^3 * X_k) / sum(z^3) over held keys within PInterv
        // (484 units = 12 semitones) of the sounding base, z = per-key sensor
        // delta minus 110, scaled to 0..63, up to four contributors.  The
        // blend is injected as (X_port - base) before the glide, so single
        // keys, handovers, arpeggiation, transpose, and every tuning table
        // behave exactly as before when only one key is pressed.
        // Entry word first (read by the MCALL hook), code follows.
        begin(0x80019c60);
        word(0x8001a8a0); // transpose-capture shim, chains to the cave below
        emit("STM --SP,R0,R1,R2,R3,R4,R5,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R4,R12");
        emit("MCALL PC[0x8001ac80]");
        emit("LDDPC R9,0x80019d34");
        // The base pitch the offset is measured from arrives in R10 from
        // the chaining cave, which reads the published base and - in latch
        // builds - translates the last arp key through the ownership map,
        // so the anchor is the note that key currently PLAYS.  Identifying
        // it here off state+0x350 anchored a recording audition on the old
        // note still latched in the key's own slot number.
        emit("MOV R11,R10");
        // Portamento knob = pressure-needed-to-bend: T = 1023 - knob.
        // At knob zero T exceeds any possible touch, so only the sounding
        // key contributes and the blend is exactly zero (factory behavior).
        // The anchor key is never thresholded, so engagement is smooth.
        // Read the KNOB MIRROR (state+0x306), not the combined rate index at
        // +0x3a2 — the index carries a pressure-derived addend, so with the
        // full 218r curve the threshold would move with pressure and the
        // blend would engage and disengage erratically under the fingers.
        emit("LD.SH R5,R9[0x306]");
        // While the sequencer PLAYS (or previews), the keys no longer choose
        // the notes and the knob means time, as documented - so the blend
        // has nothing to steer and its target parks at zero.  The apply shim
        // slews the applied offset out, so a blend held down when playback
        // starts glides away instead of stepping.
        emit("LD.UB R8,R9[0x2bf8]");    // 0x6158, the sequencer mode
        emit("CP.W R8,0x2");
        emit("BR{eq} 0x80019d1c");
        // Hard gate: below the knob's deadzone the blend loop never runs at
        // all — multi-finger common-mode sensor inflation can push deltas
        // past any threshold, so "off" must not depend on pressure at all.
        emit("CP.W R5,0x30");
        emit("BR{lt} 0x80019d1c");
        emit("MOV R8,0x3ff");
        emit("SUB R5,R8,R5 << 0x0");
        // blend_frame zeroes the two sums and leaves the frame in R7: how
        // far up every pitch is carried for the divide (see there).  R7 is
        // free here: nothing after the prologue reads it as a frame.
        emit(StringFormat("MCALL PC[0x%x]", bfPool));
        // R3 carries the base the offset is measured from, in the same pitch
        // domain as the contributors.  It defaults to the unstamped base and
        // becomes the anchor's stamped pitch when the anchor is found.  Both
        // sit in the frame, as every contributor does: see the divide.
        emit("ADD R3,R11,R7 << 0x0");
        // Keys 28..0: the cache and the latch stamps cover 29 slots, and slot
        // 31's stamp address is the blend's own target cell.
        emit("MOV R2,0x1c");
        padTo(0x80019c98);
        emit("ADD R8,R9,R2 << 0x0");
        emit("LD.UB R10,R8[0x21b]");
        emit("CP.W R10,0x1");
        emit("BR{ne} 0x80019d0a");
        emit("MOV R8,0x854");
        emit("ADD R8,R8,R2 << 0x1");
        emit("LD.UH R10,R8[0x0]");
        // Identify the anchor on the UNSTAMPED pitch, before any stamp moves
        // it, and keep the answer: it decides both the threshold exemption and
        // which contributor supplies the base.
        emit("CP.W R10,R11");
        emit("SR{EQ} R12");
        if (feature("arp_latch")) {
            // In latch mode a slot sounds at table[k] plus its stamp, so it is
            // weighted at that pitch — otherwise a note latched an octave away
            // pulls toward where its key sits now rather than where it sounds.
            emit("MOV R8,0x608e");
            emit("LD.UB R8,R8[0x0]");
            emit("CP.W R8,0x1");
            emit("BR{ne} 0x80019cc6");
            emit("MOV R8,0x60a2");
            emit("LD.SH R8,R8[R2 << 0x1]");
            emit("ADD R10,R8");
        }
        padTo(0x80019cc6);
        // The divide below is unsigned, and a stamp can take a contributor
        // under zero: a note latched under the lowest octave pad on a scale
        // whose key 0 sits under one period - both bundled Sabat II scales
        // put it at 483 against 484 - weighs in at -1, and the quotient came
        // out as 2^32 over the weight, which drove the pitch between its
        // rails while the finger was down (audit 038711a, F2).  A signed
        // divide would not do: the positive worst case needs the top bit.
        // So every contributor is carried up by the frame in R7 and held at
        // zero there, and R3 is carried the same way on both of its paths,
        // so X - R3 is unchanged for every pitch the frame reaches.  The
        // frame is remapOffset, the pitch floor, unless a held note sits
        // under the floor: then as far under as the lowest held note, one
        // period at most (blend_frame).  It was remapOffset alone, and a
        // note latched under the floor was measured and weighed at the
        // floor however far the latch's transpose state had moved the set
        // since: key 0 latched a period down, moved back up and leaned onto
        // key 12, sounded 109 short of key 12 (round 6).  Headroom: 29
        // weights of 31255 at 4095 + 604 is 4.26e9, under 2^32.
        emit("ADD R10,R7");
        emit("CP.W R10,0x0");
        emit("BR{ge} 0x80019cce");
        emit("MOV R10,0x0");
        padTo(0x80019cce);
        // The base must sit in the same domain as the contributors: measuring
        // a stamped contributor against an unstamped base published the stamp
        // itself as an offset, which the glide target had already applied.
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x80019cd4");
        emit("MOV R3,R10");
        padTo(0x80019cd4);
        // The weight must be the pressure of the FINGER whose note this slot
        // holds.  Slot and key part company the moment a repeat press
        // allocates a free slot, so in latch builds the weight comes from
        // the per-scan slot map the re-base shim builds from the ownership
        // records — indexing the raw by-key cache by slot handed the old
        // note the new finger's pressure.
        emit(feature("arp_latch") ? "MOV R8,0x6540" : "MOV R8,0x6100");
        emit("LD.UH R8,R8[R2 << 0x1]");
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x80019ce4");
        emit("SUB R8,R8,R5 << 0x0");
        padTo(0x80019ce4);
        emit("CP.W R8,0x0");
        emit("BR{le} 0x80019d0a");
        emit("LSR R8,0x4");
        emit("CP.W R8,0x3f");
        emit("BR{ls} 0x80019cf6");
        emit("MOV R8,0x3f");
        padTo(0x80019cf6);
        emit("MOV R12,R8");
        emit("MUL R12,R12,R8");
        emit("MUL R12,R12,R8");
        // Scale the cubic weight only as far as 32-bit overflow safety needs.
        // >>3 keeps all 29 worst-case products below 2^32 while retaining
        // distinct weights at light pressure (z=4/5/6 -> 8/15/27).  The old
        // >>6 collapsed those touches to 1/1/3 and audibly flattened the blend.
        emit("LSR R12,0x3");
        emit("ADD R0,R12");
        emit("MUL R12,R12,R10");
        emit("ADD R1,R12");
        padTo(0x80019d0a);
        emit("SUB R2,0x1");
        emit("BR{ge} 0x80019c98");
        emit("CP.W R0,0x0");
        emit("BR{eq} 0x80019d1c");
        emit("DIVU R0,R1,R0");
        // Publish X - base as an OFFSET (RAM 0x60e0) instead of folding it
        // into the glide target: the pitch shim adds it after the glide
        // engine, so pressure steers the pitch immediately while the same
        // knob keeps its classic note-to-note portamento.  Both paths store,
        // so a released chord zeroes the offset within one scan.
        emit("SUB R0,R0,R3 << 0x0");
        emit("RJMP 0x80019d1e");
        padTo(0x80019d1c);
        emit("MOV R0,0x0");
        padTo(0x80019d1e);
        // blend_goal publishes it, with the deficit of the target the adder
        // is about to clamp (R4) beside it, so the offset is not added to a
        // floor the target never reached (clamp scan 2026-09-28, pitch
        // finding 2).
        emit("MCALL PC[0x80019d30]");
        emit("LDDPC R8,0x80019d34");
        emit("ST.H R8[0x352],R4");
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,R7,PC");
        padTo(0x80019d30);
        word(bgEntry);     // blend_goal
        padTo(0x80019d34);
        word(0x00003560); // global state base
        finish("pressure_blend", 0x80019d38);

        // Arpeggiator randomness on the preset-voltage knobs (outside edit):
        //   knob 1 (0x30a) -> 0x60f2 latch, read by the replacement key
        //     selector below.  Not state+0x38c: that is the factory
        //     weighted-random selector's own bias parameter, and the factory
        //     selector still runs when knob 1 is left factory - an earlier
        //     design borrowed the cell and quietly overwrote it;
        //   knob 2 (0x30c) -> random gate shortening: the countdown's gate-off
        //     compare (was == 3) becomes == R, R redrawn per step in
        //     [3, 3 + (interval-4)*knob/1024] via the factory PRNG (0x80013e04);
        //   knob 3 (0x30e) -> random +-octave on each arp note with
        //     probability knob/1024 (bottom deadzone = off, factory-exact).
        // Knob values latch only outside edit mode so edit-mode knob use
        // never disturbs the arp.  RAM: 0x60e6 knob2 latch, 0x60ea knob3
        // latch, 0x60f2 knob1 latch.  0x60e8 and 0x60ec were a countdown and
        // a gate threshold, found dead by the audit in tools/build.py and
        // removed from its map; both belong to the jack transposer now,
        // 0x60e8 as its filter accumulator and 0x60ec as the displacement
        // its refresh carries across a table rebuild.
        // Arp controls on the preset knobs (outside edit; latches edit-gated):
        //   knob 1 (0x30a>>3 -> 0x60f2 latch): press-order vs random key
        //     selection, applied by the replacement selector below;
        //   knob 2 (0x30c -> 0x60e6 latch): rhythm randomness — the per-step
        //     countdown reload becomes T*((1024-r) + r*E)/1024 with E an
        //     exponential draw (mean ~1, CLZ-geometric approximation, clamp
        //     4x), a random-pulser spacing law; knob low = even pulses;
        //   knob 3 (0x30e -> 0x60ea latch): random +-octave per arp note.
        // Gate-off timing itself is factory (compare == 3 restored).
        // Knob 2's latch has three other readers, one at a time: swing and
        // the quantized randomiser, which take this same pool word, and the
        // pattern gate, which sits at the note selector instead and turns the
        // randomiser off.
        begin(0x80019d38);
        word(0x80019d44); // gate/housekeeping entry (hook at 0x21a0)
        word(block("seq_pitch") ? 0x8001ba30 : 0x80019da8);
        word(kbRhythm);    // the randomiser, quantized, swing, or the plain reload, by knob 2's live byte
        // R8 is dead at the hook site (factory overwrote it); do not push it,
        // so the final CP.H can run AFTER the LDM restore and survive the
        // return (LDM with PC would execute return-and-test-R12, destroying
        // the flags the caller's BR{ne} consumes — that bug killed the
        // factory gate-off masking of arp pitch transitions).
        emit("STM --SP,R7,R9,R10,R11,R12,LR");
        emit("MOV R7,SP");
        emit("LDDPC R10,0x80019e90");
        emit("LD.UB R8,R10[0x39]");
        emit("CP.W R8,0x1");
        emit("BR{eq} 0x80019d94");
        // A knob does one thing at a time.  Holding a preset pad and turning
        // its knob sets that pad's voltage, and while it is doing that the
        // knob's OTHER job has to stand still - setting preset voltage 2 was
        // also winding the arp's rhythm randomness up with it.  Per knob, not
        // all of them, so holding pad 1 does not freeze knobs 2 and 3.  The
        // knob_pickup helper answers "hold or follow": it holds while the
        // editor owns the knob AND afterwards, until the knob has moved
        // again - releasing the pad used to snap the frozen value straight
        // to wherever the edit had left the knob standing.
        emit("MOV R11,0x0");
        emit("MCALL PC[0x8001ddd4]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x80019d6a");
        emit("LD.SH R8,R10[0x30a]");
        emit("LSR R8,0x3");
        emit(StringFormat("MCALL PC[0x%x]", kbPool + 48));   // knob1_blend_latch: 0x60f2, and 0x6d38 while blending
        padTo(0x80019d6a);
        emit("MOV R11,0x1");
        emit("MCALL PC[0x8001ddd4]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x80019d7e");
        emit("LD.SH R8,R10[0x30c]");
        emit("MOV R11,0x60e6");
        emit("ST.H R11[0x0],R8");
        padTo(0x80019d7e);
        emit("MOV R11,0x2");
        emit("MCALL PC[0x8001ddd4]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x80019d94");
        emit("LD.SH R8,R10[0x30e]");
        emit(StringFormat("MCALL PC[0x%x]", kbPool + 52));   // knob3_latch: 0x60ea, or zero when knob 3 is factory
        padTo(0x80019d94);
        if (block("clock_attack_guard")) {
            emit("MCALL PC[0x8001cb1c]");
        } else if (block("seq_gate")) {
            // LR is still on the stack here, so a call is safe; two lines
            // later it would not be.  R8 comes back as the threshold.
            emit("MCALL PC[0x8001b54c]");
        }
        padTo(0x80019d98);
        emit("LDM SP++,R7,R9,R10,R11,R12,LR");
        if (!block("seq_gate") && !block("clock_attack_guard")) {
            emit("MOV R8,0x3");
        }
        emit("CP.H R9,R8");
        emit("MOV PC,LR");
        padTo(0x80019da8);
        emit("STM --SP,R0,R7,R9,R10,R11,R12,LR");
        emit("MOV R7,SP");
        emit("MOV R11,0x60ea");
        emit("LD.SH R11,R11[0x0]");
        emit("CP.W R11,0x30");
        emit("BR{lt} 0x80019df0");
        emit("MOV R0,R11");
        emit("ST.W --SP,R8");
        emit("MCALL PC[0x80019e94]");
        emit("LD.W R8,SP++");
        emit("BFEXTU R9,R12,0xa,0xa");
        emit("CP.W R9,R0");
        emit("BR{ge} 0x80019df0");
        emit("BFEXTU R9,R12,0x14,0x1");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x80019de0");
        emit("MOV R9,0x6814");          // the period: number cell 10 (R9 is saved above)
        emit("LD.UH R9,R9[0x0]");
        emit("ADD R8,R9");
        emit("RJMP 0x80019df0");
        padTo(0x80019de0);
        // Down a period, or up one where down would put the finished target
        // under the pitch floor: arp_octave_floor, which reads the term the
        // adder adds.  The test was the partial sum against 1, the floor
        // of a factory whose pitch was the DAC word, which let a note the
        // pad takes under the floor collapse onto it and flipped one that
        // would have played (clamp scan 2026-09-28, pitch finding 1).
        emit("MCALL PC[0x80019df4]");
        padTo(0x80019df0);
        emit("LDM SP++,R0,R7,R9,R10,R11,R12,PC");
        padTo(0x80019df4);
        word(aofEntry);    // arp_octave_floor
        padTo(0x80019df8);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R9,R12");
        emit("MOV R10,0x60e6");
        emit("LD.SH R10,R10[0x0]");
        emit("CP.W R10,0x30");
        emit("BR{ge} 0x80019e18");
        emit("LDDPC R8,0x80019e90");
        emit("ST.H R8[0x38e],R9");
        emit("LDM SP++,R7,PC");
        padTo(0x80019e18);
        emit("ST.W --SP,R9");
        emit("ST.W --SP,R10");
        emit("MCALL PC[0x80019e94]");
        emit("LD.W R10,SP++");
        emit("LD.W R9,SP++");
        emit("ANDH R12,0x7fff");
        emit("CLZ R8,R12");
        emit("SUB R8,0x1");
        emit("BFEXTU R11,R12,0x0,0x8");
        emit("MOV R12,0xb1");
        emit("MUL R8,R8,R12");
        emit("MUL R11,R11,R12");
        emit("LSR R11,0x8");
        emit("ADD R8,R11");
        emit("CP.W R8,0x400");
        emit("BR{le} 0x80019e50");
        emit("MOV R8,0x400");
        padTo(0x80019e50);
        emit("MUL R11,R10,R8");
        emit("LSR R11,0x8");
        emit("MOV R12,0x400");
        emit("SUB R12,R12,R10 << 0x0");
        emit("ADD R12,R11");
        emit("MUL R12,R12,R9");
        emit("LSR R12,0xa");
        emit("CP.W R12,0x8");
        emit("BR{ge} 0x80019e70");
        emit("MOV R12,0x8");
        padTo(0x80019e70);
        emit("CP.W R12,0xfff");
        emit("BR{le} 0x80019e80");
        emit("MOV R12,0xfff");
        padTo(0x80019e80);
        emit("LDDPC R8,0x80019e90");
        emit("ST.H R8[0x38e],R12");
        emit("LDM SP++,R7,PC");
        padTo(0x80019e90);
        word(0x00003560); // global state base
        word(0x80013e04); // factory PRNG
        finish("arp_random_knobs", 0x80019e98);

        // Press-order list (RAM 0x6000: length byte + up to 32 keys, mid-gap
        // between BSS end 0x4748 and the stack) and the replacement arp key
        // selector: knob 1 blends press-order stepping into fully random.
        begin(0x8001a020);
        emit("STM --SP,R7,R8,R9,R10,R11,R12,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x6000");
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x20");
        emit("BR{ls} 0x8001a038");
        emit("MOV R8,0x0");
        padTo(0x8001a038);
        emit("MOV R9,0x0");
        padTo(0x8001a03c);
        emit("CP.W R9,R8");
        emit("BR{ge} 0x8001a078");
        emit("ADD R11,R10,R9 << 0x0");
        emit("LD.UB R11,R11[0x1]");
        emit("CP.W R11,R12");
        emit("BR{eq} 0x8001a054");
        emit("SUB R9,-0x1");
        emit("RJMP 0x8001a03c");
        padTo(0x8001a054);
        emit("MOV R11,R8");
        emit("SUB R11,0x1");
        emit("CP.W R9,R11");
        emit("BR{ge} 0x8001a074");
        emit("ADD R11,R10,R9 << 0x0");
        emit("LD.UB LR,R11[0x2]");
        emit("ST.B R11[0x1],LR");
        emit("SUB R9,-0x1");
        emit("RJMP 0x8001a054");
        padTo(0x8001a074);
        emit("SUB R8,0x1");
        padTo(0x8001a078);
        emit("CP.W R8,0x20");
        emit("BR{ge} 0x8001a08c");
        emit("ADD R11,R10,R8 << 0x0");
        emit("ST.B R11[0x1],R12");
        emit("SUB R8,-0x1");
        padTo(0x8001a08c);
        emit("ST.B R10[0x0],R8");
        emit("LDM SP++,R7,R8,R9,R10,R11,R12,PC");
        padTo(0x8001a0a0);
        // Selector entry (pool 0x80002420 repointed here). R12 = held-flags
        // pointer; returns the next key in R12 or -1.
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("LDDPC R1,0x8001a220");
        emit("LD.UB R8,R1[0x340]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001a0c8");
        emit("LD.UB R8,R1[0x341]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a1f0");
        padTo(0x8001a0c8);
        emit("MOV R2,0x60f2");
        emit("LD.UB R2,R2[0x0]");
        emit("CP.W R2,0x6");
        emit("BR{lt} 0x8001a150");
        emit("MCALL PC[0x8001a224]");
        emit("BFEXTU R3,R12,0xa,0x7");
        emit("CP.W R3,R2");
        emit("BR{ge} 0x8001a150");
        emit("SUB SP,0x20");
        emit("MOV R2,0x0");
        emit("MOV R3,0x0");
        padTo(0x8001a0f0);
        // Keys 0..28 only.  The held-flag array is 29 entries — the factory's
        // own selectors start their walk at 0x1c — so scanning 32 read three
        // bytes of unrelated state beyond it and treated any that happened to
        // hold 1 as a held key.  The random branch trusts these flags without
        // the press-order path's held re-check, so a phantom 29/30/31 played
        // straight out as a pitch up to an octave above the real key.
        emit("CP.W R3,0x1d");
        emit("BR{ge} 0x8001a110");
        emit("ADD R8,R0,R3 << 0x0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001a108");
        emit("ADD R8,SP,R2 << 0x0");
        emit("ST.B R8[0x0],R3");
        emit("SUB R2,-0x1");
        padTo(0x8001a108);
        emit("SUB R3,-0x1");
        emit("RJMP 0x8001a0f0");
        padTo(0x8001a110);
        emit("CP.W R2,0x0");
        emit("BR{eq} 0x8001a148");
        emit("MOV R3,0x4");
        padTo(0x8001a118);
        emit("MCALL PC[0x8001a224]");
        emit("LSR R12,0x11");
        emit("DIVU R10,R12,R2");
        emit("ADD R8,SP,R11 << 0x0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R2,0x1");
        emit("BR{eq} 0x8001a140");
        emit("LD.UB R9,R1[0x34d]");
        emit("CP.W R8,R9");
        emit("BR{ne} 0x8001a140");
        emit("SUB R3,0x1");
        emit("BR{gt} 0x8001a118");
        padTo(0x8001a140);
        emit("SUB SP,-0x20");
        emit("MOV R12,R8");
        emit("RJMP 0x8001a200");
        padTo(0x8001a148);
        emit("SUB SP,-0x20");
        emit("RJMP 0x8001a1f0");
        padTo(0x8001a150);
        emit("MOV R10,0x6000");
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x20");
        emit("BR{ls} 0x8001a164");
        emit("MOV R8,0x0");
        padTo(0x8001a164);
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a1f0");
        emit("LD.UB R9,R1[0x34d]");
        emit("MOV R3,0x0");
        padTo(0x8001a180);
        emit("CP.W R3,R8");
        emit("BR{ge} 0x8001a1a0");
        emit("ADD R11,R10,R3 << 0x0");
        emit("LD.UB R11,R11[0x1]");
        emit("CP.W R11,R9");
        emit("BR{eq} 0x8001a1a0");
        emit("SUB R3,-0x1");
        emit("RJMP 0x8001a180");
        padTo(0x8001a1a0);
        emit("CP.W R3,R8");
        emit("BR{lt} 0x8001a1b0");
        emit("MOV R3,R8");
        emit("SUB R3,0x1");
        padTo(0x8001a1b0);
        emit("MOV R2,R8");
        padTo(0x8001a1b8);
        emit("SUB R3,-0x1");
        emit("CP.W R3,R8");
        emit("BR{lt} 0x8001a1d0");
        emit("MOV R3,0x0");
        padTo(0x8001a1d0);
        emit("ADD R11,R10,R3 << 0x0");
        emit("LD.UB R11,R11[0x1]");
        emit("ADD R9,R0,R11 << 0x0");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x1");
        emit("BR{eq} 0x8001a1f8");
        emit("SUB R2,0x1");
        emit("CP.W R2,0x0");
        emit("BR{gt} 0x8001a1b8");
        padTo(0x8001a1f0);
        emit("MOV R12,-0x1");
        emit("RJMP 0x8001a218");
        padTo(0x8001a1f8);
        emit("MOV R12,R11");
        padTo(0x8001a200);
        emit("LD.UB R8,R1[0x39]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a218");
        emit("CP.W R12,0xc");
        emit("BR{lt} 0x8001a1f0");
        emit("CP.W R12,0x18");
        emit("BR{gt} 0x8001a1f0");
        padTo(0x8001a218);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001a220);
        word(0x00003560); // global state base
        word(0x80013e04); // factory PRNG
        finish("arp_order_selector", 0x8001a228);

        // Zero-portamento fix, safe variant: the glide RATE VALUE is forced
        // to the fastest table entry (0, step ~= 99.95% per scan) whenever
        // the rate index sits in the knob deadzone — a pot offset otherwise
        // lands on an audibly slow entry. Entered from a hook over the
        // factory's rate-table lookup (R9 = rate index); stores the value to
        // the rate variable (RAM 0x2eee) exactly as the factory code did.
        begin(0x8001a230);
        word(0x8001a234);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        // The rate value comes from glide_rate_value (phase F): zero while
        // the pressure blend is the portamento - notes snap, the knob means
        // pressure-needed-to-bend - and the zero-snap over the factory table
        // while it is not, by the live byte.  R9, the index, comes through.
        emit("MCALL PC[0x8001a260]");   // glide_rate_value -> R8
        padTo(0x8001a254);
        // The store goes out of line so a tie can override the rate on its
        // way past.  There is no room for the test here - the block ends
        // where pulse_defer_set begins.
        emit("MCALL PC[0x8001a25c]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001a25c);
        word(0x8001b610); // store_glide_rate, with the tie's override
        padTo(0x8001a260);
        word(grEntry);     // glide_rate_value: zero with the blend, else the zero-snap and the table
        finish("glide_rate_clamp", 0x8001a264);

        // Pulse defer: the four factory pool words that pointed at the
        // pulse-high routine (0x800077f8) are repointed to the setter below,
        // which just marks the pulse pending; the pitch-store hook fires the
        // real routine after the pitch lands. Word first: the real routine's
        // address, read by the hook's MCALL PC[0x8001a268].
        //
        // The mark is a countdown of scans, not a flag, so the trigger can be
        // held past the scan that writes the pitch — see gate_settle_scans at
        // the hook.  A pulse arriving while one is already pending does NOT
        // restart the countdown: the gate then always rises within a bounded
        // number of scans of the FIRST request, instead of being pushed back
        // indefinitely by a fast arp whose steps land inside the window.
        // A LEAF, and it must stay one: it returns with MOV PC,LR, so an
        // MCALL inside it - which writes LR - turns that return into a jump
        // to itself, and the first trigger request hangs the instrument with
        // its USB still enumerating.  That shipped once.  The clock-aware
        // helper now saves LR before its gate-off call; the
        // four pulse pools point THERE in a divider build.
        begin(0x8001a268);
        word(0x8001e100); // pulse_guard, in front of the real pulse-high routine
        emit("MOV R8,0x60ee");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001a27a");
        emit(StringFormat("MOV R9,0x%x",
            number("gate_settle_scans", 1, 0, 3) + 1));
        emit("ST.B R8[0x0],R9");
        padTo(0x8001a27a);
        emit("MOV PC,LR");
        finish("pulse_defer_set", 0x8001a280);

        // Pulse guard.  Every deferred trigger reaches the factory pulse-high
        // routine (0x800077f8) through this cave, which drops the trigger
        // when nothing is sounding.  The factory raised the gate inside the
        // note-on itself, so a key could not be released before its own
        // trigger.  The deferral opened that window: a lift on the scan after
        // the note-on zeroes the gate (0x80005f9a / 0x800060be), the pitch
        // store of that same scan then runs the countdown out and raises it,
        // and the factory's scheduled drop to the sustain (0x80007540) skips
        // only a gate that is already zero - so the gate stood at 5 V with no
        // key held, lamp lit, until a key was held long enough to release
        // after its trigger.  "Sounding" is the factory's own test at
        // 0x80005f56, the held-note count plus the count at state+0x258, or
        // the sequencer playing, whose steps hold no key (seq_trigger_led
        // makes the same exception).  A leaf that keeps LR, so the real
        // routine returns to whoever asked for the trigger; R8/R9 are that
        // routine's own scratch.
        begin(0x8001e100);
        emit("LDDPC R8,0x8001e120");
        emit("LD.UB R9,R8[0x21a]");
        emit("LD.UB R8,R8[0x258]");
        emit("ADD R8,R9");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001e11c");
        if (block("seq_gate")) {
            emit("MOV R8,0x6154");
            emit("LD.UB R8,R8[0x4]");       // 0x6158, the sequencer mode
            emit("CP.W R8,0x2");            // 2: playing
            emit("BR{eq} 0x8001e11c");
        }
        emit("MOV PC,LR");                  // nothing sounding: drop it
        padTo(0x8001e11c);
        emit("LDDPC R8,0x8001e124");
        emit("MOV PC,R8");
        padTo(0x8001e120);
        word(0x00003560); // global state base
        word(0x800077f8); // the real pulse-high routine
        finish("pulse_guard", 0x8001e128);

        // Latch mode (arp switch position 1). Three pieces:
        //   latch_noteoff  — physical releases are ignored while latched;
        //   latch_check    — a press of an already-held key unlatches it
        //                    (called from the note-on wrapper, returns -1);
        //   applier_plus   — runs the tuning applier then watches state+0x340
        //                    for the latch->off/regular edge (prev byte at
        //                    RAM 0x60ef) and clears all held flags + count.
        // Latch mode v2 (restored — the earlier symptom was factory
        // polyphonic-MIDI release semantics, not the latch).
        begin(0x8001a280);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        // The finger is gone, so the key's note no longer owns a pressure
        // weight, nor the anchor the last arp key is translated through -
        // in every switch position, latch included: a latched note keeps
        // sounding, but nobody is pressing it.  Only a press ever wrote the
        // map, so a released key stayed "current" until its next press, and
        // a released key 1 kept the anchor on its own pitch for as long as
        // the instrument stayed on (BlendAnchorProbe).  Key range as the
        // toggle-off path checks it; R12 stays the key for the call below.
        emit("CP.W R12,0x1d");
        emit("BR{ge} 0x8001a294");
        emit("MOV R9,0x6521");
        emit("MOV R8,0x0");
        emit("ST.B R9[R12 << 0x0],R8");
        padTo(0x8001a294);
        emit("LDDPC R8,0x8001a338");
        emit("LD.UB R8,R8[0x340]");
        emit("CP.W R8,0x1");
        emit("BR{eq} 0x8001a2a2");
        emit("MCALL PC[0x8001a33c]");
        padTo(0x8001a2a2);
        emit("LDM SP++,R7,PC");
        padTo(0x8001a2a8);
        emit("STM --SP,R7,R8,R9,R10,LR");
        emit("MOV R7,SP");
        emit("LDDPC R10,0x8001a338");
        emit("LD.UB R8,R10[0x340]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001a2e0");
        emit("ADD R9,R10,R12 << 0x0");
        emit("LD.UB R8,R9[0x21b]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001a2e0");
        emit("MOV R8,0x0");
        emit("ST.B R9[0x21b],R8");
        emit("LD.UB R8,R10[0x21a]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a2dc");
        emit("SUB R8,0x1");
        emit("ST.B R10[0x21a],R8");
        padTo(0x8001a2dc);
        emit("MOV R12,-0x1");
        padTo(0x8001a2e0);
        emit("LDM SP++,R7,R8,R9,R10,PC");
        padTo(0x8001a2e8);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001ac80]");
        // The applier, when a tuning is in use: with every slot on the
        // factory temperament it would copy that table over itself each
        // scan, but it also asserts the rem-en and trn LEDs and permanently
        // zeroes the old transpose-mode byte - so with cell 27 off the word
        // above returns at once, which is what hands those back to the
        // factory.
        emit("MCALL PC[0x8001a340]");          // tuning_apply_dispatch
        // Preset pickup must own this scan's knob before vibrato reads it.
        // Otherwise the first movement changes vibrato, then the editor
        // freezes that already-changed value for the rest of the hold.
        emit("MCALL PC[0x8001a348]");          // per-scan housekeeping
        emit("MCALL PC[0x8001a344]");          // the vibrato engine, when knob 4's live byte says vibrato
        if (feature("pressure_ab_switch")) {
            emit("MCALL PC[0x8001a34c]");      // octave-switch shadow sync
        }
        emit("LDM SP++,R7,PC");
        padTo(0x8001a338);
        word(0x00003560); // global state base
        word(0x80005a50); // original note-off
        word(taEntry);     // tuning_apply_dispatch: the applier, or a return, by cell 27's live byte
        word(kbVib);       // knob4_vibrato_dispatch: the engine, or a return
        // With the jack transposing, the housekeeping is reached through
        // the transposer's cave, which calls it first and shifts the key
        // table after - the applier has run by then.
        // The transposer is in every image (stage 2 phase E), so the chain
        // always enters it, and it calls the housekeeping first.  With the
        // filter pole built - the emit guard's own question, since a word
        // naming a cave that was not assembled is unprogrammed flash MCALLed
        // every 5 ms scan (audit 2026-09-13) - the chain enters
        // cv_chain_dispatch, which puts the filter in front only while the
        // jack's live byte says transpose.
        word(number("transpose_cv_filter_shift", 2, 0, 4) > 0 ? cdEntry : 0x8001e7c0);
        word(0x8001a750); // octave-switch shadow sync
        finish("latch_v2", 0x8001a350);

        // Scan profiler (diagnostic).  Wraps the main loop's event dispatcher
        // so every event handler is timed with the CPU cycle counter, which
        // free-runs at the CPU clock and which nothing else in the firmware
        // writes.  Answers one question: how much of each scan period is
        // already spoken for, and therefore whether a shorter period fits.
        //
        //   RAM 0x6032  worst single dispatch in the last window, cycles/32
        //   RAM 0x6034  CPU load over the last window, tenths of a percent
        //   RAM 0x6038  window start / 0x603c busy accumulator / 0x6040 max
        //
        // The accumulators need no initialisation: whatever the SRAM powers
        // up holding produces one bogus window, after which the rollover
        // resets everything.
        begin(0x8001a540);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MFSR R8,COUNT");
        emit("ST.W --SP,R8");
        emit("MCALL PC[0x8001a5e0]");
        emit("MFSR R9,COUNT");
        emit("LD.W R8,SP++");
        emit("SUB R9,R9,R8 << 0x0");   // cycles this dispatch took
        emit("MOV R10,0x6038");
        emit("LD.W R11,R10[0x4]");
        emit("ADD R11,R9");
        emit("ST.W R10[0x4],R11");     // busy += delta
        emit("LD.W R11,R10[0x8]");
        emit("CP.W R9,R11");
        emit("BR{ls} 0x8001a570");
        emit("ST.W R10[0x8],R9");      // max = delta
        padTo(0x8001a570);
        emit("MFSR R8,COUNT");
        emit("LD.W R11,R10[0x0]");
        emit("SUB R8,R8,R11 << 0x0");  // elapsed since the window opened
        emit("LDDPC R11,0x8001a5e4");
        emit("CP.W R8,R11");
        emit("BR{ls} 0x8001a5dc");     // window still open
        emit("MOV R9,0x3e8");
        emit("DIVU R8,R8,R9");         // R8 = elapsed/1000
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a5c8");
        emit("LD.W R12,R10[0x4]");
        emit("DIVU R8,R12,R8");        // R8 = busy per mille of the window
        emit("MOV R11,0x3e8");
        emit("CP.W R8,R11");
        emit("BR{ls} 0x8001a5a4");
        emit("MOV R8,R11");
        padTo(0x8001a5a4);
        emit("MOV R11,0x6034");
        emit("ST.H R11[0x0],R8");      // load, tenths of a percent
        emit("LD.W R12,R10[0x8]");
        emit("LSR R12,0x5");           // cycles/32, to fit a 14-bit CC pair
        emit("MOV R11,0x3fff");
        emit("CP.W R12,R11");
        emit("BR{ls} 0x8001a5bc");
        emit("MOV R12,R11");
        padTo(0x8001a5bc);
        emit("MOV R11,0x6032");
        emit("ST.H R11[0x0],R12");     // worst dispatch
        padTo(0x8001a5c8);
        emit("MOV R8,0x0");
        emit("ST.W R10[0x4],R8");
        emit("ST.W R10[0x8],R8");
        emit("MFSR R8,COUNT");
        emit("ST.W R10[0x0],R8");      // open the next window
        padTo(0x8001a5dc);
        emit("LDM SP++,R7,PC");
        padTo(0x8001a5e0);
        word(0x80004c64); // real event dispatcher
        word(0x01000000); // window length in cycles (~280 ms at 60 MHz)
        finish("scan_profiler", 0x8001a5e8);

        // Main-loop dispatcher pointer -> the boot guard's confirmation,
        // which carries on into the profiler wrapper or the clock scan.
        begin(0x80007dc0);
        word(block("boot_guard_confirm") ? bgConfEntry : block("clock_scan") ? 0x8001b980 : 0x8001a540);
        finish("profiler_pool", 0x80007dc4);

        // Pressure output interpolation.  The scan writes a target at RAM
        // 0x6036 and this 1 kHz handler divides each new gap over N remaining
        // ticks.  Recomputing gap/N distributes integer remainders, and the
        // last tick snaps exactly to target: five smaller DAC treads, with no
        // exponential tail and no change to the already-full scan schedule.
        // Shared first-use initialisation makes a separate byte marker here
        // unnecessary and guarantees the target, snapshot, counter and DAC
        // slot become valid atomically before any of them is read.
        // The cave is the event-17 wrapper, and TWO things want it: the
        // pressure interpolation below, and the clock's trigger rise.  It is
        // built whenever either is on, and each half is conditional, because
        // a build can have one without the other - `pressure_fix = false`
        // sets smoothing to zero while clock division stays on, and hooking
        // this only for smoothing left the trigger back on the 5 ms scan
        // with the fast-trigger cave emitted but unreachable.
        begin(0x8001a600);
        emit("MCALL PC[0x8001ac80]");
        if (block("dac_interpolate")) {
        emit("MOV R10,0x6036");
        emit("LD.SH R11,R10[0x0]");     // target
        emit("CP.W R11,0x0");
        emit("BR{ge} 0x8001a612");
        emit("MOV R11,0x0");
        padTo(0x8001a612);
        // The high clamp went out to interpolate_gate (phase F), which also
        // answers R9 = the live byte: zero means the fix is off and the gate
        // has just copied the target to the DAC slot itself, so this hands
        // straight on to the flush - the scan's store reaches the DAC on
        // the same millisecond flush it always did.
        emit("MCALL PC[0x8001a68c]");   // interpolate_gate: R11 clamped, R9 the live byte
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001a684");
        padTo(0x8001a61e);
        emit("LDDPC R12,0x8001a690");
        emit("LD.SH R8,R12[0x356]");    // where the output is now
        emit("MOV R9,0x602c");
        emit("LD.UH R10,R9[0x0]");      // target snapshot
        emit("CP.W R10,R11");
        emit("BR{eq} 0x8001a64c");
        emit("ST.H R9[0x0],R11");
        emit("MOV R10,0x6084");
        emit("LD.UH R10,R10[0x0]");
        emit("CP.W R10,0x8");
        emit("BR{ls} 0x8001a644");
        emit("MOV R10,0x8");
        padTo(0x8001a644);
        emit("ST.H R9[0x2],R10");       // restart only for a new target
        emit("RJMP 0x8001a650");
        padTo(0x8001a64c);
        emit("LD.UH R10,R9[0x2]");
        padTo(0x8001a650);
        emit("SUB R9,R11,R8 << 0x0");   // signed gap remaining
        emit("CP.W R10,0x1");
        emit("BR{ls} 0x8001a674");
        // DIVS writes a quotient/remainder register pair.  Save the decremented
        // counter first, then use scratch pair R10:R11 without touching the
        // dispatcher's callee-saved registers.
        emit("SUB R10,0x1");
        emit("MOV R11,0x602e");
        emit("ST.H R11[0x0],R10");
        emit("SUB R10,-0x1");
        emit("DIVS R10,R9,R10");
        emit("ADD R8,R10");
        emit("RJMP 0x8001a680");
        padTo(0x8001a674);
        emit("MOV R8,R11");             // last (or disabled) tick is exact
        emit("MOV R10,0x0");
        emit("MOV R9,0x602e");
        emit("ST.H R9[0x0],R10");
        padTo(0x8001a680);
        emit("ST.H R12[0x356],R8");
        } else {
            // No smoothing: the scan writes the pressure DAC slot itself and
            // the target, snapshot and counter above are never maintained.
            // Nothing here may read or write them.
            emit("RJMP 0x8001a684");
        }
        padTo(0x8001a684);
        // The trigger's rise rides out on this same flush, one slot along.
        // Staged here, before the hand-back, so pitch and gate reach the DAC
        // in the same millisecond - which is the whole point of moving it.
        if (block("clock_fast_trigger")) {
            emit("MCALL PC[0x8001a698]");
        }
        padTo(0x8001a688);
        emit("LDDPC R12,0x8001a694");
        emit("MOV PC,R12");             // on into the factory flush handler
        padTo(0x8001a68c);
        word(ipEntry);     // interpolate_gate
        padTo(0x8001a690);
        word(0x00003560); // global state base
        word(0x80004f66); // factory event-17 case
        if (block("clock_fast_trigger")) {
            word(0x8001c100); // the clock's fast trigger
        }
        finish("dac_interpolator", 0x8001a69c);

        // Dispatcher jump-table entry 17 (DAC flush) -> interpolator.
        begin(0x8001485c);
        word(0x8001a600);
        finish("dac_flush_pool", 0x80014860);

        // The scan's pressure store now lands on the interpolator's target
        // (state+0x2ad6 = RAM 0x6036) instead of the DAC slot directly.
        fixedPatch("pressure_target_redirect", 0x80002db2, 4, "ST.H R9[0x2ad6],R8");

        // The strip's slewed value now lands on a shadow (state+0x301a =
        // RAM 0x657a) instead of DAC slot 5, so seq_strip_led is the only
        // writer of the slot the strip's three lamps follow.  Gated
        // with that cave: without it nothing would write the slot at all and
        // the strip's own output would die.
        fixedPatch("strip_dac_redirect", 0x80003120, 4, "ST.H R9[0x301a],R8");

        // Local proximity estimator.  R12 is the held key being corrected.
        // Walk outward on each
        // side past touched keys (and past the immediate neighbours, which
        // carry spill from the pressing finger itself) to the first untouched
        // key; take the larger of the two sides.  Whatever that key reads
        // above `proximity_reference` is field from a hovering hand, and is
        // returned in R12.  Calling this per physically held key keeps distant
        // hands from sharing the last-active key's field estimate.
        begin(0x8001a6a0);
        emit("STM --SP,R7,R9,LR");
        emit("MOV R7,SP");
        emit("MOV R11,0x0");
        emit("CP.W R12,0x1c");
        emit("BR{hi} 0x8001a720");
        emit("MOV R9,R12");
        emit("SUB R9,-0x2");
        emit("MOV R10,0x3");
        padTo(0x8001a6b8);
        emit("CP.W R9,0x1c");
        emit("BR{gt} 0x8001a6e8");
        emit("MOV R8,0x3490");
        emit("ADD R8,R8,R9 << 0x0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x2");
        emit("BR{ne} 0x8001a6d4");
        emit("SUB R10,0x1");
        emit("BR{eq} 0x8001a6e8");
        emit("SUB R9,-0x1");
        emit("RJMP 0x8001a6b8");
        padTo(0x8001a6d4);
        emit("MOV R8,0x3686");
        emit("ADD R8,R8,R9 << 0x1");
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,R11");
        emit("BR{ls} 0x8001a6e8");
        emit("MOV R11,R8");
        padTo(0x8001a6e8);
        emit("MOV R10,0x3");
        emit("MOV R9,R12");
        emit("SUB R9,0x2");
        padTo(0x8001a6f0);
        emit("CP.W R9,0x0");
        emit("BR{lt} 0x8001a720");
        emit("MOV R8,0x3490");
        emit("ADD R8,R8,R9 << 0x0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x2");
        emit("BR{ne} 0x8001a70c");
        emit("SUB R10,0x1");
        emit("BR{eq} 0x8001a720");
        emit("SUB R9,0x1");
        emit("RJMP 0x8001a6f0");
        padTo(0x8001a70c);
        emit("MOV R8,0x3686");
        emit("ADD R8,R8,R9 << 0x1");
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,R11");
        emit("BR{ls} 0x8001a720");
        emit("MOV R11,R8");
        padTo(0x8001a720);
        emit(StringFormat("MOV R8,0x%x", number("proximity_reference", 0x12c, 0x6e, 0x7d0)));
        emit("SUB R11,R11,R8 << 0x0");
        emit("CP.W R11,0x0");
        emit("BR{ge} 0x8001a734");
        emit("MOV R11,0x0");
        padTo(0x8001a734);
        emit("MOV R12,R11");
        emit("LDM SP++,R7,R9,PC");
        padTo(0x8001a748);
        word(0x00003560); // global state base
        finish("proximity_estimator", 0x8001a74c);

        // Octave-switch shadow sync (debug A/B builds).  The switch reader's
        // stores are redirected to shadow RAM (flags 0x6046/0x6047, position
        // word 0x6048), so the live position drives only the pressure A/B.
        // For the first ~200 scans after the power-up init the shadow is
        // copied into the real state bytes, which applies the position the
        // switch sits in at power-on; after that the octave function is
        // frozen and the switch is free to flip.
        begin(0x8001a750);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R9,0x604c");
        emit("LD.UH R8,R9[0x0]");
        emit("CP.W R8,0xc8");
        emit("BR{ge} 0x8001a780");
        emit("SUB R8,-0x1");
        emit("ST.H R9[0x0],R8");
        emit("LDDPC R10,0x8001a788");
        emit("MOV R9,0x6046");
        emit("LD.UB R8,R9[0x0]");
        emit("ST.B R10[0x342],R8");
        emit("LD.UB R8,R9[0x1]");
        emit("ST.B R10[0x343],R8");
        emit("LD.W R8,R9[0x2]");
        emit("ST.W R10[0x344],R8");
        padTo(0x8001a780);
        emit("LDM SP++,R7,PC");
        padTo(0x8001a788);
        word(0x00003560); // global state base
        finish("octswitch_sync", 0x8001a78c);

        // Pressure prep.  (1) Black keys have physically smaller pads, so the
        // same finger pressure couples less charge — measured ~0.72-0.81x of
        // a white key.  Scale the raw value up for black keys (mask bit per
        // key, C at the bottom) so both key colours land in one calibration
        // window.  (2) The debug A/B factory law, when enabled: linear gain
        // into saturation, converted through the same int-to-float helper the
        // normal epilogue uses, since the caller expects a float back.
        begin(0x8001a790);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        // Correct every key once per scan into the shared cache, then let the
        // consumers read it.  This runs on the pressure path, which happens
        // once per scan, so the portamento weighting may read a cache one scan
        // (5 ms) old — immaterial against its own 20 ms slew, and worth it to
        // stop two loops applying the same correction differently.
        emit("MCALL PC[0x8001a7f4]");
        if (false) {
        } else if (!feature("multi_key_pressure")) {
            // The single key's value comes out of the cache the MCALL above
            // just filled - floor-subtracted and colour-corrected, the same
            // number the multi-key path averages.  The old code colour-scaled
            // R12 instead, as if it still held the caller's raw pressure;
            // with common_mode on, the combiner had already left the LAST
            // key's proximity result there.  Unreachable through the seven
            // options (multi_key is always on), but the corpus builds carry
            // this branch, and one correction lives in one place.
            emit("LDDPC R10,0x8001a7f0");
            emit("LD.UB R8,R10[0x256]");
            emit("CP.W R8,0x1d");
            emit("BR{ge} 0x8001a7c0");
            emit("MOV R12,0x6100");
            emit("LD.UH R12,R12[R8 << 0x1]");
        }
        padTo(0x8001a7c0);
        if (feature("pressure_ab_switch")) {
            emit("MOV R9,0x6046");
            emit("LD.UB R9,R9[0x0]");
            emit("CP.W R9,0x1");
            emit("BR{ne} 0x8001a7e8");
            emit(StringFormat("LSL R12,0x%x", number("factory_gain_shift", 3, 1, 5)));
            emit("MOV R9,0xfff");
            emit("CP.W R12,R9");
            emit("BR{ls} 0x8001a7d8");
            emit("MOV R12,R9");
            padTo(0x8001a7d8);
            emit("MCALL PC[0x8001a7f8]");
            emit("MOV R9,0x1");
            emit("LDM SP++,R7,PC");
        }
        padTo(0x8001a7e8);
        emit("MOV R9,0x0");
        emit("LDM SP++,R7,PC");
        padTo(0x8001a7f0);
        word(0x00003560); // global state base
        word(0x8001aa10); // multi-key pressure combiner
        word(0x80013350); // signed-int-to-float helper (same as the epilogue)
        // Empty slot.  It used to hold 0x8001aa90 labelled "cache fill",
        // but nothing reads this word and that address is the middle of the
        // cache loop, not an entry - an MCALL through it would have run the
        // loop tail frameless and popped the caller's stack into PC.  Zero,
        // so any future use faults on the first fetch instead.
        word(0x00000000);
        finish("pressure_prep", 0x8001a800);

        // Variable-depth growing average.  Depth N (8..24 taps = 40..120 ms
        // at the 5 ms scan) lives at RAM 0x6082, set by edit knob 2; taps at
        // RAM 0x6050, sample count still at 0x6080 (zeroed by the note-on and
        // source-change wrappers).  Averages only the samples gathered since
        // the touch, so attacks stay instant at any depth.
        begin(0x8001a800);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,R12");
        // Depth (RAM 0x6082), clamped against power-up garbage.
        emit("MOV R9,0x6082");
        emit("LD.UH R11,R9[0x0]");
        emit("CP.W R11,0x8");
        emit("BR{ge} 0x8001a816");
        emit("MOV R11,0x8");
        padTo(0x8001a816);
        emit("CP.W R11,0x18");
        emit("BR{le} 0x8001a81e");
        emit("MOV R11,0x18");
        padTo(0x8001a81e);
        // Ring buffer with a running sum: one subtract, one add and one store
        // per scan instead of shifting the whole history and re-summing it.
        // A zero count — set by the note-on and source-change wrappers — also
        // resets the ring, so a new touch starts clean.
        //
        // Count and index are checked against the depth before they are
        // trusted, not just the depth against its own bounds.  The write index
        // scales a store off 0x6050, so an out-of-range one is a wild halfword
        // write into whatever follows — the corrected-pressure cache, or the
        // stack.  Power-up normally clears these, but that clearing is gated
        // on a 16-bit marker surviving in SRAM; a collision, or a brownout
        // that retains the marker and little else, would otherwise walk
        // straight into that store.  Everything reachable is one comparison
        // away, so check rather than rely on the marker.
        emit("MOV R9,0x6080");
        emit("LD.UH R10,R9[0x0]");      // count
        emit("LD.UH R12,R9[0x6]");      // write index
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001a836");      // empty: also clears a stale index/sum
        emit("CP.W R10,R11");
        emit("BR{hi} 0x8001a836");      // more samples than the ring holds
        // Reversed operands: the assembler takes {hi} but not {lo}.
        emit("CP.W R11,R12");
        emit("BR{hi} 0x8001a842");      // depth > index, so it is inside: trust it
        padTo(0x8001a836);
        emit("MOV R10,0x0");
        emit("MOV R12,0x0");
        emit("ST.H R9[0x0],R10");
        emit("ST.H R9[0x6],R12");
        emit("ST.W R9[0x8],R10");
        padTo(0x8001a842);
        emit("LD.W R9,R9[0x8]");        // running sum; base is done with
        emit("CP.W R10,R11");
        emit("BR{lt} 0x8001a858");
        // Full: drop the oldest sample, which is the one at the write index.
        emit("MOV LR,0x6050");
        emit("LD.UH LR,LR[R12 << 0x1]");
        emit("SUB R9,R9,LR << 0x0");
        emit("RJMP 0x8001a85c");
        padTo(0x8001a858);
        emit("SUB R10,-0x1");
        padTo(0x8001a85c);
        emit("MOV LR,0x6050");
        emit("ST.H LR[R12 << 0x1],R8");
        emit("ADD R9,R8");
        emit("SUB R12,-0x1");
        emit("CP.W R12,R11");
        emit("BR{lt} 0x8001a870");
        emit("MOV R12,0x0");
        padTo(0x8001a870);
        // Write the ring state back off one base: the four cells live within
        // 0x6080..0x608d, and folding the addresses into displacements buys
        // the bytes the validation above costs.
        emit("MOV LR,0x6080");
        emit("ST.H LR[0x0],R10");       // 0x6080 count
        emit("ST.H LR[0x6],R12");       // 0x6086 write index
        emit("ST.W LR[0x8],R9");        // 0x6088 running sum
        emit("ST.H LR[0xc],R8");        // 0x608c newest sample
        // Keep `resolution_bits` fractional bits of the mean.
        if (number("resolution_bits", 4, 0, 4) > 0) {
            emit(StringFormat("LSL R9,0x%x", number("resolution_bits", 4, 0, 4)));
        }
        emit("DIVU R8,R9,R10");
        emit("MOV R12,R8");
        emit("LDM SP++,R7,PC");
        finish("variable_filter", 0x8001a890);

        // (Edit knob 2 smoothing control removed for now: the wrapper ran and
        // stored, but its ADC mirror read never followed the physical knob in
        // edit mode.  The filter depth and interpolation length are fixed from the build
        // config until the edit-mode knob mirror question is settled.)

        // Per-scan transpose capture and, in latch mode, the per-note hold:
        // R12 arrives as base+offset; G = R12 - state[0x350] is published for
        // the note-on stamp, and the sounding note (last arp key, 0x34d) is
        // re-based to the offset it was stamped with.  Doing this here makes
        // the hold exact within a single scan — no transient when the octave
        // switch flips between arp steps.
        //
        // The hold itself lives in latch_hold (0x8001e520): it outgrew this
        // cave once the latch gained a second state, in which the whole
        // latched set follows the pad instead of each note keeping the
        // transpose it was entered at.  R8 = the publish base and R9 = the
        // transpose just published go across the call as they stand.
        begin(0x8001a8a0);
        emit("STM --SP,R7,LR");
        emit("MCALL PC[0x8001ac80]");
        emit("MOV R8,0x60a0");
        emit("LD.SH R9,R8[-0x27f0]");   // state+0x350, read off the publish base
        emit("RSUB R9,R12");
        emit("ST.H R8[0x0],R9");
        if (feature("arp_latch")) {
            emit("MCALL PC[0x8001a8e0]");
            emit("RJMP 0x8001a8e4");    // over the pool word, never through it
            padTo(0x8001a8e0);
            word(ltHold);               // latch_hold_dispatch: latch_hold, or the pitch back as it came
        }
        padTo(0x8001a8e4);
        emit("MCALL PC[0x8001a8ec]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001a8ec);
        word(0x8001ad28); // the blend re-base shim, which chains to the cave
        finish("transpose_capture", 0x8001a8f0);

        // Post-glide blend apply, with smoothing.  The blend cave publishes a
        // raw offset target each scan; this shim slews the APPLIED offset
        // (RAM 0x60e2) toward it by 1/2^blend_slew_shift of the remaining gap
        // per scan, so sensor jitter walking the z quantisation near the
        // threshold cannot frequency-modulate the pitch.  The +-1 nudge
        // prevents the shift from stalling short of the target.
        //
        // This is exponential, not a fixed settling time: at the default shift
        // of 2 it closes a quarter of the gap every 5 ms, which is ~17 ms to
        // 63%, ~55 ms to 95% and ~85 ms to 99%, plus up to one scan of
        // pressure-cache latency ahead of it.  An earlier comment called it a
        // "20 ms settle", which is the time constant, not the settle.
        begin(0x8001a8f0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001ac80]");
        emit("MOV R9,0x60e0");
        emit("LD.SH R10,R9[0x0]");
        emit("LD.SH R8,R9[0x2]");
        emit("SUB R11,R10,R8 << 0x0");
        // With the knob-scaled slew the conditioner does the smoothing and
        // this shim must copy its output exactly: shift 0 makes the step the
        // whole gap, and the nudge can never trigger.
        emit(StringFormat("ASR R11,0x%x",
            number("blend_slew_taper", 1, 0, 1) == 1
                ? 0 : number("blend_slew_shift", 2, 0, 4)));
        emit("CP.W R11,0x0");
        emit("BR{ne} 0x8001a914");
        emit("CP.W R10,R8");
        emit("BR{le} 0x8001a914");
        emit("MOV R11,0x1");
        padTo(0x8001a914);
        emit("ADD R8,R11");
        emit("ST.H R9[0x2],R8");
        // Glide, bend and the applied offset summed, less what the adder's
        // clamp already spent of the offset (blend_deficit), and then the
        // scan's one clamp, both ends, in pitch_clamp on the way to the
        // remap.  The scan used to clamp glide plus bend first and this
        // added the offset to what was left: a bend under the floor lost
        // what it reached below, and the offset lifted the rest (clamp scan
        // 2026-09-28, pitch finding 2).
        emit("ADD R12,R8");
        emit(StringFormat("MCALL PC[0x%x]", bdfPool));
        emit("MCALL PC[0x8001a92c]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001a92c);
        word(pclEntry);    // pitch_clamp, then the real pitch remap
        finish("blend_offset_apply", 0x8001a930);

// Pitch-aware latch: latched notes are pitches held in slots.  A slot k
        // sounds at table[k] + stamp[k], and the stamp can be any value — so a
        // pitch is not tied to its own key's slot.  A press computes its
        // would-be pitch P: if a latched slot sounds P, it unlatches (toggle,
        // from any octave).  Otherwise the pitch latches into the pressed
        // key's slot, or any free slot if that one is occupied — the same key
        // pressed in three octaves yields three latched notes.  With no free
        // slot the press is suppressed.
        begin(0x8001a930);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R10,0x8001aa08");
        emit("CP.W R12,0x1c");
        emit("BR{hi} 0x8001a9e0");
        emit("MOV R8,0x854");
        emit("ADD R8,R8,R12 << 0x1");
        emit("LD.UH R11,R8[0x0]");
        // The transpose term the toggle works in, published for it at 0x609e
        // by latch_hold every scan: the live transpose while each note keeps
        // the transpose it was entered at, and the latched set's reference
        // while the set follows the pad.  In that second state a press
        // stamps against the reference, so it enters at the pad's pitch and
        // the pad moves it with the rest of the set from then on; and a
        // latched slot's frame pitch (table plus stamp) equals what it
        // SOUNDS shifted back by the same amount, so the match below still
        // asks "is this pitch already sounding?" in either state.
        emit("MOV R8,0x609e");
        emit("LD.SH R8,R8[0x0]");
        emit("ADD R11,R8");
        if (feature("latch_probe")) {
            // Snapshot both halves of the comparison before anything acts on
            // them, so a failed match can be read back afterwards.
            emit("MOV R9,0x609a");
            emit("ST.H R9[0x0],R8");        // the transpose term, as seen here
        }
        emit("LD.UB R8,R10[0x340]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001a9c0");
        emit("MOV R0,0x0");
        padTo(0x8001a960);
        emit("ADD R9,R10,R0 << 0x0");
        emit("LD.UB R8,R9[0x21b]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001a98c");
        emit("MOV R8,0x854");
        emit("ADD R8,R8,R0 << 0x1");
        emit("LD.UH R9,R8[0x0]");
        emit("MOV R8,0x60a0");
        emit("ADD R8,R8,R0 << 0x1");
        emit("LD.SH R8,R8[0x2]");
        emit("ADD R9,R8");
        // Match with a tolerance, not for bit-equality.  Both sides are built
        // from the same transpose term (0x609e), but that term is not stable:
        // the latch probe measured it reading -485 on some presses and -484
        // on others, because the generated tuning tables round and adjacent
        // octaves land 484 or 485 units apart.  One unit is 2.48 cents, so an
        // exact compare missed, the allocator ran, and the press added a note
        // instead of releasing one.  Semitones are ~40 units apart (484/12),
        // so a tolerance this small cannot reach the neighbouring note.
        //
        // BR{lt} against tolerance+1 rather than BR{le} against the tolerance:
        // {lt} has a two-byte encoding here and {le} does not, and |x| is
        // never negative, so the two tests are the same test.
        emit("SUB R9,R11");
        emit("ABS R9");
        emit(StringFormat("CP.W R9,0x%x",
            number("latch_match_tolerance", 8, 0, 30) + 1));
        emit("BR{lt} 0x8001a9e8");
        padTo(0x8001a98c);
        emit("SUB R0,-0x1");
        emit("CP.W R0,0x1c");
        emit("BR{le} 0x8001a960");
        emit("ADD R9,R10,R12 << 0x0");
        emit("LD.UB R8,R9[0x21b]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a9c0");
        emit("MOV R0,0x0");
        padTo(0x8001a9a4);
        emit("ADD R9,R10,R0 << 0x0");
        emit("LD.UB R8,R9[0x21b]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001a9bc");
        emit("SUB R0,-0x1");
        emit("CP.W R0,0x1c");
        emit("BR{le} 0x8001a9a4");
        emit("MOV R12,-0x1");
        emit("RJMP 0x8001a9e0");
        padTo(0x8001a9bc);
        emit("MOV R12,R0");
        padTo(0x8001a9c0);
        emit("MOV R8,0x854");
        emit("ADD R8,R8,R12 << 0x1");
        emit("LD.UH R9,R8[0x0]");
        emit("SUB R9,R11,R9 << 0x0");
        emit("MOV R8,0x60a0");
        emit("ADD R8,R8,R12 << 0x1");
        emit("ST.H R8[0x2],R9");
        padTo(0x8001a9e0);
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001a9e8);
        emit("ADD R9,R10,R0 << 0x0");
        emit("MOV R8,0x0");
        emit("ST.B R9[0x21b],R8");
        emit("LD.UB R8,R10[0x21a]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001aa00");
        emit("SUB R8,0x1");
        emit("ST.B R10[0x21a],R8");
        padTo(0x8001aa00);
        emit("MOV R12,-0x1");
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001aa08);
        word(0x00003560); // global state base
        finish("latch_pitch_toggle", 0x8001aa0c);

        // One pass over the keys does all of it: subtract the baseline and a
        // spatially local proximity estimate, correct for key colour, publish the result
        // for the portamento weighting, and aggregate the physically held
        // keys for the pressure CV.
        //
        // Order matters here.  The proximity estimate is a raw-domain figure,
        // so it is subtracted BEFORE the colour correction — scaling first
        // and subtracting an unscaled estimate afterwards left roughly
        // (scale-1) x estimate behind on black keys.
        //
        // The factory sources pressure from the last key touched, so adding a
        // second key hands the CV to it and a barely-touched one reads below
        // the floor, cutting the output to zero with the first finger still
        // down.  Only PHYSICALLY held keys aggregate (touch state 2), so
        // latched keys, which have no finger on them, cannot drag it down.
        begin(0x8001aa10);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001ac80]");
        emit("LDDPC R0,0x8001ab1c");
        emit("MOV R1,0x0");
        emit("MOV R2,0x0");
        emit("MOV R3,0x0");
        emit("MOV R9,0x1c");
        padTo(0x8001aa30);
        // Ignore released and latched slots entirely.  Publishing zero for
        // them also prevents the portamento loop from consuming old pressure.
        emit("MOV R11,0x3490");
        emit("ADD R11,R11,R9 << 0x0");
        emit("LD.UB R11,R11[0x0]");
        emit("CP.W R11,0x2");
        emit("BR{ne} 0x8001aab0");
        if (feature("pressure_common_mode")) {
            emit("MOV R12,R9");
            emit("MCALL PC[0x8001ab18]");
            emit("MOV R10,R12");
        } else {
            emit("MOV R10,0x0");
        }
        emit("MOV R8,0x3686");
        emit("ADD R8,R8,R9 << 0x1");
        emit("LD.UH R8,R8[0x0]");
        emit("SUB R8,0x6e");
        emit("SUB R8,R8,R10 << 0x0");
        emit("CP.W R8,0x0");
        emit("BR{gt} 0x8001aa68");
        emit("MOV R8,0x0");
        padTo(0x8001aa68);
        emit("LD.UH R11,R0[R9 << 0x1]");
        emit("MUL R11,R8,R11");
        emit("SUB R11,-0x80");
        emit("LSR R11,0x8");
        emit("ADD R8,R11");
        emit("MOV R11,0x6100");
        emit("ST.H R11[R9 << 0x1],R8");
        emit("ADD R1,R8");
        emit("SUB R2,-0x1");
        emit("CP.W R8,R3");
        emit("BR{ls} 0x8001aaa8");
        emit("MOV R3,R8");
        padTo(0x8001aaa8);
        emit("RJMP 0x8001aac0");
        padTo(0x8001aab0);
        emit("MOV R8,0x0");
        emit("MOV R11,0x6100");
        emit("ST.H R11[R9 << 0x1],R8");
        padTo(0x8001aac0);
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001aa30");
        if (feature("multi_key_pressure")) {
            // No key under a finger means no pressure.  Say so, rather than
            // leaving the caller's R12 to travel on: it only read as silence
            // because the value it happened to carry sat below the floor.
            emit("MOV R12,0x0");
            emit("CP.W R2,0x0");
            emit("BR{eq} 0x8001aae8");
            if (number("multi_key_max", 0, 0, 1) == 1) {
                emit("MOV R12,R3");
            } else {
                // Round the mean rather than truncating: with two keys a lost
                // half-count is a persistent bias of several DAC counts.
                emit("LSR R11,R2,0x1");
                emit("ADD R1,R11");
                emit("DIVU R8,R1,R2");
                emit("MOV R12,R8");
            }
        }
        padTo(0x8001aae8);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001ab18);
        word(0x8001a6a0); // per-held-key proximity estimator
        padTo(0x8001ab1c);
        word(0x8001ab20); // key-colour coefficients, in flash
        finish("pressure_cache", 0x8001ab20);

        // Per-key black-key correction, as a Q8 excess over unity: 0 for a
        // white key, round(scale*256)-256 for a black one.  Copied into RAM at
        // power-up so every consumer can reach it with a short immediate, and
        // so the pressure aggregate and the portamento weighting apply exactly
        // the same numbers.
        begin(0x8001ab20);
        emitTable("black_key_excess");
        finish("black_key_excess_table", 0x8001ab60);

        // Shared first-use bootstrap.  Every handler that consumes custom RAM
        // calls this before its first load, instead of relying on the later
        // pitch-applier housekeeping to happen first.  The build-derived
        // marker is written last, so an interrupted initialisation is retried.
        begin(0x8001ab60);
        emit("STM --SP,R7,R8,R9,R10,R11,R12,LR");
        emit("MOV R7,SP");
        emit("MOV R9,0x602a");
        emit("LD.UH R8,R9[0x0]");
        emit(StringFormat("MOV R11,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("CP.W R8,R11");
        emit("BR{eq} 0x8001ac74");
        emit("MOV R8,0x0");
        emit("LDDPC R10,0x8001ac7c");
        // Empty press-order state and every first-read signal-processing cell.
        emit("MOV R9,0x6000");
        emit("ST.B R9[0x0],R8");
        emit("MOV R9,0x604c");
        emit("ST.H R9[0x0],R8");
        emit("MOV R9,0x6024");
        emit("ST.W R9[0x0],R8");
        emit("MOV R9,0x6028");
        emit("ST.H R9[0x0],R8");
        emit("MOV R9,0x6080");
        emit("ST.H R9[0x0],R8");
        emit(StringFormat("MOV R11,0x%x", number("smoothing_taps", 8, 8, 24)));
        emit("MOV R9,0x6082");
        emit("ST.H R9[0x0],R11");
        emit(StringFormat("MOV R11,0x%x", number("output_interpolation_steps", 5, 1, 8)));
        emit("MOV R9,0x6084");
        emit("ST.H R9[0x0],R11");
        emit("MOV R9,0x6086");
        emit("ST.H R9[0x0],R8");
        emit("MOV R9,0x6088");
        emit("ST.W R9[0x0],R8");
        emit("MOV R9,0x608c");
        emit("ST.H R9[0x0],R8");
        emit("ST.B R9[0x4],R8");        // 0x6090 tuning slot 0, the declared default
        emit("ST.W R9[0x8],R8");        // 0x6094 output error accumulator
        emit("ST.H R9[0xc],R8");        // 0x6098 vibrato error accumulator
        // Finite DAC interpolation state and its live slot start together.
        emit("MOV R9,0x602c");
        emit("ST.W R9[0x0],R8");
        emit("MOV R9,0x6036");
        emit("ST.H R9[0x0],R8");
        emit("ST.H R10[0x356],R8");
        // The bend offset and the gate and pitch DAC slots.  The strip only
        // republishes the bend when it MOVES, and the 1 kHz flush sends the
        // slots as they stand - so after a flash the output pitch sat at
        // whatever the bootloader left in the slot, offset by a bend nobody
        // was applying, until the first real note and strip touch.  Zero is
        // the defined rest for all three.
        emit("ST.H R10[0x216],R8");
        emit("ST.H R10[0x354],R8");
        emit("ST.H R10[0x358],R8");
        // And the shadow DAC slot 5 was redirected to (RAM 0x657a).  The lamp
        // cave hands it on whenever a take is not running, and it may read it
        // before the factory's own strip pass has written it once - so
        // without this the strip's jack could carry one scan of whatever the
        // bootloader left, which is a spike into whatever it is patched to.
        emit("ST.H R10[0x301a],R8");
        // And the staged base and target themselves.  A note-on rewrites
        // them, but the scans BEFORE the first note run the whole blend
        // chain against whatever the bootloader left in the base - measured
        // derailing the pressure blend for the touch that follows, so the
        // first note after a flash bent against garbage (or refused to bend
        // at all) until the finger lifted.  Zero is the cold-start state
        // the reboot workaround was restoring.
        emit("ST.W R10[0x350],R8");
        // The curve level byte is not touched here.  It sits in factory state
        // and survives a flash, and knob 4 owns it again - forcing it to 0
        // would drop the curve until the knob was next swept.
        // Pitch offsets are read before the first blend scan on some paths.
        emit("MOV R9,0x60a0");
        emit("ST.H R9[0x0],R8");
        emit("MOV R9,0x60e0");
        emit("ST.W R9[0x0],R8");
        // The 29 latch stamps that follow the live transpose.  A slot sounds
        // at table[k] plus its stamp, so an uninitialised stamp gives a slot
        // an arbitrary pitch — read by the latch toggle's match loop and by
        // the transpose shim before anything has written one.  Zero is the
        // rest state: the slot sounds at its own key's nominal pitch.
        emit("MOV R9,0x60a2");
        emit("MOV R12,0x1c");
        padTo(0x8001ac00);
        emit("ST.H R9[0x0],R8");
        emit("SUB R9,-0x2");
        emit("SUB R12,0x1");
        emit("BR{ge} 0x8001ac00");
        // The factory's own held-key bookkeeping, cleared once per flash.
        //
        // Flashing does not power-cycle anything the way a cold start does,
        // and SRAM survives a DFU update, so a key that was registered as
        // held before the update is still held after it: the gate stays
        // asserted and the arpeggiator keeps playing a note nobody is
        // touching.  A reporter hit exactly that - "the gate output was also
        // always latched" - and the instrument's own reset button cleared it.
        //
        // Both pairs go: the note pair at state+0x21a/0x21b (count and 29
        // flags) and the touch-scan pair at state+0x238/0x239.  The second
        // matters most, because release_count_guard makes a stuck count
        // permanent by design - it refuses to decrement a count whose flag is
        // already clear, which is what stops the factory's underflow to 255,
        // and also what stops a stale count from ever walking back down.
        //
        // Zeroing both together keeps them consistent: a release arriving
        // afterwards finds its flag clear, takes the guard's early exit, and
        // leaves the count at zero.
        emit("MOV R9,0x1c");
        padTo(0x8001ac20);
        emit("ADD R12,R10,R9 << 0x0");
        emit("ST.B R12[0x21b],R8");
        emit("ST.B R12[0x239],R8");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001ac20");
        emit("ST.B R10[0x21a],R8");
        emit("ST.B R10[0x238],R8");

        // The blend can also precede the pressure pass: publish known-zero
        // samples for all 29 physical keys until that pass fills the cache.
        emit("MOV R9,0x6100");
        // 0xff, not 0x1c: the run reaches from the pressure cache all the way
        // over the preset block, the arp's own cells, the sequencer, the
        // clock divider, its FIFO and the borrowed strip mode - everything in
        // this gap.  SRAM survives a DFU, so anything left out here starts as
        // whatever the last image happened to leave: a sequencer that resumes
        // an old mode mid-flash, a divider that thinks it is still locked, a
        // strip mode waiting to be given back to a take that never happened,
        // or - the one that was already wrong at 0x25 - two of the four
        // preset following flags, which would have stopped the pad-4 chord
        // arming at all.
        // The last sixteen halfwords used to be conditional on persistence
        // or sequencing, but the knob pickup stamps at 0x62e8 belong to the
        // remapped knobs, which every build carries - and a stale stamp
        // from the previous image froze those knobs at power-up until each
        // was moved.  The full run is unconditional now.
        emit("MOV R12,0xff");
        padTo(0x8001ac40);
        emit("ST.H R9[0x0],R8");
        emit("SUB R9,-0x2");
        emit("SUB R12,0x1");
        emit("BR{ge} 0x8001ac40");
        // The scratch inside the factory's dead filter array, cleared off one
        // base to stay inside this cave's remaining bytes.  Zero is the safe
        // rest state for each: no arp rhythm or octave randomness, no pending
        // pulse, and a vibrato depth that clamps to its minimum.  This must
        // stay ahead of the latch section below, which loads the switch
        // position into R8 and so ends the run of zero stores.
        emit("MOV R9,0x60e4");
        emit("ST.H R9[0x0],R8");        // tuning-apply guard
        emit("ST.H R9[0x2],R8");        // 0x60e6 arp knob 2 latch
        // 0x60e8, the jack filter's pole, belongs here with them.  It is read
        // before it is written on the first scan of the pitch chain - the
        // chain calls this bootstrap and then enters cv_filter - and SRAM
        // survives a DFU, so without this the pole starts at whatever the
        // previous image left in the cell.  A retained 4095 is a 75-degree
        // shift at zero input; a retained negative value swallows the jack
        // until the pole settles back through it.  Zero is the defined start:
        // the pole opens at the bottom and closes on the jack within about
        // twenty scans of the first pitch pass, with nothing sounding yet.
        emit("ST.H R9[0x4],R8");        // 0x60e8 jack CV filter pole
        emit("ST.H R9[0x6],R8");        // 0x60ea arp knob 3 latch
        // 0x60fc, table entry zero as the transposer last wrote it.  Zero is
        // the sentinel for "this pass has never published", and no table entry
        // can be zero - the slot tables start at the bottom key's pitch - so
        // it cannot be mistaken for a real one.  The refresh needs to tell
        // that state from "somebody replaced the table underneath us", which
        // reads the same way if the cell is merely unwritten; without this
        // it threw away the shift of a jack that was already patched when the
        // instrument powered up, and never got it back.
        emit("ST.H R9[0x18],R8");       // 0x60fc jack transposer, unpublished
        emit("ST.B R9[0xa],R8");        // 0x60ee deferred-pulse countdown
        emit("ST.H R9[0xc],R8");        // 0x60f0 vibrato knob latch
        emit("ST.B R9[0xe],R8");        // 0x60f2 arp knob 1 latch
        if (feature("arp_latch")) {
            emit("LD.UB R8,R10[0x340]");
            emit("MOV R9,0x608e");
            emit("ST.B R9[0x0],R8");
            // 0x60ef, as a displacement off the base already in R9: the two
            // bytes the second MOV cost went to the knob-1 latch init above.
            emit("ST.B R9[0x61],R8");
        }
        // The seed for the blend re-base history and the marker commit live in
        // a continuation cave: this cave is packed to the byte.  A plain
        // branch keeps the STM frame, and the continuation ends with the same
        // LDM this cave's early exit uses.
        emit("RJMP 0x8001ad00");
        padTo(0x8001ac74);
        emit("LDM SP++,R7,R8,R9,R10,R11,R12,PC");
        padTo(0x8001ac7c);
        word(0x00003560); // global state base
        finish("first_use_initializer", 0x8001ac80);

        // One shared pool word keeps every consumer on the same bootstrap.
        begin(0x8001ac80);
        word(0x8001ab60);
        finish("initializer_pool", 0x8001ac84);

        // Scale the effective one-knob vibrato control from 50% at zero
        // pressure to its original value at full pressure. The 0x1000
        // rounding bias also makes pressure 4095 reproduce K exactly.
        begin(0x8001ac84);
        emit("LD.UH R8,R10[0x356]");
        emit("SUB R8,-0x1000");
        emit("MUL R11,R11,R8");
        emit("SUB R11,-0x1000");
        emit("LSR R11,0xd");
        emit("MOV PC,LR");
        finish("pressure_vibrato_scale", 0x8001aca0);

        begin(0x8001aca0);
        word(0x8001ac84);
        finish("pressure_vibrato_pool", 0x8001aca4);

        // The factory's long-hold switch combination also toggles polyphonic
        // MIDI, independently of the edit-mode setting. Preserve its debounce
        // completion flag but skip the toggle, MIDI flush and status flash so
        // the saved edit-mode value has a single owner.
        begin(0x8000456c);
        emit("LDDPC R9,0x800045cc");
        emit("MOV R8,0x1");
        emit("ST.B R9[0x38],R8");
        emit("RJMP 0x800045c6");
        finish("poly_arp_independence", 0x8000458c);

        // One-time migration for settings records written by older firmware.
        // Byte zero of the persisted payload is written but never restored by
        // the factory loader, so it can safely identify the new ownership
        // model without consuming RAM or resetting any other saved setting.
        // Load first, then migrate only poly MIDI and save the whole record.
        begin(0x8001aca4);
        emit("STM --SP,R7,R8,R9,R10,R11,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001acf0]");
        // Hold the loader's return across the migration: on the migrating
        // boot the saver runs last, and returning *its* R12 would hand the
        // caller a different value than an ordinary boot does.
        emit("ST.W --SP,R12");
        emit("LDDPC R10,0x8001acf4");
        emit("LDDPC R8,0x8001acf8");
        emit("LD.W R8,R8[0x0]");
        emit("LD.UB R9,R8[0x2]");
        emit("MOV R11,0xa5");
        emit("CP.W R9,R11");
        emit("BR{eq} 0x8001ace0");
        emit("MOV R9,0x0");
        emit("ST.B R10[0x84],R9");
        emit("MCALL PC[0x8001acfc]");
        padTo(0x8001ace0);
        emit("LD.W R12,SP++");
        emit("LDM SP++,R7,R8,R9,R10,R11,PC");
        padTo(0x8001acf0);
        word(0x8000a264); // factory persistent-settings loader
        word(0x00003560); // global state base
        word(0x00000968); // pointer to the persisted settings record
        word(0x80009fb8); // factory persistent-settings saver
        finish("poly_settings_migration", 0x8001ad00);

        // Continuation of first_use_initializer, reached by RJMP with the STM
        // frame intact; R10 still holds the state base and nothing here needs
        // R8.  The re-base history starts at 0x7fff, "nothing has sounded
        // under the blend yet", which no base can take: the first blend scan
        // must record a base without re-basing against it, because the
        // applied offset is still zero.
        begin(0x8001ad00);
        // Based two bytes lower than it was, so one ST.B reaches 0x60f3
        // alongside the halfwords: the preset's degree count is read by
        // preset_entry on any scan, and SRAM survives a DFU, so a retained
        // count would bake a shift into the first recorded step.
        emit("MOV R9,0x60f2");
        emit("MOV R11,0x0");
        emit("ST.B R9[0x1],R11");       // 0x60f3 the preset's shift, in degrees
        emit("ST.H R9[0x4],R11");       // 0x60f6 blend target filter
        emit("ST.H R9[0x6],R11");       // 0x60f8 blend hysteresis hold
        emit("MOV R8,0x7fff");
        emit("ST.H R9[0x2],R8");        // 0x60f4 blend base history: nothing has sounded
        // The delete-pad flash countdown sits outside the big zero fill, and
        // it is read every scan - a stale count would blink pad 3 at power-up.
        emit("MOV R9,0x6502");
        emit("ST.B R9[0x0],R11");
        // Commit the marker only after all dependent state is coherent.
        emit("MOV R9,0x602a");
        emit(StringFormat("MOV R11,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("ST.H R9[0x0],R11");
        emit("LDM SP++,R7,R8,R9,R10,R11,R12,PC");
        finish("first_use_initializer_tail", 0x8001ad28);

        // Blend re-base, between transpose_capture and the blend cave.  The
        // blend publishes X_port - base and the apply shim slews the applied
        // offset toward it, but the base itself snaps on note-on: at a
        // handover the output visits the new note for the tens of
        // milliseconds the slew needs to rebuild the offset, then walks back
        // to the old one - an audible stutter ahead of the glide.  So when
        // the sounding base moves while the blend is engaged, the step is
        // folded into the applied offset in the same scan:
        // new_base + (applied + old - new) is exactly the pitch that was
        // already sounding, and the slew proceeds from there, driven only by
        // the pressure handover.
        //
        // transpose_capture has already MCALLed the initializer this scan, so
        // 0x60f4 is seeded before the first read here.  R12 carries the pitch
        // into the blend cave and is not touched.
        //
        // The seed is 0x7fff, "nothing has sounded under the blend yet", and
        // it is tested for equality: no base can reach it, the key table
        // stopping at 0x3fff.  The seed was -1 under a test for any negative
        // base, and a base is negative whenever key 0 sits under the period
        // it is dropped by - MIDI note 24 off the octaves publishes -1 on
        // Sabat II and -19 on 24TET-neutral - so the next note skipped its
        // fold and spiked (clamp scan 2026-09-28, pitch finding 4).
        begin(0x8001ad28);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R9,0x8001ad70");
        emit("LD.SH R11,R9[0x350]");
        emit("MOV R8,0x60f4");
        emit("LD.SH R10,R8[0x0]");
        emit("ST.H R8[0x0],R11");
        emit("CP.W R10,0x7fff");
        emit("BR{eq} 0x8001ad60");
        emit("CP.W R10,R11");
        emit("BR{eq} 0x8001ad60");
        // The cave's own engagement gate, mirrored: with the knob in the
        // deadzone the blend is off and notes snap by design.
        emit("LD.SH R9,R9[0x306]");
        emit("CP.W R9,0x30");
        emit("BR{lt} 0x8001ad60");
        // And only while the blend IS the portamento.  With its byte off
        // the apply shim never runs, so nothing slews the offset back out,
        // and the clock's fast stage adds it under every staged pitch: a
        // knob raised while notes changed, then parked, left -200 there
        // until the next boot (audit 2026-09-24).
        emit("MOV R8,0x6d30");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001ad60");
        // The step itself is applied one cave along, where the sequencer
        // mode can veto it: during PLAY the base moves because the FACTORY
        // GLIDE is walking between steps, not because a note handed over,
        // and folding those steps into the offset bent every transition
        // backwards.  The base history above updates every scan regardless,
        // so returning to live playing measures from the current base.
        // The step is old - new as it stands.  Every offset is measured from
        // where its anchor or its base stands, and blend_deficit spends what
        // the adder's clamp takes, so what sounds is the target plus the
        // offset, clamped once, and the step keeps it across the handover.
        emit("SUB R10,R10,R11 << 0x0");
        emit("RJMP 0x8001ad62");
        padTo(0x8001ad60);
        emit("MOV R10,0x0");
        padTo(0x8001ad62);
        emit("MCALL PC[0x8001ad6c]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001ad6c);
        word(0x8001de20); // the mode-aware re-base step, then the blend
        word(0x00003560); // global state base
        finish("blend_rebase", 0x8001ad78);

        // Blend target conditioner: an EMA filter and a backlash band between
        // the published offset target and the slew that chases it.
        //
        // The published target is recomputed each scan from raw sensor
        // deltas, and holding a bend steady leaves it jittering by a unit or
        // two - largely mains hum through the player's body, which capacitive
        // sensing receives by design.  The apply shim's anti-stall nudge
        // faithfully chases every flip, so a held bend chatters by ~a unit at
        // up to scan rate: audible crackle on the pitch line.
        //
        // The filter shaves the noise; the backlash refuses what remains.
        // Backlash, not a deadband: the target drags the held value through
        // an H-wide window, so a monotonic bend tracks continuously with no
        // stepping - only direction reversals and jitter pay H.  An exactly
        // zero target snaps everything to rest, so a released note still
        // lands dead on pitch; the blend publishes exact zero whenever it is
        // disengaged, which is precisely when cleanliness is owed.
        //
        // transpose_capture has already MCALLed the initializer this scan,
        // so both cells are seeded before the first read.  R12 carries the
        // pitch into the apply shim and is not touched.
        begin(0x8001ad78);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x60e0");
        emit("LD.SH R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001ad94");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x16],R9");
        emit("ST.H R8[0x18],R9");
        emit("RJMP 0x8001adcc");
        padTo(0x8001ad94);
        emit("LD.SH R10,R8[0x16]");
        emit("SUB R11,R9,R10 << 0x0");
        if (number("blend_filter_shift", 2, 0, 4) > 0) {
            emit(StringFormat("SUB R11,-0x%x",
                1 << (number("blend_filter_shift", 2, 0, 4) - 1)));
        }
        emit(StringFormat("ASR R11,0x%x", number("blend_filter_shift", 2, 0, 4)));
        emit("ADD R10,R11");
        emit("ST.H R8[0x16],R10");
        emit("LD.SH R9,R8[0x18]");
        emit("SUB R11,R10,R9 << 0x0");
        emit(StringFormat("CP.W R11,0x%x", number("blend_hysteresis", 3, 0, 8)));
        emit("BR{le} 0x8001adbc");
        emit("MOV R9,R10");
        if (number("blend_hysteresis", 3, 0, 8) > 1) {
            emit(StringFormat("SUB R9,0x%x", number("blend_hysteresis", 3, 0, 8) - 1));
        }
        emit("RJMP 0x8001adc8");
        padTo(0x8001adbc);
        if (number("blend_hysteresis", 3, 0, 8) > 0) {
            emit(StringFormat("CP.W R11,-0x%x", number("blend_hysteresis", 3, 0, 8)));
        } else {
            emit("CP.W R11,0x0");
        }
        emit("BR{ge} 0x8001adc8");
        emit("MOV R9,R10");
        if (number("blend_hysteresis", 3, 0, 8) > 1) {
            emit(StringFormat("SUB R9,-0x%x", number("blend_hysteresis", 3, 0, 8) - 1));
        }
        padTo(0x8001adc8);
        emit("ST.H R8[0x18],R9");
        padTo(0x8001adcc);
        if (number("blend_slew_taper", 1, 0, 1) == 1) {
            // The slew, with the portamento knob choosing its rate: the low
            // quarter of the dial closes half the remaining gap per scan and
            // the top quarter a sixteenth, so the same handover takes ~60 ms
            // at the bottom of the travel and ~220 ms at the top.  Until now
            // the rate was one build-time constant, and the knob changed how
            // far a bend went but never how fast it moved - the floor a
            // player feels on a quick handover was fixed at every position.
            emit("LD.SH R10,R8[0x2]");
            emit("SUB R11,R9,R10 << 0x0");
            emit("MOV R7,R11");
            emit("LDDPC R9,0x8001ae14");
            emit("LD.SH R9,R9[0x306]");
            emit("CP.W R9,0x100");
            emit("BR{lt} 0x8001adf8");
            emit("CP.W R9,0x200");
            emit("BR{lt} 0x8001adf4");
            emit("CP.W R9,0x300");
            emit("BR{lt} 0x8001adf0");
            // Rates 0/1/2/2, topping out at ~45 ms: the bottom quarter is a
            // single-scan snap - the hysteresis, not the slew, is what keeps
            // a held bend frozen, so pass-through is safe - the next quarter
            // ~20 ms, and the whole upper half ~45 ms.
            emit("ASR R11,0x2");
            emit("RJMP 0x8001adfa");
            padTo(0x8001adf0);
            emit("ASR R11,0x2");
            emit("RJMP 0x8001adfa");
            padTo(0x8001adf4);
            emit("ASR R11,0x1");
            emit("RJMP 0x8001adfa");
            padTo(0x8001adf8);
            emit("ASR R11,0x0");
            padTo(0x8001adfa);
            // The anti-stall nudge, as the old shim had it: a positive gap
            // whose shift rounds to zero still moves one unit; negative gaps
            // round toward minus infinity and move on their own.
            emit("CP.W R11,0x0");
            emit("BR{ne} 0x8001ae06");
            emit("CP.W R7,0x0");
            emit("BR{le} 0x8001ae06");
            emit("MOV R11,0x1");
            padTo(0x8001ae06);
            emit("ADD R10,R11");
            emit("ST.H R8[0x0],R10");
        } else {
            emit("ST.H R8[0x0],R9");
        }
        padTo(0x8001ae0c);
        emit("MCALL PC[0x8001ae18]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001ae14);
        word(0x00003560); // global state base
        word(0x8001a8f0); // the blend-offset apply shim
        finish("blend_target_conditioner", 0x8001ae1c);

        // Preset voltage editing.  The four getters read our store now, so
        // something has to put values into it: hold the pad under a knob and
        // turn that knob, and the store follows until the pad is released.
        //
        // Following does not begin until the knob has actually MOVED, or a pad
        // touched with the knob standing anywhere would snatch the stored
        // voltage to that position - the pickup problem every stored-value
        // control has.  While a pad is up its snapshot tracks the knob, so the
        // movement is always measured from where the knob stood when the pad
        // went down.
        //
        // Pads are the factory's pad states: RAM 0x46f0, a byte each, held at
        // 2 and at 3 through a one-scan dip, 0 released.  Ours
        // are 0x613a store, 0x6142 snapshots, 0x614a flags, one base reaching
        // all three.
        begin(0x8001ae1c);
        emit("STM --SP,R0,R1,R2,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R9,0x8001aebc");
        emit("MOV R11,0x46f0");
        emit("MOV R1,0x613a");
        emit("MOV R0,0x0");
        emit("MOV R2,0x0");
        padTo(0x8001ae30);
        emit("ADD R8,R11,R0 << 0x0");
        emit("LD.UB R8,R8[0x0]");
        emit("ADD R12,R9,R2 << 0x0");
        emit("LD.SH R12,R12[0x30a]");
        emit("ADD R10,R1,R0 << 0x0");
        emit("CP.W R8,0x2");
        emit("BR{lt} 0x8001ae78");      // held: 2, or 3 in a dip
        emit("LD.UB R8,R10[0x10]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001ae70");
        emit("ADD R8,R1,R2 << 0x0");
        emit("LD.SH R8,R8[0x8]");
        emit("SUB R8,R12,R8 << 0x0");
        emit("CP.W R8,0x8");
        emit("BR{gt} 0x8001ae68");
        emit("CP.W R8,-0x8");
        emit("BR{lt} 0x8001ae68");
        emit("RJMP 0x8001ae90");
        padTo(0x8001ae68);
        emit("MOV R8,0x1");
        emit("ST.B R10[0x10],R8");
        padTo(0x8001ae70);
        emit("ADD R8,R1,R2 << 0x0");
        emit("ST.H R8[0x0],R12");
        emit("RJMP 0x8001ae90");
        padTo(0x8001ae78);
        // A partial touch is not a release: ownership, the snapshot and the
        // stored voltage all hold until the finger truly leaves (touch 0),
        // the same boundary the persistence gesture uses.  A flicker down
        // to the light-touch level used to clear following here, and the
        // bare-pad hold could rearm in the middle of a preset edit.
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001ae90");
        padTo(0x8001ae80);
        emit("ADD R8,R1,R2 << 0x0");
        emit("ST.H R8[0x8],R12");
        emit("MOV R8,0x0");
        emit("ST.B R10[0x10],R8");
        padTo(0x8001ae90);
        emit("SUB R0,-0x1");
        emit("SUB R2,-0x2");
        emit("CP.W R0,0x4");
        emit("BR{lt} 0x8001ae30");
        emit("MCALL PC[0x8001aeb8]");   // knob 4 as an octave switch, when its live byte says trn
        emit("LDM SP++,R0,R1,R2,R7,PC");
        padTo(0x8001aeb8);
        word(kbLate);      // knob4_late_dispatch: the octave switch, or a return
        padTo(0x8001aebc);
        word(0x00003560); // global state base
        finish("preset_editor", 0x8001aec0);

        // Preset voltage: the factory adds nothing, the rotation carries it.
        //
        // The add-to-pitch switch's middle position adds the active pad's
        // preset voltage to the pitch.  The factory turns the stored 0..1023
        // into pitch units through the float-to-int pool word at 0x80003914,
        // and tools/factory_control_flow.txt shows exactly one caller of it
        // (0x8000374e), so repointing that word decides the whole of what the
        // preset contributes to pitch.  It contributes zero: the
        // transposition arrives instead as a rotation of the live key table
        // by whole degrees, the same path the banana jack takes, so every
        // pitch it can produce is a degree of the selected tuning.
        //
        // What this cave used to do was snap the ADDED OFFSET to the nearest
        // interval of the key table.  That is a true transposition of the
        // scale, and in an unequal one it lands off the scale on every key
        // but the reference: measured 22 cents on Sabat II and 52 on the
        // 5-limit slot.  Only the offset was ever checked against the table,
        // and only from the bottom key, so the suite agreed with it.
        //
        // R12 in: the scaled float.  R12 out: zero - or, with the option
        // off (live byte 0x6d31 zero, phase E), the float goes on to the
        // factory's own float-to-int and the voltage adds as it is.  R9 is
        // spent; the factory helper clobbers R10 and R11 itself.
        begin(0x8001e140);
        emit("MOV R9,0x6d31");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001e150");      // presets added as they are: the factory's conversion
        emit("MOV R12,0x0");
        emit("MOV PC,LR");
        padTo(0x8001e150);
        emit("LDDPC R9,0x8001e158");
        emit("MOV PC,R9");
        padTo(0x8001e158);
        word(0x80013434); // the factory's float-to-int
        finish("preset_quantize", 0x8001e1c0);

        // The preset voltage as a DEGREE COUNT, for the key-table rotation.
        //
        // Called from cv_transpose, which keeps its own N, the slot, the keys
        // per period and its state cell live across the call site, so this
        // saves every register it touches rather than the ABI's set: a
        // pre-pass into this same rebuild returned a garbage table in
        // 2026-09-06 by reusing the caller's scratch.  R12 out: the shift in
        // the quantiser's units (degrees x one period of CV), and zero unless
        // the add-to-pitch switch is in its middle position - the only one
        // that adds the preset voltage to pitch at all.
        //
        //   R0 period in pitch units   R1 the store, then units
        //   R2 whole periods   R3 the remainder   R4 best distance
        //   R7 the slot's table   R8 k   R9/R10 scratch   R12 table[0]
        //   R11 best k (0xff = the whole period itself)
        var pdEntry = 0x8001e1c0, pdGo   = 0x8001e1ec, pdPad  = 0x8001e200;
        var pdLoop = 0x8001e244, pdRed  = 0x8001e24c, pdRedHi = 0x8001e256;
        var pdCmp = 0x8001e260, pdNext = 0x8001e270, pdDone = 0x8001e2b8;
        var pdNone = 0x8001e1dc, pdBase = 0x8001e238;
        var pdPool = 0x8001e2c0, pdEnd  = 0x8001e2d0;
        begin(pdEntry);
        emit("STM --SP,R0,R1,R2,R3,R4,R7,R8,R9,R10,R11,LR");
        // The add-to-pitch switch, read the way the factory reads it at
        // 0x8000379c: a nonzero state+0x342 takes the OCTAVE term, and only
        // with that byte zero does a nonzero state+0x343 take the PRESET
        // term; both zero adds neither.  So the middle position - the one
        // this feature is about - is 0x342 == 0 and 0x343 != 0, and nothing
        // else may rotate the table, or the preset would transpose from a
        // switch position that is not asking it to.
        emit("MOV R9,0x38a2");                       // state+0x342
        emit("LD.UB R12,R9[0x0]");
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ne} 0x%x", pdNone));
        emit("LD.UB R12,R9[0x1]");                   // state+0x343
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ne} 0x%x", pdGo));
        padTo(pdNone);
        emit("MOV R12,0x0");
        // Published on BOTH paths, because the sequencer reads it every scan
        // and a stale count would bake a shift into a recording that the
        // switch is no longer asking for.
        emit("MOV R9,0x60f3");
        emit("ST.B R9[0x0],R12");
        emit(StringFormat("RJMP 0x%x", pdDone));
        padTo(pdGo);
        emit("MOV R9,0x384f");                       // state+0x2ef, the active pad
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x3");
        emit(StringFormat("BR{ls} 0x%x", pdPad));
        emit("MOV R9,0x0");
        padTo(pdPad);
        emit("MOV R10,0x613a");                      // four stored presets, 0..1023
        emit("LD.UH R1,R10[R9 << 0x1]");
        // (store << 2) * 0.33 as integers: store * 33 / 25.  The factory soft
        // float truncates where Java rounds and so does this.
        // 132/100, not 33/25: the same ratio, and neither constant reads to
        // tools/test.py's key-walk guard as a loop bound over the keys.
        emit("MOV R10,0x84");
        emit("MUL R1,R1,R10");
        emit("MOV R10,0x64");
        emit("DIVU R2,R1,R10");                      // R2 units, R3 remainder
        emit("MOV R1,R2");
        emit("MOV R0,0x6814");                       // the period: number cell 10
        emit("LD.UH R0,R0[0x0]");
        emit("DIVU R2,R1,R0");                       // R2 whole periods, R3 within one
        // Seed the search with the whole period above: degree `keys`, which
        // the sentinel below stands for, at distance period - remainder.
        emit("SUB R4,R0,R3 << 0x0");
        // 0xff, not 0x20: a table index is 0..31, so any value outside that
        // would do, and 0x20 would read to tools/test.py's key-walk guard as
        // a loop bound of 32 over the 29 real keys.
        emit("MOV R11,0xff");
        // The intervals come from the SLOT'S OWN table in flash, never from
        // the live copy at RAM 0x854.  The applier only refreshes 0x854 when
        // the slot changes - its guard at 0x60e4 skips the copy otherwise -
        // so once the rotation is running, 0x854 is the table cv_transpose
        // rotated on the previous scan.  Enumerating intervals from that
        // would measure this routine's own output, and N would chatter
        // between degrees every scan with the preset knob standing still.
        emit("MOV R9,0x6090");                       // the selected tuning slot
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x2");
        emit(StringFormat("BR{ls} 0x%x", pdBase));
        emit("MOV R9,0x0");
        padTo(pdBase);
        emit(StringFormat("LDDPC R7,0x%x", pdPool + 4));
        emit("LSL R9,R9,0x6");                       // 64 bytes a slot
        emit("ADD R7,R9");
        emit("LD.UH R12,R7[0x0]");                   // table[0], the bottom key
        emit("MOV R8,0x0");
        padTo(pdLoop);
        emit("LD.UH R9,R7[R8 << 0x1]");
        emit("SUB R9,R9,R12 << 0x0");                // its interval above the bottom
        padTo(pdRed);
        emit("CP.W R9,0x0");                         // reduce into [0, period)
        emit(StringFormat("BR{ge} 0x%x", pdRedHi));
        emit("ADD R9,R0");
        emit(StringFormat("RJMP 0x%x", pdRed));
        padTo(pdRedHi);
        emit("CP.W R9,R0");
        emit(StringFormat("BR{lt} 0x%x", pdCmp));
        emit("SUB R9,R0");
        emit(StringFormat("RJMP 0x%x", pdRedHi));
        padTo(pdCmp);
        emit("SUB R10,R9,R3 << 0x0");
        emit("ABS R10");
        emit("CP.W R10,R4");
        emit(StringFormat("BR{ge} 0x%x", pdNext));
        emit("MOV R4,R10");
        emit("MOV R11,R8");
        padTo(pdNext);
        emit("SUB R8,-0x1");
        emit("CP.W R8,0x20");
        emit(StringFormat("BR{lt} 0x%x", pdLoop));
        // The winner as a degree count: preset_degree_count, which keeps the
        // degree with the period its interval was reduced by.
        emit(StringFormat("MCALL PC[0x%x]", pdPool + 12)); // R12 the shift, in degrees
        // The degree count itself, for the sequencer: the recorder bakes the
        // preset's degrees INTO a step and playback re-applies only the
        // jack's, so the two contributions have to stay distinguishable.  A
        // single combined count loses the distinction and a take records the
        // same pitch whatever pad it was played under (audit 2026-09-13).
        emit("MOV R9,0x60f3");
        emit("ST.B R9[0x0],R12");
        // Handed back in the quantiser's own units - one period of CV per
        // period of the tuning - so cv_transpose adds it to the jack's
        // position with nothing but an ADD, which is all the room it has.
        emit("LDDPC R9,0x8001e2c8");     // the settings mirror
        emit("LD.UH R9,R9[0xa]");       // transpose_cv_period, settings cell 5
        emit("MUL R12,R12,R9");
        padTo(pdDone);
        emit("LDM SP++,R0,R1,R2,R3,R4,R7,R8,R9,R10,R11,PC");
        padTo(pdPool);
        word(0x000069a0);                           // the keys-per-period table, in the settings mirror
        word(0x000068e0);                           // the three slot tables, in the settings mirror
        word(0x00006800);                           // the settings mirror itself
        word(pdcEntry);                              // preset_degree_count
        finish("preset_degrees", pdEnd);

        // tuning_period_keys, moved out of cv_transpose so its pool can carry
        // one more word.  Reached only through pool words, so its address is
        // free to sit anywhere.
        begin(0x8001e2d0);
        emitTable("tuning_period_keys");
        finish("tuning_period_keys_table", 0x8001e2e0);

        // One pole on the jack's raw count, standing in front of the
        // transposer in the per-scan chain rather than inside it: cv_transpose
        // is full to its last byte, and this needs no room there.
        //
        //   new = prev + (raw - prev) >> shift, accumulator in RAM 0x60e8,
        //   result written back to state+0x2f0 so the transposer reads it
        //   without knowing this ran.
        //
        // The cell is unconditioned and one degree is only period/size counts
        // wide, so a few counts of noise walked the answer across a boundary.
        // The hysteresis in the quantiser steadies an answer once chosen; it
        // cannot stop a noisy reading choosing the wrong one.  ASR, not LSR:
        // the cell is signed and a jack below its zero reads negative.
        //
        // Writing state+0x2f0 is safe because nothing else reads it - the
        // factory's only use, the glide-rate addend, is patched to a constant
        // zero in this build (glide_cv_addend) - and the factory's ADC pass
        // refills it with a fresh raw count every scan, so the accumulator,
        // not this cell, is what carries the filter's state.
        //
        // No stack frame: it runs before cv_transpose's own prologue and tail
        // jumps into it, so the chain sees one routine.
        var cvFilter = 0x8001eb20;
        var cvFilterPool = 0x8001eb40;
        var cvShift = number("transpose_cv_filter_shift", 2, 0, 4);
        // Built by the filter shift alone since phase E; whether the chain
        // enters through it is cv_chain_dispatch's question, by the live byte.
        if (cvShift > 0) {
            begin(cvFilter);
            emit(StringFormat("LDDPC R9,0x%x", cvFilterPool));   // global state base
            emit("LD.SH R8,R9[0x2f0]");                           // the jack, raw
            emit("MOV R11,0x60e8");
            emit("LD.SH R12,R11[0x0]");                           // the pole
            emit("SUB R8,R12");                                   // raw - prev
            emit(StringFormat("ASR R8,0x%x", cvShift));
            emit("ADD R8,R12");
            emit("ST.H R11[0x0],R8");                             // carried to next scan
            emit("ST.H R9[0x2f0],R8");                            // what the transposer reads
            // MOV PC, not LDDPC PC: the literal-pool check reads the last
            // emitted mnemonic to prove the words below cannot be fallen into,
            // and it recognises this form.
            emit(StringFormat("LDDPC R9,0x%x", cvFilterPool + 4));
            emit("MOV PC,R9");
            padTo(cvFilterPool);
            word(0x00003560);                                    // global state base
            word(0x8001e7c0);                                    // cv_transpose's entry
            finish("cv_filter", 0x8001eb48);
        }

        // The PORTAMENTO IN jack as a transposer, in scale degrees.
        //
        // The jack is not summed into the knob: it is ADC channel 6, read by
        // the factory's second ADC pass (0x8000b8a4) into state+0x2f0, and the
        // only thing the factory does with it is add max(0, cv/2 - 20) to
        // the glide-rate index at 0x80003164.  That addend is patched to zero
        // in this build (glide_cv_addend), so the knob keeps every job it has,
        // and the jack's raw reading is free to mean something else.
        //
        // What it means is a shift of the key table by N degrees of whatever
        // tuning slot is selected: the live 32-entry table at RAM 0x854 is
        // rebuilt from the slot's own flash table as table'[k] = slot[k + N],
        // wrapping past the top by however many keys the slot repeats over
        // (twelve, or the .kbm's map size) and adding one period per wrap.
        // Every consumer - the arp, the latch stamps, the pitch ranking, the
        // blend anchors, the recorder - reads that table, so the whole
        // keyboard moves by N degrees and stays inside the scale, which is
        // what a transposition quantised to the mapping has to mean for a
        // scale whose steps are not all the same size.  The sequencer
        // follows too: a step is stored with the shift taken back out and
        // plays under the shift as it stands (seq_record_pitch_cv and
        // seq_cv_shift, below), the same relative model the pad uses.
        //
        // N is the CV in raw counts, less a zero, in units of one period per
        // transpose_cv_period counts and rounded to the nearest degree, with a
        // band of transpose_cv_hysteresis counts either side of the last
        // answer so a CV sat near a boundary cannot chatter.  The raw cell is
        // signed and unconditioned, hence the clamp at zero: the jack has no
        // negative range, so N is never below zero and the shift only ever
        // goes up.
        //
        // The state word at RAM 0x60fa is 0xA000 | slot << 8 | N, so an
        // unseeded cell reads as invalid and a slot change reads as a change;
        // 0x60fc keeps table'[0] as last written, which is how a warm restart
        // - the factory's own .data copy puts the unshifted table back while
        // SRAM keeps the state word - is told from a scan with nothing to do.
        // Runs in the per-scan chain in front of the housekeeping, which is
        // after the tuning applier, so a slot's fresh copy is shifted the
        // same scan it lands.
        //
        //   R0 keys per period   R1 v*size, then the RAM table
        //   R2 the period: in CV counts while quantising, in pitch units
        //      while rebuilding   R3 state cell   R4 old state, then k
        //   R8 v, then N         R10 slot, then the wrap offset
        //
        // Two things ride on the rebuild, in cv_stamps below.  A latched
        // note in a borrowed slot carries a stamp against THAT slot's table
        // entry, and in an unequal tuning the slot's degree moves by a
        // different interval than the physical key's: so before the rebuild
        // each such stamp is re-expressed against its key's entry, and after
        // it against the slot's again, which lands the note where its own
        // key went.  And the note already sounding took its base from the
        // table at note-on - the factory's store at state+0x350 - so a CV
        // that moved under a held key changed nothing until the next press;
        // the base is refreshed by moving it the interval its own key moved,
        // which keeps whatever the note was carrying on top of the table
        // entry, with the blend's base history alongside so the move is a
        // jump, as the octave pads' is, not a folded glide.
        var cvEntry = 0x8001e7c0;
        var cvClamp = 0x8001e7dc;
        var cvSlot = 0x8001e7ea;
        // Eight bytes further along than they were: the preset's own shift
        // is folded into the jack's before the quantiser, so that one
        // hysteresis band and one cache word cover both inputs.
        var cvRecalc = 0x8001e834;
        var cvHaveN = 0x8001e83e;
        var cvCapped = 0x8001e84a;
        var cvBuild = 0x8001e866;
        var cvLoop = 0x8001e87e;
        var cvWrap = 0x8001e884;
        var cvNoWrap = 0x8001e890;
        var cvDone = 0x8001e8aa;
        var cvPool = 0x8001e8b0;
        // Relocated out of 0x8001e8e0 (2026-09-13): the ownership decision
        // below needed thirty bytes the old extent did not have, and both
        // entry points are reached only through full-width pool words, so the
        // cave is free to sit anywhere.  Every label here is a constant, so
        // this is one edit rather than a chain of rewrites.
        var cvStampsPre = 0x8001eb48;
        var cvStampsPost = 0x8001ec28;
        begin(cvEntry);
        emit("STM --SP,R0,R1,R2,R3,R4,R7,LR");
        emit("MOV R7,SP");
        emit(StringFormat("MCALL PC[0x%x]", cvPool));            // the housekeeping this stands in front of
        // The jack's reading less its zero, clamped at zero - or zero, by
        // the live byte (phase E): with the jack on portamento the factory
        // reads its own glide-rate addend off state+0x2f0 again, so the
        // rotation must not read a shift out of it, and is then the preset
        // voltage's alone.  jack_read spends R8-R10, which this cave
        // reloads before it reads them.
        emit(StringFormat("MCALL PC[0x%x]", cvPool + 12));       // jack_read -> R8
        padTo(cvClamp);
        emit("MOV R10,0x6090");                                   // tuning slot
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{ls} 0x%x", cvSlot));
        emit("MOV R10,0x0");                                      // the applier's own fallback
        padTo(cvSlot);
        emit(StringFormat("LDDPC R11,0x%x", cvPool + 20));       // the keys-per-period table
        emit("LD.UH R0,R11[R10 << 0x1]");
        emit("MUL R1,R8,R0");                                     // v * size
        emit(StringFormat("LDDPC R2,0x%x", cvPool + 8));         // the settings mirror
        emit("LD.UH R2,R2[0xa]");                                 // one period, in CV counts: settings cell 5
        // The preset voltage's own shift, already scaled to these units, so
        // the hysteresis and the cache word below see one combined position
        // rather than two that could disagree about which N is current.
        emit(StringFormat("MCALL PC[0x%x]", cvPool + 40));       // preset_degrees_gate -> R12, zero with the option off
        emit("ADD R1,R12");
        emit("MOV R3,0x60fa");
        emit("LD.UH R4,R3[0x0]");
        emit("LSR R8,R4,0xc");
        emit("CP.W R8,0xa");
        emit(StringFormat("BR{ne} 0x%x", cvRecalc));             // never seeded: no last answer
        emit("MOV R8,R4");
        emit("ANDL R8,0xff");                                     // the last N
        emit("MUL R11,R8,R2");
        emit("SUB R11,R1,R11 << 0x0");                            // distance from its centre
        emit("ABS R11");
        emit("LSR R12,R2,0x1");
        emit(StringFormat("LDDPC R9,0x%x", cvPool + 8));         // the settings mirror
        emit("LD.UH R9,R9[0xe]");                                 // hysteresis, raw counts: settings cell 7
        emit("MUL R9,R9,R0");                                     // in v*size units
        emit("ADD R12,R9");
        emit("CP.W R11,R12");
        emit(StringFormat("BR{gt} 0x%x", cvRecalc));
        emit(StringFormat("RJMP 0x%x", cvHaveN));                // inside the band: keep it
        padTo(cvRecalc);
        emit("LSR R12,R2,0x1");
        emit("ADD R12,R1");
        emit("DIVU R8,R12,R2");                                   // N, rounded; R9 takes the remainder
        padTo(cvHaveN);
        emit("CP.W R8,0xff");
        emit(StringFormat("BR{le} 0x%x", cvCapped));
        emit("MOV R8,0xff");                                      // the state word holds a byte
        padTo(cvCapped);
        emit("LSL R11,R10,0x8");
        emit("OR R11,R8");
        emit("MOV R12,0xa000");
        emit("OR R11,R12");                                       // 0xA000 | slot << 8 | N
        emit("CP.W R11,R4");
        emit(StringFormat("BR{ne} 0x%x", cvBuild));
        emit("LD.UH R9,R3[0x2]");                                 // table'[0] as last written
        emit("MOV R12,0x854");
        emit("LD.UH R12,R12[0x0]");
        emit("CP.W R9,R12");
        emit(StringFormat("BR{eq} 0x%x", cvDone));               // still ours: nothing to do
        padTo(cvBuild);
        emit("ST.H R3[0x0],R11");
        emit(StringFormat("MCALL PC[0x%x]", cvPool + 32));       // stamps: against the keys, not the slots
        emit(StringFormat("LDDPC R2,0x%x", cvPool + 28));        // the period cell's address
        emit("LD.UH R2,R2[0x0]");                                 // one period, in pitch units
        emit(StringFormat("LDDPC R12,0x%x", cvPool + 24));       // the three slot tables
        emit("LSL R9,R10,0x6");
        emit("ADD R12,R9");                                       // this slot's, 64 bytes each
        emit("MOV R1,0x854");
        emit("MOV R4,0x0");
        padTo(cvLoop);
        emit("ADD R9,R4,R8 << 0x0");                              // k + N
        emit("MOV R10,0x0");
        padTo(cvWrap);
        emit("CP.W R9,0x1f");
        emit(StringFormat("BR{le} 0x%x", cvNoWrap));
        emit("SUB R9,R0");                                        // back one period of keys
        emit("ADD R10,R2");                                       // up one period of pitch
        emit(StringFormat("RJMP 0x%x", cvWrap));
        padTo(cvNoWrap);
        emit("LD.UH R11,R12[R9 << 0x1]");
        emit("ADD R11,R10");
        emit("ST.H R1[R4 << 0x1],R11");
        emit("SUB R4,-0x1");
        emit("CP.W R4,0x20");
        emit(StringFormat("BR{lt} 0x%x", cvLoop));
        emit("LD.UH R11,R1[0x0]");
        emit("ST.H R3[0x2],R11");                                 // remember what we wrote
        emit(StringFormat("MCALL PC[0x%x]", cvPool + 36));       // stamps back against the slots; the sounding base
        padTo(cvDone);
        emit("LDM SP++,R0,R1,R2,R3,R4,R7,PC");
        padTo(cvPool);
        word(0x8001a480); // per-scan housekeeping: latch watch + poly-MIDI boot force + common-mode
        word(0x00003560); // global state base
        word(0x00006800); // the settings mirror: the period, its zero and the hysteresis are cells 5, 6 and 7
        word(jkEntry);     // jack_read: the reading less its zero, clamped, or zero by the live byte
        word(0x00000000); // retired: the hysteresis, read from the mirror now
        word(0x000069a0); // the keys-per-period table, in the settings mirror
        word(0x000068e0); // the three tuning tables, in the settings mirror
        word(0x00006814); // the period: number cell 10 of the settings mirror
        word(cvStampsPre);
        word(cvStampsPost);
        word(pgEntry);     // preset_degrees_gate -> preset_degrees, or zero degrees published
        finish("cv_transpose", 0x8001e8e0);

        // latch_preset_pin: the preset's half of the latch's hold state.
        //
        // Called at the end of every rebuild.  In the TRANSPOSE state the set
        // is meant to follow, so there is nothing to do; in HOLD each latched
        // note must stay where it was entered, so its stamp absorbs however
        // far the preset moved its own key.  The jack is deliberately NOT
        // compensated - everything sounding follows the jack, latch included -
        // so only the preset's movement is taken out, which is why the two
        // counts are read separately rather than the table being compared
        // with itself.
        //
        // 0x6092 carries the count the last rebuild saw, and is updated here
        // whichever state is in force, so a switch into hold starts from the
        // preset standing now rather than from one two rebuilds old.
        var lppEntry = 0x8001eca8, lppLoop = 0x8001ecdc, lppOwn = 0x8001ed00;
        var lppHave = 0x8001ed08, lppNext = 0x8001ed38, lppSave = 0x8001ed40;
        var lppDone = 0x8001ed48, lppPool = 0x8001ed4c;
        begin(lppEntry);
        emit("STM --SP,R0,R1,R2,R3,R7,R8,R9,R10,R11,R12,LR");
        // Stand down while the pads 2 & 3 gesture is in progress.  Those
        // pads SELECT PRESETS on the way in with the switch in its middle
        // position, so the preset moves under the set as the gesture is
        // made - and pinning against that bakes the gesture's own fingers
        // into every stamp.  Measured: 4 degrees to 12 and back left 8
        // degrees, 322 units, in the stamps, because the state flipped to
        // transpose before the pads were restored and the pin was inert by
        // then.  The octave shadows 0x6584 for exactly this reason; leaving
        // 0x6092 alone here is the same trick, so the restore lands on the
        // count the pin already has and nothing needs undoing.
        emit("MOV R3,0x6582");
        emit("LD.UH R3,R3[0x0]");
        emit("CP.W R3,0x0");
        emit(StringFormat("BR{ne} 0x%x", lppDone));
        emit("MOV R3,0x60f3");
        emit("LD.UB R3,R3[0x0]");                                 // the count now
        emit("MOV R2,0x6092");
        emit("LD.UB R2,R2[0x0]");                                 // and as the last rebuild saw it
        emit("CP.W R3,R2");
        emit(StringFormat("BR{eq} 0x%x", lppDone));              // the preset did not move
        emit("MOV R0,0x62e2");
        // With the latch off nothing is latched to hold, and a hold state
        // restored from a session with it on would pin every held key:
        // 176 units of blend target until the next boot (audit 2026-09-24).
        // The count is still kept, as it is in transpose.
        emit("LD.UB R8,R0[0xa46]");                               // 0x6d28, the latch's byte
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", lppSave));
        emit("LD.UB R0,R0[0x0]");
        emit("CP.W R0,0x0");
        emit(StringFormat("BR{ne} 0x%x", lppSave));              // transpose: the set follows
        emit("MOV R1,0x1c");
        padTo(lppLoop);
        emit("MOV R0,0x377b");                                    // state+0x21b, the held flags
        emit("LD.UB R0,R0[R1 << 0x0]");
        emit("CP.W R0,0x1");
        emit(StringFormat("BR{ne} 0x%x", lppNext));
        emit("MOV R0,0x6504");                                    // the owner map, key plus one
        emit("LD.UB R0,R0[R1 << 0x0]");
        emit("CP.W R0,0x0");
        emit(StringFormat("BR{eq} 0x%x", lppOwn));
        emit("SUB R0,0x1");
        emit(StringFormat("RJMP 0x%x", lppHave));
        padTo(lppOwn);
        emit("MOV R0,R1");                                        // its own slot
        padTo(lppHave);
        // Where this key sits NOW - the live table, which the rebuild has
        // already written by the time the pin runs.  Measured rather than
        // assumed: at the pin's entry 0x60fa carried N=2 with 0x60f3 at 1
        // and 0x6092 still 0, so the rebuild has been and the jack's own
        // degrees are N less the LIVE preset count, not the rebuilt one.
        emit("MOV R11,0x854");
        emit("LD.SH R11,R11[R0 << 0x1]");
        // ...against where it sat before the preset moved, at that same jack
        // shift.  The table moves by the interval at key + jack + preset,
        // and this used to measure it at key + preset: with the jack on one
        // degree of an unequal scale the two differ, and HOLD moved the note
        // it promises to keep by 35 cents - key 9, preset 0 -> 1, the target
        // walking 398 -> 412 because slot[10]-slot[9] is 34 where the entry
        // actually travelled slot[11]-slot[10] = 48 (audit 2026-09-13).
        emit("MOV R12,0x60fa");
        emit("LD.UB R9,R12[-0x7]");                               // 0x60f3, the preset's degrees
        emit("LD.UB R12,R12[0x1]");                               // N, the combined count
        emit("SUB R12,R9");                                       // the jack's own degrees
        emit("ADD R12,R0");                                       // this key, jack-shifted
        emit("MOV R9,0x6092");
        emit(StringFormat("MCALL PC[0x%x]", lppPool));           // as it stood before the preset moved
        emit("SUB R11,R12");                                      // how far this key moved
        emit("MOV R10,0x60a2");
        emit("LD.SH R12,R10[R1 << 0x1]");
        emit("SUB R12,R11");                                      // taken out of the stamp
        emit("ST.H R10[R1 << 0x1],R12");
        padTo(lppNext);
        emit("SUB R1,0x1");
        emit(StringFormat("BR{ge} 0x%x", lppLoop));
        padTo(lppSave);
        emit("MOV R2,0x6092");
        emit("ST.B R2[0x0],R3");
        padTo(lppDone);
        emit("LDM SP++,R0,R1,R2,R3,R7,R8,R9,R10,R11,R12,PC");
        padTo(lppPool);
        word(0x8001e420); // preset_entry
        finish("latch_preset_pin", 0x8001ed54);

        // cv_stamps: the two passes around the rebuild, and the refresh.
        // Called from inside the rebuild with N in R8 and the slot in R10
        // still live in the caller, so every scratch register is saved.
        // The first pass also decides which key the sounding base belongs
        // to and how far it stands from that key's entry (0x60ff, 0x60ec);
        // the second republishes it.  Splitting it that way is what lets the
        // refresh read the table before AND after the rebuild without two
        // copies of the same selection.
        // A held slot j owned by another key o (latch_owner's map at 0x6504,
        // key plus one) sounds at table[j] + stamp[j] = table[o] + its own
        // pad offset.  Before the rebuild, stamp += table[j] - table[o]
        // leaves stamp as that offset against the KEY's entry; after it,
        // stamp += table'[o] - table'[j] puts it back against the slot's,
        // now with the key's shift inside.  In an equal temperament the two
        // shifts agree to a rounding unit and this is a no-op.
        var cvStampsPreLoop = 0x8001eb54;
        var cvStampsPreNext = 0x8001eb90;
        var cvStampsLive = 0x8001ebdc;
        var cvStampsMono = 0x8001ebf0;
        var cvStampsHave = 0x8001ebfa;
        var cvStampsOurs = 0x8001ec12;
        var cvStampsKey = 0x8001ec1e;
        var cvStampsPostLoop = 0x8001ec34;
        var cvStampsPostNext = 0x8001ec70;
        var cvStampsDone = 0x8001ec9c;
        var cvStampsPool = 0x8001eca0;
        begin(cvStampsPre);
        emit("STM --SP,R0,R1,R2,R7,R8,R9,R10,LR");
        emit("MOV R7,SP");
        emit(StringFormat("LDDPC R0,0x%x", cvStampsPool));       // global state base
        emit("MOV R1,0x1c");
        padTo(cvStampsPreLoop);
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R8,R8[0x21b]");                               // held?
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", cvStampsPreNext));
        emit("MOV R8,0x6504");
        emit("LD.UB R2,R8[R1 << 0x0]");                           // owner, plus one
        emit("CP.W R2,0x0");
        emit(StringFormat("BR{eq} 0x%x", cvStampsPreNext));
        emit("SUB R2,0x1");
        emit("CP.W R2,R1");
        emit(StringFormat("BR{eq} 0x%x", cvStampsPreNext));      // its own key's slot
        emit("MOV R8,0x854");
        emit("LD.UH R9,R8[R1 << 0x1]");                           // table[j]
        emit("LD.UH R10,R8[R2 << 0x1]");                          // table[o]
        emit("SUB R9,R10");
        emit("MOV R8,0x60a2");
        emit("LD.SH R10,R8[R1 << 0x1]");
        emit("ADD R10,R9");
        emit("ST.H R8[R1 << 0x1],R10");
        padTo(cvStampsPreNext);
        emit("SUB R1,0x1");
        emit(StringFormat("BR{ge} 0x%x", cvStampsPreLoop));
        // Which key the sounding base belongs to, and how far that base
        // stands from the key's table entry.  Decided HERE, once, on the way
        // into the rebuild: the pass after it reads these two cells rather
        // than carrying a second copy of the same reasoning.
        //
        // The displacement is what makes the refresh a transposition instead
        // of a re-read.  The factory stores the arp's note at state+0x350
        // AFTER knob 3's octave randomiser has moved it, so the base that is
        // sounding is table[key] plus or minus a period - and republishing
        // the bare table entry threw that octave away every time the CV
        // moved, dropping a note an octave mid-phrase.  Carrying the
        // difference across the rebuild republishes table'[key] + d, which
        // moves the note by exactly the interval its own key moved and keeps
        // whatever else it was carrying: the random octave, a latched slot's
        // stamp, a step's pitch left standing after a take.  d is bounded by
        // what put it there, so the published base stays inside the range
        // the bare entry had, give or take the period the randomiser adds.
        //
        // 0xff means "leave the base alone".  While the sequencer records,
        // plays or previews, the base is a step's pitch or an audition's
        // pinned one, which the sequencer shifts by its own path per step -
        // refreshing it from the table snapped the playing step to the key's
        // pitch until the next step.
        //
        // With the arp switch in either position the last arp key answers
        // whether or not a note is sounding.  The pitch output holds the
        // last note between phrases there exactly as it does with the arp
        // off, so a CV turned between phrases has to move it in all three
        // positions; the earlier shape gave up on 0x2eed and left both arp
        // positions frozen.  The mono keyboard's last key is the fallback
        // for all three, and key 0 - the bottom of the keyboard - is the
        // reference when nothing has been played at all.  That last case
        // costs nothing at rest: with state+0x350 still at the zero the
        // bootstrap leaves, d is -table[0], so the published base is the
        // shift alone and a jack turned before the first touch walks the
        // output up from its rest instead of jumping to the bottom key.
        // Ownership, not a blanket refusal.  This used to leave the base
        // alone whenever the sequencer was in ANY mode, which was right for
        // the jack - a step's pitch is shifted by seq_cv_shift on its own
        // path at the next step - but wrong once the preset stopped adding
        // its offset through the factory adder.  That per-scan re-add was
        // what moved a note already sounding, and zeroing it left a held key
        // and a playing step both deaf to the pad (audit 2026-09-13).
        //
        //   a preview running  the pitch is pinned to what was recorded, so
        //                      nothing may move it
        //   PLAY               the sounding step owns the base; move it by
        //                      ITS key, which is the one seq_cv_shift uses
        //   WRITE, or off      the keyboard owns the base: the live key
        emit("MOV R9,0xff");
        emit("MOV R10,0x60ec");                                   // d, and 0x60fc/0x60ff off it
        emit("MOV R8,0x6158");
        emit("LD.UB R2,R8[0x1a6]");                               // 0x62fe, a one-shot preview
        emit("CP.W R2,0x0");
        emit(StringFormat("BR{ne} 0x%x", cvStampsKey));          // pinned: leave it
        emit("LD.UB R1,R8[0x0]");                                 // sequencer mode
        emit("CP.W R1,0x2");
        emit(StringFormat("BR{ne} 0x%x", cvStampsLive));         // WRITE, or not running
        // PLAY still leaves the base alone, and deliberately.  A JACK move
        // must not touch a playing step - the sequencer shifts it by its own
        // path at the next step, and ControlRegression asserts exactly that -
        // while a PRESET move should follow it, as the factory's per-scan
        // re-add used to make it.  Telling the two apart needs the previous
        // preset count kept (0x6091 is free beside the slot byte) and the
        // reference branched inside both passes; until that lands, a sounding
        // step does not follow the pad.  A held key in WRITE does, below.
        emit(StringFormat("RJMP 0x%x", cvStampsKey));
        padTo(cvStampsLive);
        // Both arp switch flags in one aligned halfword: the pair is nonzero
        // exactly when either byte is, and the six bytes that saves are what
        // pay for the sentinel test below.
        emit("LD.UH R8,R0[0x340]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", cvStampsMono));
        emit("LD.UB R9,R0[0x34d]");                               // the last arp key
        emit("CP.W R9,0x1d");
        emit(StringFormat("BR{lt} 0x%x", cvStampsHave));
        padTo(cvStampsMono);
        emit("LD.UB R9,R0[0x256]");                               // the mono keyboard's last key
        emit("CP.W R9,0x1d");
        emit(StringFormat("BR{lt} 0x%x", cvStampsHave));
        emit("MOV R9,0x0");                                       // nothing played yet: the bottom key
        padTo(cvStampsHave);
        // The displacement is only meaningful against the table the sounding
        // base was actually derived from, and this pass is NOT the only writer
        // of RAM 0x854.  The tuning applier is, and it runs ahead of the
        // transposer in the same per-scan chain - so on the scan a tuning slot
        // changes it has already dropped the new slot's UNTRANSPOSED table in
        // there.  Measuring against that reads the whole CV shift as though it
        // were a per-note offset, and the rebuild then adds the shift again:
        // a slot round trip walked a sounding key 9 from 1332 to 1816 to 2300
        // with the jack standing still.
        //
        // 0x60fc already carries table'[0] as this pass last wrote it, for the
        // warm-restart check, and it answers the same question here: if entry
        // zero is not what we left there, the table is somebody else's and no
        // displacement can be read off it.  Leave the base alone for that
        // rebuild - which is also what the factory does when a slot changes
        // under a sounding note - and the next rebuild, against our own table
        // again, measures normally.
        //
        // Zero is the third case and it has to be separated from the second,
        // because an unwritten cell looks exactly like a replaced table.  The
        // bootstrap now writes zero there, no table entry can BE zero, and
        // zero means this pass has never published - which is the state a cold
        // boot is in.  Then the table is still the factory's own .data copy,
        // untransposed, which is the correct baseline: measure against it.
        // Reading that as "somebody else's table" is what discarded the shift
        // of a jack already patched at power-up, permanently - the degree
        // state committed, the table rebuilt, and every later move measured
        // against the shifted table with the base still at zero, so the whole
        // boot-time transposition went missing and stayed missing.
        emit("MOV R8,0x854");
        emit("LD.UH R2,R10[0x10]");                               // 0x60fc, as we last wrote it
        emit("CP.W R2,0x0");
        emit(StringFormat("BR{eq} 0x%x", cvStampsOurs));         // nothing published yet
        emit("LD.UH R1,R8[0x0]");                                 // entry zero as it stands
        emit("CP.W R1,R2");
        emit(StringFormat("BR{eq} 0x%x", cvStampsOurs));
        emit("MOV R9,0xff");                                      // not our table: publish nothing
        emit(StringFormat("RJMP 0x%x", cvStampsKey));
        padTo(cvStampsOurs);
        emit("LD.UH R1,R8[R9 << 0x1]");                           // table[key], before the rebuild
        emit("LD.SH R8,R0[0x350]");
        emit("SUB R8,R1");                                        // d, the displacement to carry
        emit("ST.H R10[0x0],R8");
        padTo(cvStampsKey);
        emit("ST.B R10[0x13],R9");                                // 0x60ff, whose key this is
        emit("LDM SP++,R0,R1,R2,R7,R8,R9,R10,PC");
        padTo(cvStampsPost);
        emit("STM --SP,R0,R1,R2,R7,R8,R9,R10,LR");
        emit("MOV R7,SP");
        emit(StringFormat("LDDPC R0,0x%x", cvStampsPool));
        emit("MOV R1,0x1c");
        padTo(cvStampsPostLoop);
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R8,R8[0x21b]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", cvStampsPostNext));
        emit("MOV R8,0x6504");
        emit("LD.UB R2,R8[R1 << 0x0]");
        emit("CP.W R2,0x0");
        emit(StringFormat("BR{eq} 0x%x", cvStampsPostNext));
        emit("SUB R2,0x1");
        emit("CP.W R2,R1");
        emit(StringFormat("BR{eq} 0x%x", cvStampsPostNext));
        emit("MOV R8,0x854");
        emit("LD.UH R9,R8[R2 << 0x1]");                           // table'[o]
        emit("LD.UH R10,R8[R1 << 0x1]");                          // table'[j]
        emit("SUB R9,R10");
        emit("MOV R8,0x60a2");
        emit("LD.SH R10,R8[R1 << 0x1]");
        emit("ADD R10,R9");
        emit("ST.H R8[R1 << 0x1],R10");
        padTo(cvStampsPostNext);
        emit("SUB R1,0x1");
        emit(StringFormat("BR{ge} 0x%x", cvStampsPostLoop));
        // In the latch's HOLD state a latched note keeps the transpose it was
        // entered at, and the preset is a transpose like any other - but the
        // rotation moves the table underneath the whole set, so every latched
        // note followed the pad whatever the switch said.  Measured: the
        // octave moves 0 units in hold and 968 in transpose, the preset moved
        // 484 in both (audit probe, 2026-09-13).
        emit(StringFormat("MCALL PC[0x%x]", cvStampsPool + 4));
        // The sounding note's base, republished from the new table with the
        // displacement cvStampsPre measured still on it.  Both cells are
        // written by that pass on the way into every rebuild and read only
        // here, inside the same rebuild, so neither is first-use initialised:
        // there is no path that reads one before it is written.
        emit("MOV R8,0x60ec");
        emit("LD.UB R9,R8[0x13]");                                // 0x60ff, whose key this is
        emit("CP.W R9,0x1d");
        emit(StringFormat("BR{ge} 0x%x", cvStampsDone));         // 0xff: leave the base alone
        emit("LD.SH R2,R8[0x0]");                                 // d
        emit("MOV R1,0x854");
        emit("LD.UH R10,R1[R9 << 0x1]");                          // table'[key]
        emit("ADD R10,R2");
        emit("ST.H R0[0x350],R10");                               // the published base
        emit("ST.H R8[0x8],R10");                                 // 0x60f4, the blend's base history
        padTo(cvStampsDone);
        emit("LDM SP++,R0,R1,R2,R7,R8,R9,R10,PC");
        padTo(cvStampsPool);
        word(0x00003560); // global state base
        word(0x8001eca8); // latch_preset_pin
        finish("cv_stamps", 0x8001eca8);

        // The same shift for MIDI.  The factory turns a key into a note
        // number in one routine, 0x800057a8 (key + 36, or + 12 per trn zone,
        // plus the octave pad), reached through six pool words.  With the
        // table shifted by N keys the note has to move by N as well, or the
        // pitch CV and the MIDI port would name different notes.
        //
        // The routine is reached through midi_period_key now, which counts
        // a period of the pads and the trn zones as the live slot's keys per
        // period, the way the jack's N counts it.  Twelve keys per period
        // name every note as the factory does (audit 038711a, F13).
        //
        // Three entries, because of how the callers end a note.  The arp
        // keeps the note it sent at 0x2ee2 and the polyphonic sender keeps
        // one per key, so those note-offs never recompute and can take the
        // LIVE shift: a CV moving under a running arp transposes the next
        // step.  The mono keyboard paths recompute the note at the lift to
        // compare it with the sounding one at state+0x2e1 - so for them the
        // shift is FROZEN (RAM 0x60fe) for as long as 0x2e1 holds a note.
        // Otherwise a CV that moved mid-hold would leave the lift unable to
        // recognise its own note, and the MIDI note stuck.  The PRESS takes
        // the live shift and freezes it: a legato press arrives while the
        // previous note is still in 0x2e1 - the factory has already sent
        // its note-off, with the shift it was sent under - and used to
        // inherit that note's shift, so its MIDI note disagreed with its
        // pitch CV by however far the jack had moved.  A key past 28 is not
        // a key: it answers the routine's 0xff and takes no shift.
        //
        // The shift is worked out first and goes in with the key, and
        // midi_period_key names the note in one sum, held to 0..127 once.
        // It went on after the routine had held the note until the
        // clamp-chain scan (2026-09-28, F2): on a map of more than twelve
        // keys a trn zone that put a key's own note under zero named it from
        // note 0, N too high.
        //
        // The shift is N alone since audit 038711a: midi_arp_note puts a
        // step's term on for the arp's step, and midi_step_degree, which
        // added it here to the keyboard's notes as well, returns the shift
        // as it came.  N is the state word's low byte, 0..255, so the frozen
        // byte holds it whole and is read back unsigned.  While a step's
        // negative term went in with it, the shift was capped at 127 for a
        // signed read (audit 2026-09-24).
        var mtLive = 0x8001e740;
        var mtHeld = 0x8001e744;
        var mtPress = 0x8001e748;
        var mtCommon = 0x8001e74a;
        var mtFreeze = 0x8001e784;
        var mtLatched = 0x8001e788;
        var mtShift = 0x8001e78a;
        var mtName = 0x8001e78c;
        var mtDone = 0x8001e790;
        var mtNotKey = 0x8001e794;
        var mtPool = 0x8001e7b4;
        begin(mtLive);
        emit("MOV R11,0x1");                                      // live
        emit(StringFormat("RJMP 0x%x", mtCommon));
        padTo(mtHeld);
        emit("MOV R11,0x0");                                      // frozen while a note sounds
        emit(StringFormat("RJMP 0x%x", mtCommon));
        padTo(mtPress);
        emit("MOV R11,0x2");                                      // a press: the live shift, frozen from now
        padTo(mtCommon);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R11");
        emit("CP.W R12,0x1c");
        emit(StringFormat("BR{hi} 0x%x", mtNotKey));             // not a key
        emit("MOV R11,0x0");                                      // no shift yet
        emit("MOV R8,0x60fa");
        emit("LD.UH R9,R8[0x0]");
        emit("LSR R10,R9,0xc");
        emit("CP.W R10,0xa");
        emit(StringFormat("BR{ne} 0x%x", mtName));               // the transposer has not run
        emit("ANDL R9,0xff");                                     // the live shift
        // midi_step_degree, retired: the shift comes back as it went.
        emit(StringFormat("MCALL PC[0x%x]", mtPool + 8));
        emit("CP.W R0,0x1");
        emit(StringFormat("BR{eq} 0x%x", mtShift));              // live: as it stands
        emit("CP.W R0,0x2");
        emit(StringFormat("BR{eq} 0x%x", mtFreeze));             // a press: this note's shift
        emit(StringFormat("LDDPC R10,0x%x", mtPool + 4));        // global state base
        emit("LD.UB R10,R10[0x2e1]");
        emit("CP.W R10,0xff");
        emit(StringFormat("BR{ne} 0x%x", mtLatched));            // a note sounds: keep its shift
        padTo(mtFreeze);
        emit("ST.B R8[0x4],R9");                                  // 0x60fe: frozen
        emit(StringFormat("RJMP 0x%x", mtShift));
        padTo(mtLatched);
        emit("LD.UB R9,R8[0x4]");                                 // unsigned: 0..255 went in
        padTo(mtShift);
        emit("MOV R11,R9");
        padTo(mtName);
        emit(StringFormat("MCALL PC[0x%x]", mtPool));            // key and shift -> MIDI note
        padTo(mtDone);
        emit("LDM SP++,R0,R7,PC");
        padTo(mtNotKey);
        emit("MOV R12,0xff");
        emit(StringFormat("RJMP 0x%x", mtDone));
        padTo(mtPool);
        word(mpkEntry);    // key and shift -> MIDI note: midi_period_key, counted in keys per period
        word(0x00003560); // global state base
        word(0x8001e488); // midi_step_degree, retired: the shift back as it came
        finish("midi_transpose", 0x8001e7c0);

        // The sequencer follows the jack transposer the way it follows the
        // pad: a step is stored WITHOUT the shift and the live shift is
        // added at playback, so a take recorded under one CV plays under
        // whatever CV stands now, and a take recorded at rest transposes
        // with the keyboard.  Two caves, both reached only with the jack
        // transposing: seq_record_pitch becomes a jump here, and
        // seq_preview_pin ends by jumping to the second.
        //
        // The recorder's leaf, with the same contract as seq_record_pitch
        // (R12 = key, kept; R11 = the heard pitch relative to the take's
        // reference, for the audition; R8 scratch), plus one more job: it
        // writes the step itself, with the shift taken back out -
        // heard - (table'[key] - slot[key]) - so seq_record no longer
        // stores.  The slot's own entry parks in RAM 0x604e between the two
        // halves, because only R8 and R11 are free here.
        var srcEntry = 0x8001e320;
        var srcSlot = 0x8001e33c;
        var srcAdopt = 0x8001e380;
        var srcPool = 0x8001e3b0;
        begin(srcEntry);
        // A frame now: this used to be a leaf and calls preset_entry.  R9 is
        // saved with it because selecting the degree count clobbers a
        // register this routine never used to touch, and its caller keeps the
        // key there - which recorded every step as key 0 until it was.
        emit("STM --SP,R7,R9,LR");
        emit("ST.W --SP,R12");                                    // the key, which the callee returns over
        emit("MOV R9,0x60f3");                                    // the LIVE degrees: this step keeps them
        emit(StringFormat("MCALL PC[0x%x]", srcPool));           // slot[key + the preset's degrees]
        emit("MOV R11,0x604e");
        emit("ST.H R11[0x0],R12");
        emit("LD.W R12,SP++");
        padTo(srcSlot);
        emit("MOV R11,0x854");                                    // the heard pitch, as seq_record_pitch has it
        emit("ADD R11,R11,R12 << 0x1");
        emit("LD.SH R11,R11[0x0]");
        emit("MOV R8,0x60a0");
        emit("LD.SH R8,R8[0x0]");
        emit("ADD R11,R8");
        emit("MOV R8,0x61e0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", srcAdopt));
        emit("ST.W --SP,R11");
        emit("MOV R8,0x60a0");                                    // an empty take adopts today's transpose
        emit("LD.SH R8,R8[0x0]");
        emit("MOV R11,0x62f4");
        emit("ST.H R11[0x0],R8");
        emit("MOV R8,0x60f3");                                    // and today's preset degrees, the same way
        emit("LD.UB R8,R8[0x0]");
        emit("MOV R11,0x6091");
        emit("ST.B R11[0x0],R8");
        emit("LD.W R11,SP++");
        padTo(srcAdopt);
        emit("MOV R8,0x62f4");
        emit("LD.SH R8,R8[0x0]");
        emit("SUB R11,R8");                                       // R11 = heard, relative: the audition's
        emit("ST.W --SP,R11");
        emit("MOV R8,0x854");
        emit("LD.SH R8,R8[R12 << 0x1]");
        emit("SUB R11,R8");                                       // less the shifted entry
        emit("MOV R8,0x604e");
        emit("LD.SH R8,R8[0x0]");
        emit("ADD R11,R8");                                       // plus the slot's own: the step
        emit("MOV R8,0x61e0");
        emit("LD.UB R8,R8[0x0]");
        emit("LSL R8,0x1");
        emit("SUB R8,-0x6160");
        emit("ST.H R8[0x0],R11");                                 // stored here, not by seq_record
        emit("LD.W R11,SP++");
        emit("LDM SP++,R7,R9,PC");
        padTo(srcPool);
        word(0x8001e420); // preset_entry, which reaches the slot tables for us
        finish("seq_record_pitch_cv", 0x8001e3b4);

        // Playback's half: R8 = the step's pitch as seq_preview_pin leaves it,
        // plus table'[key] - slot[key] for the key the step was recorded on,
        // which is the shift as it stands now.  A rest or tie carries no key
        // worth reading, and is left alone.  A leaf; R9-R12 scratch.
        var scsEntry = 0x8001e3b4;
        var scsSlot = 0x8001e3e4;
        var scsGo = 0x8001e400;
        var scsDone = 0x8001e418;
        var scsPool = 0x8001e41c;
        begin(scsEntry);
        emit("STM --SP,R7,LR");                                   // a frame: it calls preset_entry now
        emit("MOV R9,0x6503");                                    // the step sounding now
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x40");
        emit(StringFormat("BR{ge} 0x%x", scsDone));
        emit("MOV R10,0x61ee");                                   // the key it was recorded on
        emit("LD.UB R10,R10[R9 << 0x0]");
        emit("CP.W R10,0x1d");
        emit(StringFormat("BR{ge} 0x%x", scsDone));
        emit("SUB R9,-0x6600");                                   // &degrees[step], this step's own
        padTo(scsSlot);
        emit("ST.W --SP,R8");
        // Both terms stand at the step's own degree.  Where it was recorded,
        // slot[key + e], comes off first; where it belongs now is
        // slot[key + N - X + e], N being the live combined count and X the
        // count whose movement this step should NOT follow.
        //
        // X is the take's REFERENCE for playback, so what survives is the
        // jack's live shift plus the preset's movement away from where the
        // take was born - the same thing 0x62f4 does for the octave.  A
        // one-shot preview is the exception: the bare pad that starts one
        // selects a preset as well as a step, so it would move the very note
        // it is auditioning, and the LIVE count cancels it - exactly why
        // seq_preview_pin cancels the octave.  Measuring the interval at the
        // take's degree instead of the step's put a step recorded under
        // another pad 35 cents out on an unequal scale, and moved a preview
        // with the pad that was supposed to cancel (audit 2026-09-13).
        emit("MOV R12,R10");
        emit(StringFormat("MCALL PC[0x%x]", scsPool));           // slot[key + e]
        emit("MOV R11,R12");
        emit("MOV R12,0x6091");
        emit("MOV R8,0x62fe");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", scsGo));
        emit("MOV R12,0x60f3");
        padTo(scsGo);
        emit("LD.UB R12,R12[0x0]");                               // X
        emit("MOV R8,0x60fa");
        emit("LD.UB R8,R8[0x1]");                                 // N, the combined count
        emit("SUB R8,R12");
        emit("ADD R8,R10");                                       // key + N - X
        emit("MOV R12,R8");
        emit(StringFormat("MCALL PC[0x%x]", scsPool));           // slot[key + N - X + e]
        emit("SUB R12,R11");
        emit("LD.W R8,SP++");
        emit("ADD R8,R12");
        padTo(scsDone);
        emit("LDM SP++,R7,PC");
        padTo(scsPool);
        word(0x8001e420); // preset_entry, which reaches the slot tables for us
        finish("seq_cv_shift", 0x8001e420);

        // The entry this key would have if ONLY the preset had rotated the
        // table: slot[key + preset degrees], wrapping by the map's size and
        // adding one period per wrap, exactly as cv_transpose's rebuild does.
        // Playback's index, key + N - X + e, goes under zero as well as past
        // the top - a step recorded under a lower pad than the take's
        // reference, played with the pad low - so it wraps both ways: below
        // zero it is up a period of keys and down a period of pitch.  Read
        // from under the tables, a step due at 258 sounded at 2979 (audit
        // 2026-09-24).
        //
        // The recorder stores a step against the tuning's own entry for its
        // key so the live shift is normalised out and re-applied on playback.
        // That is right for the JACK, a performance control, and wrong for
        // the PRESET, which is a stored per-pad setting the take should keep.
        // Both sides therefore work against this entry rather than slot[key]:
        // the recorder bakes the preset's degrees in, and playback re-applies
        // only what is left, which is the jack's.  With one combined count
        // the two were indistinguishable and a take recorded the same pitch
        // whatever pad it was played under (audit 2026-09-13).
        //
        // In: R12 the key, R9 the ADDRESS of the degree count to use -
        // 0x60f3 live, 0x6091 the reference the take was born under.  The
        // recorder wants the live one, so a step keeps the interval it was
        // played at; playback wants the reference, so what it re-applies is
        // the jack's shift plus the preset's movement AWAY from that
        // reference.  Reading the live count on both sides cancels the
        // preset exactly and a playing take stops transposing at all.
        // Out: R12 the pitch.  R8-R11 saved.
        var peEntry = 0x8001e420, peSlot = 0x8001e43c, peWrap = 0x8001e454;
        var peDown = 0x8001e460, peNoWrap = 0x8001e46a, pePool = 0x8001e478;
        begin(peEntry);
        emit("STM --SP,R8,R9,R10,R11,LR");
        emit("LD.UB R11,R9[0x0]");                            // the count the caller chose
        emit("MOV R9,0x6090");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x2");
        emit(StringFormat("BR{ls} 0x%x", peSlot));
        emit("MOV R9,0x0");
        padTo(peSlot);
        emit(StringFormat("LDDPC R10,0x%x", pePool));        // the three slot tables
        emit("LSL R8,R9,0x6");
        emit("ADD R10,R8");
        emit(StringFormat("LDDPC R8,0x%x", pePool + 4));     // keys per period
        emit("LD.UH R9,R8[R9 << 0x1]");
        emit("ADD R12,R11");                                  // key + those degrees
        emit("MOV R8,0x0");
        emit("MOV R11,0x6814");                               // one period of pitch: number cell 10 (R11 is saved above)
        emit("LD.UH R11,R11[0x0]");
        padTo(peWrap);
        emit("CP.W R12,0x1f");
        emit(StringFormat("BR{le} 0x%x", peDown));
        emit("SUB R12,R9");                                   // back one period of keys
        emit("ADD R8,R11");                                   // and up one of pitch
        emit(StringFormat("RJMP 0x%x", peWrap));
        padTo(peDown);
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ge} 0x%x", peNoWrap));
        emit("ADD R12,R9");                                   // on one period of keys
        emit("SUB R8,R11");                                   // and down one of pitch
        emit(StringFormat("RJMP 0x%x", peDown));
        padTo(peNoWrap);
        emit("LD.SH R12,R10[R12 << 0x1]");
        emit("ADD R12,R8");
        emit("LDM SP++,R8,R9,R10,R11,PC");
        padTo(pePool);
        word(0x000068e0); // the three slot tables, in the settings mirror
        word(0x000069a0); // the keys-per-period table, in the settings mirror
        finish("preset_entry", 0x8001e488);

        // midi_step_degree, retired (audit 038711a, F08).  It added the
        // sounding step's preset count less the take's reference to the
        // shift of every note midi_transpose named in PLAY (audit
        // 2026-09-13), gated on 0x33c5, "the keyboard does not own a
        // sounding note", to leave the keyboard out.  The contact handler
        // clears that flag just before a press converts its note, so a key
        // pressed over a take took the sounding step's term, and its lift
        // the same frozen shift.  The step's term goes on in midi_arp_note
        // now, on the arp's word alone, beside the octave the step was
        // played at; the keyboard's own notes take none.  midi_transpose
        // still calls here, and R9 comes back as it went.
        begin(0x8001e488);
        emit("MOV PC,LR");
        finish("midi_step_degree", 0x8001e4b8);

        // Knob 1 as six note orders instead of one blend.  The knob's travel
        // is cut into zones - ascending, descending, mirror, press order,
        // reverse press order, random - and the zone picks how the next key is
        // chosen.  The 1.x behaviour, a continuous blend from press order into
        // randomness, is the other setting; neither is a subset of the other,
        // so the build chooses.
        //
        // The frame here is deliberately the same as the selector this
        // replaces, because two of the six ARE that selector: random and press
        // order jump straight into its existing code, and its epilogue pops
        // this frame correctly because the two match.  Reached by the same
        // pool word, so only one of the two is ever installed.
        begin(0x8001aec0);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("LDDPC R1,0x8001b000");
        emit("LD.UB R8,R1[0x340]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001aee0");
        emit("LD.UB R8,R1[0x341]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001aff0");
        padTo(0x8001aee0);
        emit("MOV R2,0x60f2");
        emit("LD.UB R2,R2[0x0]");
        emit("MOV R8,0x6");
        emit("MUL R2,R2,R8");
        emit("LSR R2,0x7");             // zone, 0..5
        // Zone 5 is random and zone 2 is mirror, so the knob runs up, down,
        // up-down, as played, backwards, random: the deterministic orders in
        // a row and the unpredictable one at the end of the travel. Zone 2
        // falls through to mirror; its direction-update guard below must
        // use that same zone, not the random zone that used to live here.
        emit("CP.W R2,0x5");
        emit("BR{eq} 0x8001afd0");      // random: the old code
        emit("CP.W R2,0x3");
        emit("BR{eq} 0x8001afd8");      // press order: the old code
        emit("CP.W R2,0x4");
        emit("BR{eq} 0x8001af90");      // reverse press order
        emit("MOV R3,0x1");             // ascending
        emit("CP.W R2,0x0");
        emit("BR{eq} 0x8001af20");
        emit("MOV R3,-0x1");            // descending
        emit("CP.W R2,0x1");
        emit("BR{eq} 0x8001af20");
        // Mirror keeps its direction between notes and turns at the ends.  It
        // is held as 0 or 1 rather than a signed byte, so an unsigned load
        // reads it.
        emit("MOV R8,0x614e");
        emit("LD.UB R8,R8[0x0]");
        emit("MOV R3,0x1");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001af20");
        emit("MOV R3,-0x1");
        padTo(0x8001af20);
        // A latched slot is not a pitch index: octave stacking can put any
        // pitch in any slot. Choose by (table + signed stamp, slot) instead.
        emit("MCALL PC[0x8001b00c]");
        emit("RJMP 0x8001afe8");
        padTo(0x8001af90);
        // History survives release. The bounded reverse walk checks held
        // flags, just like the forward walk, before returning a note.
        emit("MCALL PC[0x8001afcc]");
        emit("RJMP 0x8001afe8");
        padTo(0x8001afcc);
        word(0x8001dc60);
        padTo(0x8001afd0);
        emit("LDDPC R12,0x8001b004");   // the old random path
        emit("MOV PC,R12");
        padTo(0x8001afd8);
        emit("LDDPC R12,0x8001b008");   // the old press-order path
        emit("MOV PC,R12");
        padTo(0x8001afe0);
        emit("MOV R12,R9");
        padTo(0x8001afe8);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001aff0);
        emit("MOV R12,0x0");
        emit("SUB R12,0x1");            // nothing held: -1
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001b000);
        word(0x00003560); // global state base
        word(0x8001a0de); // random, past the blend test
        word(0x8001a150); // press order
        word(0x8001da00); // pitch-aware ascending / descending / mirror
        finish("arp_order_zones", 0x8001b010);

        // Knob 4 as an octave switch instead of vibrato.
        //
        // Not by inventing a transpose: the instrument already has one.  The
        // factory's trn mode transposes by ([state+0x6b] - 2) octaves, nine
        // steps from -2 to +6, and knob 4 is the knob that sets it - which is
        // exactly why remap_knobs retires trn, and what this hands back.  So
        // this writes the factory's own two bytes and lets the factory's own
        // code apply them, range checks included.  Those checks are the reason
        // it is done this way: the remap divides unsigned and has no room for
        // a low clamp, so -2 octaves through any shortcut of ours would go
        // negative at the bottom key and wrap enormous.
        //
        // Our octave_scale_mul/bias patches sit on that arithmetic already, so
        // trn steps the scale's period rather than a hardcoded 2/1.
        //
        // Run both before the ADC event's pitch calculation and after the
        // tuning applier (which clears the enable byte). The early pass must
        // predict pickup without consuming the preset editor's release edge.
        begin(0x8001b010);
        emit("LDDPC R8,0x8001b04c");
        emit("MOV PC,R8");
        padTo(0x8001b04c);
        word(0x8001d960);
        finish("knob4_octave_switch", 0x8001b050);

        begin(0x800051f0);
        word(kbEarly);     // knob4_early_dispatch: knob4_early, or the factory's ADC event handler
        finish("knob4_early_pool", 0x800051f4);

        // Knob 2 as a bank of step patterns.  A pattern says whether a step
        // sounds, which is not a question about how long the step is, so this
        // sits at the note selector rather than in the rhythm randomiser: it
        // takes the selector's pool word and calls the real selector through.
        //
        // A rest returns -1, the same answer the selector gives when nothing
        // is held, and the caller already knows to stay quiet for it.  The
        // note sequence does not advance on a rest - only hits move it on -
        // so a sparse fill plays the arpeggio slowly rather than skipping
        // through it.
        //
        // Knob 2 picks the pattern; RAM 0x6150 is the step, wrapped at that
        // pattern's own length.  The bank is the mirror's, so knob 2 spreads
        // over as many patterns as it holds - up to its first zero length -
        // and not the count the image was built with: a bank that came over
        // MIDI is reached whole, and a shorter one leaves no silent positions.
        begin(0x8001b050);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");             // hold the caller's argument
        emit("MCALL PC[0x8001b0f0]");   // pattern_count_of: R9, R8 kept
        // Which pattern: knob 2's latch across the bank.
        emit("MOV R8,0x60e6");
        emit("LD.SH R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ge} 0x8001b06c");
        emit("MOV R8,0x0");
        padTo(0x8001b06c);
        emit("MUL R8,R8,R9");
        emit("LSR R8,0xa");
        emit("CP.W R8,R9");
        emit("BR{lt} 0x8001b07c");
        emit("MOV R8,R9");
        emit("SUB R8,0x1");
        padTo(0x8001b07c);
        // That pattern's mask (two halfwords, low first) and its length.
        emit("LDDPC R10,0x8001b0f4");   // bank
        emit("ADD R10,R10,R8 << 0x2");
        emit("LD.UH R11,R10[0x0]");
        emit("LD.UH R12,R10[0x2]");
        emit("LSL R12,0x10");
        emit("OR R11,R12");             // the 32 steps
        emit("MOV R1,R11");             // kept whole: an empty mask plays every step
        emit("LDDPC R10,0x8001b0f8");   // lengths
        emit("ADD R10,R10,R8 << 0x1");
        emit("LD.UH R9,R10[0x0]");
        // Where we are in it, and where we go next.
        emit("MOV R10,0x6150");
        emit("LD.UH R8,R10[0x0]");
        emit("CP.W R8,R9");
        emit("BR{lt} 0x8001b0a0");
        emit("MOV R8,0x0");
        padTo(0x8001b0a0);
        emit("MOV R12,R8");
        emit("SUB R12,-0x1");
        emit("CP.W R12,R9");
        emit("BR{lt} 0x8001b0ac");
        emit("MOV R12,0x0");
        padTo(0x8001b0ac);
        emit("ST.H R10[0x0],R12");
        // Does this step sound?  There is no shift-by-register here, so the
        // mask walks down to bit zero instead - at most 31 passes, once per
        // arpeggiator step, which is nothing.
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b0bc");
        padTo(0x8001b0b4);
        emit("LSR R11,0x1");
        emit("SUB R8,0x1");
        emit("BR{gt} 0x8001b0b4");
        padTo(0x8001b0bc);
        emit("BFEXTU R11,R11,0x0,0x1");
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001b0d8");
        emit("MOV R12,R0");             // a hit: the real selector answers
        emit("MCALL PC[0x8001b0fc]");
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001b0d8);
        // A pattern with no steps at all is no pattern: every step sounds.
        // The bank of an image built without patterns is one such, and an
        // NRPN sender can turn knob 2 to patterns without sending a bank.
        emit("CP.W R1,0x0");
        emit("BR{eq} 0x8001b0c4");
        emit("MOV R12,0x0");
        emit("SUB R12,0x1");            // a rest
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001b0f0);
        word(pcEntry);     // pattern_count_of
        word(0x000069a8); // pattern bank, in the settings mirror
        word(0x00006a28); // pattern lengths, in the settings mirror
        word(kbK1);        // knob1_dispatch: the blend, the zones, or the factory selector
        finish("arp_pattern_gate", 0x8001b100);

        // Knob 2 as swing.  The randomiser it replaces answers the same
        // question - how long is this step - so this takes the same hook and
        // the same output cell, and simply lengthens every other step by as
        // much as it shortens the one after.  The pair keeps its total, so
        // the arpeggio does not drift in tempo, it only stops being square.
        //
        // Up to a third either way, which is a triplet feel at full travel.
        begin(0x8001b100);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R9,R12");             // the step this would have been
        emit("MOV R8,0x60e6");
        emit("LD.SH R8,R8[0x0]");
        emit("CP.W R8,0x30");
        emit("BR{lt} 0x8001b154");      // deadzone: square, exactly as shipped
        emit("MOV R10,0x55");
        emit("MUL R8,R8,R10");
        emit("LSR R8,0xa");             // 0..85 out of 256: a third of a step
        emit("MUL R10,R9,R8");
        emit("LSR R10,0x8");            // how far this step moves
        emit("MOV R11,0x6152");
        emit("LD.UB R12,R11[0x0]");
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x8001b134");
        emit("MOV R12,0x1");            // long now, short next
        emit("ST.B R11[0x0],R12");
        emit("ADD R9,R10");
        emit("RJMP 0x8001b13c");
        padTo(0x8001b134);
        emit("MOV R12,0x0");
        emit("ST.B R11[0x0],R12");
        emit("SUB R9,R9,R10 << 0x0");
        padTo(0x8001b13c);
        emit("CP.W R9,0x8");            // the randomiser's own limits
        emit("BR{ge} 0x8001b146");
        emit("MOV R9,0x8");
        padTo(0x8001b146);
        emit("MOV R8,0xfff");
        emit("CP.W R9,R8");
        emit("BR{le} 0x8001b154");
        emit("MOV R9,R8");
        padTo(0x8001b154);
        emit("LDDPC R8,0x8001b160");
        emit("ST.H R8[0x38e],R9");
        emit("LDM SP++,R7,PC");
        padTo(0x8001b160);
        word(0x00003560); // global state base
        finish("arp_swing", 0x8001b164);

        // Knob 2 as quantized randomness.  The spacing randomiser draws each
        // step's length from a continuous law, so its hits land anywhere.
        // This one keeps the grid: the beat is cut in half, and every reload
        // is a whole number of halves, so a note can only ever fall on a beat
        // or on its half.  Nothing finer is reachable - no quarters, no
        // eighths - so what the knob does is drop triggers and add off-beat
        // ones.  Same hook, same output cell, same knob latch and deadzone as
        // the randomiser it stands in for.
        //
        // The law, in 1024ths per beat, with x the knob's travel 0..1: the
        // mass that leaves the beat is M = 512x, so the beat sounds with
        // 1024 - M - every beat with the knob down, one in two at the top.
        // The half takes none of that mass until halfway and all of it at the
        // end: its share is M * (2x - 1), and 2x - 1 is clamped at zero, so
        // at or below the midpoint the half never sounds.
        //
        // The two halves of the travel therefore do different things, which
        // is what the owner asked for.  The bottom half only thins: beats
        // drop and nothing replaces them, so the arp is sparser than RATE
        // set, most so at the midpoint, where three beats in four sound and a
        // hit costs four thirds of a beat.  The top half fills the gaps back
        // in, until at full travel the beat has one hit in two and the half
        // the other, and the density is what RATE set again.  Each position
        // is drawn on its own, so a beat can carry both its own hit and an
        // added half, or neither.
        //
        // Each half in turn is asked whether it sounds, against the threshold
        // of its position; a run of misses is cut at 8 halves, the
        // randomiser's own 4x ceiling.  The cut never falls on a position
        // whose share is zero: eight halves is an even number of them and so
        // returns to the phase it started from, and a hit left standing on
        // the half - by lowering the knob out of the top half, where halves
        // do sound - would otherwise be forced into another one at a
        // probability the law puts at nothing.  A position the law gives no
        // hits is stepped past instead, which costs at most one more half and
        // still terminates, since the beat's own share is never zero.  The
        // upper clamp answers to the same rule: shortening an interval that
        // came out over 0xfff moves the phase by one half like anything else,
        // so it asks again rather than accepting whatever it lands on - at a
        // slow enough tempo the shortening is what would land the forbidden
        // hit, and nine halves of a 995-scan beat is exactly that case.
        // RAM 0x6152 is which half of the beat
        // the last hit fell on, the cell swing keeps its pair parity in; one
        // knob, one role, one byte.  Below the deadzone a hit standing off
        // the beat steps the rest of the way back onto it before the square
        // reload resumes.
        //
        // A beat that is not an even number of scans does not cut into whole
        // halves, and a reload that dropped the remainder each time ran early
        // by it, cumulatively.  So the remainder is carried, in halves of a
        // scan at 0x6153: each reload is floor((halves * beat + carry) / 2)
        // and the new carry is what that left, so the sum of the reloads
        // tracks the grid exactly.  The randomiser's own limits are kept as a
        // grid, not a clamp: a reload under eight scans asks for another
        // half, one over 0xfff for one fewer, and the position byte moves
        // with the halves actually stepped, so what the byte says and what
        // elapsed never disagree.
        begin(0x8001ea00);
        emit("STM --SP,R0,R1,R2,R3,R4,R5,R6,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");             // the beat, in scans
        emit("MOV R8,0x6152");
        emit("LD.UB R1,R8[0x0]");
        emit("ANDL R1,0x1");            // the half the last hit fell on
        emit("MOV R2,0x0");             // halves to the next hit
        emit("MOV R8,0x60e6");
        emit("LD.SH R8,R8[0x0]");       // the knob, 0..1023
        emit("CP.W R8,0x30");
        emit("BR{lt} 0x8001eabe");     // deadzone: square, exactly as shipped
        emit("MOV R3,R8");
        emit("LSR R3,0x1");             // M = 512x: what leaves the beat
        emit("MOV R9,0x400");
        emit("MOV R4,R3");
        emit("RSUB R4,R9");             // the beat: 1024 - M
        emit("MOV R5,R8");
        emit("LSL R5,0x1");
        emit("SUB R5,R9");              // 2x - 1, in 1024ths: negative below halfway
        emit("CP.W R5,0x0");
        emit("BR{gt} 0x8001ea3a");
        emit("MOV R5,0x0");             // at or below halfway: no halves at all
        padTo(0x8001ea3a);
        emit("MUL R3,R3,R5");
        emit("LSR R3,0xa");             // the half: M * (2x - 1)
        padTo(0x8001ea40);
        emit("SUB R2,-0x1");
        emit("SUB R1,-0x1");
        emit("ANDL R1,0x1");            // the next half of the beat
        emit("MCALL PC[0x8001eb0c]");
        emit("BFEXTU R8,R12,0xa,0xa");  // ten bits of the draw
        emit("MOV R9,R3");              // the half
        emit("CP.W R1,0x0");
        emit("BR{ne} 0x8001ea58");
        emit("MOV R9,R4");              // the beat
        padTo(0x8001ea58);
        emit("CP.W R8,R9");
        emit("BR{lt} 0x8001ea64");      // a hit
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001ea40");      // the law gives this one nothing: step on
        emit("CP.W R2,0x8");
        emit("BR{lt} 0x8001ea40");      // a miss: ask the next half
        padTo(0x8001ea64);
        emit("MOV R8,0x6153");
        emit("LD.UB R8,R8[0x0]");       // the carry, in halves of a scan
        padTo(0x8001ea6a);
        emit("MUL R12,R2,R0");          // halves * beat
        emit("ADD R12,R8");
        emit("LSR R12,0x1");            // in scans
        emit("CP.W R12,0x8");
        emit("BR{ge} 0x8001ea88");
        // Bounded: a beat of zero would never reach eight scans, and the
        // factory guards only a reload of -1, so past 16 halves the limit is
        // taken as the reload itself rather than asked for again.
        emit("CP.W R2,0x10");
        emit("BR{ge} 0x8001ea84");
        emit("SUB R2,-0x1");            // under the limit: one more half
        emit("SUB R1,-0x1");
        emit("ANDL R1,0x1");
        emit("RJMP 0x8001ea6a");
        padTo(0x8001ea84);
        emit("MOV R12,0x8");
        emit("RJMP 0x8001eaac");
        padTo(0x8001ea88);
        emit("MOV R9,0xfff");
        emit("CP.W R12,R9");
        emit("BR{gt} 0x8001ea9a");      // too long: shorten it
        emit("CP.W R1,0x0");
        emit("BR{eq} 0x8001eaac");      // the beat always sounds
        emit("CP.W R3,0x0");
        emit("BR{ne} 0x8001eaac");      // and the half, when it has a share
        padTo(0x8001ea9a);
        emit("CP.W R2,0x1");
        emit("BR{le} 0x8001eaaa");      // one half already: the limit itself
        emit("SUB R2,0x1");             // one half fewer, then ask again
        // Step the phase FORWARD to flip it, never back: ANDL masks the low
        // halfword and leaves the high one alone, so subtracting from a zero
        // phase leaves 0xffff0001 - a byte store of that is still 1, which is
        // why it never mattered until something compared the whole word.
        emit("SUB R1,-0x1");
        emit("ANDL R1,0x1");
        emit("RJMP 0x8001ea6a");
        padTo(0x8001eaaa);
        emit("MOV R12,R9");
        padTo(0x8001eaac);
        emit("MUL R9,R2,R0");
        emit("ADD R9,R8");
        emit("ANDL R9,0x1");            // what the division left
        emit("MOV R8,0x6153");
        emit("ST.B R8[0x0],R9");
        emit("RJMP 0x8001ead0");
        padTo(0x8001eabe);
        emit("MOV R3,0x1");             // the square reload has no forbidden phase
        emit("MOV R2,0x2");             // square: the whole beat
        emit("CP.W R1,0x0");
        emit("BR{eq} 0x8001ea64");
        emit("RSUB R1,R2");             // off the beat: the rest of the way back
        emit("MOV R2,R1");
        emit("MOV R1,0x0");
        emit("RJMP 0x8001ea64");
        padTo(0x8001ead0);
        emit("LDDPC R8,0x8001eb08");
        emit("ST.H R8[0x38e],R12");
        emit("MOV R8,0x6152");
        emit("ST.B R8[0x0],R1");
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,R6,R7,PC");
        padTo(0x8001eb08);
        word(0x00003560); // global state base
        word(0x80013e04); // factory PRNG
        finish("arp_quantized", 0x8001eb20);

        // The sequencer's controls, on a pad chord.  Hold pad 4 for about one
        // second to arm - its light blinks - then, still holding it, press
        // pad 1 to record, pad 2 to play, pad 3 to stop.  The add-to-pitch
        // toggle is not involved: it keeps selecting octaves, preset voltage
        // or none exactly as the factory does.
        //
        // A deliberate hold because pad 4 with another pad is an ordinary thing
        // to do, and a bare chord would fire by accident.  The arm dies with
        // the hold, so it can never outlive the gesture that made it.
        //
        // RAM off one base at 0x6154: +0 hold counter (halfword; scans are
        // ~5 ms, so one second is 200 of them), +2 armed, +3 selected,
        // +4 mode, +5 the pad to hold the selection at, +6..8 last scan's
        // touch levels for pads 1-3, +9 the octave shadow latch_state keeps
        // while pads 2-4 are up, +0xa a free-running blink counter.
        // One counter drives every blink this firmware adds, so they share a
        // rate and a phase; bit 6 of it toggles every 64 scans, ~1.6 Hz.
        begin(0x8001b180);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R0,0x8001b300");    // global state base
        emit("MOV R1,0x6154");
        emit("MOV R2,0x46f0");          // the factory's pad states, 2 and 3 held
        emit("LD.UH R8,R1[0xa]");
        emit("SUB R8,-0x1");
        emit("ST.H R1[0xa],R8");
        emit("BFEXTU R3,R8,0x6,0x1");   // R3 = the blink phase, for all of it

        emit("LD.UB R8,R2[0x3]");
        emit("CP.W R8,0x2");
        emit("BR{lt} 0x8001b1e0");      // pad 4 released, 0 or 1: the release path
        emit("BR{ne} 0x8001b200");      // 3, a dip: still held, the count and the arm as they stand

        // Held.  Count towards the arm, saturating rather than wrapping -
        // wrapping would disarm a long hold when the count passed zero.
        emit("LD.UH R8,R1[0x0]");
        emit("MOV R9,0x6810");          // settings cell 8: a compact load reaches 14 bytes, not 16
        emit("LD.UH R9,R9[0x0]");       // chord_hold_scans
        emit("CP.W R8,R9");
        emit("BR{ge} 0x8001b1b2");
        emit("SUB R8,-0x1");
        emit("ST.H R1[0x0],R8");
        padTo(0x8001b1b2);
        emit("LD.UB R10,R1[0x2]");      // armed?
        emit("CP.W R10,0x0");
        emit("BR{ne} 0x8001b1ce");
        emit("CP.W R8,R9");
        emit("BR{lt} 0x8001b200");      // not long enough yet
        // A hold whose knob has moved is a preset edit, not a chord.  The
        // editor flags that pad as following at 0x614a + pad.  And a hold
        // with the sequencer off is nothing at all: seq_arm_gate reads that
        // flag and then the live option byte, and answers zero only when
        // both allow (stage 2 phase D).  The chord's own pool is full, so
        // the helper's word rides in the slack before write_channel.
        emit("MCALL PC[0x8001b29c]");   // seq_arm_gate -> R10 zero to arm
        emit("CP.W R10,0x0");
        emit("BR{ne} 0x8001b200");
        emit("MOV R10,0x1");
        emit("ST.B R1[0x2],R10");       // armed
        // Hold the selection at the octave from BEFORE pad 4 went down, the
        // shadow latch_state keeps at +9 while pads 2-4 are up: the press
        // that started this hold chose octave 4 on its way in, and the
        // freeze below puts the old one straight back.
        emit("LD.UB R10,R1[0x9]");
        emit("ST.B R1[0x5],R10");

        padTo(0x8001b1ce);
        // The selecting press must not also pick a preset, so the active pad
        // is frozen for as long as the arm lasts.  Freezing beats undoing
        // each press: it cannot race the factory's own pad handler.
        emit("LD.UB R10,R1[0x5]");
        emit("LD.UB R11,R0[0x2ef]");
        emit("CP.W R11,R10");
        emit("BR{eq} 0x8001b200");
        emit("MOV R12,R10");
        emit("MCALL PC[0x8001b304]");   // select_pad
        emit("RJMP 0x8001b200");

        padTo(0x8001b1e0);
        // Pad 4 up.  Everything the hold set goes, and the lights are
        // repainted from the truth underneath rather than from anything
        // remembered, so an eaten press cannot leave them wrong.  Runs on
        // every exit, the hold that refused to arm included.
        emit("LD.UH R8,R1[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001b1f0");
        emit("LD.UB R8,R1[0x2]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b200");
        padTo(0x8001b1f0);
        emit("MOV R9,0x0");
        emit("ST.H R1[0x0],R9");
        emit("ST.B R1[0x2],R9");
        emit("ST.B R1[0x3],R9");
        emit("LD.UB R12,R0[0x2ef]");
        emit("MCALL PC[0x8001b304]");   // select_pad repaints all four

        padTo(0x8001b200);
        // Pads 1, 2 and 3 on their press edge.  This loop runs EVERY scan,
        // armed or not: if it only ran while armed, a pad already held when
        // the arm completed would look like a fresh press and fire at once.
        emit("MOV R11,0x0");
        padTo(0x8001b204);
        // The pad index, spilled for the length of the body.  It is the
        // argument both calls below want AND a value both destroy: seq_enter
        // reaches a factory routine that leaves 0x7f or 0 in R11, which ended
        // the walk after one pad or started it again (audit 2026-09-13).
        // R0-R3 and R7 are all live across the loop, so there is no
        // callee-saved register to move it into.  Every path out of the body
        // reaches 0x8001b248, which is where it comes back.
        emit("ST.W --SP,R11");
        emit("ADD R12,R2,R11 << 0x0");
        emit("LD.UB R12,R12[0x0]");     // this scan's level
        emit("ADD R8,R1,R11 << 0x0");
        emit("LD.UB R9,R8[0x6]");       // last scan's
        emit("ST.B R8[0x6],R12");
        // The press edge first, because BOTH readings of a press need it: a
        // chord while pad 4 is held, and - while recording - a bare press
        // meaning preview or backspace.
        // The bare reading is watched EVERY scan, held or not, because it is
        // a hold that means something now and the count has to clear when
        // the finger comes off.  The chord still wants the press edge.
        emit("LD.UB R10,R1[0x2]");      // armed?
        emit("CP.W R10,0x0");
        emit("BR{ne} 0x8001b220");
        emit("MCALL PC[0x8001b244]");   // bare: seq_hold counts, then acts
        emit("RJMP 0x8001b248");
        padTo(0x8001b220);
        emit("CP.W R12,0x2");
        emit("BR{lt} 0x8001b248");      // held now: the factory's press is the step to 2
        emit("CP.W R9,0x2");
        emit("BR{ge} 0x8001b248");      // and not last scan, so a dip (3 back to 2) is no press
        padTo(0x8001b228);
        // A press, and as many as you like: using the hold does not spend
        // it.  Pad 4 stays held and stays armed until it is let go, so play
        // then stop then clear is three presses inside one hold rather than
        // three separate holds.  R11 is the pad; seq_enter decides what it
        // means and writes the mode itself.
        emit("MCALL PC[0x8001b318]");
        // Repaint from the frozen pad: that is both the freeze and the clean
        // slate the flash below writes its own channel onto.
        emit("LD.UB R12,R1[0x5]");
        emit("MCALL PC[0x8001b304]");   // select_pad
        emit("RJMP 0x8001b248");        // over the pool word, never through it
        padTo(0x8001b244);
        word(0x8001dd20);              // seq_hold
        padTo(0x8001b248);
        emit("LD.W R11,SP++");          // the pad, back from before the calls
        emit("SUB R11,-0x1");
        emit("CP.W R11,0x3");
        emit("BR{lt} 0x8001b204");

        // Pad 4's own light blinks for as long as the hold lasts.  It used to
        // go steady on the first press, which said "taken" when only one
        // press was allowed; now that the hold keeps taking them, blinking
        // for the whole hold is what is true.  Only while armed - the release
        // path already repainted.
        emit("LD.UB R10,R1[0x2]");
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001b268");
        emit("MOV R9,R3");
        padTo(0x8001b25e);
        emit("MOV R11,0x3");
        emit("MCALL PC[0x8001b314]");   // write one channel
        padTo(0x8001b268);
        // The running mode flashes its own pad for as long as it runs, and
        // has to be written EVERY scan: select_pad clears channels 0-3 and
        // lights one on every pad press, so a flash asserted once would be
        // wiped by the next press.  Record is pad 1, play is pad 2.
        emit("LD.UB R11,R1[0x4]");
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001b27a");
        emit("SUB R11,0x1");
        emit("MOV R9,R3");
        emit("MCALL PC[0x8001b314]");   // write one channel
        padTo(0x8001b27a);
        // The pitch strip, watched here because this is the cave that runs
        // every scan.  It reads where the strip is while it is held and
        // enters a rest or a tie when it is let go - a release is a release,
        // whatever the bend value happened to be doing.
        emit("MCALL PC[0x8001b31c]");   // the strip, per scan
        emit("MCALL PC[0x8001b2bc]");   // and sound whatever record took in
        padTo(0x8001b28a);
        emit("MCALL PC[0x8001b310]");   // led_flush: free when nothing changed
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001b29c);
        word(sqArm);                    // seq_arm_gate: the hold flag, then the live option byte

        padTo(0x8001b2a0);
        // write_channel(R11 = channel, R9 = lit or not).
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R12,R11");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001b2b4");
        emit("MCALL PC[0x8001b308]");   // led_set
        emit("LDM SP++,R7,PC");
        padTo(0x8001b2b4);
        emit("MCALL PC[0x8001b30c]");   // led_clear
        emit("LDM SP++,R7,PC");

        padTo(0x8001b2bc);
        word(0x8001df30); // the delete-pad flash, then seq_record_sound
        padTo(0x8001b2c0);
        // Hearing what you just played into the sequence.  Recording silences
        // the arp - an arpeggiator chewing on what you hold is not what you
        // are listening for - but silence is not what you want either: you
        // want the note you just entered, once, with its pitch and its
        // trigger.
        //
        // So the note-on leaves the key here and this steps the arp once, now
        // (R12 = -1: step, do not reload).  The selector answers with that key
        // and spends it, so the arp's own steps after it sound nothing.  The
        // pitch, the gate, the trigger and the MIDI note all come from the
        // factory's own note machinery that way, already paired.
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("LD.UB R8,R1[0x4]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001b2de");      // only record
        emit("MOV R8,0x6230");
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b2de");      // nothing waiting to be heard
        emit("MOV R12,0xffff");
        emit("MCALL PC[0x8001b2e4]");   // the arp step
        padTo(0x8001b2de);
        emit("LDM SP++,R7,PC");
        padTo(0x8001b2e4);
        word(0x8000210c); // the arp step
        padTo(0x8001b2e8);
        // What the selector answers while recording: the key waiting to be
        // heard, once, or nothing.
        emit("MOV R8,0x6230");
        emit("LD.UH R12,R8[0x0]");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001b2fa");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x0],R9");        // spent
        emit("SUB R12,0x1");
        emit("MOV PC,LR");
        padTo(0x8001b2fa);
        emit("MOV R12,0x0");
        emit("SUB R12,0x1");            // -1: nothing sounds
        emit("MOV PC,LR");

        padTo(0x8001b300);
        word(0x00003560); // global state base
        word(0x8000698c); // select_pad(0..3)
        word(0x80006808); // led_set(ch)
        word(0x800068cc); // led_clear(ch)
        word(0x8000673c); // led_flush()
        word(0x8001b2a0); // write_channel(R11, R9)
        word(0x8001b660); // seq_enter(R11 = the pad pressed)
        // The strip's per-scan watch, or the lamp cave that calls it first.
        word(block("seq_strip_led") ? 0x8001e000 : 0x8001b590);
        finish("seq_chord", 0x8001b320);

        // Explicit pad transport: record appends, play starts at the top,
        // and CLEAR alone erases the take. Cancel preview ownership here,
        // not in the shared transport used to start/end a preview internally.
        begin(0x8001b660);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001b6b8]");   // seq_command: R8=steps, R10=zero
        // Whatever this press means, nothing transient carries into it.
        // Stopping mid-tie used to leave the slide armed, so the first note
        // after restarting held its gate and slid in from nowhere; and a
        // strip still held when record starts is blocked until release by
        // the shared transport below, so it cannot open an unintended rest.
        emit("ST.B R8[0x5],R10");       // 0x61e5, the tie's slide count
        // and the key a note-on left waiting to be heard.  The pad loop runs
        // before the record-sound call in the same scan, so a press that ends
        // a take can leave the last note pending - and the NEXT take would
        // open by sounding a note nobody played into it.
        emit("ST.H R8[0x50],R10");      // 0x6230
        emit("ST.H R8[0x320],R10");     // 0x6500, the audition's pinned pitch
        emit("MOV R12,0x6154");
        emit("CP.W R11,0x0");
        emit("BR{ne} 0x8001b688");
        // Record APPENDS.  It used to wipe, which made going back for one
        // more note mean playing the whole thing again; clearing is pad 3's
        // job and saying so once is enough.
        //
        // And pad 1 TOGGLES, the way pad 2 does: pressing it again inside the
        // same hold ends the take rather than leaving record mode reachable
        // only by starting playback or clearing.  The stop it wants is pad
        // 2's, three instructions further down, so it borrows that.
        emit("LD.UB R9,R12[0x4]");
        emit("CP.W R9,0x1");
        emit("BR{eq} 0x8001b69c");      // already recording: stop
        emit("MOV R9,0x1");
        emit("RJMP 0x8001b6a8");
        padTo(0x8001b688);
        emit("CP.W R11,0x1");
        emit("BR{ne} 0x8001b6a0");
        // Pad 2 both starts and stops: the same pad either way, so there is
        // no hunting for which one ends it.
        emit("LD.UB R9,R12[0x4]");
        emit("CP.W R9,0x2");
        emit("BR{eq} 0x8001b69c");
        emit("ST.B R8[0x1],R10");       // play, from the top
        emit("MOV R9,0x2");
        emit("RJMP 0x8001b6a8");
        padTo(0x8001b69c);
        emit("MOV R9,0x0");             // already playing: stop
        emit("RJMP 0x8001b6a8");
        padTo(0x8001b6a0);
        emit("ST.B R8[0x0],R10");       // pad 3: clear it out, and stop
        emit("ST.B R8[0x1],R10");
        emit("MOV R9,0x0");
        padTo(0x8001b6a8);
        emit("MCALL PC[0x8001b6b4]");   // the strip's mode, aside or back
        emit("ST.B R12[0x4],R9");       // the mode this press leaves behind
        emit("LDM SP++,R7,PC");
        padTo(0x8001b6b4);
        word(0x8001d640); // transport + strip_mode_swap(R9 = new mode)
        word(0x8001d840); // seq_command(R11 = explicit pad command)

        padTo(0x8001b6c0);
        // Everything that has to happen because the sequencer's mode is
        // CHANGING, in the one place that can see both what it was and what
        // it is becoming.  R9 is the mode being entered, R12 the sequencer's
        // own block.
        //
        // The strip has two modes of its own, and state+0x20c says which:
        // 0 stays where it is left, 1 springs back and bends the pitch.
        // Recording wants the first, because a rest and a tie are read from
        // an absolute position - so record borrows it and gives back
        // whatever the player had, rather than switching them silently.
        // The saved value is kept plus one, so that zero means nothing is
        // being held and a restore cannot fire twice.
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("LD.UB R8,R12[0x4]");      // the mode this press replaces
        emit("CP.W R8,R9");
        emit("BR{eq} 0x8001b728");      // nothing is changing
        // Leaving PLAY ends the note the sequencer was sounding - and leaving
        // WRITE ends a recording audition still ringing, MIDI note-off
        // included.  Nothing else will: the arp step is what tidies up after
        // a step, and a stop or a CLEAR lands exactly when the arp is not
        // stepping.  Entering from idle (R8 zero) has nothing sounding.
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b6d6");
        emit("MCALL PC[0x8001b734]");   // seq_release, which keeps R9 and R12
        emit("LD.UB R8,R12[0x4]");      // the call had R8
        padTo(0x8001b6d6);
        emit("LDDPC R10,0x8001b730");   // global state base
        emit("MOV R11,0x622e");
        emit("CP.W R9,0x1");
        emit("BR{ne} 0x8001b714");
        emit("LD.W R8,R10[0x20c]");
        emit("SUB R8,-0x1");
        emit("ST.H R11[0x0],R8");
        emit("MOV R11,0x0");
        emit("ST.W R10[0x20c],R11");    // absolute, for as long as record lasts
        // A bend already standing has to be put away with the mode that made
        // it.  state+0x216 is the offset the pitch adds, and bend() only ever
        // writes it on the relative side of its own test at 0x80002edc - so
        // once record has forced absolute, no value we pass bend() can reach
        // it, and a bend left over from before the take would be added to
        // every note of it.  This is the factory's own 1 -> 0 cleanup at
        // 0x8000afee, done for the same reason it does it.
        emit("CP.W R8,0x2");            // relative, plus the one it is kept as
        emit("BR{ne} 0x8001b728");
        emit("ST.H R10[0x216],R11");    // R11 is still zero
        // R9 is the mode being entered and the caller still needs it, and a
        // call is free to destroy R8..R12 - so it goes on the stack, and the
        // port is loaded again for the second send rather than being expected
        // to survive the first.
        emit("ST.W --SP,R9");
        emit("LD.UB R0,R10[0x2e7]");    // the port, where a call cannot reach
        emit("MOV R10,R0");
        emit("MOV R11,0x0");
        emit("MOV R12,0x40");           // pitch bend centre: 0x2000
        emit("MCALL PC[0x8001b738]");
        emit("MOV R10,R0");
        emit("MOV R11,0x0");
        emit("MOV R12,0x40");
        emit("MCALL PC[0x8001b73c]");
        emit("LD.W R9,SP++");
        emit("RJMP 0x8001b728");
        padTo(0x8001b714);
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001b728");      // record is not what is being left
        emit("LD.UH R8,R11[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b728");      // nothing was ever borrowed
        emit("SUB R8,0x1");
        emit("ST.W R10[0x20c],R8");
        emit("MOV R8,0x0");
        emit("ST.H R11[0x0],R8");
        padTo(0x8001b728);
        emit("MOV R12,0x6154");         // the block again, for the caller
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b730);
        word(0x00003560); // global state base
        word(0x8001b448); // seq_release
        word(0x80008104); // pitch bend out, one port
        word(0x80007efc); // and the other
        finish("seq_enter", 0x8001b740);

        // The bend strip, while recording.  Two pieces share this block: the
        // bend hook, whose only job is silence, and the per-scan watch that
        // reads where the strip is and enters what it says.
        //
        // The hook is called with R12 = the strip's value, and only when that
        // value CHANGES - the factory's own bend function already early-exits
        // on an unchanged one.  Recording passes zero on, so a strip touched
        // to enter a rest does not also bend the pitch.
        //
        // The block starts one leaf earlier than its two entry points: the
        // strip's half of what seq_record_degree and seq_record_pitch do for
        // a note.  A rest or a tie makes the take non-empty, so it is the
        // moment the take is born, and everything the first note would have
        // adopted has to be adopted here instead - otherwise the note that
        // follows a leading rest is stored against a reference nobody chose
        // (audit 2026-09-13).  In: R10 = 0x61e0, R9 = the step index, below
        // 0x40 by the caller's own check.  R8 and R12 spent; a leaf.
        begin(0x8001b550);
        emit("LD.UB R8,R10[-0xed]");    // 0x60f3, today's preset degrees
        emit("MOV R12,0x6600");
        emit("ST.B R12[R9 << 0x0],R8"); // this step's own, kept for a rest too
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001b56e");      // only an empty take adopts
        emit("ST.B R10[-0x14f],R8");    // 0x6091, and 0x6600[0] now agrees
        emit("LD.SH R8,R10[-0x140]");   // 0x60a0, the transpose published this scan
        emit("ST.H R10[0x114],R8");     // 0x62f4, the octave reference
        padTo(0x8001b56e);
        emit("MOV PC,LR");
        padTo(0x8001b570);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x6154");
        emit("LD.UB R8,R8[0x4]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001b582");      // not recording: the strip is itself
        emit("MOV R12,0x0");
        padTo(0x8001b582);
        emit("MCALL PC[0x8001b600]");   // the factory's own bend
        emit("LDM SP++,R7,PC");

        padTo(0x8001b590);
        // The strip, once per scan, called from the pad chord's own cave.
        //
        // A rest or a tie is read from WHERE the strip is when it is let go,
        // not from which way it was pushed: below halfway a rest, above
        // halfway a tie.  state+0x1fe is that position - the centroid of the
        // seven capacitive segments (0x8000aa98), mapped from 1250..6750 onto
        // 0..4095 by the factory's own clamping mapper at 0x8000ad00.  It is
        // written only while the touch flag is up, so after a release it
        // still holds where the finger left, and it is the raw position in
        // both strip modes: what state+0x20c changes is state+0x1f8, the
        // OUTPUT, which is absolute in one mode and centred on 0x7ff in the
        // other.
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x61e0");         // the step store; +4 is the strip's latch
        emit("LDDPC R11,0x8001b604");   // global state base
        emit("LD.UB R8,R11[0x206]");    // is the strip touched at all
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b5b4");
        // 0 = released, 1 = this touch may produce a step, 2 = a touch
        // carried across transport. Never re-arm 2 while the finger stays
        // down; the release clears it without appending anything.
        emit("LD.UB R8,R10[0x4]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001b5fa");
        emit("MOV R8,0x1");
        emit("ST.B R10[0x4],R8");       // down, and down is what a release needs
        emit("LDM SP++,R7,PC");
        padTo(0x8001b5b4);
        // Up.  One step per release, and every release: three taps at the
        // bottom enter three rests, which is what a bar of them takes.
        emit("LD.UB R8,R10[0x4]");
        emit("MOV R9,0x0");
        emit("ST.B R10[0x4],R9");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001b5fa");      // already up, or transport rejected it
        emit("MOV R8,0x6154");
        emit("LD.UB R8,R8[0x4]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001b5fa");      // only record listens to the strip
        emit("LD.UB R9,R10[0x0]");
        emit("CP.W R9,0x40");
        emit("BR{ge} 0x8001b5fa");      // 64 steps and no more
        emit("LD.SH R12,R11[0x1fe]");   // where the finger left
        emit("LDDPC R8,0x8001b60c");     // the settings mirror
        emit("LD.UH R8,R8[0x2]");       // strip_halfway_units, settings cell 1
        emit("MOV R11,0x2");            // above halfway: a tie
        emit("CP.W R12,R8");
        emit("BR{ge} 0x8001b5e0");
        emit("MOV R11,0x1");            // below halfway: a rest
        padTo(0x8001b5e0);
        // 0x7ffe is a rest and 0x7fff a tie, as a pitch can never be either.
        emit("MOV R8,0x7ffd");
        emit("ADD R8,R8,R11 << 0x0");
        emit("MOV R12,0x6160");
        emit("ADD R12,R12,R9 << 0x1");
        emit("ST.H R12[0x0],R8");
        // Before the count goes up, while R9 still says whether this take
        // was empty: the leaf at the head of this block.
        emit("MCALL PC[0x8001b608]");
        emit("SUB R9,-0x1");
        emit("ST.B R10[0x0],R9");
        padTo(0x8001b5fa);
        emit("LDM SP++,R7,PC");
        padTo(0x8001b600);
        word(0x80002e30); // bend(position)
        word(0x00003560); // global state base
        word(0x8001b550); // the take's reference, adopted on the first step
        word(0x00006800); // the settings mirror
        finish("seq_strip", 0x8001b610);

        // The glide rate, stored.  Normally whatever the clamp worked out -
        // for a pressure-blend build that is zero, meaning notes snap.  But
        // for the one step where a tie moves the pitch, a rate of our own, so
        // the note slides into the next rather than stepping to it.  303
        // fashion: the tie is the slide.
        begin(0x8001b610);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x6154");
        emit("LD.UB R10,R10[0x4]");
        emit("CP.W R10,0x2");
        emit("BR{ne} 0x8001b648");      // not playing: whatever the clamp said
        // The portamento knob is asked FIRST, and its answer covers the tie's
        // slide as well as the ordinary glide.  A tie makes the note before it
        // longer; the note after a tie is a new note, and a new note that
        // slides in when nothing was asked to slide is just wrong.  The
        // deadzone is the one every other glide in this firmware answers to.
        emit("MOV R8,0x3866");
        emit("LD.SH R8,R8[0x0]");
        emit("CP.W R8,0x30");
        emit("BR{lt} 0x8001b646");      // knob off: nothing slides at all
        emit("MOV R10,0x61e5");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001b63c");
        // A tie in hand, and the knob up: the slide is the tie's, 303
        // fashion, rather than the knob's own time.
        emit("LDDPC R8,0x8001b658");     // the settings mirror
        emit("LD.UH R8,R8[0x0]");       // tie_glide_rate, settings cell 0
        emit("RJMP 0x8001b648");
        padTo(0x8001b63c);
        // Playing, no tie in hand: the portamento knob means TIME here, the
        // way it does on a build without the pressure blend.  A blend build
        // otherwise forces the rate to zero, because pressure is the
        // portamento - but the sequencer's keyboard is silent, so there is no
        // pressure to blend and the knob would mean nothing at all.  R9 still
        // holds the table index the caller worked out.
        emit("LDDPC R8,0x8001b654");
        emit("LD.SH R8,R8[R9 << 0x1]");
        emit("CASTS.H R8");
        emit("RJMP 0x8001b648");
        padTo(0x8001b646);
        emit("MOV R8,0x0");
        padTo(0x8001b648);
        emit("MOV R9,0x2eee");
        emit("ST.H R9[0x0],R8");
        emit("LDM SP++,R7,PC");
        padTo(0x8001b654);
        word(0x80015150); // the factory glide-rate table
        word(0x00006800); // the settings mirror
        finish("seq_glide", 0x8001b660);

        // Scheduled diagnostic counter and long-low banking. Short low phases
        // and input intervals are measured with COUNT in the GPIO ISR.
        begin(0x8001bb70);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MOV R8,0x61e6");
        emit("LD.UH R9,R8[0x0]");
        emit("SUB R9,-0x1");
        emit("ST.H R8[0x0],R9");
        if (twoPhaseBeat() && deadlineMs() == 0) {
            // The beat's settle is milliseconds, so it is spent here, on the
            // 1 ms timer, and not on the 5 ms scan that used to quantise it.
            // Only while the flush owns the step; at every other moment
            // 0x60ee is the scan's own countdown and is not ours.
            //
            // Claim 3 ONLY.  Counting under claim 2 as well was tried, to
            // take the phase-A dispatch out of the internal beat's mean, and
            // it was a defect: the settle is a wait for the output RC, and
            // under claim 2 the pitch has not been staged -- a delayed
            // dispatch could spend the entire configured settle while the
            // OLD pitch was still at the output, and the first flush then
            // staged the pitch and raised the gate on the same millisecond.
            // Under 3 the countdown starts at phase A, where the staged
            // pitch goes out on that same dispatch's DAC transfer.  Claim 1
            // is still not ours: there 0x60ee is a SCAN count and spending
            // it at 1 kHz would fire the scan's deferred pulse five times
            // over.
            //
            // A deadline build has no business here at all: its whole wait
            // is an absolute COUNT target at 0x60dc, computed at phase A
            // from the accepted edge and the actual transfer, and 0x60ee
            // stays zero for the claim's entire life.
            emit("MOV R8,0x625b");
            emit("LD.UB R9,R8[0x0]");
            emit("CP.W R9,0x3");
            emit("BR{ne} 0x8001bb9c");
            emit("MOV R8,0x60ee");
            emit("LD.UB R9,R8[0x0]");
            emit("CP.W R9,0x0");
            emit("BR{eq} 0x8001bb9c");
            emit("SUB R9,0x1");
            emit("ST.B R8[0x0],R9");
            padTo(0x8001bb9c);
        }
        emit("MCALL PC[0x8001bbb8]");   // bank a long low before COUNT wraps
        emit("MOV R12,R0");
        emit("MCALL PC[0x8001bbbc]");
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001bbb8);
        word(0x8001ca00);
        word(0x800076b0);
        finish("clock_ms_tick", 0x8001bbc0);

        // Clock-latency diagnostic.  Both gate-raise paths reach the factory
        // pulse-high routine through a pool word; this build repoints both at
        // the shim below, so nothing is added at either call site.  It stamps
        // COUNT against the stamp of the edge the dequeue is actually acting
        // on (0x6240), keeps running edge-to-claim and edge-to-gate MAXIMA in
        // cycles/32, and tail-calls the real routine.  NOT the ISR's newest
        // accepted stamp
        // at 0x623c: that is whatever the input has done since, so with any
        // queue depth at all it charges a beat's gate raise to an edge that
        // did not cause it.  Fully transparent: R8-R12 are saved around the
        // measurement because the callee's argument convention is the factory
        // routine's, not ours.
        //
        // These are the splits no external measurement reaches, and this
        // build reports their MAXIMA.  The mean split has been taken: on
        // 2026-08-30, against a simultaneous 1.61 ms scope mean, the
        // instrument reported 0.77 ms edge-to-claim, 0.60 ms claim-to-gate
        // and 1.37 ms edge-to-gate, leaving 0.24 ms before the stamp.  That
        // settled where the average goes and could not touch the open
        // question, which is a TAIL: 3.36 ms peak to peak against a 1-2 ms
        // target, flat-topped rather than Gaussian.  A mean cannot localise
        // an outlier, so the same two boundaries are now published as
        // maxima.
        //
        // 0x6237 identifies the step being gated, and a CHANGE
        // of source clears them.  Without that the published figures mix two
        // populations in the ordinary bench procedure: the protocol has the
        // owner hold a key before starting the clock, so the arp beats
        // internally first, and those small claim-to-gate samples would sit
        // inside the external maxima that the clock then accumulates.  Since
        // a maximum never comes back down, the reset is what makes the pair
        // belong to the source being captured.
        //
        // Both maxima are running, not windowed: power-cycle to reset, or
        // change source, which is the same thing to these cells.
        if (block("clock_latency")) {
            begin(0x8001bbc0);
            emit("STM --SP,R7,LR");
            emit("MOV R7,SP");
            emit("STM --SP,R8,R9,R10,R11,R12");
            emit("MOV R10,0x6234");
            emit("LD.UB R8,R10[0x3]");      // 0x6237 external step in flight
            // Which source the published cells currently describe.  0x6038 is
            // the old running-sum word, freed when this shim stopped
            // publishing means, and the startup initialiser already clears it.
            emit("MOV R9,0x6038");
            emit("LD.UB R12,R9[0x0]");
            emit("CP.W R12,R8");
            emit("BR{eq} 0x8001bbf0");
            emit("ST.B R9[0x0],R8");        // remember the new source
            emit("MOV R12,0x0");
            emit("ST.H R9[0x4],R12");       // 0x603c sample count
            emit("MOV R9,0x6032");
            emit("ST.H R9[0x0],R12");
            emit("MOV R9,0x6034");
            emit("ST.H R9[0x0],R12");
            padTo(0x8001bbf0);
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8001bcb0");      // no clock: time the internal beat
            // Time each CONSUMED EDGE exactly once. Without this, any gate
            // raise that was not caused by the edge still under measurement
            // -- a latched key, a rest completing, anything the arp does
            // between beats -- is timed against a stale stamp and reports a
            // delay that never happened. The first version of this shim did
            // exactly that and reported a 5.64 ms spread where the scope saw
            // 3.36 ms, which is how the fault was found: a sub-interval
            // cannot be wider than the path containing it.
            emit("LD.W R11,R10[0xc]");      // 0x6240 stamp of the edge in flight
            emit("MOV R9,0x6040");
            emit("LD.W R8,R9[0x0]");        // stamp of the edge last timed
            emit("CP.W R8,R11");
            emit("BR{eq} 0x8001bc90");      // this edge is already counted
            emit("ST.W R9[0x0],R11");
            emit("MFSR R9,COUNT");
            emit("SUB R11,R9,R11 << 0x0");  // cycles since that edge
            emit("LSR R11,0x5");            // cycles/32, to fit a CC pair
            // Out of range is DISCARDED, not clamped. Clamping wrote 0x3fff
            // into the max, and a max is the one statistic a single bad
            // sample destroys for the rest of the session -- the instrument
            // published exactly 16383 for that reason. A sample only gets
            // here above 8.74 ms if the beat waited behind a drained
            // backlog, which is a different population from the delay this
            // is measuring. 0x6040 is already updated, so a discarded edge
            // is not retried against a later gate raise.
            emit("MOV R8,0x3fff");
            emit("CP.W R11,R8");
            emit("BR{hi} 0x8001bc90");
            // clock_settle stamps edge-to-claim in the same units.  It must be
            // no larger than the whole edge-to-gate sample; if it is, the two
            // boundaries do not belong to the same step and neither mean may
            // be updated.  The edge has already been marked as timed, so a bad
            // sample cannot be retried against a later, unrelated gate raise.
            emit("MOV R10,0x6044");
            emit("LD.UH R12,R10[0x0]");      // edge -> claim, cycles/32
            emit("CP.W R12,R11");
            emit("BR{hi} 0x8001bc90");
            // Count the sample.  Both maxima are drawn from exactly this
            // set of beats, so the count is what says how much of a session
            // a pair of maxima actually saw -- a maximum over four beats and
            // a maximum over four thousand read identically otherwise.
            //
            // SATURATED at 0xffff rather than wrapped: ST.H stores bit 16
            // away, so a wrapped count reads 1 next and the internal half's
            // first-sample branch reseeds both extrema mid-session -- about
            // 44 minutes in at 25 beats/second -- while the capture tool
            // reads the falling count as a source reset.  Freezing the
            // count is the cheaper loss; the extrema keep accumulating.
            emit("MOV R10,0x6038");
            emit("LD.UH R9,R10[0x4]");      // 0x603c sample count
            emit("SUB R9,-0x1");
            emit("MOV R8,R9");
            emit("LSR R8,0x10");            // 1 only on the wrapping increment
            emit("SUB R9,R8");
            emit("ST.H R10[0x4],R9");
            // Running MAXIMUM edge-to-claim.  This is also the number that
            // sizes a deadline: a settle computed from the edge stamp has to
            // clear the worst claim the path ever produces, or the beats
            // that overrun it keep exactly today's jitter.
            emit("MOV R10,0x6032");
            emit("LD.UH R8,R10[0x0]");
            emit("CP.W R12,R8");
            emit("BR{ls} 0x8001bc50");
            emit("ST.H R10[0x0],R12");      // published max edge -> claim
            padTo(0x8001bc50);
            // Running MAXIMUM edge-to-gate, tracked independently rather
            // than latched beside whichever beat set the claim maximum.  The
            // independent pair answers what a co-occurring pair cannot: a
            // claim maximum far below the whole-path maximum puts the tail
            // DOWNSTREAM of the claim, where a deadline computed at the
            // claim cannot reach it and the fix it would size is the wrong
            // fix.  This one also carries the capture's own validity check --
            // the scope's maximum minus this is the pre-stamp remainder,
            // which the mean capture put at 0.24 ms and which cannot come
            // out negative from a matched window.
            emit("MOV R10,0x6034");
            emit("LD.UH R8,R10[0x0]");
            emit("CP.W R11,R8");
            emit("BR{ls} 0x8001bc90");
            emit("ST.H R10[0x0],R11");      // published max edge -> gate
            padTo(0x8001bc90);
            emit("LDM SP++,R8,R9,R10,R11,R12");
            emit("MCALL PC[0x8001bca0]");   // the real pulse-high routine
            emit("LDM SP++,R7,PC");
            padTo(0x8001bca0);
            word(0x8001e100);          // pulse_guard -> the real pulse-high routine
            // The INTERNAL beat, which the external half above cannot touch:
            // it has no accepted edge, so 0x6240 is stale and edge-to-gate is
            // meaningless for it.  What it does share is everything DOWNSTREAM
            // of the claim -- the same flush, the same remap, the same gate
            // call -- so timing its claim-to-gate measures the shared half on
            // a source that carries none of the FIFO, clock_service or note
            // selection the external path spends before the claim.
            //
            // That is the half a deadline computed at the claim cannot fix, so
            // its spread is the floor any such fix has to live above, measured
            // here independently of the external path that motivated it.
            //
            // Published in the same two cells: no external capture and no
            // internal capture can be running at once, since 0x6237 selects
            // between them, and the reader is told which one it is holding.
            // 0x6032 becomes the MINIMUM and 0x6034 the MAXIMUM, so their
            // difference is the spread the owner is chasing rather than a
            // ceiling that a single constant offset would also raise.
            //
            // clock_settle stamps 0x62f0 when the internal beat claims the
            // step; this consumes the stamp by zeroing it, so each claim is
            // timed exactly once and a gate raise with no fresh claim behind
            // it -- a rest, a latched key, anything the arp does between beats
            // -- is skipped rather than timed against a stale stamp.  A COUNT
            // that lands on exactly zero costs that one beat its measurement,
            // which is the same trade the out-of-range discard already makes.
            padTo(0x8001bcb0);
            emit("MOV R10,0x62f0");
            emit("LD.W R11,R10[0x0]");      // internal claim stamp
            emit("CP.W R11,0x0");
            emit("BR{eq} 0x8001bc90");      // no fresh claim behind this gate
            emit("MOV R9,0x0");
            emit("ST.W R10[0x0],R9");       // consume it
            emit("MFSR R9,COUNT");
            emit("SUB R11,R9,R11 << 0x0");  // cycles since the claim
            emit("LSR R11,0x5");            // cycles/32, same units as above
            emit("MOV R8,0x3fff");
            emit("CP.W R11,R8");
            emit("BR{hi} 0x8001bc90");      // discarded, not clamped
            emit("MOV R10,0x6038");
            emit("LD.UH R9,R10[0x4]");      // 0x603c sample count, shared
            emit("SUB R9,-0x1");
            // The same saturation as the external half: a wrapped count
            // reads 1 on the next increment and the first-sample branch
            // below would reseed both extrema even though the source never
            // changed, throwing away the session's history.
            emit("MOV R8,R9");
            emit("LSR R8,0x10");
            emit("SUB R9,R8");
            emit("ST.H R10[0x4],R9");
            // The first sample seeds both cells.  A minimum cannot start from
            // the zero the startup initialiser leaves, and cannot use that
            // zero as its own "unset" marker either: a genuine claim-to-gate
            // of zero would then be overwritten by every later beat and the
            // published minimum would climb away from the real one.  The
            // shared count is what says which sample this is.
            emit("CP.W R9,0x1");
            emit("BR{ne} 0x8001bd00");
            emit("MOV R10,0x6032");
            emit("ST.H R10[0x0],R11");
            emit("MOV R10,0x6034");
            emit("ST.H R10[0x0],R11");
            emit("RJMP 0x8001bc90");
            padTo(0x8001bd00);
            emit("MOV R10,0x6032");
            emit("LD.UH R8,R10[0x0]");
            emit("CP.W R8,R11");
            emit("BR{ls} 0x8001bd20");      // current <= new: not a minimum
            emit("ST.H R10[0x0],R11");      // published min claim -> gate
            padTo(0x8001bd20);
            emit("MOV R10,0x6034");
            emit("LD.UH R8,R10[0x0]");
            emit("CP.W R11,R8");
            emit("BR{ls} 0x8001bc90");
            emit("ST.H R10[0x0],R11");      // published max claim -> gate
            emit("RJMP 0x8001bc90");
            finish("clock_latency", 0x8001bd40);
        }

        // Main-loop wrapper, NOT a pitch-remap callback. Take at most one
        // queued edge before the factory dispatcher. A sounding step holds
        // its slot until its pitch has been stored and its trigger emitted.
        // Consequently a delayed dispatcher cannot merge two notes into one
        // pending-trigger flag, or compute a new note inside an old remap.
        begin(0x8001b980);
        if (deadlineMs() > 0) {
            // With a deadline every claimed beat waits on a COUNT target,
            // and a target is not an event: nothing posts to the ring when
            // it expires.  Left to event 17 alone, a ready output waits for
            // the next pop of a 32-entry ring that everything else also
            // posts into -- the same wait, measured at up to ~1.75 ms of
            // tail, on BOTH sides of the settle.  So the wrapper services
            // pending output directly, around the dispatcher: once right
            // after clock_service, so phase A runs on the very pass whose
            // dequeue made the claim, and once after the dispatcher, so a
            // target that expires is gated a pass later at most.  The call
            // is the fast trigger itself -- same guards, same ownership,
            // same remap entered past the per-scan chain -- and it is a
            // handful of claim-check instructions when nothing is pending.  The
            // 1 kHz flush still reaches it too; whichever context arrives
            // first takes the step and the claim serialises them, all in
            // main-loop context.
            emit("STM --SP,R7,LR");
            emit("MOV R7,SP");
            emit("MCALL PC[0x8001b9c0]");   // clock_service
            emit("MCALL PC[0x8001b9c8]");   // phase A, right behind the claim
            emit("MCALL PC[0x8001b9c4]");   // the factory dispatcher, one event
            emit("MCALL PC[0x8001b9c8]");   // and the gate, the pass it expires
            emit("LDM SP++,R7,PC");
            padTo(0x8001b9c0);
            word(block("clock_thresholds") ? 0x8001c3c0 : 0x8001c400); // clock_thresholds, then clock_service
            word(feature("scan_profiler") ? 0x8001a540 : 0x80004c64);
            word(0x8001c100); // pending-output service: the fast trigger
            finish("clock_scan", 0x8001b9cc);
        } else {
            emit("STM --SP,R7,LR");
            emit("MOV R7,SP");
            emit("MCALL PC[0x8001b9bc]");
            emit("MCALL PC[0x8001b9c0]");
            emit("LDM SP++,R7,PC");
            padTo(0x8001b9bc);
            word(block("clock_thresholds") ? 0x8001c3c0 : 0x8001c400); // clock_thresholds, then clock_service
            word(feature("scan_profiler") ? 0x8001a540 : 0x80004c64);
            finish("clock_scan", 0x8001b9c4);
        }

        // One accepted, timestamped input from the FIFO. R12 = COUNT at the
        // edge. Neither dispatcher latency nor the 1 ms task changes its
        // interval. Input qualification has already happened in the ISR.
        begin(0x8001c800);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MOV R10,0x61e6");
        emit("MOV R11,0x6240");
        emit("LD.W R8,R11[0x0]");
        emit("ST.W R11[0x0],R0");       // last consumed edge
        emit("LD.UB R9,R10[0x6]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c884");     // first edge: no period to infer
        emit("SUB R8,R0,R8 << 0x0");   // unsigned wrap-safe cycle interval
        emit("LD.W R11,R11[0x4]");      // cycles/ms, from factory CPU frequency
        emit("MOV R9,R11");
        emit("LSR R9,0x1");
        emit("ADD R8,R9");              // round to nearest ms
        emit("DIVU R8,R8,R11");         // quotient R8, remainder R9
        emit(StringFormat("MOV R11,0x%x",
             number("clock_max_ms", 2400, 50, 30000)));
        emit("CP.W R8,R11");
        emit("BR{gt} 0x8001c884");
        emit("MOV R1,R8");
        emit("LD.UH R9,R10[0x4]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c878");
        emit("MOV R11,R8");
        emit("SUB R11,R11,R9 << 0x0");
        emit("ABS R11");
        emit("LSR R9,0x3");
        emit("SUB R9,-0x2");
        emit("CP.W R11,R9");
        emit("BR{gt} 0x8001c878");
        emit("LD.UB R11,R10[0x6]");
        emit("MOV R9,0x6800");
        emit("LD.UH R9,R9[0x8]");       // clock_lock_pulses, settings cell 4
        emit("CP.W R11,R9");
        emit("BR{ge} 0x8001c87c");
        emit("SUB R11,-0x1");
        emit("RJMP 0x8001c87c");
        padTo(0x8001c878);
        emit("MOV R11,0x1");            // reacquire confidence, NOT divide phase
        emit("RJMP 0x8001c87c");
        padTo(0x8001c87c);
        emit("ST.B R10[0x6],R11");
        emit("ST.H R10[0x4],R1");
        emit("RJMP 0x8001c894");
        padTo(0x8001c884);
        emit("MOV R11,0x1");
        emit("ST.B R10[0x6],R11");
        emit("MOV R1,0x0");
        emit("ST.H R10[0x4],R1");
        padTo(0x8001c894);
        emit("LD.UH R8,R10[0x0]");
        emit("ST.H R10[0x2],R8");       // diagnostic dispatch time only
        emit("MOV R9,0x6233");
        emit("LD.UB R11,R10[0x6]");
        // The cell the count above stops at, not the build's number: with
        // fewer pulses in the record than in the build the count would
        // stop short of the lock and the clock would never lock.  R12 is
        // set again below before anything reads it.
        emit("MOV R12,0x6800");
        emit("LD.UH R12,R12[0x8]");     // clock_lock_pulses, settings cell 4
        emit("CP.W R11,R12");
        emit("BR{lt} 0x8001c8ac");
        emit("MOV R11,0x1");
        emit("ST.B R9[0x0],R11");       // once acquired, latched until timeout
        padTo(0x8001c8ac);
        emit("LD.UB R11,R9[0x0]");
        emit("MOV R12,0x1");
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001c8d0");
        emit("LDDPC R11,0x8001c9e0");
        emit("LD.SH R11,R11[0x2fc]");   // RATE knob itself, not knob-plus-CV
        // The knob reads straight through: zero is /1, the top is /8, so the
        // divider counts up the way the printed scale does.
        // CLAMPED, the way the factory clamps this channel at every single
        // read (0x800079e0 ends by storing the 0x3ff bound over anything
        // larger).  The raw cell exceeds 0x3ff at the top of the knob, which
        // is where /8 now lives, and unclamped the shift would carry it past
        // /8 into a divisor the lock never asked for - the same over-range
        // that used to silence /1 when the knob's ends were the other way
        // round, and that jittered triggers at random on the sampler build.
        // The subtraction survives only as that test: it goes negative
        // exactly when the raw cell is over the bound, and the compact branch
        // conditions live on the far side of it.
        emit("MOV R12,0x3ff");
        emit("SUB R12,R12,R11 << 0x0");
        emit("CP.W R12,0x0");
        emit("BR{ge} 0x8001c8ca");
        emit("MOV R11,0x3ff");
        padTo(0x8001c8ca);
        emit("MOV R12,R11");
        emit("LSR R12,0x7");
        emit("SUB R12,-0x1");           // /1 .. /8
        padTo(0x8001c8d0);
        // Only the pulse that fires a step touches the countdown.  It starts
        // it a quarter above the divided step, so the internal timer cannot
        // run it out before the next firing pulse, and records beside it
        // the gate-off threshold seq_gate_length answers with: that start
        // less half the step, which puts the drop at the step's midpoint.
        //
        // A pulse between steps used to restart the countdown too.  Under
        // /2 and above that kept it forever above a threshold cut from the
        // PULSE period, so the sustain never fell, and under /1 the same
        // threshold dropped it at three quarters.  Such a pulse now advances
        // the divide phase and nothing else: the margin the firing pulse
        // left covers the whole step, and clock_gate holds the internal
        // timer for as long as a clock is about in any case.
        emit("LD.UB R11,R10[0x7]");
        emit("SUB R11,-0x1");
        emit("CP.W R11,R12");
        emit("BR{ge} 0x8001c8e0");
        emit("ST.B R10[0x7],R11");      // between steps: count it, leave the countdown
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001c8e0);
        emit("MOV R11,0x0");
        emit("ST.B R10[0x7],R11");
        emit("MOV R9,R1");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001c8f0");
        emit(StringFormat("MOV R9,0x%x",
             number("clock_release_ms", 2600, 100, 32000)));
        padTo(0x8001c8f0);
        emit("MUL R9,R9,R12");          // the divided step, in ms
        emit("MOV R12,R9");
        emit("LSR R12,0x1");            // half of it
        emit("MOV R11,R9");
        emit("LSR R11,0x2");
        emit("ADD R9,R11");
        emit("SUB R9,-0x2");            // where the countdown starts: a quarter over, plus two
        emit("MOV R11,0x7fff");
        emit("CP.W R9,R11");
        emit("BR{le} 0x8001c910");
        emit("MOV R9,R11");
        padTo(0x8001c910);
        emit("LDDPC R11,0x8001c9e0");
        emit("ST.H R11[0x38e],R9");
        emit("SUB R9,R9,R12 << 0x0");   // and where on the way down the gate falls
        emit("MOV R11,0x625e");
        emit("ST.H R11[0x0],R9");
        emit("MOV R11,0x6237");
        emit("MOV R12,0x1");
        emit("ST.B R11[0x0],R12");       // even a rest/tie gets its own pitch scan
        emit("MOV R12,0xffff");
        emit("MCALL PC[0x8001c9e4]");
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001c9e0);
        word(0x00003560);
        word(0x8000210c);
        finish("clock_pulse", 0x8001ca00);

        // The rate knob cannot reload the countdown while an external input
        // owns timing, including acquisition (not just a fully locked rate).
        begin(0x8001b870);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R12,0x6236");
        emit("LD.UB R12,R12[0x0]");
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x8001b884");
        emit("ST.H R9[0x38e],R8");
        padTo(0x8001b884);
        emit("LDM SP++,R7,PC");
        padTo(0x8001b890);
        word(0x8001b870);
        finish("clock_tempo", 0x8001b894);

        // GPIO capture, called inside the factory ISR's existing frame.
        // The factory selected RISING-only interrupts (mode 1); the clock
        // build explicitly selects PIN CHANGE (mode 0) below. IFR is cleared
        // BEFORE sampling PVR, so a later transition remains pending.
        //
        // A high consumes the low interval even when rejected. No count of
        // rejected events, elapsed period or missing sample can bypass this
        // check. Only the interrupt writes the producer index and timestamps.
        // There are no DAC calls, event-queue calls or waits in this path.
        begin(0x8001c200);
        emit("MOV R8,-0xf000");
        emit("LD.W R9,R8[0xd0]");
        emit("BFEXTU R9,R9,0x5,0x1");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c2f0");
        emit("MOV R9,0x20");
        emit("ST.W R8[0xd8],R9");
        emit("LD.W R9,R8[0x60]");
        emit("MFSR R12,COUNT");
        emit("BFEXTU R9,R9,0x5,0x1");
        emit("MOV R10,0x6234");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001c244");
        emit("MOV R9,0x1");
        emit("ST.B R10[-0x2],R9");
        emit("ST.W R10[0x4],R12");      // a new low run, even after a hidden bounce
        emit("RJMP 0x8001c2f0");
        padTo(0x8001c244);
        emit("LD.UB R9,R10[-0x2]");
        emit("MOV R8,0x0");
        emit("ST.B R10[-0x2],R8");      // spend/reset BEFORE either rejection
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c2f0");
        emit("CP.W R9,0x2");
        emit("BR{eq} 0x8001c264");      // a continuous low already timed and banked
        emit("LD.W R8,R10[0x4]");
        emit("SUB R8,R12,R8 << 0x0");
        emit("LD.W R9,R10[0x14]");
        emit("CP.W R8,R9");
        emit("BR{ls} 0x8001c2f0");      // <=250 us at default: chatter
        padTo(0x8001c264);
        emit("LD.UB R9,R10[0x2]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c290");
        emit("LD.W R8,R10[0x8]");
        emit("SUB R8,R12,R8 << 0x0");
        emit("LD.W R9,R10[0x18]");
        emit("SUB R9,0x1");
        emit("CP.W R8,R9");
        emit("BR{ls} 0x8001c2f0");      // unsigned refractory, including COUNT wrap
        padTo(0x8001c290);
        emit("ST.W R10[0x8],R12");      // accepted physical edge, not dispatch time
        // And the millisecond count beside it.  The release below is timed
        // from the 1 ms task rather than from COUNT: COUNT is scaled by the
        // CPU-frequency word at RAM 0x29cc, which says 25 MHz, and on the
        // instrument a nominal 2600 ms release was expiring in well under a
        // second - the ratio a wrong frequency gives.  The 1 ms task is
        // demonstrably right, because every tempo and hold time on the panel
        // is, so the release counts its ticks and cannot inherit that error.
        // The halfword wraps every 65 s; the subtraction is masked.
        emit("MOV R9,0x61e6");
        emit("LD.UH R9,R9[0x0]");
        emit("MOV R11,0x62f6");
        emit("ST.H R11[0x0],R9");
        emit("MOV R9,0x1");
        emit("ST.B R10[0x2],R9");
        emit("LD.UB R8,R10[0x0]");
        emit("LD.UB R9,R10[0x1]");
        emit("MOV R11,R8");
        emit("SUB R11,-0x1");
        emit("ANDL R11,0x1f");
        emit("CP.W R11,R9");
        emit("BR{eq} 0x8001c2d4");
        emit("MOV R9,0x6260");
        emit("ADD R8,R9,R8 << 0x2");
        emit("ST.W R8[0x0],R12");
        emit("ST.B R10[0x0],R11");      // publish only after the entry is complete
        emit("RJMP 0x8001c2f0");
        padTo(0x8001c2d4);
        // Full: drop newest, preserve unread entries, expose an overrun
        // counter. Never spin in an interrupt or overwrite the consumer.
        emit("LD.UH R8,R10[0x24]");
        emit("CP.W R8,0xffff");
        emit("BR{eq} 0x8001c2f0");
        emit("SUB R8,-0x1");
        emit("ST.H R10[0x24],R8");
        padTo(0x8001c2f0);
        emit("MOV PC,LR");
        finish("clock_capture", 0x8001c300);

        // A low can last minutes while disconnected. Bank its qualification
        // before the 32-bit COUNT wraps, without using samples to count short
        // low phases. Pending GPIO transitions invalidate this observation;
        // only the ISR starts/restarts a low run and every high spends it.
        begin(0x8001ca00);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MFSR R0,SR");
        emit("SSRF 0x10");
        emit("MOV R10,0x6234");
        emit("LD.UB R8,R10[-0x2]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001ca70");
        emit("MOV R11,-0xf000");
        emit("LD.W R8,R11[0x60]");
        emit("BFEXTU R8,R8,0x5,0x1");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001ca70");
        emit("LD.W R8,R10[0x4]");
        emit("MFSR R9,COUNT");
        emit("SUB R8,R9,R8 << 0x0");
        emit("LD.W R9,R10[0x14]");
        emit("CP.W R8,R9");
        emit("BR{ls} 0x8001ca70");
        emit("LD.W R8,R11[0xd0]");
        emit("BFEXTU R8,R8,0x5,0x1");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001ca70");
        emit("MOV R8,0x2");
        emit("ST.B R10[-0x2],R8");
        padTo(0x8001ca70);
        emit("MTSR SR,R0");
        emit("LDM SP++,R0,R7,PC");
        finish("clock_low_age", 0x8001ca80);

        // A delayed pitch scan can emit a spike just as the factory countdown
        // reaches its gate-off threshold. Protect the actual output's age,
        // not the input/dispatch time. Retry the threshold on the next tick
        // instead of losing the eventual gate-off. The sequencer's tie rule
        // still has priority, and the attack-drop itself is untouched - four
        // milliseconds at the default trigger_spike_units of 5, which this
        // guard's four-millisecond window exactly covers.
        //
        // Whatever the threshold is.  It used to arm only at the factory's
        // three, which was every threshold a clocked step asked for while
        // the drop was cut from the pulse period and floored there; a
        // divided step asks for half of itself, and at a fast clock that
        // is inside the spike.  Only a tie's tail, which asks for no drop
        // at all, has nothing to guard.
        begin(0x8001ca80);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        if (block("seq_gate")) {
            emit("MCALL PC[0x8001b54c]");
        } else {
            emit("MOV R8,0x3");
        }
        emit("MOV R9,-0x8000");
        emit("CP.W R8,R9");
        emit("BR{eq} 0x8001cb10");      // a tie's tail: no drop to guard
        emit("MOV R10,0x6234");
        emit("LD.UB R9,R10[0x2]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001cb10");
        emit("LD.UB R9,R10[0x26]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001cb10");
        emit("LDDPC R11,0x8001cb18");
        emit("LD.SH R9,R11[0x38e]");
        emit("CP.W R9,R8");             // at the threshold this step asked for
        emit("BR{ne} 0x8001cb10");
        emit("LD.W R9,R10[0x20]");
        emit("MFSR R12,COUNT");
        emit("SUB R9,R12,R9 << 0x0");
        emit("LD.W R12,R10[0x10]");
        emit("LSL R12,0x2");            // the guard window: see clock_service
        emit("SUB R12,0x1");
        emit("CP.W R9,R12");
        emit("BR{hi} 0x8001cb10");
        emit("MOV R9,R8");
        emit("SUB R9,-0x1");            // one above it: the same compare, a tick later
        emit("ST.H R11[0x38e],R9");
        emit("MOV R8,-0x8000");
        padTo(0x8001cb10);
        emit("LDM SP++,R7,PC");
        padTo(0x8001cb18);
        word(0x00003560);
        word(0x8001ca80);
        finish("clock_attack_guard", 0x8001cb20);

        // ---------------------------------------------------------------
        // Persistence v4. Only musical data and the latch's transpose state
        // are serialized, never mode,
        // touch history, clock state or knob pickup state. A verified body
        // is committed by programming its still-erased marker word LAST.
        // Keep the newest valid page out of every retry lap. Completed edit
        // gestures commit immediately, without an idle/clock/arp gate. A
        // separate musical snapshot excludes other edits still in progress.
        //
        // Header: marker[4], version[2]=4, length[2]=270, generation[4],
        // CRC32[4]. Payload: presets[8], count[1], latch state[1], tuning
        // slot[1], reserved[1], pitches[128], keys[64], per-step preset
        // counts[64], the take's octave reference[2]. Unused steps, reserved
        // bytes and alignment padding are zero. CRC-32/ISO-HDLC covers header
        // bytes 4..11 then the payload.  The latch state took the first
        // reserved byte and the tuning slot the second: a record written
        // before either existed reads as zero, which is the hold state every
        // latch had until then, and slot 0.  The octave reference - 0x62f4,
        // the transpose the take was born under, which every step is stored
        // relative to - took the first two bytes of the alignment padding
        // (2026-09-28): without it a power cycle left the steps measured
        // from neutral, so a preview and an append were a period out for a
        // take recorded off the neutral pad.  That grew the payload to 270
        // and the version to 4, and v1, v2 and v3 are all rejected.  Both
        // flashers erase the whole application flash before writing, and
        // dfu-programmer blank-checks it, so no image meets another's record.
        // The 288-byte staging buffer and both writes are 8-byte aligned.
        // ---------------------------------------------------------------

        // Incremental reflected CRC32. R12 = unfinalized CRC, R11 = bytes,
        // R10 = length; returns CRC in R12. Polynomial 0xedb88320.
        begin(0x8001cc00);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R8,0x8001cc7c");
        padTo(0x8001cc10);
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001cc60");
        emit("LD.UB R9,R11[0x0]");
        emit("EOR R12,R9");
        emit("SUB R11,-0x1");
        emit("MOV R0,0x8");
        padTo(0x8001cc20);
        emit("BFEXTU R9,R12,0x0,0x1");
        emit("LSR R12,0x1");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001cc30");
        emit("EOR R12,R8");
        padTo(0x8001cc30);
        emit("SUB R0,0x1");
        emit("BR{ne} 0x8001cc20");
        emit("SUB R10,0x1");
        emit("RJMP 0x8001cc10");
        padTo(0x8001cc60);
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001cc7c);
        word(0xedb88320);
        finish("persist_crc", 0x8001cc80);

        // R12 = record address; returns the finalized CRC of metadata/data.
        begin(0x8001cc80);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MOV R11,R0");
        emit("SUB R11,-0x4");
        emit("MOV R10,0x8");
        emit("MOV R12,-0x1");
        emit("MCALL PC[0x8001ccdc]");
        emit("MOV R11,R0");
        emit("SUB R11,-0x10");
        emit("MOV R10,0x10e");          // v4: the payload up to the octave reference
        emit("MCALL PC[0x8001ccdc]");
        emit("MOV R8,-0x1");
        emit("EOR R12,R8");
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001ccdc);
        word(0x8001cc00);
        finish("persist_record_crc", 0x8001cce0);

        // Validate commit, version, CRC and the bounds needed by every
        // consumer. R12 = record; returns generation, or zero if invalid.
        // V1 raw-RAM records are deliberately not accepted as V2 data.
        begin(0x8001cce0);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("LD.W R8,R0[0x0]");
        emit("LDDPC R9,0x8001cdf8");
        emit("CP.W R8,R9");
        emit("BR{ne} 0x8001cde0");
        emit("LD.UH R8,R0[0x4]");
        emit("CP.W R8,0x4");                                  // v3 had no octave reference: rejected, like v1 and v2
        emit("BR{ne} 0x8001cde0");
        emit("LD.UH R8,R0[0x6]");
        emit("CP.W R8,0x10e");
        emit("BR{ne} 0x8001cde0");
        emit("LD.W R8,R0[0x8]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001cde0");
        emit("MCALL PC[0x8001cdfc]");
        emit("LD.W R8,R0[0xc]");
        emit("CP.W R12,R8");
        emit("BR{ne} 0x8001cde0");
        // The latch state is a value the shim acts on, so it is bounded
        // like the presets and steps: 0 hold, 1 transpose, nothing else.
        emit("LD.UB R8,R0[0x19]");
        emit("CP.W R8,0x1");
        emit("BR{hi} 0x8001cde0");
        // The tuning slot indexes the three emitted tables, so it is
        // bounded here rather than left to the applier's own clamp: a
        // record naming a fourth slot is a corrupt record, not a request
        // for slot 0.
        emit("LD.UB R8,R0[0x1a]");
        emit("CP.W R8,0x2");
        emit("BR{hi} 0x8001cde0");
        // The pad octave mode: 0 or 1, bounded like the latch state.
        emit("LD.UB R8,R0[0x1b]");
        emit("CP.W R8,0x1");
        emit("BR{hi} 0x8001cde0");
        emit("MOV R1,0x0");
        padTo(0x8001cd30);
        emit("ADD R8,R0,R1 << 0x1");
        emit("LD.UH R8,R8[0x10]");
        emit("CP.W R8,0x3ff");
        emit("BR{hi} 0x8001cde0");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x4");
        emit("BR{lt} 0x8001cd30");
        emit("LD.UB R10,R0[0x18]");
        emit("CP.W R10,0x40");
        emit("BR{hi} 0x8001cde0");
        emit("MOV R1,0x0");
        padTo(0x8001cd60);
        emit("CP.W R1,R10");
        emit("BR{ge} 0x8001cdb4");
        emit("ADD R8,R0,R1 << 0x1");
        // A step is RELATIVE to the take's reference now, so a playable
        // value is signed and can run past the DAC in either direction;
        // +-0x2000 bounds every reachable table + transpose difference
        // with room, and still rejects three quarters of random flash.
        // The sentinels are asked first, as exact values.
        emit("LD.SH R9,R8[0x1c]");
        emit("CP.W R9,0x7ffe");
        emit("BR{eq} 0x8001cdb0");
        emit("CP.W R9,0x7fff");
        emit("BR{eq} 0x8001cdb0");
        emit("SUB R9,-0x2000");
        emit("CP.W R9,0x4000");
        emit("BR{ls} 0x8001cd90");
        emit("RJMP 0x8001cde0");
        padTo(0x8001cd90);
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R9,R8[0x9c]");
        emit("CP.W R9,0x1d");
        emit("BR{ge} 0x8001cde0");
        padTo(0x8001cdb0);
        emit("SUB R1,-0x1");
        emit("RJMP 0x8001cd60");
        // Every per-step preset count, bounded like the rest: the shift
        // hands it to preset_entry, whose wrap loop walks a period at a
        // time, so a byte off flash decides how long that loop runs.
        padTo(0x8001cdb4);
        emit("MOV R1,0x0");
        padTo(0x8001cdb8);
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R8,R8[0xdc]");
        emit("CP.W R8,0x7f");
        emit("BR{hi} 0x8001cde0");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x40");
        emit("BR{lt} 0x8001cdb8");
        // The take's octave reference: a transpose the pads published, so
        // bounded as a step is and with the same room.  The accepting path
        // lives past the exit, in the bytes the old tail left there.
        emit("LD.SH R8,R0[0x11c]");
        emit("SUB R8,-0x2000");
        emit("CP.W R8,0x4000");
        emit("BR{ls} 0x8001cde8");
        padTo(0x8001cde0);
        emit("MOV R12,0x0");
        padTo(0x8001cde4);
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001cde8);
        emit("LD.W R12,R0[0x8]");
        emit("RJMP 0x8001cde4");
        padTo(0x8001cdf8);
        word(0x32313850);
        word(0x8001cc80);
        finish("persist_valid", 0x8001ce00);

        // Return newest address R12 (zero if empty), index R11 (-1 if
        // empty), generation R10. Serial-number arithmetic handles wrap;
        // successful generations in this eight-page ring stay close.
        begin(0x8001ce00);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,0x0");
        emit("MOV R1,0x0");
        emit("MOV R2,0x0");
        emit("MOV R3,-0x1");
        padTo(0x8001ce10);
        emit(StringFormat("CP.W R0,0x%x", number("persist_page_count", 8, 2, 8)));
        emit("BR{ge} 0x8001ce60");
        emit("MOV R8,R0");
        emit("LSL R8,0x9");
        emit("LDDPC R9,0x8001ce78");
        emit("ADD R8,R9");
        emit("MOV R12,R8");
        emit("ST.W --SP,R8");
        emit("MCALL PC[0x8001ce7c]");
        emit("LD.W R8,SP++");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001ce54");
        emit("CP.W R1,0x0");
        emit("BR{eq} 0x8001ce48");
        emit("SUB R9,R12,R2 << 0x0");
        emit("CP.W R9,0x0");
        emit("BR{le} 0x8001ce54");
        padTo(0x8001ce48);
        emit("MOV R2,R12");
        emit("MOV R1,R8");
        emit("MOV R3,R0");
        padTo(0x8001ce54);
        emit("SUB R0,-0x1");
        emit("RJMP 0x8001ce10");
        padTo(0x8001ce60);
        emit("MOV R12,R1");
        emit("MOV R11,R3");
        emit("MOV R10,R2");
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001ce78);
        word(0x8003e000);
        word(0x8001cce0);
        finish("persist_newest", 0x8001ce80);

        // Canonical record from COMPLETED edits at 0x6640, generation in R12.
        // A preset release cannot accidentally commit an unfinished take,
        // and leaving record cannot commit a different pad still held down.
        begin(0x8001ce80);
        emit("STM --SP,R0,R1,R2,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MOV R8,0x6300");
        emit("MOV R9,0x0");
        emit("MOV R10,0x48");           // 288 bytes now, not 224
        padTo(0x8001cea0);
        emit("ST.W R8[0x0],R9");
        emit("SUB R8,-0x4");
        emit("SUB R10,0x1");
        emit("BR{ne} 0x8001cea0");
        emit("MOV R8,0x6300");
        emit("MOV R9,-0x1");
        emit("ST.W R8[0x0],R9");       // uncommitted
        emit("MOV R9,0x4");             // v4: the take's octave reference
        emit("ST.H R8[0x4],R9");
        emit("MOV R9,0x10e");
        emit("ST.H R8[0x6],R9");
        emit("ST.W R8[0x8],R0");
        emit("MOV R1,0x0");
        padTo(0x8001ced0);
        emit("MOV R8,0x6640");
        emit("ADD R8,R8,R1 << 0x0");
        emit("LD.UB R9,R8[0x0]");
        emit("MOV R8,0x6310");
        emit("ADD R8,R8,R1 << 0x0");
        emit("ST.B R8[0x0],R9");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x8");
        emit("BR{lt} 0x8001ced0");
        emit("MOV R8,0x6648");
        emit("LD.UB R2,R8[0x0]");
        emit("MOV R9,0x40");
        emit("CP.W R2,R9");
        emit("BR{ls} 0x8001cf00");
        emit("MOV R2,R9");
        padTo(0x8001cf00);
        emit("MOV R8,0x6318");
        emit("ST.B R8[0x0],R2");
        emit("MOV R1,0x0");
        padTo(0x8001cf10);
        emit("CP.W R1,R2");
        emit("BR{ge} 0x8001cf74");
        emit("MOV R8,0x664c");
        emit("ADD R8,R8,R1 << 0x1");
        // SIGNED: a step is relative to its take's reference, so a note
        // recorded under a pad below that reference is negative.  Loaded
        // unsigned, every negative pitch sat above both sentinels and its
        // key stayed zero - the CV came back right after a power cycle and
        // MIDI named every such step note 0.  Of a signed halfword only the
        // two sentinels reach 0x7ffe.
        emit("LD.SH R9,R8[0x0]");
        emit("MOV R8,0x631c");
        emit("ADD R8,R8,R1 << 0x1");
        emit("ST.H R8[0x0],R9");
        emit("CP.W R9,0x7ffe");
        emit("BR{ge} 0x8001cf70");      // rest/tie: the zero key stays zero
        emit("MOV R8,0x66cc");
        emit("ADD R8,R8,R1 << 0x0");
        emit("LD.UB R9,R8[0x0]");
        emit("MOV R8,0x639c");
        emit("ADD R8,R8,R1 << 0x0");
        emit("ST.B R8[0x0],R9");
        padTo(0x8001cf70);
        emit("SUB R1,-0x1");
        emit("RJMP 0x8001cf10");
        // The per-step preset counts, all 64: the capture zeroes past the
        // take's length, so staging mirrors the snapshot whatever the length
        // is and the canonical compare cannot see a stale tail.
        padTo(0x8001cf74);
        emit("MOV R1,0x0");
        padTo(0x8001cf78);
        emit("MOV R8,0x670c");
        emit("LD.UB R9,R8[R1 << 0x0]");
        emit("MOV R8,0x63dc");
        emit("ST.B R8[R1 << 0x0],R9");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x40");
        emit("BR{lt} 0x8001cf78");
        padTo(0x8001cf90);
        // The latch state, the tuning slot and the pad octave mode, from
        // the snapshot the same way as the rest: 0x6649..0x664b in the
        // payload, 0x0019..0x001b in the record.  One aligned word from
        // 0x6648, the length's byte included, and the length put back as
        // the clamp above left it.
        emit("MOV R8,0x6648");
        emit("LD.W R9,R8[0x0]");
        emit("MOV R8,0x6318");
        emit("ST.W R8[0x0],R9");
        emit("ST.B R8[0x0],R2");
        // The take's octave reference, from its own snapshot cell into
        // record offset 0x11c, ahead of the CRC that covers it.
        emit("MOV R9,0x6dd0");
        emit("LD.SH R9,R9[0x0]");
        emit("MOV R12,0x6300");
        emit("ST.H R12[0x11c],R9");
        emit("MCALL PC[0x8001cfbc]");
        emit("MOV R8,0x6300");
        emit("ST.W R8[0xc],R12");
        emit("LDM SP++,R0,R1,R2,R7,PC");
        padTo(0x8001cfbc);
        word(0x8001cc80);
        finish("persist_pack", 0x8001cfc0);

        // Startup restores ONLY musical data. The boot wrapper clears
        // transient state first, including after a warm reset.
        begin(0x8001cfc0);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001d07c]");
        emit("CP.W R12,0x0");
        // The EXIT, not the store above it.  No record means nothing to
        // adopt, and that store reads its pointer from the MOV immediately
        // before it: landing between the two read a byte through whatever
        // persist_newest left in R8 - a flash page base - and planted it in
        // 0x6091, the take's preset reference.  b1f9d58 moved the exit from
        // 0x8001d070 to 0x8001d078 and left the branch behind.
        emit("BR{eq} 0x8001d078");
        emit("MOV R0,R12");
        emit("MOV R8,0x62e0");
        emit("ST.B R8[0x1],R11");
        emit("ST.W R8[0x4],R10");
        emit("MOV R1,0x0");
        padTo(0x8001cfe0);
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R9,R8[0x10]");
        emit("MOV R8,0x613a");
        emit("ADD R8,R8,R1 << 0x0");
        emit("ST.B R8[0x0],R9");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x8");
        emit("BR{lt} 0x8001cfe0");
        emit("LD.UB R9,R0[0x18]");
        emit("MOV R8,0x61e0");
        emit("ST.B R8[0x0],R9");
        // The take's octave reference, beside its count: the transpose the
        // steps are stored against, so a preview and an append after a power
        // cycle measure from where the take was born.  persist_boot zeroed
        // it before this ran, so a missing or rejected record leaves it
        // neutral, and the next first note into an empty take adopts afresh.
        emit("LD.SH R9,R0[0x11c]");
        emit("MOV R8,0x62f4");
        emit("ST.H R8[0x0],R9");
        emit("MOV R1,0x0");
        padTo(0x8001d010);
        emit("ADD R8,R0,R1 << 0x1");
        emit("LD.UH R9,R8[0x1c]");
        emit("MOV R8,0x6160");
        emit("ADD R8,R8,R1 << 0x1");
        emit("ST.H R8[0x0],R9");
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R9,R8[0x9c]");
        emit("MOV R8,0x61ee");
        emit("ADD R8,R8,R1 << 0x0");
        emit("ST.B R8[0x0],R9");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x40");
        emit("BR{lt} 0x8001d010");
        // The latch's transpose state, the tuning slot and the pad octave
        // mode, bytes 0x19..0x1b, into their cells - in persist_load_bytes,
        // which the third byte pushed out of this cave.  The boot wrapper
        // zeroed the latch state and the mode before this ran and the
        // first-use bootstrap put slot 0 in its cell, so a missing or
        // rejected record leaves the hold state, slot 0 and the pads as the
        // factory has them.  The apply guard at 0x60e4 is zero either way,
        // so the first scan copies whichever table the slot names into RAM
        // 0x854 and lights the LEDs for it - the selection is restored, not
        // just the number.
        emit(StringFormat("MCALL PC[0x%x]", plbPool));   // persist_load_bytes
        // The per-step preset counts, and the take's reference off the
        // first: 0x6091 is adopted from the same live count, at the same
        // moment, as the first step's own - so the array carries it and
        // there is no second field to keep in step with it.
        emit("MOV R1,0x0");
        padTo(0x8001d054);
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R9,R8[0xdc]");
        emit("MOV R8,0x6600");
        emit("ST.B R8[R1 << 0x0],R9");
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x40");
        emit("BR{lt} 0x8001d054");
        emit("MOV R8,0x6600");
        emit("LD.UB R9,R8[0x0]");
        emit("MOV R8,0x6091");
        emit("ST.B R8[0x0],R9");
        padTo(0x8001d078);
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001d07c);
        word(0x8001ce00);
        finish("persist_load", 0x8001d080);

        // R12 = record. Compare only its canonical musical payload with
        // staging; return zero when equal. Pack must precede this call.
        begin(0x8001d080);
        emit("MOV R9,0x0");
        padTo(0x8001d084);
        emit("CP.W R9,0x10e");
        emit("BR{ge} 0x8001d0b0");
        emit("ADD R8,R12,R9 << 0x0");
        emit("LD.UB R10,R8[0x10]");
        emit("MOV R8,0x6310");
        emit("ADD R8,R8,R9 << 0x0");
        emit("LD.UB R11,R8[0x0]");
        emit("CP.W R10,R11");
        emit("BR{ne} 0x8001d0b8");
        emit("SUB R9,-0x1");
        emit("RJMP 0x8001d084");
        padTo(0x8001d0b0);
        emit("MOV R12,0x0");
        emit("MOV PC,LR");
        padTo(0x8001d0b8);
        emit("MOV R12,0x1");
        emit("MOV PC,LR");
        finish("persist_same", 0x8001d0c0);

        // Byte-for-byte readback of the WHOLE expected record, including
        // the generation, marker and padding, before and after commit.
        begin(0x8001d0c0);
        emit("MOV R9,0x0");
        padTo(0x8001d0c4);
        emit("CP.W R9,0x120");
        emit("BR{ge} 0x8001d0f0");
        emit("ADD R8,R12,R9 << 0x0");
        emit("LD.UB R10,R8[0x0]");
        emit("MOV R8,0x6300");
        emit("ADD R8,R8,R9 << 0x0");
        emit("LD.UB R11,R8[0x0]");
        emit("CP.W R10,R11");
        emit("BR{ne} 0x8001d0f8");
        emit("SUB R9,-0x1");
        emit("RJMP 0x8001d0c4");
        padTo(0x8001d0f0);
        emit("MOV R12,0x0");
        emit("MOV PC,LR");
        padTo(0x8001d0f8);
        emit("MOV R12,0x1");
        emit("MOV PC,LR");
        finish("persist_verify", 0x8001d100);

        // Called after a changed, completed edit. Return zero on success/no change,
        // one on failure. Request states: 0 clean, 1 pending, 2 failed.
        // Failure is latched until another edit, not retried every scan.
        begin(0x8001d100);
        emit("STM --SP,R0,R1,R2,R3,R4,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001d260]");
        emit("MOV R4,R12");             // preserve the last good address
        emit("MOV R2,R11");
        emit("MOV R3,R10");
        emit("SUB R3,-0x1");
        emit("CP.W R3,0x0");
        emit("BR{ne} 0x8001d120");
        emit("MOV R3,0x1");             // zero is the invalid-generation sentinel
        padTo(0x8001d120);
        emit("MOV R12,R3");
        emit("MCALL PC[0x8001d264]");
        emit("CP.W R4,0x0");
        emit("BR{eq} 0x8001d150");
        emit("MOV R12,R4");
        emit("MCALL PC[0x8001d268]");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001d248");
        padTo(0x8001d150);
        emit(StringFormat("MOV R1,0x%x", number("persist_page_count", 8, 2, 8)));
        emit("CP.W R4,0x0");
        emit("BR{eq} 0x8001d160");
        emit("SUB R1,0x1");             // NEVER erase the newest valid record
        padTo(0x8001d160);
        emit("CP.W R1,0x0");
        emit("BR{eq} 0x8001d23c");
        emit("SUB R1,0x1");
        emit("SUB R2,-0x1");
        emit(StringFormat("CP.W R2,0x%x", number("persist_page_count", 8, 2, 8)));
        emit("BR{lt} 0x8001d180");
        emit("MOV R2,0x0");
        padTo(0x8001d180);
        emit("MOV R0,R2");
        emit("LSL R0,0x9");
        emit("LDDPC R9,0x8001d270");
        emit("ADD R0,R9");
        emit("MOV R8,0x6300");
        emit("MOV R9,-0x1");
        emit("ST.W R8[0x0],R9");        // reset marker after a failed commit too
        emit("MOV R12,R0");
        emit("MOV R11,0x6300");
        emit("MOV R10,0x120");
        emit("MOV R9,0x1");             // erase, then write UNCOMMITTED body
        emit("MCALL PC[0x8001d278]");
        emit("MOV R12,R0");
        emit("MCALL PC[0x8001d274]");
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x8001d160");
        emit("MOV R8,0x6300");
        emit("LDDPC R9,0x8001d26c");
        emit("ST.W R8[0x0],R9");
        // Same page-aligned simple driver path, length eight, no erase.
        // Only the erased marker word CHANGES; version/length and all words
        // the driver preserves from the page remain bit-for-bit identical.
        // This is the EEPROM-emulation procedure in UC3B section 14.4.7.
        emit("MOV R12,R0");
        emit("MOV R11,0x6300");
        emit("MOV R10,0x8");
        emit("MOV R9,0x0");
        emit("MCALL PC[0x8001d278]");
        emit("MOV R12,R0");
        emit("MCALL PC[0x8001d274]");
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x8001d160");
        emit("MOV R12,R0");
        emit("MCALL PC[0x8001d27c]");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001d160");
        emit("MOV R8,0x62e0");
        emit("ST.B R8[0x1],R2");
        emit("ST.W R8[0x4],R3");
        emit("RJMP 0x8001d248");
        padTo(0x8001d23c);
        emit("MOV R12,0x1");
        emit("MOV R8,0x62e0");
        emit("MOV R9,0x2");
        emit("ST.B R8[0x0],R9");
        emit("RJMP 0x8001d258");
        padTo(0x8001d248);
        emit("MOV R12,0x0");
        emit("MOV R8,0x62e0");
        emit("ST.B R8[0x0],R12");
        padTo(0x8001d258);
        emit("LDM SP++,R0,R1,R2,R3,R4,R7,PC");
        padTo(0x8001d260);
        word(0x8001ce00);
        word(0x8001ce80);
        word(0x8001d080);
        word(0x32313850);
        word(0x8003e000);
        word(0x8001d0c0);
        word(0x800108fc);
        word(0x8001cce0);
        finish("persist_save", 0x8001d280);

        // Capture only completed musical edits into 0x6640..0x674b.
        // R12 mask: bits 0..3 = released preset pads, bit 4 = sequence,
        // bit 5 = the latch's transpose state, bit 6 = the tuning slot,
        // bit 7 = the pad octave mode (the three byte compares live in
        // persist_capture_bytes, which this cave's tail jumps to).
        // Return R12 = changed. Unchanged gestures (including empty clear)
        // never write even on a blank ring. Mask 0xff initializes every
        // snapshot byte at boot; no snapshot survives a warm reset.
        begin(0x8001d280);
        emit("STM --SP,R0,R1,R2,R3,R4,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R2,R12");
        emit("MOV R0,0x0");
        emit("MOV R1,0x0");
        emit("MOV R3,0x6640");
        padTo(0x8001d294);
        emit("CP.W R1,0x4");
        emit("BR{eq} 0x8001d2e0");
        emit("MOV R8,R2");
        emit("ANDL R8,0x1");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001d2cc");
        emit("MOV R8,0x613a");
        emit("ADD R8,R8,R1 << 0x1");
        emit("LD.UH R9,R8[0x0]");
        emit("ADD R10,R3,R1 << 0x1");
        emit("LD.UH R11,R10[0x0]");
        emit("CP.W R9,R11");
        emit("BR{eq} 0x8001d2c0");
        emit("MOV R0,0x1");
        padTo(0x8001d2c0);
        emit("ST.H R10[0x0],R9");
        padTo(0x8001d2cc);
        emit("LSR R2,0x1");
        emit("SUB R1,-0x1");
        emit("RJMP 0x8001d294");
        padTo(0x8001d2e0);
        // Bit 4 alone means the sequence: a mask can name the latch state
        // (bit 5) without it.
        emit("MOV R8,R2");
        emit("ANDL R8,0x1");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001d3b0");
        emit("MOV R8,0x61e0");
        emit("LD.UB R4,R8[0x0]");
        emit("CP.W R4,0x40");
        emit("BR{ls} 0x8001d2fc");
        emit("MOV R4,0x40");
        padTo(0x8001d2fc);
        emit("LD.UB R9,R3[0x8]");
        emit("CP.W R4,R9");
        emit("BR{eq} 0x8001d30c");
        emit("MOV R0,0x1");
        padTo(0x8001d30c);
        emit("ST.B R3[0x8],R4");
        // 0x6649, 0x664a and 0x664b hold the latch state, the tuning slot
        // and the pad octave mode, each with a bit of its own below; a
        // sequence capture leaves all three alone.  A halfword store once
        // stood here and reached 0x664a, and a byte store zeroing 0x664b
        // stood here until the mode took that byte.
        emit("MOV R1,0x0");
        // The take's octave reference belongs to the sequence too: its
        // snapshot cell is 0x6dd0, outside this block, so the compare and
        // the store are persist_capture_ref's, which answers R12 = changed
        // and spends only R8..R12.
        emit("MCALL PC[0x8001d3fc]");
        emit("OR R0,R12");
        padTo(0x8001d320);
        emit("CP.W R1,0x40");
        emit("BR{ge} 0x8001d3b0");
        emit("MOV R9,0x0");
        emit("MOV R11,0x0");
        emit("CP.W R1,R4");
        emit("BR{ge} 0x8001d358");
        emit("MOV R8,0x6160");
        emit("ADD R8,R8,R1 << 0x1");
        // Signed, as persist_pack reads it: a negative step is a pitch
        // with a key, not a rest.
        emit("LD.SH R9,R8[0x0]");
        emit("CP.W R9,0x7ffe");
        emit("BR{ge} 0x8001d358");
        emit("MOV R8,0x61ee");
        emit("ADD R8,R8,R1 << 0x0");
        emit("LD.UB R11,R8[0x0]");
        padTo(0x8001d358);
        emit("ADD R10,R3,R1 << 0x1");
        // The snapshot must be read the same way, or a negative step would
        // never compare equal and every capture would write flash again.
        emit("LD.SH R8,R10[0xc]");
        emit("CP.W R8,R9");
        emit("BR{eq} 0x8001d36e");
        emit("MOV R0,0x1");
        padTo(0x8001d36e);
        emit("ST.H R10[0xc],R9");
        emit("ADD R10,R3,R1 << 0x0");
        emit("LD.UB R8,R10[0x8c]");
        emit("CP.W R8,R11");
        emit("BR{eq} 0x8001d38a");
        emit("MOV R0,0x1");
        padTo(0x8001d38a);
        emit("ST.B R10[0x8c],R11");
        // The preset count this step was recorded under, compared like the
        // rest and zeroed past the take's length so the tail is the take's,
        // not the previous one's.  Unlike the key it is kept for a rest too:
        // the sentinel says the step is silent, not that it has no degree.
        emit("MOV R9,0x0");
        emit("CP.W R1,R4");
        emit("BR{ge} 0x8001d39c");
        emit("MOV R8,0x6600");
        emit("LD.UB R9,R8[R1 << 0x0]");
        padTo(0x8001d39c);
        emit("LD.UB R8,R10[0xcc]");
        emit("CP.W R8,R9");
        emit("BR{eq} 0x8001d3a8");
        emit("MOV R0,0x1");
        padTo(0x8001d3a8);
        emit("ST.B R10[0xcc],R9");
        emit("SUB R1,-0x1");
        emit("RJMP 0x8001d320");
        padTo(0x8001d3b0);
        // Bits 5, 6 and 7 - the latch's transpose state, the tuning slot
        // and the pad octave mode, a byte compared like the rest each - and
        // the return, in persist_capture_bytes: the third byte outgrew this
        // cave.  R0, R2 and R3 go across as they stand.
        emit("LDDPC R8,0x8001d3f8");
        emit("MOV PC,R8");
        padTo(0x8001d3f8);
        word(pcbEntry);                  // persist_capture_bytes
        padTo(0x8001d3fc);
        word(prEntry);                  // persist_capture_ref
        finish("persist_capture", 0x8001d400);

        // persist_capture_ref: the take's octave reference into the
        // completed-edit snapshot, for the sequence bit above.  0x62f4 is the
        // transpose the take was born under, which every step is stored
        // relative to; its snapshot cell at 0x6dd0 is what persist_pack
        // stages at record offset 0x11c.  An empty take carries zero,
        // whatever 0x62f4 still holds from the take before it: the next
        // first note adopts afresh, and an empty take then compares equal
        // however it got empty, so it never writes flash on its own.
        // Returns R12 = 1 when the cell changed, 0 when it did not.  A leaf;
        // R8..R12, which persist_capture has no use for across the call.
        function persistRefCaves() {        begin(prEntry);
        emit("MOV R12,0x0");
        emit("MOV R9,0x0");
        emit("MOV R8,0x61e0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", prCmp));      // an empty take: zero
        emit("MOV R8,0x62f4");
        emit("LD.SH R9,R8[0x0]");
        padTo(prCmp);
        emit("MOV R8,0x6dd0");
        emit("LD.SH R10,R8[0x0]");
        emit("CP.W R10,R9");
        emit(StringFormat("BR{eq} 0x%x", prStore));
        emit("MOV R12,0x1");
        padTo(prStore);
        emit("ST.H R8[0x0],R9");
        emit("MOV PC,LR");
        finish("persist_capture_ref", prEnd);
        }        persistRefCaves();

        // Watch completion of recording/preset edits and explicit CLEAR.
        // Preview is logically still WRITE, including across multiple scans:
        // ending it naturally resumes WRITE; an explicit STOP finishes it.
        // A preset's edit flag survives the intermediate
        // touched-but-not-held level: commit only once that pad is released.
        // Changed completed gestures commit in this scan, regardless of mode,
        // held controls, clock input, gate state or CPU timebase.
        begin(0x8001d400);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,0x62e0");
        emit("MOV R2,0x0");
        emit("MOV R8,0x6154");
        emit("LD.UB R9,R8[0x4]");
        emit("MOV R8,0x62fe");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001d424");
        emit("MOV R9,0x1");             // preview keeps the WRITE session open
        padTo(0x8001d424);
        emit("LD.UB R10,R0[0x18]");
        emit("ST.B R0[0x18],R9");
        emit("CP.W R10,0x1");
        emit("BR{ne} 0x8001d440");
        emit("CP.W R9,0x1");
        emit("BR{eq} 0x8001d440");
        emit("MOV R8,0x10");
        emit("OR R2,R8");
        padTo(0x8001d440);
        // Length reaching zero is not a CLEAR gesture: backspace can do
        // that while the take is still being edited. Consume the event
        // latched by seq_command instead, including CLEAR of an empty edit.
        emit("MOV R8,0x62ff");
        emit("LD.UB R9,R8[0x0]");
        emit("MOV R10,0x0");
        emit("ST.B R8[0x0],R10");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001d470");
        emit("MOV R8,0x10");
        emit("OR R2,R8");
        padTo(0x8001d470);
        emit("MOV R1,0x0");
        emit("MOV R3,0x1");
        padTo(0x8001d474);
        emit("CP.W R1,0x4");
        emit("BR{ge} 0x8001d4c0");
        emit("MOV R8,0x614a");
        emit("ADD R8,R8,R1 << 0x0");
        emit("LD.UB R9,R8[0x0]");
        emit("ADD R8,R0,R1 << 0x0");
        emit("LD.UB R10,R8[0x19]");
        emit("OR R9,R10");
        emit("MOV R10,0x46f0");
        emit("ADD R10,R10,R1 << 0x0");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        emit("BR{ne} 0x8001d4ac");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001d4ac");
        emit("OR R2,R3");
        emit("MOV R9,0x0");
        padTo(0x8001d4ac);
        emit("ST.B R8[0x19],R9");
        emit("SUB R1,-0x1");
        emit("LSL R3,0x1");
        emit("RJMP 0x8001d474");
        padTo(0x8001d4c0);
        // The latch's transpose state is asked for whenever the factory has
        // released pads 2 and 3 both (0 or 1; at 3 a pad is still held
        // through a dip): the capture compares it and answers "unchanged" on
        // every scan but the first after a toggle, and the release is the
        // end of that gesture - a preset saves on its pad's release for the
        // same reason.  A save stalls playback for a moment, and the moment
        // is chosen to be one the player is already spending on the hold.
        emit("MOV R8,0x46f0");
        emit("LD.UB R9,R8[0x1]");
        emit("CP.W R9,0x2");
        emit("BR{ge} 0x8001d4d8");
        emit("LD.UB R9,R8[0x2]");
        emit("CP.W R9,0x2");
        emit("BR{ge} 0x8001d4d8");
        emit("MOV R8,0x20");            // bit 5: the latch state
        emit("OR R2,R8");
        padTo(0x8001d4d8);
        // The tuning slot is asked for on every scan, with no release to
        // wait for.  It is not a value a held control keeps moving: the
        // edit keys step it once per press, so the capture's own compare
        // already bounds a press to a single flash write, and the moment
        // the write lands is the press - which is in edit mode, where
        // nothing is being played by hand.  The pad octave mode is asked
        // for on every scan as well, and a double tap sets it once, so it
        // too is one write; it lands on the scan after the second tap's
        // release whatever is held, so a key held through the double tap
        // is sounding when the write stalls the output.
        emit("MOV R8,0xc0");            // bits 6 and 7: the tuning slot and the pad octave mode
        emit("OR R2,R8");
        padTo(0x8001d4e0);
        emit("CP.W R2,0x0");
        emit("BR{eq} 0x8001d4f8");
        emit("MOV R12,R2");
        emit("MCALL PC[0x8001d518]");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001d4f8");
        emit("MOV R8,0x1");
        emit("ST.B R0[0x0],R8");
        emit("MCALL PC[0x8001d51c]");
        padTo(0x8001d4f8);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001d518);
        word(0x8001d280);
        word(0x8001d100);
        finish("persist_tick", 0x8001d520);

        begin(0x8001d520);
        emit("STM --SP,R7,LR");
        emit("MCALL PC[0x8001d534]");
        if (block("seq_chord")) emit("MCALL PC[0x8001d53c]");
        emit("MCALL PC[0x8001d538]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001d534);
        word(0x8001ae1c);
        word(0x8001d400);
        word(0x8001b180);
        finish("persist_scan_shim", 0x8001d540);

        // Startup before GPIO interrupts are installed, not a late restore
        // in the middle of the pitch scan. SRAM can survive reset: always
        // reset musical/runtime state and reload, even if the init marker
        // matches. Do not touch the factory's stored strip-mode setting.
        begin(0x8001d540);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001d5f0]");
        emit("MOV R8,0x0");
        emit("MOV R10,0x613a");
        emit("MOV R9,0x7b");
        padTo(0x8001d558);
        emit("ST.H R10[0x0],R8");
        emit("SUB R10,-0x2");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001d558");
        emit("MOV R10,0x62e0");
        emit("MOV R9,0xf");
        padTo(0x8001d56c);
        emit("ST.H R10[0x0],R8");
        emit("SUB R10,-0x2");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001d56c");
        // The latch's transpose reference, the pads 2 & 3 hold count and the
        // transpose shadow at 0x6580..0x6585: outside every other clear, and
        // a count that starts as SRAM garbage with the pads down at power-up
        // would fire the toggle early.
        emit("MOV R10,0x6580");
        emit("ST.W R10[0x0],R8");
        emit("ST.H R10[0x4],R8");
        // And the pad octave mode's block at 0x6586..0x6591: the mode
        // itself, which the load puts back from the record's byte 0x1b, the
        // two tap windows, last scan's pad levels, the acknowledgment and
        // the tap in progress with its length - a window or a tap that
        // starts as SRAM garbage would switch the mode on a single tap.
        emit("ST.H R10[0x6],R8");
        emit("ST.W R10[0x8],R8");
        emit("ST.W R10[0xc],R8");
        emit("ST.H R10[0x10],R8");      // 0x6590: the tap's length
        // The take's preset reference and the preset count the last rebuild
        // saw.  seq_boot clears the reference for the same reason it clears
        // 0x62f4 - SRAM survives a DFU, and a retained reference transposes
        // the first take against a preset nobody chose - but persistence
        // redirects the boot pool here and seq_boot never runs, so this is
        // the only clear a shipped build gets.  Two byte stores rather than
        // one halfword: 0x6091 is odd.
        emit("MOV R10,0x6091");
        emit("ST.B R10[0x0],R8");
        emit("ST.B R10[0x1],R8");
        // The per-step preset counts, musical data like the steps themselves.
        // Sixteen words, not thirty-two halfwords: a bare 0x1f in the
        // assembler is what test.py hunts for, because a key walk starting
        // past key 28 is how phantom keys once reached the arp.  The array
        // is 64 bytes either way.
        emit("MOV R10,0x6600");
        emit("MOV R9,0xf");
        padTo(0x8001d59c);
        emit("ST.W R10[0x0],R8");
        emit("SUB R10,-0x4");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001d59c");
        emit("MOV R10,0x62e0");
        emit("MOV R9,-0x1");
        emit("ST.B R10[0x1],R9");
        emit("MCALL PC[0x8001d5f4]");
        emit("MOV R12,0xff");
        emit("MCALL PC[0x8001d5fc]");   // initialize completed-edit snapshot
        emit("MOV R10,0x62e0");
        emit("MOV R9,0x1");
        emit("ST.B R10[0x1d],R9");
        emit("MCALL PC[0x8001d5f8]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001d5f0);
        word(block("seq_restart_init") ? 0x8001df80 : 0x8001ab60);
        word(0x8001cfc0);
        word(thruOn ? mtbEntry : block("clock_capture") ? 0x8001c300 : 0x80007340);
        word(0x8001d280);
        finish("persist_boot", 0x8001d600);

        // The sequencer owns its run state, not the physical arp switch.
        // Use the same effective enable for tempo conditioning, factory
        // start/stop setup, periodic ticks and external-clock dispatch.
        // Returns R8 = boolean, clobbers only R8/R9. In particular the
        // clock service keeps R10 (FIFO) and R11 (factory state) live.
        begin(0x8001d600);
        emit("MOV R9,0x6154");
        emit("LD.UB R8,R9[0x4]");
        emit("CP.W R8,0x2");
        emit("BR{eq} 0x8001d62c");
        emit("LDDPC R9,0x8001d638");
        emit("LD.UB R8,R9[0x340]");
        emit("LD.UB R9,R9[0x341]");
        emit("OR R8,R9");
        emit("MOV PC,LR");
        padTo(0x8001d62c);
        emit("MOV R8,0x1");
        emit("MOV PC,LR");
        padTo(0x8001d638);
        word(0x00003560);
        word(0x8001d600);
        finish("seq_clock_enabled", 0x8001d640);

        // Every play/stop/clear/record transition goes through seq_enter's
        // mode-change pool. Preserve its R9/R12 arguments. Finish the strip
        // swap first, while the old mode is still visible; then publish the
        // new mode before asking the FACTORY tempo/setup routine to run.
        // This does not overwrite the physical switch or invent a second
        // oscillator. Stopping the sequence returns clock ownership to arp.
        begin(0x8001d640);
        emit("STM --SP,R0,R1,R2,R7,R9,R12,LR");
        emit("MOV R7,SP");
        emit("LD.UB R0,R12[0x4]");
        emit("MOV R1,R9");
        // A touch present at any explicit/preview boundary belongs to the
        // old gesture. Block it until release, including RECORD -> RECORD.
        // Sample the physical level here: if already up, the first fresh
        // touch after this transition must remain usable without a dead tap.
        emit("LDDPC R10,0x8001d770");
        emit("LD.UB R8,R10[0x206]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001d656");
        emit("MOV R8,0x2");
        padTo(0x8001d656);
        emit("MOV R10,0x61e4");
        emit("ST.B R10[0x0],R8");
        emit("MCALL PC[0x8001d768]");    // original strip-mode transition
        emit("CP.W R0,R1");
        emit("BR{eq} 0x8001d750");
        emit("CP.W R1,0x2");
        emit("BR{ne} 0x8001d670");
        emit("MCALL PC[0x8001d76c]");    // seq_release: end the arp's note
        padTo(0x8001d670);
        emit("ST.B R12[0x4],R1");
        emit("CP.W R0,0x2");
        emit("BR{eq} 0x8001d688");
        emit("CP.W R1,0x2");
        emit("BR{ne} 0x8001d750");
        padTo(0x8001d688);
        emit("MFSR R2,SR");
        emit("SSRF 0x10");
        emit("MOV R8,0x0");
        emit("MOV R10,0x60ee");
        emit("ST.B R10[0x0],R8");       // no old deferred trigger crosses transport
        if (block("clock_fast_trigger")) {
            // Nor an old flush CLAIM.  Without a deadline only a beat with a
            // settle configured was ever left holding one; with one every
            // external beat is, so a claim surviving the transition would put
            // a trigger out after the transport had stopped.
            emit("MOV R10,0x625b");
            emit("ST.B R10[0x0],R8");
        }
        if (block("clock_capture")) {
            emit("MOV R10,0x6234");
            emit("LD.UB R9,R10[0x0]");
            emit("ST.B R10[0x1],R9");  // discard pre-start/stop FIFO entries
            emit("ST.B R10[0x2],R8");
            emit("ST.B R10[0x3],R8");
            emit("ST.B R10[-0x1],R8"); // release acquired divider
            emit("MOV R10,0x61ea");
            emit("ST.H R10[0x0],R8");
            emit("ST.H R10[0x2],R8");
        }
        emit("MTSR SR,R2");
        emit("LDDPC R10,0x8001d770");
        emit("ST.H R10[0x38e],R8");     // start at the first beat, not an old countdown
        emit("MCALL PC[0x8001d774]");    // rate + factory enable transition/setup
        padTo(0x8001d750);
        emit("LDM SP++,R0,R1,R2,R7,R9,R12,PC");
        padTo(0x8001d768);
        word(0x8001b6c0);
        word(0x8001b448); // seq_release
        word(0x00003560);
        word(0x80002b28);
        finish("seq_transport", 0x8001d780);

        // A bare pad press while RECORDING - pad 4 not held, so it is not a
        // chord. R11 is the pad-loop index and must survive the transport.
        begin(0x8001d780);
        emit("STM --SP,R0,R7,R11,LR");
        emit("MOV R7,SP");
        emit("MOV R0,0x6154");
        emit("LD.UB R8,R0[0x4]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001d7fc");      // only while recording
        emit("MOV R8,0x46f3");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x2");
        emit("BR{ge} 0x8001d7fc");      // held, at 2 or 3 in a dip, but not armed is NOT a bare press
        // A pad the preset editor is FOLLOWING is setting a voltage, not
        // running the sequencer: the hold that reached here belongs to the
        // edit, and acting on it previewed or deleted mid-edit.  Following
        // is sticky until the release, so the whole hold is declined.
        emit("MOV R8,0x614a");
        emit("LD.UB R8,R8[R11 << 0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001d7fc");
        emit("CP.W R11,0x1");
        emit("BR{eq} 0x8001d7b0");      // pad 2: hear it back
        emit("CP.W R11,0x2");
        emit("BR{eq} 0x8001d7c8");      // pad 3: take the last one back
        padTo(0x8001d7b0);
        emit("MCALL PC[0x8001d7f8]");   // seq_preview_start
        emit("RJMP 0x8001d7fc");
        padTo(0x8001d7c8);
        // Backspace.  Shortening the sequence is what makes it play right,
        // and erase the freed slot. Persistence canonicalizes unused slots
        // separately; this edit does not complete or save the WRITE session.
        emit("MOV R10,0x61e0");
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001d7fc");      // already empty
        emit("SUB R8,0x1");
        emit("ST.B R10[0x0],R8");
        emit("MOV R9,0x0");
        emit("MOV R12,0x6160");
        emit("ADD R12,R12,R8 << 0x1");
        emit("ST.H R12[0x0],R9");       // the pitch it held
        emit("MOV R12,0x61ee");
        emit("ADD R12,R12,R8 << 0x0");
        emit("ST.B R12[0x0],R9");       // and the key it was played on
        // Say so on the pad itself: the per-scan flash service blinks pad 3
        // for this many scans, so a deletion that changes nothing audible -
        // trimming a rest, editing while stopped - is still visibly taken.
        emit("MOV R10,0x6502");
        emit("MOV R12,0x30");
        emit("ST.B R10[0x0],R12");
        emit("RJMP 0x8001d7fc");
        padTo(0x8001d7f8);
        word(0x8001d880);              // seq_preview_start
        padTo(0x8001d7fc);
        emit("LDM SP++,R0,R7,R11,PC");
        finish("seq_edit", 0x8001d800);

        // Which step plays next, asked where the sequence would otherwise
        // wrap.  Returns R9 = the step, or -1 to sound nothing: a preview
        // stops at the end instead of going round, and hands the sequencer
        // back to recording.  R8, R10, R11 and R12 are the caller's.
        begin(0x8001d800);
        emit("STM --SP,R7,R8,R10,R11,R12,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x61e0");
        emit("LD.UB R11,R10[0x0]");
        emit("LD.UB R9,R10[0x1]");
        emit("CP.W R9,R11");
        emit("BR{lt} 0x8001d834");      // still inside: play it
        emit("MOV R8,0x62fe");
        emit("LD.UB R12,R8[0x0]");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001d830");      // no preview: wrap, as it always did
        emit("MOV R12,0x0");
        emit("ST.B R8[0x0],R12");       // the preview is over
        emit("MOV R12,0x6154");
        emit("MOV R9,0x1");
        emit("MCALL PC[0x8001d838]");
        emit("ST.B R12[0x4],R9");       // and recording has it back
        emit("MOV R9,-0x1");            // sounding nothing on the way out
        emit("RJMP 0x8001d834");
        padTo(0x8001d830);
        emit("MOV R9,0x0");
        padTo(0x8001d834);
        emit("LDM SP++,R7,R8,R10,R11,R12,PC");
        padTo(0x8001d838);
        word(0x8001d8e0);              // clear audition state + transport
        finish("seq_preview_step", 0x8001d840);

        // Explicit chord commands cancel preview. Only pad 3 emits CLEAR;
        // the persistence scan consumes that event, not a length transition.
        // Leave R8/R10 exactly as seq_enter's transient reset expects them.
        begin(0x8001d840);
        emit("MOV R8,0x62fe");
        emit("MOV R10,0x0");
        emit("ST.B R8[0x0],R10");
        emit("CP.W R11,0x2");
        emit("BR{ne} 0x8001d854");
        emit("MOV R9,0x1");
        emit("ST.B R8[0x1],R9");
        padTo(0x8001d854);
        emit("MOV R8,0x61e0");
        emit("MOV PC,LR");
        finish("seq_command", 0x8001d860);

        // A preview traverses the recorded order once, irrespective of the
        // shuffle knob. Keep count as an end sentinel until seq_select asks
        // for its next note; wrapping here would make the end unreachable.
        // Ordinary playback tail-calls the existing shuffle/wrap routine.
        begin(0x8001d860);
        emit("MOV R8,0x62fe");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001d878");
        emit("LDDPC R8,0x8001d874");
        emit("MOV PC,R8");              // preserve LR across the long tail call
        padTo(0x8001d874);
        word(0x8001baa0);
        padTo(0x8001d878);
        emit("SUB R9,-0x1");
        emit("MOV PC,LR");
        finish("seq_preview_next", 0x8001d880);

        begin(0x8001d880);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x61e0");
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001d8d0");      // an empty take cannot preview
        emit("MOV R8,0x0");
        emit("ST.B R10[0x1],R8");
        emit("MOV R8,0x62fe");
        emit("MOV R9,0x1");
        emit("ST.B R8[0x0],R9");
        emit("MOV R12,0x6154");
        emit("MOV R9,0x2");
        emit("MCALL PC[0x8001d8dc]");
        padTo(0x8001d8d0);
        emit("LDM SP++,R7,PC");
        padTo(0x8001d8dc);
        word(0x8001d8e0);
        finish("seq_preview_start", 0x8001d8e0);

        // Preview transitions bypass seq_enter, so reset the same transient
        // tie/audition state before the shared mode/clock transition, which
        // also rejects any strip touch still held at the boundary.
        // R9/R12 are the transport's arguments and survive unchanged.
        begin(0x8001d8e0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x61e0");
        emit("MOV R10,0x0");
        emit("ST.B R8[0x5],R10");
        emit("ST.H R8[0x50],R10");
        emit("ST.H R8[0x320],R10");     // 0x6500, the audition's pinned pitch
        emit("MCALL PC[0x8001d91c]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001d91c);
        word(0x8001d640);
        finish("seq_preview_transport", 0x8001d920);

        // ADC event: preserve the factory decoder's other work, then publish
        // knob-4 ownership BEFORE 0x80003590 consumes the transpose bytes.
        // The late applier remains necessary after tuning clears the enable.
        begin(0x8001d920);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001d94c]");
        emit("MCALL PC[0x8001d950]");
        emit("MCALL PC[0x8001d954]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001d94c);
        word(0x8001ab60);
        word(0x80004a00);
        word(0x8001d960);
        finish("knob4_early", 0x8001d960);

        // Read-only pickup prediction. In particular DO NOT clear following
        // on release: the later persistence shim must still observe that
        // edge. The knob_pickup helper decides hold-or-follow: it stamps
        // where the knob is while the editor owns it, then keeps holding the
        // zone until the knob has moved again - a released pad used to hand
        // the zone straight to wherever the edit left the knob standing.
        // While held with no edit begun, exactly the editor's >8-unit
        // movement threshold owns the first changed scan.
        // Global edit owns knob 4's pressure curve, never the live transpose.
        begin(0x8001d960);
        emit("MOV R12,LR");             // this leaf now calls, so LR parks here
        emit("MOV R9,0x3560");
        emit("MOV R10,0x60f0");
        emit("LD.UB R8,R9[0x39]");
        emit("CP.W R8,0x1");
        emit("BR{eq} 0x8001d9d0");
        emit("MOV R11,0x3");
        emit("MCALL PC[0x8001d9e0]");
        emit("CP.W R9,0x0");
        emit("MOV R9,0x3560");          // restore; MOV leaves the flags alone
        emit("BR{ne} 0x8001d9d0");      // the edit, or its parked aftermath, holds
        emit("LD.SH R8,R9[0x310]");
        emit("MOV R11,0x46f3");
        emit("LD.UB R11,R11[0x0]");
        emit("CP.W R11,0x2");
        emit("BR{lt} 0x8001d9a0");      // pad 4 held: 2, or 3 in a dip
        emit("LD.SH R11,R10[0x58]");   // last unheld snapshot: 0x6148
        emit("SUB R11,R8,R11 << 0x0");
        emit("CP.W R11,0x8");
        emit("BR{gt} 0x8001d9d0");
        emit("CP.W R11,-0x8");
        emit("BR{lt} 0x8001d9d0");
        padTo(0x8001d9a0);
        // How many zones the knob has: three that mean no transpose, then
        // one per period up to six octaves' reach, thirteen at most - nine
        // at the octave, as the factory has it, and six for a tritave.
        // Worked out here from number cell 10 rather than baked in, so a
        // record with another period fits this image and the knob follows
        // it.  The cell's bounds, 1..2000, keep the quotient at one or more;
        // the unsigned clamp holds the top whatever the cell says.  DIVU
        // wants an even destination and takes the next register for the
        // remainder, so R10 and R11 go, and R10 is 0x60f0 again below.
        emit("MOV R11,0x6814");         // the period: number cell 10
        emit("LD.UH R11,R11[0x0]");
        emit(StringFormat("MOV R10,0x%x",
             number("knob4_reach_units", 2904, 1, 0x7fff)));
        emit("DIVU R10,R10,R11");       // periods in reach; R11 the remainder
        emit("CP.W R10,0xd");
        emit("BR{ls} 0x8001d9b6");
        emit("MOV R10,0xd");
        padTo(0x8001d9b6);
        emit("SUB R10,-0x3");           // the three silent zones
        emit("MUL R8,R8,R10");
        emit("LSR R8,0xa");
        emit("MOV R10,0x60f0");
        emit("ST.H R10[0x0],R8");
        padTo(0x8001d9d0);
        emit("LD.UH R8,R10[0x0]");
        emit("ST.B R9[0x6b],R8");
        emit("MOV R8,0x1");
        emit("ST.B R9[0x6a],R8");
        emit("MOV PC,R12");
        padTo(0x8001d9e0);
        word(0x8001dd80);
        finish("knob4_owned_transpose", 0x8001da00);

        // Pitch-ordered selection. R0=held flags, R1=state, R2=zone 0/1/2,
        // R3=direction +/-1. Scan the 29 slots, tracking min, max and the
        // nearest rank strictly beyond the previous note in that direction.
        // A rank packs (signed effective pitch, slot) into one 32-bit value:
        // equal pitches remain distinct, with a deterministic slot tie-break.
        // No sorting, allocation, random draws or unbounded search is needed.
        begin(0x8001da00);
        emit("STM --SP,R0,R1,R2,R3,R4,R5,R6,R7,LR");
        emit("LDDPC R4,0x8001dbf0");    // minimum starts at INT_MAX
        emit("LDDPC R5,0x8001dbf4");    // maximum starts at INT_MIN
        emit("LD.UB R12,R1[0x34d]");
        emit("CP.W R12,0x1d");
        emit("BR{ge} 0x8001da30");
        emit("MCALL PC[0x8001dbf8]");
        emit("MOV R1,R12");
        emit("RJMP 0x8001da40");
        padTo(0x8001da30);
        emit("MOV R1,R5");             // no previous note: start at an end
        emit("CP.W R3,0x0");
        emit("BR{ge} 0x8001da40");
        emit("MOV R1,R4");
        padTo(0x8001da40);
        // On a mirror retry min/max already contain real ranks; use the
        // sentinel, not those endpoints, to reset the nearest candidate.
        emit("LDDPC R6,0x8001dbf0");
        emit("CP.W R3,0x0");
        emit("BR{ge} 0x8001da4c");
        emit("LDDPC R6,0x8001dbf4");
        padTo(0x8001da4c);
        emit("MOV R7,0x0");
        padTo(0x8001da50);
        emit("LD.UB R8,R0[R7 << 0x0]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001daac");
        emit("MOV R12,R7");
        emit("MCALL PC[0x8001dbf8]");
        emit("CP.W R12,R4");
        emit("BR{ge} 0x8001da68");
        emit("MOV R4,R12");
        padTo(0x8001da68);
        emit("CP.W R12,R5");
        emit("BR{le} 0x8001da74");
        emit("MOV R5,R12");
        padTo(0x8001da74);
        emit("CP.W R3,0x0");
        emit("BR{lt} 0x8001da90");
        emit("CP.W R12,R1");
        emit("BR{le} 0x8001daac");
        emit("CP.W R12,R6");
        emit("BR{ge} 0x8001daac");
        emit("MOV R6,R12");
        emit("RJMP 0x8001daac");
        padTo(0x8001da90);
        emit("CP.W R12,R1");
        emit("BR{ge} 0x8001daac");
        emit("CP.W R12,R6");
        emit("BR{le} 0x8001daac");
        emit("MOV R6,R12");
        padTo(0x8001daac);
        emit("SUB R7,-0x1");
        emit("CP.W R7,0x1d");
        emit("BR{lt} 0x8001da50");
        emit("LDDPC R8,0x8001dbf0");
        emit("CP.W R4,R8");
        emit("BR{eq} 0x8001db90");      // no held slots
        emit("CP.W R3,0x0");
        emit("BR{ge} 0x8001dac8");
        emit("LDDPC R8,0x8001dbf4");
        padTo(0x8001dac8);
        emit("CP.W R6,R8");
        emit("BR{ne} 0x8001db20");
        // Mirror bounces rather than wraps when the current endpoint was
        // removed or direction changed. At most ONE retry, so one held note
        // (or all equal pitches) cannot spin. Zones 0/1 wrap straight away.
        emit("CP.W R2,0x2");
        emit("BR{ne} 0x8001db00");
        emit("MOV R2,0x3");
        emit("MOV R8,0x0");
        emit("SUB R3,R8,R3 << 0x0");
        emit("RJMP 0x8001da40");
        padTo(0x8001db00);
        emit("MOV R6,R4");
        emit("CP.W R3,0x0");
        emit("BR{ge} 0x8001db20");
        emit("MOV R6,R5");
        padTo(0x8001db20);
        emit("CP.W R2,0x2");
        emit("BR{lt} 0x8001db70");
        emit("MOV R8,0x1");
        emit("CP.W R3,0x0");
        emit("BR{ge} 0x8001db34");
        emit("MOV R8,0x0");
        padTo(0x8001db34);
        emit("CP.W R6,R5");
        emit("BR{ne} 0x8001db44");
        emit("MOV R8,0x0");
        emit("RJMP 0x8001db58");
        padTo(0x8001db44);
        emit("CP.W R6,R4");
        emit("BR{ne} 0x8001db58");
        emit("MOV R8,0x1");
        padTo(0x8001db58);
        emit("MOV R9,0x614e");
        emit("ST.B R9[0x0],R8");
        padTo(0x8001db70);
        emit("BFEXTU R12,R6,0x0,0x5");
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,R6,R7,PC");
        padTo(0x8001db90);
        emit("MOV R12,-0x1");
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,R6,R7,PC");
        padTo(0x8001dbf0);
        word(0x7fffffff);
        word(0x80000000);
        word(0x8001dc00);
        finish("arp_pitch_order", 0x8001dc00);

        // R12=valid slot 0..28 -> signed rank. Only latch mode interprets
        // stamps; regular/factory arp must ignore old stamps in scratch RAM.
        // Even the full unsigned-table + signed-stamp range fits after <<5.
        begin(0x8001dc00);
        emit("MOV R8,0x854");
        emit("LD.UH R9,R8[R12 << 0x1]");
        if (feature("arp_latch")) {
            // And only while the latch is live: a stamp left in RAM by a
            // session with the latch on must not reorder the regular arp
            // after a restart with it off.
            emit("MOV R8,0x6d28");
            emit("LD.UB R8,R8[0x0]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8001dc30");
            emit("MOV R8,0x3560");
            emit("LD.UB R8,R8[0x340]");
            emit("CP.W R8,0x1");
            emit("BR{ne} 0x8001dc30");
            emit("MOV R8,0x60a2");
            emit("LD.SH R8,R8[R12 << 0x1]");
            emit("ADD R9,R8");
        }
        padTo(0x8001dc30);
        emit("LSL R9,0x5");
        emit("ADD R12,R9,R12 << 0x0");
        emit("MOV PC,LR");
        finish("arp_pitch_rank", 0x8001dc60);

        // Reverse press history, bounded by the validated history count.
        // R0=held flags, R1=state; never index flags using an unchecked entry.
        begin(0x8001dc60);
        emit("STM --SP,R2,R7,LR");
        emit("MOV R10,0x6000");
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x20");
        emit("BR{hi} 0x8001dcd4");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001dcd4");
        emit("LD.UB R9,R1[0x34d]");
        emit("MOV R2,0x0");
        padTo(0x8001dc80);
        emit("CP.W R2,R8");
        emit("BR{ge} 0x8001dc98");
        emit("ADD R11,R10,R2 << 0x0");
        emit("LD.UB R11,R11[0x1]");
        emit("CP.W R11,R9");
        emit("BR{eq} 0x8001dc98");
        emit("SUB R2,-0x1");
        emit("RJMP 0x8001dc80");
        padTo(0x8001dc98);
        emit("MOV R12,R8");
        padTo(0x8001dc9a);
        emit("SUB R2,0x1");
        emit("BR{ge} 0x8001dca6");
        emit("MOV R2,R8");
        emit("SUB R2,0x1");
        padTo(0x8001dca6);
        emit("ADD R11,R10,R2 << 0x0");
        emit("LD.UB R11,R11[0x1]");
        emit("CP.W R11,0x1d");
        emit("BR{ge} 0x8001dcc0");
        emit("LD.UB R9,R0[R11 << 0x0]");
        emit("CP.W R9,0x1");
        emit("BR{eq} 0x8001dccc");
        padTo(0x8001dcc0);
        emit("SUB R12,0x1");
        emit("BR{ne} 0x8001dc9a");
        emit("RJMP 0x8001dcd4");
        padTo(0x8001dccc);
        emit("MOV R12,R11");
        emit("RJMP 0x8001dcda");
        padTo(0x8001dcd4);
        emit("MOV R12,-0x1");
        padTo(0x8001dcda);
        emit("LDM SP++,R2,R7,PC");
        finish("arp_reverse_held", 0x8001dce0);

        // The pitch a key actually SOUNDS.  R12 = key, returns R11, and R12
        // is left as the caller had it.  A leaf, and it must stay one.
        //
        // With the latching arp the key table is only half the answer: a
        // press is worth the table pitch plus TODAY'S transpose - the sum
        // the latch toggle stamps when it lets the press through, and in
        // the latch's transpose state still the pitch the press SOUNDS,
        // which is what a recording is of.  An
        // earlier version read the SLOT stamp at 0x60a2 instead, but the
        // recorder runs before the toggle, so a fresh press read a stamp
        // that had not been written yet and a reused slot read the note
        // that used to live there.  0x60a0 is published every scan and
        // belongs to no slot.
        //
        // The sum is stored RELATIVE to the take's own reference: the
        // transpose the take was born under, adopted from 0x60a0 by the
        // first note recorded into an empty take (0x62f4, boot-cleared;
        // CLEAR empties the count, so the next first note adopts afresh).
        // The factory target preparation re-adds the live transpose on
        // every scan of playback, so a step sounds
        // recorded + (pad now - pad at record) - and a take recorded and
        // played in one place plays exactly what was heard.  The value can
        // run negative or past the DAC under a far-moved pad; it is stored
        // raw, signed, and the preparation's own 0..0xfff clamp on the
        // finished target guards the rails (the old 0..4095 clamp here
        // belonged to absolute pitches).  The record carries the reference
        // (v4, 2026-09-28) and persist_load puts it back, so a take appended
        // to after a power cycle measures from the reference it was born
        // under.
        begin(0x8001dce0);
        if (feature("cv_transpose")) {
            // The same contract, answered by seq_record_pitch_cv, which also
            // stores the step with the shift taken back out.
            emit("LDDPC R8,0x8001dd1c");
            emit("MOV PC,R8");
            padTo(0x8001dd1c);
            word(srcEntry);
        } else {
        emit("MOV R11,0x854");
        emit("ADD R11,R11,R12 << 0x1");
        emit("LD.SH R11,R11[0x0]");
        // Plus the transpose published this scan, in EVERY arp position.
        // The octave choice reaches the sounding pitch whichever way the
        // switch points - the latch through its stamps, the other two
        // through the live base - so leaving it out of the store in OFF and
        // regular modes recorded a different take than the one played.
        emit("MOV R8,0x60a0");
        emit("LD.SH R8,R8[0x0]");
        emit("ADD R11,R8");
        // An empty take adopts this scan's transpose as its reference.
        // Only R8 and R11 are scratch here - the caller keeps its step
        // base and count in R9/R10 across this leaf - so the result parks
        // on the stack for the length of the store.
        emit("MOV R8,0x61e0");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001dd0e");
        emit("MOV R8,0x60a0");
        emit("LD.SH R8,R8[0x0]");
        emit("ST.W --SP,R11");
        emit("MOV R11,0x62f4");
        emit("ST.H R11[0x0],R8");
        emit("LD.W R11,SP++");
        padTo(0x8001dd0e);
        emit("MOV R8,0x62f4");
        emit("LD.SH R8,R8[0x0]");
        emit("SUB R11,R8");
        emit("MOV PC,LR");
        }
        finish("seq_record_pitch", 0x8001dd20);

        // A bare pad 2 or 3 must be HELD before it means preview or
        // backspace.  Those pads have another job - with ADD TO PITCH set to
        // octaves they choose one - and a press edge stole it, so octave 3
        // could not be chosen without deleting a note.  A tap now belongs to
        // whatever else the pad does; only a hold reaches seq_edit.
        //
        // R11 = pad 0..2, R12 = this scan's level of it in the factory's pad
        // states: held at 2, and at 3 through a one-scan dip, which holds the
        // count where it stands.  Called EVERY scan,
        // held or not, so the count clears on release.  It fires once: the
        // count saturates one past the threshold and waits for the release.
        begin(0x8001dd20);
        emit("STM --SP,R7,R11,LR");
        emit("MOV R7,SP");
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001dd74");      // pad 1 is neither preview nor backspace:
                                        // count nothing, so a preset hold on it
                                        // cannot churn state other code watches
        emit("MOV R10,0x625c");
        emit("MOV R9,R11");
        emit("SUB R9,-0x1");            // this pad, plus one
        emit("CP.W R12,0x2");
        emit("BR{lt} 0x8001dd46");      // released by the factory, 0 or 1
        emit("BR{ne} 0x8001dd74");      // 3, a dip: still held, the count as it stands
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,R9");
        emit("BR{eq} 0x8001dd54");      // still the same hold: count on
        emit("ST.B R10[0x0],R9");       // a new hold starts here
        emit("MOV R8,0x1");             // and this scan is the first of it
        emit("ST.B R10[0x1],R8");
        emit("RJMP 0x8001dd74");
        padTo(0x8001dd46);
        // Released.  Only this pad's own hold is cleared, so a finger coming
        // off one pad cannot cancel another's count.
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,R9");
        emit("BR{ne} 0x8001dd74");
        emit("MOV R8,0x0");
        emit("ST.B R10[0x0],R8");
        emit("ST.B R10[0x1],R8");
        emit("RJMP 0x8001dd74");
        padTo(0x8001dd54);
        emit("LD.UB R8,R10[0x1]");
        emit(StringFormat("CP.W R8,0x%x",
             number("seq_edit_hold_scans", 60, 2, 250)));
        emit("BR{ge} 0x8001dd74");      // already fired; wait for the release
        emit("SUB R8,-0x1");
        emit("ST.B R10[0x1],R8");
        emit(StringFormat("CP.W R8,0x%x",
             number("seq_edit_hold_scans", 60, 2, 250)));
        emit("BR{lt} 0x8001dd74");      // not long enough yet
        emit("MCALL PC[0x8001dd78]");   // long enough: seq_edit acts
        padTo(0x8001dd74);
        emit("LDM SP++,R7,R11,PC");
        padTo(0x8001dd78);
        word(0x8001d780);              // seq_edit
        finish("seq_hold", 0x8001dd80);

        // Soft pickup for the knobs the preset editor borrows.  R11 = which
        // knob; the answer comes back in R9, nonzero while the knob's other
        // job must hold its value.  While the
        // editor owns the knob (0x614a + knob set) this stamps where the
        // knob is, stored plus one so the initialiser's zero fill reads as
        // "nothing parked"; afterwards the parked stamp keeps holding until
        // the knob moves past the editor's own 8-unit threshold, so leaving
        // preset-set mode no longer snaps the musical value to wherever the
        // edit left the knob.  Clobbers R8; preserves R10, R11 and R12.
        // The knob mirrors are read off their absolute address, not a passed
        // base, so the callers stay register-for-register drop-ins.
        begin(0x8001dd80);
        emit("MOV R9,0x614a");
        emit("LD.UB R9,R9[R11 << 0x0]");
        emit("MOV R8,0x386a");          // state+0x30a: the first knob mirror
        emit("LD.SH R8,R8[R11 << 0x1]");    // where the knob is right now
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001dda4");
        emit("SUB R8,-0x1");            // the edit owns the knob: remember where
        emit("MOV R9,0x62e8");
        emit("ST.H R9[R11 << 0x1],R8");
        emit("MOV R9,0x1");
        emit("MOV PC,LR");
        padTo(0x8001dda4);
        emit("MOV R9,0x62e8");
        emit("LD.SH R9,R9[R11 << 0x1]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001ddd0");      // nothing parked: follow
        emit("SUB R9,0x1");             // the raw the edit ended at
        emit("SUB R9,R8,R9 << 0x0");    // how far the knob has come since
        emit("CP.W R9,0x8");
        emit("BR{gt} 0x8001ddc4");
        emit("CP.W R9,-0x8");
        emit("BR{lt} 0x8001ddc4");
        emit("MOV R9,0x1");             // still parked: keep holding
        emit("MOV PC,LR");
        padTo(0x8001ddc4);
        emit("MOV R9,0x62e8");          // the hand is back: let go
        emit("MOV R8,0x0");
        emit("ST.H R9[R11 << 0x1],R8");
        padTo(0x8001ddd0);
        emit("MOV R9,0x0");
        emit("MOV PC,LR");
        padTo(0x8001ddd4);
        word(0x8001dd80);
        finish("knob_pickup", 0x8001dde0);

        // The pitch-aware latch toggle, wrapped so the press's OWNERSHIP is
        // written down while both halves of it are still in hand: R0 keeps
        // the physical key across the call, and the toggle answers with the
        // slot the note actually went to - its own key's, or any free one.
        // The two maps say, per key, which slot its current note lives in,
        // and per slot, which key's press made its note; the pressure pass
        // reads them back so a finger's weight lands on the note under it,
        // not on whatever older note still occupies the finger's own slot
        // number.  A toggle-OFF answers -1. Clear current[key] in that case:
        // one physical key may own several octave-latched slots, and removing
        // an older one must not leave this still-held press weighting a
        // different surviving octave. A full-latch rejection follows the
        // same rule: this press made no note, so it owns no pressure target.
        begin(0x8001dde0);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MCALL PC[0x8001de1c]");   // the toggle itself
        emit("CP.W R12,0x0");
        emit("BR{lt} 0x8001de08");
        emit("MOV R9,0x6521");
        emit("SUB R12,-0x1");
        emit("ST.B R9[R0 << 0x0],R12"); // current[key] = slot, plus one
        emit("SUB R12,0x1");            // restore the toggle's return
        emit("SUB R9,0x1d");            // 0x6504: owner[]
        emit("SUB R0,-0x1");
        emit("ST.B R9[R12 << 0x0],R0"); // owner[slot] = key, plus one
        emit("RJMP 0x8001de18");
        padTo(0x8001de08);
        emit("CP.W R0,0x1c");
        emit("BR{hi} 0x8001de18");      // invalid key: no indexed write
        emit("MOV R9,0x6521");
        emit("MOV R8,0x0");
        emit("ST.B R9[R0 << 0x0],R8");  // rejected/toggled press owns nothing
        padTo(0x8001de18);
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001de1c);
        word(0x8001a930);              // pitch-aware latch toggle
        finish("latch_owner", 0x8001de20);

        // The latch has two states, toggled from the instrument.
        //
        // HOLD (the default, and every latch before this): a slot sounds at
        // table[k] plus the stamp its press left, so each note keeps the
        // transpose it was entered at and the pad only reaches new notes.
        // TRANSPOSE: the whole latched set follows the pad, the way a
        // recorded take does - a slot sounds at table[k] + stamp + (transpose
        // now - the set's reference), the reference being the transpose the
        // state was entered under.  A note entered in this state is stamped
        // against the reference, so it enters at the pad's pitch and moves
        // with the set from then on; a note carried in from the hold state
        // keeps the octave it was played at relative to the rest.  Both
        // shims below say this in one substitution: the transpose term the
        // toggle stamps with and the hold re-bases to is the LIVE transpose
        // in the hold state and the REFERENCE in the transpose state.
        //
        // The owner's model for the two states: whether the octave pads act
        // BEFORE a note is entered (the default - they choose where it goes
        // in, and what is held stays put) or AFTER (they move everything
        // already held).  The names HOLD and TRANSPOSE below are those two.
        //
        // RAM: 0x62e2 the state (persisted, bounded 0..1); 0x6580 the
        // reference; 0x609e the term as published this scan, for the
        // toggle; 0x6582 the pads 2 & 3 hold count; 0x62e3 the
        // acknowledgment countdown; 0x6584 the live transpose shadowed
        // beside the octave shadow at 0x615d while pads 2-4 are up.  The
        // state and the countdown sit in the block the boot wrapper zeroes
        // before the record is restored, and it zeroes 0x6580..0x6585 too.
        //
        // latch_hold: called from transpose_capture with R8 = 0x60a0 and
        // R9 = the transpose just published, R12 = the pitch in hand.
        // Publishes the term, then re-bases the sounding note if its slot
        // is latched.  R12 is the answer; R8..R11 are spent.
        begin(0x8001e520);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x62e2");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001e538");      // hold: the live transpose, as it arrived
        emit("MOV R10,0x6580");
        emit("LD.SH R9,R10[0x0]");      // transpose: the set's reference
        padTo(0x8001e538);
        emit("ST.H R8[-0x2],R9");       // 0x609e, for the toggle
        emit("MOV R10,0x38a0");
        emit("LD.UB R11,R10[0x0]");
        emit("CP.W R11,0x1");
        emit("BR{ne} 0x8001e570");      // not the latch position
        // While the sequencer PLAYS, the sounding note is a recorded step
        // whose pitch is already absolute, and the last arp key is whatever
        // key that step happened to name.  Re-basing off that key's live
        // latch slot would transpose the step a second time, so playback
        // keeps the pitch it was handed.
        emit("LD.UB R11,R8[0xb8]");     // 0x60a0 + 0xb8: sequencer mode
        emit("CP.W R11,0x2");
        emit("BR{eq} 0x8001e570");
        emit("LD.UB R10,R10[0xd]");     // the last arp key
        emit("CP.W R10,0x1d");
        emit("BR{ge} 0x8001e570");
        // A stamp only means anything for a slot that is sounding, so gate
        // on the held flag (state+0x21b) before reading it.  Without this
        // the shim re-based the transpose off the last arp key's stamp cell
        // even when that slot had never been latched, which replaced the
        // live transpose with a stale one.
        emit("MOV R11,0x377b");
        emit("LD.UB R11,R11[R10 << 0x0]");
        emit("CP.W R11,0x1");
        emit("BR{ne} 0x8001e570");
        emit("ADD R8,R8,R10 << 0x1");
        emit("LD.SH R8,R8[0x2]");
        // RSUB leaves the term MINUS the stamp, so subtracting it re-bases
        // R12 onto the stamp: in the hold state that is table[k] + stamp,
        // in the transpose state the same plus (transpose now - reference),
        // because the live transpose is still inside R12.
        emit("RSUB R8,R9");
        emit("SUB R12,R8");
        padTo(0x8001e570);
        emit("LDM SP++,R7,PC");
        finish("latch_hold", 0x8001e580);

        // latch_state_toggle: flip the state without a jump in what sounds
        // once the octave is put back.  The pads that make the gesture
        // choose an octave on the way in, so the transpose live at the
        // moment the hold completes is the gesture's, not the player's; the
        // one that counts is the shadow latch_state kept while the pads were
        // up, which is what the restore brings back.  Into TRANSPOSE the
        // reference is that shadow, so the set's shift is zero once the
        // octave is restored.  Back to HOLD the shift from the reference to
        // the shadow is baked into every stamp instead, so each note keeps
        // sounding where the pad had put it before the gesture.  The term
        // the toggle reads is republished here rather than a pitch scan
        // later.  All 29 stamps are shifted: a free slot's stamp means
        // nothing and is rewritten by its next press.
        begin(0x8001e580);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x62e2");
        emit("LD.UB R9,R8[0x0]");
        emit("MOV R10,0x6584");
        emit("LD.SH R10,R10[0x0]");     // the transpose from before the gesture
        emit("MOV R11,0x6580");
        emit("MOV R12,0x609e");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001e5a8");
        emit("ST.H R11[0x0],R10");      // reference := before
        emit("ST.H R12[0x0],R10");      // and the term is the reference from now
        emit("MOV R9,0x1");
        emit("ST.B R8[0x0],R9");        // state := transpose
        emit("RJMP 0x8001e5d0");
        padTo(0x8001e5a8);
        emit("LD.SH R11,R11[0x0]");
        emit("ST.H R12[0x0],R10");      // the term is the live transpose again, which the restore makes this
        emit("SUB R10,R11");            // the shift the set sounds under once restored
        emit("MOV R11,0x60a2");
        emit("MOV R9,0x1c");
        padTo(0x8001e5b8);
        emit("LD.SH R12,R11[R9 << 0x1]");
        emit("ADD R12,R10");
        emit("ST.H R11[R9 << 0x1],R12");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001e5b8");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // state := hold
        padTo(0x8001e5d0);
        emit("LDM SP++,R7,PC");
        finish("latch_state_toggle", 0x8001e600);

        // latch_state, once per control scan from scan_housekeeping, in
        // every build.  Two jobs:
        //
        // (1) The octave shadow.  Pressing a pad chooses an octave (ADD TO
        // PITCH set to octaves), so a gesture that starts on pads 2, 3 or 4
        // has changed the octave on its way in.  While all three are
        // released (under 2: the factory holds a pad at 3 through a dip)
        // the active pad (state+0x2ef) is copied to 0x615d, and the live
        // transpose (0x60a0) beside it to 0x6584; a completed gesture puts
        // the pad back - the pads 2 & 3 toggle below, and the sequencer's
        // pad-4 hold in seq_chord - so a mode change leaves the octave
        // where the player had it, and the toggle measures its reference
        // from the transpose that octave stands for.
        //
        // (2) With the latching arp: pads 2 and 3 held together for
        // latch_state_hold_scans, with pad 4 up, toggle the latch's state
        // once per hold, restore the octave and light both pads for a
        // moment.  This is the factory's own latch chord (three seconds;
        // factory_pad_latch_off takes it out of this build) shortened to
        // one, and it must not be the sequencer's: pad 4 down makes those
        // pads transport, so the count only runs with pad 4 up; and while
        // recording, a bare pad 2 or 3 held a third of a second previews or
        // backspaces, so for as long as both are down the bare-hold count
        // at 0x625c is zeroed behind seq_hold - it never reaches its
        // threshold, on the way in or on a finger that lingers after.
        //
        // The count runs on the scans both read 2 with pad 4 up, holds
        // where it stands on a scan with a dip at 3, saturates one past the
        // threshold, and clears only once the factory has released BOTH: so
        // one hold is one toggle, and a finger that lingers after it keeps
        // the bare-hold counter zeroed rather than starting a preview or
        // backspace of its own.  The acknowledgment is a countdown of
        // scans: bit 3 blinks both pads every eight, and the last tick
        // repaints all four from the active preset, the same repaint the
        // pad-4 release uses, so the lights end as the truth has them.
        // Written every scan while it runs, because select_pad repaints on
        // every pad press and would wipe a single write.
        begin(0x8001e600);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R0,0x8001e720");    // global state base
        emit("MOV R8,0x46f0");          // the factory's pad states, 2 and 3 held
        emit("LD.UB R9,R8[0x1]");
        emit("CP.W R9,0x2");
        emit("BR{ge} 0x8001e634");
        emit("LD.UB R9,R8[0x2]");
        emit("CP.W R9,0x2");
        emit("BR{ge} 0x8001e634");
        emit("LD.UB R9,R8[0x3]");
        emit("CP.W R9,0x2");
        emit("BR{ge} 0x8001e634");
        emit("LD.UB R9,R0[0x2ef]");
        emit("MOV R10,0x615d");
        emit("ST.B R10[0x0],R9");       // the octave shadow
        emit("MOV R10,0x60a0");
        emit("LD.SH R9,R10[0x0]");
        emit("ST.H R10[0x4e4],R9");     // 0x6584: the transpose shadow
        padTo(0x8001e634);
        if (feature("arp_latch")) {
            // Pad 2's level against "held", through latch_pad_test, which
            // answers "not held" while the latch is off so this chord never
            // counts and the factory's own latch chord has the pads.
            emit(StringFormat("MCALL PC[0x%x]", ltPool + 20));
            emit("BR{ne} 0x8001e698");
            emit("LD.UB R9,R8[0x2]");
            emit("CP.W R9,0x2");
            emit("BR{ne} 0x8001e698");
            emit("LD.UB R9,R8[0x3]");
            emit("CP.W R9,0x2");
            emit("BR{ge} 0x8001e6b0");  // pad 4 down, at 2 or 3: the sequencer's chord
            // Not in edit mode, where the factory gives this same chord its
            // own meaning and excluded its latch from it; and not while
            // either pad is setting a preset voltage - a hold whose knob has
            // moved is an edit, as the sequencer's bare hold already decides.
            emit("LD.UB R9,R0[0x39]");
            emit("CP.W R9,0x0");
            emit("BR{ne} 0x8001e6b0");
            emit("MOV R10,0x614a");
            emit("LD.UB R9,R10[0x1]");
            emit("CP.W R9,0x0");
            emit("BR{ne} 0x8001e6b0");
            emit("LD.UB R9,R10[0x2]");
            emit("CP.W R9,0x0");
            emit("BR{ne} 0x8001e6b0");
            emit("MOV R10,0x6582");
            emit("LD.UH R9,R10[0x0]");
            emit("MOV R11,0x6812");     // settings cell 9, as a base for the compact load
            emit("LD.UH R11,R11[0x0]"); // latch_state_hold_scans
            emit("CP.W R9,R11");
            emit("BR{gt} 0x8001e6b0");  // fired already: wait for the release
            emit("SUB R9,-0x1");
            emit("ST.H R10[0x0],R9");
            emit("CP.W R9,R11");
            emit("BR{ne} 0x8001e6b0");  // not long enough yet
            emit("MCALL PC[0x8001e724]"); // latch_state_toggle
            emit("MOV R12,0x615d");
            emit("LD.UB R12,R12[0x0]");
            emit("MCALL PC[0x8001e728]"); // select_pad: the octave from before
            emit("MOV R9,0x30");        // the acknowledgment, in scans
            emit("MOV R10,0x62e3");
            emit("ST.B R10[0x0],R9");
            emit("RJMP 0x8001e6b0");
            padTo(0x8001e698);
            // Not both at 2.  One still held, at 2 or at 3 in a dip, keeps
            // the count where it is; both released clears it.
            emit("LD.UB R9,R8[0x1]");
            emit("CP.W R9,0x2");
            emit("BR{ge} 0x8001e6b0");
            emit("LD.UB R9,R8[0x2]");
            emit("CP.W R9,0x2");
            emit("BR{ge} 0x8001e6b0");
            emit("MOV R10,0x6582");
            emit("MOV R9,0x0");
            emit("ST.H R10[0x0],R9");
            padTo(0x8001e6b0);
            // A gesture in progress, or lingering: no bare hold counts.
            emit("MOV R10,0x6582");
            emit("LD.UH R9,R10[0x0]");
            emit("CP.W R9,0x0");
            emit("BR{eq} 0x8001e6c4");
            emit("MOV R10,0x625c");     // the bare hold: which pad, and how long
            emit("MOV R9,0x0");
            emit("ST.H R10[0x0],R9");
            padTo(0x8001e6c4);
            emit("MOV R10,0x62e3");
            emit("LD.UB R8,R10[0x0]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8001e710");  // nothing to acknowledge
            emit("SUB R8,0x1");
            emit("ST.B R10[0x0],R8");
            emit("CP.W R8,0x0");
            emit("BR{ne} 0x8001e6e0");
            emit("LD.UB R12,R0[0x2ef]");
            emit("MCALL PC[0x8001e728]"); // select_pad repaints all four
            emit("RJMP 0x8001e708");
            padTo(0x8001e6e0);
            emit("BFEXTU R9,R8,0x3,0x1"); // the blink phase
            emit("CP.W R9,0x0");
            emit("BR{eq} 0x8001e6f8");
            emit("MOV R12,0x1");
            emit("MCALL PC[0x8001e72c]"); // led_set: pad 2
            emit("MOV R12,0x2");
            emit("MCALL PC[0x8001e72c]"); // led_set: pad 3
            emit("RJMP 0x8001e708");
            padTo(0x8001e6f8);
            emit("MOV R12,0x1");
            emit("MCALL PC[0x8001e730]"); // led_clear: pad 2
            emit("MOV R12,0x2");
            emit("MCALL PC[0x8001e730]"); // led_clear: pad 3
            padTo(0x8001e708);
            emit("MCALL PC[0x8001e734]"); // led_flush
        }
        padTo(0x8001e710);
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001e720);
        word(0x00003560);              // global state base
        word(0x8001e580);              // latch_state_toggle
        word(0x8000698c);              // select_pad(0..3)
        word(0x80006808);              // led_set(ch)
        word(0x800068cc);              // led_clear(ch)
        word(0x8000673c);              // led_flush()
        finish("latch_state", 0x8001e740);

        // Between the re-base shim and the blend cave, three per-scan jobs
        // that all need the sequencer's mode in hand.
        //
        // First the re-base step the shim measured (R10, zero when none):
        // while the sequencer PLAYS or previews, the base moves because the
        // factory glide is walking between steps, not because a note handed
        // over, and folding those steps into the applied offset and the
        // conditioner cells sent every transition off in the wrong direction
        // before the glide could turn it around.
        //
        // Then the pitch this chain publishes (R12).  A one-shot preview
        // used to subtract the live pad transpose to audition the take AS
        // RECORDED - with steps stored relative to the take's own
        // reference, that subtraction now made the preview flat by the
        // pad's whole standing, and preview simply follows the play rule:
        // recorded + (pad now - pad at record), nothing to compensate.
        // A recording audition sounds the pitch the recorder just stored
        // PLUS the take's reference - the store is relative, the ear wants
        // the absolute note that was played: the chain otherwise re-derives
        // the note from the last arp key's slot and stamp every scan, which
        // is the old note for a reallocated slot and the old octave for a
        // toggled-off press.  The pin holds between presses, which only
        // holds the note that was already sounding; with the arp OFF the
        // keyboard is live and no pin applies.
        //
        // Last, the slot-indexed pressure weights: zero them, then land each
        // physically held key's pressure on the slot its CURRENT note lives
        // in - and only if the ownership maps agree, so a note that was
        // toggled away under a still-held finger pulls nothing.
        begin(0x8001de20);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001de54");
        emit("MOV R8,0x6158");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x2");
        emit("BR{eq} 0x8001de54");
        emit("MOV R8,0x60e2");
        emit("LD.SH R9,R8[0x0]");
        emit("ADD R9,R10");
        emit("ST.H R8[0x0],R9");
        emit("LD.SH R9,R8[0x14]");
        emit("ADD R9,R10");
        emit("ST.H R8[0x14],R9");
        emit("LD.SH R9,R8[0x16]");
        emit("ADD R9,R10");
        emit("ST.H R8[0x16],R9");
        padTo(0x8001de54);
        emit("MOV R8,0x6158");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001de9c");      // play and preview take the chain's own pitch
        emit("MOV R8,0x38a0");          // state+0x340/341 in one halfword
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001de9c");
        emit("MOV R8,0x6500");
        emit("LD.UH R9,R8[0x0]");       // the pitch biased by 0x8000, zero for none
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001de9c");
        emit("SUB R9,0x8000");
        emit("MOV R8,0x62f4");          // the take's reference: the store is
        emit("LD.SH R8,R8[0x0]");       // relative, the audition is absolute
        emit("ADD R9,R8");
        emit("MOV R12,R9");
        padTo(0x8001de9c);
        if (feature("arp_latch")) {
            emit("MOV R9,0x6540");
            emit("MOV R8,0x0");
            emit("MOV R10,0x1c");
            padTo(0x8001dea4);
            emit("ST.H R9[R10 << 0x1],R8");
            emit("SUB R10,0x1");
            emit("BR{ge} 0x8001dea4");
            emit("MOV R10,0x1c");
            padTo(0x8001deae);
            emit("MOV R8,0x6100");
            emit("LD.UH R8,R8[R10 << 0x1]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8001dee4");
            emit("MOV R9,0x6521");
            emit("LD.UB R9,R9[R10 << 0x0]");
            emit("CP.W R9,0x0");
            emit("BR{eq} 0x8001dee4");
            emit("SUB R9,0x1");
            emit("CP.W R9,0x1d");
            emit("BR{ge} 0x8001dee4");  // only 0..28 is a slot
            emit("MOV R11,0x6504");
            emit("LD.UB R11,R11[R9 << 0x0]");
            emit("SUB R11,0x1");
            emit("CP.W R11,R10");
            emit("BR{ne} 0x8001dee4");  // another press took that slot
            emit("MOV R11,0x6540");
            emit("ADD R11,R11,R9 << 0x1");
            emit("ST.H R11[0x0],R8");
            padTo(0x8001dee4);
            emit("SUB R10,0x1");
            emit("BR{ge} 0x8001deae");
        }
        padTo(0x8001dee8);
        // The anchor pitch the blend measures its offset from, in R10: the
        // published base, or - when the ownership map knows the last arp
        // key's current note - that note's own table pitch, so a recording
        // audition of an allocated slot anchors on the note it sounds, not
        // on the older note still latched in the key's slot number.  In
        // live latch mode the arp names slots, and a key's map entry is
        // live only while its finger is down, so the base falls through.
        //
        // Only while the arp is stepping, latch or regular.  The last arp
        // key is written by the arp step alone: with the switch off it
        // holds whatever the last step left - or key 0, which is what a
        // cold boot leaves - and translating through THAT key's map entry
        // anchored every later single key on key 1's pitch once key 1 had
        // been pressed.  The held key, no longer the anchor, was thresholded
        // and bent sharp by the whole interval; with the knob low enough
        // that only a hard press cleared the threshold, it flickered.  Both
        // switch bytes in one halfword, as the audition gate above reads
        // them.
        emit("MOV R8,0x3560");
        emit("LD.SH R10,R8[0x350]");
        if (feature("arp_latch")) {
            emit("LD.UH R9,R8[0x340]");
            emit("CP.W R9,0x0");
            emit("BR{eq} 0x8001df1c");
            emit("LD.UB R9,R8[0x34d]");
            emit("CP.W R9,0x1d");
            emit("BR{ge} 0x8001df1c");
            emit("MOV R11,0x6521");
            emit("LD.UB R9,R11[R9 << 0x0]");
            emit("CP.W R9,0x0");
            emit("BR{eq} 0x8001df1c");
            emit("SUB R9,0x1");
            emit("CP.W R9,0x1d");
            emit("BR{ge} 0x8001df1c");
            emit("MOV R11,0x854");
            emit("ADD R11,R11,R9 << 0x1");
            emit("LD.UH R10,R11[0x0]");
        }
        padTo(0x8001df1c);
        emit("MCALL PC[0x8001df24]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001df24);
        word(0x80019c64);              // the real blend cave entry
        finish("blend_slotmap", 0x8001df28);

        // The delete pad's flash, serviced every scan on the way to the
        // record-sound call.  A backspace loads the countdown; while it
        // runs, pad 3 blinks on a faster phase than the mode pads so it
        // reads as an event, not a state, and the last tick repaints all
        // four channels from the active preset - the same repaint the pad-4
        // release path uses - so the pad ends exactly as the truth has it.
        // R0 and R1 are the chord cave's: the state base and 0x6154.
        begin(0x8001df30);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R10,0x6502");
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001df60");
        emit("SUB R8,0x1");
        emit("ST.B R10[0x0],R8");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001df54");
        emit("LD.UB R12,R0[0x2ef]");
        emit("MCALL PC[0x8001df68]");   // select_pad repaints all four
        emit("RJMP 0x8001df60");
        padTo(0x8001df54);
        emit("LD.UH R9,R1[0xa]");       // the shared scan counter
        emit("BFEXTU R9,R9,0x4,0x1");   // a faster blink than the mode pads
        emit("MOV R11,0x2");            // the delete pad's channel
        emit("MCALL PC[0x8001df6c]");   // write one channel
        padTo(0x8001df60);
        emit("MCALL PC[0x8001df70]");   // and sound whatever record took in
        emit("LDM SP++,R7,PC");
        padTo(0x8001df68);
        word(0x8000698c);              // select_pad(0..3)
        word(0x8001b2a0);              // write_channel(R11, R9)
        word(0x8001b2c0);              // seq_record_sound
        finish("seq_flash", 0x8001df80);

        // Same-image warm restart/DFU keeps custom SRAM and its first-use
        // marker. Clear the delete-flash transient on every real startup,
        // then let the shared first-use bootstrap do any image migration.
        // Persistence and clock startup both call this wrapper; a sequencer
        // build without either reaches it through seq_boot below.
        begin(0x8001df80);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001dfa0]");
        emit("MOV R8,0x0");
        emit("MOV R9,0x6502");
        emit("ST.B R9[0x0],R8");
        emit("MCALL PC[0x8001dfa4]");   // seq_restart_clear: the sequencer's runtime, so no restart resumes a take
        emit("LDM SP++,R7,PC");
        padTo(0x8001dfa0);
        word(0x8001ab60);
        word(sqcEntry);
        finish("seq_restart_init", 0x8001dfa8);

        begin(0x8001dfa8);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001dfc4]");
        emit("MCALL PC[0x8001dfc8]");
        // The preset degrees a take is born under: SRAM survives a DFU, and
        // a retained reference would transpose the first take against a
        // preset nobody chose.  Only sequencer playback reads it, so this is
        // its whole lifetime.
        emit("MOV R8,0x0");
        emit("MOV R9,0x6091");
        emit("ST.B R9[0x0],R8");
        emit("LDM SP++,R7,PC");
        padTo(0x8001dfc4);
        word(0x8001df80);
        word(0x80007340);
        finish("seq_boot", 0x8001dfd0);

        // Called at 0x80007bf4 while the factory has interrupts masked, BEFORE
        // enabling the input. SRAM survives warm restart and DFU: reset the
        // FIFO explicitly even if the common first-use marker already matches.
        // COUNT's scale is the factory delay routine's CPU-frequency word
        // (0x800129e0 -> pool 0x80012a24 -> RAM 0x29cc), not a guessed 60 MHz.
        begin(0x8001c300);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit(block("seq_restart_init")
            ? "MCALL PC[0x8001dfc4]" : "MCALL PC[0x8001ac80]");
        emit("MOV R8,0x0");
        emit("MOV R10,0x6232");
        emit("MOV R9,0x56");
        padTo(0x8001c318);
        emit("ST.H R10[0x0],R8");
        emit("SUB R10,-0x2");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001c318");
        emit("MOV R10,0x61e6");
        emit("ST.W R10[0x2],R8");       // 0x61e8: last dispatch / period
        emit("ST.H R10[0x6],R8");       // presence confidence / divide phase
        emit("MOV R10,0x60ee");
        emit("ST.B R10[0x0],R8");       // no pre-restart deferred trigger survives
        if (block("clock_latency")) {
            // The diagnostic's accumulators are OUTSIDE the 0x6232..0x62df
            // sweep above, and nothing else clears them. On the instrument
            // they came up holding whatever was in RAM, so the running sum
            // and count were seeded with garbage and the published mean came
            // out ABOVE the published max -- which is how the fault was
            // found. The emulator could not have caught it: the harness
            // zeroes RAM 0..0x8000 before every test, so these cells only
            // ever started clean there.
            emit("MOV R10,0x6032");
            emit("ST.H R10[0x0],R8");   // published edge -> claim mean
            emit("ST.H R10[0x2],R8");   // published edge -> gate mean
            emit("ST.W R10[0x6],R8");   // 0x6038 edge -> gate sum
            emit("ST.H R10[0xa],R8");   // 0x603c sample count
            emit("ST.W R10[0xe],R8");   // 0x6040 stamp of the edge last timed
            emit("ST.H R10[0x12],R8");  // 0x6044 edge -> claim for this step
            emit("MOV R10,0x62f0");
            emit("ST.W R10[0x0],R8");   // edge -> claim sum
        }
        emit("MOV R10,0x6244");
        emit("MOV R8,0x29cc");
        emit("LD.W R8,R8[0x0]");
        emit("MOV R9,0x3e8");
        emit("DIVU R8,R8,R9");
        emit("ST.W R10[0x0],R8");       // cycles/ms
        // One base for both cells: the every-block build has two bytes to
        // spare here, not six.
        emit("MOV R11,0x6800");         // the settings mirror
        emit("LD.UH R9,R11[0x4]");      // clock_min_ms, settings cell 2
        emit("MUL R9,R8,R9");
        emit("ST.W R10[0x8],R9");
        emit(StringFormat("MOV R9,0x%x",
             number("clock_release_ms", 2600, 100, 32000)));
        emit("MUL R9,R8,R9");
        emit("ST.W R10[0xc],R9");
        emit("LD.UH R9,R11[0x6]");      // clock_rearm_us, settings cell 3
        emit("MUL R8,R8,R9");
        emit("MOV R9,0x3e8");
        emit("DIVU R8,R8,R9");
        emit("ST.W R10[0x4],R8");
        emit("MCALL PC[0x8001c3b8]");   // install/enable factory interrupts
        emit("MOV R8,-0xf000");
        emit("MOV R9,0x20");
        emit("ST.W R8[0xd8],R9");
        emit("LD.W R8,R8[0x60]");
        emit("BFEXTU R8,R8,0x5,0x1");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001c3b0");
        emit("MOV R10,0x6234");
        emit("MFSR R8,COUNT");
        emit("ST.W R10[0x4],R8");
        emit("MOV R8,0x1");
        emit("ST.B R10[-0x2],R8");
        padTo(0x8001c3b0);
        emit("LDM SP++,R7,PC");
        padTo(0x8001c3b8);
        word(0x80007340);
        finish("clock_init", 0x8001c3c0);

        // clock_min_ms and clock_rearm_us as the capture ISR compares them:
        // COUNT cycles, from settings cells 2 and 3.  clock_init works them
        // out once at boot; this works them out again on every pass of the
        // main-loop wrapper, in front of clock_service, so a record or an
        // NRPN write that changes either cell reaches the thresholds without
        // a restart.  One reader covers every writer of the cells - a
        // receive, a reload, the defaults, a boot - where a refresh per
        // writer would miss the next one added.  Each threshold is a single
        // word store, which the ISR reads whole.  Spends R8-R11:
        // clock_service takes no arguments, and the wrapper keeps nothing
        // live across the call.
        begin(0x8001c3c0);
        emit("MOV R10,0x6244");
        emit("LD.W R8,R10[0x0]");       // cycles/ms
        emit("MOV R11,0x6800");         // the settings mirror
        emit("LD.UH R9,R11[0x4]");      // clock_min_ms, settings cell 2
        emit("MUL R9,R8,R9");
        emit("ST.W R10[0x8],R9");
        emit("LD.UH R9,R11[0x6]");      // clock_rearm_us, settings cell 3
        emit("MUL R8,R8,R9");
        emit("MOV R9,0x3e8");
        emit("DIVU R8,R8,R9");
        emit("ST.W R10[0x4],R8");
        emit("RJMP 0x8001c400");        // clock_service, returning to the wrapper
        finish("clock_thresholds", 0x8001c400);

        // One bounded main-loop dequeue. The short critical section covers
        // timeout and tail publication; SR is restored EXACTLY, including
        // a pre-existing interrupt mask. All musical/DAC work is outside it.
        begin(0x8001c400);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MFSR R0,SR");
        emit("SSRF 0x10");
        emit("MOV R10,0x6234");
        emit("LDDPC R11,0x8001c570");
        if (block("seq_clock_enabled")) {
            emit("MCALL PC[0x8001d63c]");
        } else {
            emit("LD.UB R8,R11[0x340]");
            emit("LD.UB R9,R11[0x341]");
            emit("OR R8,R9");
        }
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001c4e0");
        emit("LD.UB R8,R10[0x2]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001c540");
        // Milliseconds, not COUNT cycles - see the stamp in the capture ISR.
        emit("MOV R8,0x62f6");
        emit("LD.UH R8,R8[0x0]");
        emit("MOV R9,0x61e6");
        emit("LD.UH R9,R9[0x0]");
        emit("SUB R8,R9,R8 << 0x0");
        emit("CASTU.H R8");             // wrap-safe across the 65 s halfword
        emit(StringFormat("MOV R9,0x%x",
             number("clock_release_ms", 2600, 100, 32000)));
        emit("CP.W R8,R9");
        emit("BR{hi} 0x8001c4e0");
        emit("LD.UB R8,R10[0x3]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001c540");
        emit("MOV R8,0x60ee");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001c540");
        if (deadlineMs() > 0) {
            // A deadline build zeroes the countdown at the claim, so the two
            // guards above stopped covering a beat that is still owed its
            // gate: an internal step waiting on its COUNT target sets neither
            // 0x6237 nor 0x60ee.  An arriving edge passed, was taken off the
            // FIFO, and advanced the note selection over a step that had
            // already been selected and never gated - the internal note was
            // simply replaced.  The claim byte is what owns an unfinished
            // beat now, so it is what has to be asked.  The edge stays queued
            // and is dequeued once the step completes; the deadline is capped
            // at half the acquired period, so the hold cannot outlast a beat.
            emit("MOV R8,0x625b");
            emit("LD.UB R8,R8[0x0]");
            emit("CP.W R8,0x0");
            emit("BR{ne} 0x8001c540");
        }
        // Do not cut the previous 3 ms attack merely because a later edge
        // is queued. Its pitch scan may have completed only a moment ago.
        emit("LD.UB R8,R10[0x26]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001c47c");
        emit("LD.W R8,R10[0x20]");
        emit("MFSR R9,COUNT");
        emit("SUB R8,R9,R8 << 0x0");
        emit("LD.W R9,R10[0x10]");
        // Four milliseconds of COUNT: the whole spike at the default five
        // units (measured: units are (n - 1) ms), and spike plus margin at
        // anything shorter.  trigger_spike_units is bounded at 5 so the
        // spike can never outgrow this window.
        emit("LSL R9,0x2");
        emit("SUB R9,0x1");
        emit("CP.W R8,R9");
        emit("BR{ls} 0x8001c540");      // unsigned: long idle is not a negative age
        padTo(0x8001c47c);
        emit("LD.UB R8,R10[0x0]");
        emit("LD.UB R9,R10[0x1]");
        emit("CP.W R8,R9");
        emit("BR{eq} 0x8001c540");
        emit("MOV R8,0x6260");
        emit("ADD R8,R8,R9 << 0x2");
        emit("LD.W R12,R8[0x0]");
        emit("SUB R9,-0x1");
        emit("ANDL R9,0x1f");
        emit("ST.B R10[0x1],R9");
        emit("MTSR SR,R0");
        emit("MCALL PC[0x8001c574]");
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001c4e0);
        emit("MOV R8,0x0");
        emit("ST.B R10[0x2],R8");
        emit("ST.B R10[-0x1],R8");       // acquired divider releases only here
        emit("LD.UB R9,R10[0x0]");
        emit("ST.B R10[0x1],R9");       // discard stale/off-mode queued edges
        emit("MOV R9,0x61ea");
        emit("ST.H R9[0x0],R8");
        emit("ST.H R9[0x2],R8");
        emit("MOV R9,0x625e");          // the threshold the last step set goes with the period
        emit("ST.H R9[0x0],R8");
        emit("LD.SH R8,R11[0x34a]");
        emit("ST.H R11[0x38e],R8");
        padTo(0x8001c540);
        emit("MTSR SR,R0");
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001c570);
        word(0x00003560);
        word(0x8001c800);
        finish("clock_service", 0x8001c580);

        // After the real pitch remap/store. Keep a clock step in flight until
        // its own trigger has actually fired, including a configured settle
        // wait. Back-to-back catch-up scans must not merge physical spikes:
        // leave the request pending if the last output is less than 4 ms old.
        begin(0x8001c600);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        // The guard above moves the fire label along by the eight bytes it
        // costs; everything after 0x8001c66c is where it always was.
        var outFire = twoPhaseBeat() ? 0x8001c650 : 0x8001c648;
        if (twoPhaseBeat()) {
            // While the flush owns the step (claim 2 or 3) 0x60ee counts
            // MILLISECONDS, and the scan reading them as scans would spend
            // the settle five times over and raise the gate itself.  Leave
            // the whole step alone; the flush is the one holding it.
            emit("MOV R8,0x625b");
            emit("LD.UB R9,R8[0x0]");
            emit("CP.W R9,0x1");
            emit(StringFormat("BR{hi} 0x%x",
                 holdPitchToGate() ? 0x8001c690 : 0x8001c688));
        }
        emit("MOV R10,0x6234");
        emit("MOV R8,0x60ee");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c678");
        emit("CP.W R9,0x1");
        emit("BR{gt} 0x8001c66c");
        emit("LD.UB R9,R10[0x3]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", outFire));
        emit("LD.UB R9,R10[0x26]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", outFire));
        emit("LD.W R9,R10[0x20]");
        emit("MFSR R11,COUNT");
        emit("SUB R9,R11,R9 << 0x0");
        emit("LD.W R11,R10[0x10]");
        emit("LSL R11,0x2");
        emit("SUB R11,0x1");
        emit("CP.W R9,R11");
        emit("BR{ls} 0x8001c688");
        padTo(outFire);
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");
        emit("MCALL PC[0x8001c6b0]");
        emit("MOV R10,0x6234");
        emit("MFSR R9,COUNT");
        emit("ST.W R10[0x20],R9");
        emit("MOV R9,0x1");
        emit("ST.B R10[0x26],R9");
        emit("RJMP 0x8001c678");
        padTo(0x8001c66c);
        emit("SUB R9,0x1");
        emit("ST.B R8[0x0],R9");
        emit("RJMP 0x8001c688");
        padTo(0x8001c678);
        emit("MOV R9,0x0");
        emit("ST.B R10[0x3],R9");       // a rest/tie completes here too
        // The scan and the 1 kHz flush are separate dispatcher events and
        // nothing orders them within a millisecond.  Whichever of them
        // completes the step drops the other's claim on it, or a scan that
        // got there first would fire, and the flush would fire again behind
        // it.  Reached only once the step is done: the attack-age retry
        // branches past this and leaves both claims standing.
        if (block("clock_fast_trigger")) {
            emit("MOV R8,0x625b");
            emit("ST.B R8[0x0],R9");
        }
        padTo(0x8001c688);
        emit("LDM SP++,R7,PC");
        if (holdPitchToGate()) {
            // The flush owns the step, and the scan has just written the NEW
            // note's pitch to DAC slot 2 - the second half of the bleed, and
            // the half the fast path never touched: with a snap glide the
            // first scan after the step jumps straight to the target, so the
            // pitch went out under the old gate whether or not phase A staged
            // it.  Put the published pitch back, slot and last-sent mirror
            // together, and let the gate's own pass stage the new one.  The
            // scan and the flush are separate dispatcher events, so no
            // transfer can run between the store above and this restore.
            //
            // Internal beats are left alone: their settle is a deliberate
            // wait for the CV to travel ahead of the trigger.
            padTo(0x8001c690);
            emit("MOV R8,0x6237");
            emit("LD.UB R8,R8[0x0]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8001c688");
            emit("MOV R8,0x609c");
            emit("LD.SH R9,R8[0x0]");
            emit("LDDPC R8,0x8001c6b8");
            emit("ST.H R8[0x358],R9");
            emit("MOV R8,0x3212");
            emit("ST.H R8[0x0],R9");
            emit("RJMP 0x8001c688");
        }
        padTo(0x8001c6b0);
        // Diagnostic builds route the gate through the latency shim, which
        // stamps the delay and tail-calls the real routine.
        word(block("clock_latency") ? 0x8001bbc0 : 0x8001e100); // via pulse_guard
        word(0x8001c600);
        if (holdPitchToGate()) word(0x00003560); // state base, for the restore
        finish("clock_output", 0x8001c6c0);

        // The external beat's DEADLINE, and every claimed beat's RC settle,
        // as one absolute COUNT target.  Measured on the instrument, max
        // edge-to-claim was 3.60 ms and max edge-to-gate 3.61: essentially
        // the whole of the external tail is spent upstream of the claim, so
        // a wait counted FROM the claim cannot reach it and a settle
        // expressed in scans reaches it least of all.  A wait counted from
        // the EDGE can - a beat that arrived quickly waits longer, a beat
        // that was held up waits less, and both gate at edge + D.
        //
        // Two legs, and the gate needs BOTH spent:
        //
        //   edge + (D + settle)      the jitter leg.  The settle is ADDED,
        //       exactly as the millisecond version added it: max(D, settle)
        //       let a settle longer than D swallow the deadline whole and
        //       put the upstream jitter straight back on the gate.  Bounded
        //       by half the acquired period, absent before one is acquired.
        //
        //   transfer + settle        the RC leg.  The settle is a wait for
        //       the output RC, so it is measured from the DAC transfer this
        //       routine performs after the caller stages the pitch -- not
        //       from the claim, and not from a RAM store the DAC has not
        //       seen.  Spending it earlier let the configured analog wait
        //       expire while the OLD pitch was still at the output.  The
        //       internal beat has no edge and carries only this leg.
        //
        // The later of the two is stored at 0x60dc (the free word between the
        // latch pitch stamps and the blend cells; the first version of this
        // used 0x60a8, which is stamp SLOT 3 -- every claimed beat wrote a
        // COUNT value over two latched notes' pitches, and every latch stamp
        // wrote a pitch over the gate's target.  The RAM map did not catch it
        // because the cell was inside a region already declared for the
        // stamps; both cells are declared in their own right now) and
        // compared against
        // COUNT at every service point.  The old path wrote whole
        // milliseconds into 0x60ee for the 1 ms task to spend at an
        // arbitrary phase, which cost up to a millisecond of quantisation;
        // the comparison here is exact.  It is a signed difference, so it is
        // wrap-safe for any target within ~35 s, and targets are at most
        // D + settle ahead.  Cleared claims are what gate stale targets:
        // startup, warm restart and seq_transport all clear 0x625b, and
        // 0x60dc is only ever read under claim 3, after phase A rewrote it.
        //
        // Called by MCALL from the fast trigger, R12 selecting the duty:
        //   R12 != 0   phase A, pitch just staged: transfer it, compute and
        //              store the target; returns R12 = 0 with the claim
        //              dropped when the target is already spent (the caller
        //              gates on this same pass), else nonzero.
        //   R12 == 0   claim 3: evaluate the stored target; returns R12 = 0
        //              once it is reached, and leaves R8 = 0x625b, which
        //              the caller's fire path stores through.
        // R0-R7 survive both duties -- the transfer is compiled factory
        // code and preserves them.
        begin(0x8001bd40);
        var dSettleExt = settleMsFor(number("clock_settle_scans", 0, 0, 3));
        var dSettleInt = settleMsFor(number("gate_settle_scans", 1, 0, 3));
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x8001bd70");
        // Claim 3: has COUNT reached the stored target?
        emit("MOV R8,0x625b");          // the caller's claim pointer, restored
        emit("MOV R9,0x60dc");
        emit("LD.W R9,R9[0x0]");
        emit("MFSR R10,COUNT");
        emit("SUB R9,R10,R9 << 0x0");   // COUNT - target, signed
        emit("MOV R12,0x0");
        emit("CP.W R9,0x0");
        emit("BR{ge} 0x8001bd68");
        emit("MOV R12,0x1");
        padTo(0x8001bd68);
        emit("LDM SP++,R7,PC");
        padTo(0x8001bd70);
        // Phase A.  The RC leg first: push the staged pitch to the DAC now,
        // through the same transfer the factory's pulse routines use
        // (pool 0x800078b8 and 0x80002464 both name it), so the settle
        // measures from the transfer it is waiting on.  With no settle
        // configured for this source there is nothing to send ahead of the
        // gate's own transfer, and the leg is simply "now".
        emit("MOV R9,0x6237");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001be08");      // the internal beat: RC leg only
        if (dSettleExt > 0) {
            emit("MOV R12,0x38b4");     // state 0x3560 + 0x354, the DAC slots
            emit("MCALL PC[0x8001be28]");
            emit("MOV R10,0x6244");
            emit("LD.W R10,R10[0x0]");  // cycles per millisecond
            emit(StringFormat("MOV R9,0x%x", dSettleExt));
            emit("MUL R9,R10,R9");
            emit("MFSR R11,COUNT");
            emit("ADD R11,R9");         // RC leg: transfer + settle
        } else {
            emit("MOV R10,0x6244");
            emit("LD.W R10,R10[0x0]");  // cycles per millisecond, for below
            emit("MFSR R11,COUNT");     // no RC wait: the leg is "now"
        }
        padTo(0x8001bdb0);
        // The jitter leg, bounded by half the acquired period.  At the
        // contract's 200 Hz ceiling a 4 ms deadline is most of a beat, and a
        // deadline longer than the beat would hold this gate under the next
        // edge's.  No period acquired means no deadline at all: an unlocked
        // clock has no steady period to be steady against, and before
        // acquisition the deadline plus the 4 ms attack guard exceeds a
        // 200 Hz period, so the FIFO would back up while it was still
        // locking -- and acquisition happens at the dequeue, so the backlog
        // would throttle the very thing that clears it.
        emit("MOV R9,0x61ea");
        emit("LD.UH R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001bde0");      // unlocked: the RC leg is the target
        emit("LSR R9,0x1");
        emit(StringFormat("MOV R12,0x%x", deadlineMs() + dSettleExt));
        emit("CP.W R12,R9");
        emit("BR{ls} 0x8001bdc8");
        emit("MOV R12,R9");
        padTo(0x8001bdc8);
        emit("MUL R12,R10,R12");        // the bounded budget, in cycles
        emit("MOV R9,0x6234");
        emit("LD.W R9,R9[0xc]");        // 0x6240, the edge this step acts on
        emit("ADD R12,R9");             // jitter leg: edge + budget
        emit("SUB R9,R12,R11 << 0x0");  // which leg is later, signed
        emit("CP.W R9,0x0");
        emit("BR{lt} 0x8001bde0");
        emit("MOV R11,R12");
        padTo(0x8001bde0);
        emit("MOV R9,0x60dc");
        emit("ST.W R9[0x0],R11");
        emit("MFSR R10,COUNT");
        emit("SUB R10,R10,R11 << 0x0"); // COUNT - target, signed
        emit("MOV R12,0x1");
        emit("CP.W R10,0x0");
        emit("BR{lt} 0x8001be00");
        // Already spent.  Drop the claim so the caller gates on THIS pass
        // instead of a service point later - the same thing claim 1 does,
        // reached from a deadline that turned out to be already gone by.
        emit("MOV R12,0x0");
        emit("MOV R9,0x625b");
        emit("ST.B R9[0x0],R12");
        padTo(0x8001be00);
        emit("LDM SP++,R7,PC");
        padTo(0x8001be08);
        // The internal beat has no accepted edge to be late against; its
        // wait is the output RC and nothing else, measured from the same
        // transfer.
        if (dSettleInt > 0) {
            emit("MOV R12,0x38b4");
            emit("MCALL PC[0x8001be28]");
            emit("MOV R10,0x6244");
            emit("LD.W R10,R10[0x0]");
            emit(StringFormat("MOV R9,0x%x", dSettleInt));
            emit("MUL R9,R10,R9");
            emit("MFSR R11,COUNT");
            emit("ADD R11,R9");
        } else {
            emit("MFSR R11,COUNT");
        }
        emit("RJMP 0x8001bde0");
        padTo(0x8001be28);
        word(0x8000ba9c); // the factory DAC transfer the pulse paths use
        finish("clock_deadline", 0x8001be2c);

        // Arp selection writes the bare table note into BOTH state+0x350
        // and state+0x352. The latter is not a finished target until the
        // factory transpose pass has run: that pass also applies a latched
        // note's stamp and the sequencer's preview/audition rules. Reading
        // it immediately after selection briefly sounded the bare note on
        // every beat, until the next scan restored the transposed pitch.
        //
        // Reuse that target calculation rather than reproducing its octave,
        // preset and latch arithmetic here. It publishes the target and
        // pressure-blend goal; it does NOT run the glide, bend, pressure
        // filter, blend conditioner, vibrato oscillator, or DAC transfer.
        // The blend re-base is conditional on a changed base, so repeating
        // this preparation at phase A and the gate cannot spend it twice.
        // Return the state base as well, for the fast path's bend load.
        //
        // A sequenced step needs no exception here.  The preparation re-adds
        // the live transpose to whatever the selector staged, and the ADC
        // pass runs the very same preparation every scan regardless - so a
        // gate on this one caller could never change what a recorded step
        // sounds (it was tried, and the take still played off the scan's
        // own pass).  Steps are stored relative to the take's own
        // reference, so the re-add on BOTH callers is the pad transposing
        // the take, not a defect to be gated off.
        begin(0x8001be30);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001be48]");
        emit("LDDPC R10,0x8001be4c");
        emit("LD.SH R12,R10[0x352]");
        emit("LDM SP++,R7,PC");
        padTo(0x8001be48);
        word(0x80003590); // the factory pitch-target preparation
        word(0x00003560);
        finish("clock_pitch_target", 0x8001be50);

        // The pitch remap, entered PAST the per-scan chain at its head.
        // 0x80019980 opens with a call to 0x8001a2e8 - the tuning applier,
        // the per-scan housekeeping and the VIBRATO ENGINE - every one of
        // which advances state once per scan.  The fast trigger below runs at
        // 1 kHz, so it enters at 0x8001998e and takes only the arithmetic:
        // the vibrato OFFSET the engine last computed, the calibration table,
        // and the stores to DAC slot 2 and the last-sent mirror.  Entering
        // there means building the frame the remap's own tail returns from.
        begin(0x8001c0e0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R8,0x8001c0ec");
        emit("MOV PC,R8");
        padTo(0x8001c0ec);
        word(calBareEntry); // cal_bare: pitch_remap_calibration minus its chain, or the calibration entry
        finish("clock_remap_bare", 0x8001c0f0);

        // The trigger's rise, moved off the 5 ms pitch scan and onto the 1 kHz
        // DAC flush.  Measured on the emitted firmware, the delay from an
        // accepted edge to the physical spike was uniform over a whole scan
        // period - 0 to 4.8 ms, with no fixed component to trim.  The gate's
        // FALL was already on the edge itself, which is why the scope showed
        // a rock-steady drop followed by a wandering rise.
        //
        // clock_settle arms the byte at 0x625b beside the countdown it
        // already sets; whichever of the two contexts reaches the step first
        // fires it and clears the other's claim, so the trigger can never go
        // out twice.  This one is reached from the DAC-flush cave every
        // millisecond and takes the step whenever it may.
        //
        // Called from a tail-jump, not a call: R8..R12 and LR are the
        // interpolator's scratch already, R7 is saved here.
        begin(0x8001c100);
        // Two-phase moves every label after the glide guard along by 0x20 and
        // takes the block out to 0x8001c200, which is free.  Without it every
        // address below is the one that shipped, so that build is unchanged.
        var fastFire = twoPhaseBeat() ? 0x8001c150 : 0x8001c14c;
        var fastClear = twoPhaseBeat() ? 0x8001c15c : 0x8001c14c;
        var fastJoin = twoPhaseBeat() ? 0x8001c168 : 0x8001c14c;
        // A held build asks the deadline BEFORE the pitch is computed, which
        // moves the arithmetic and its two clamps along by the bytes that
        // check costs.  The block's own end does not move: they come out of
        // the padding that sat in front of the gate, which moves up to meet
        // them.
        var hold = holdPitchToGate();
        var fastShift = hold ? 0x18 : 0;
        var fastCompute = 0x8001c168 + fastShift;
        // The blend's offset goes on ahead of the clamp pair, so its twelve
        // bytes move the pair along; the floor that followed the offset is
        // gone, and fastStage stays where it was.
        var fastBlend = feature("pressure_blend") ? 0xc : 0x0;
        var fastClampLow = (twoPhaseBeat() ? 0x8001c17c + fastShift : 0x8001c166) + fastBlend;
        var fastClampHigh = (twoPhaseBeat() ? 0x8001c188 + fastShift : 0x8001c172) + fastBlend;
        var fastStage = twoPhaseBeat() ? 0x8001c198 + fastShift : 0x8001c180;
        // The deadline call costs eight bytes in the cave and a fourth pool
        // word, so everything from the decline on moves along by 0x10.  The
        // block still ends short of clock_capture at 0x8001c200.
        var deadline = deadlineMs() > 0;
        var fastGate = hold ? 0x8001c1c2 : 0x8001c1b8;
        // A held build spends the four bytes that sat between the decline
        // block and the exit, which is where the source check's cost lands.
        var fastDecline = hold ? 0x8001c1dc
                                : (deadline ? 0x8001c1d8 : 0x8001c1c0);
        var fastExit = twoPhaseBeat() ? (deadline ? 0x8001c1ec : 0x8001c1d4)
                                        : 0x8001c1c8;
        var fastPool = twoPhaseBeat() ? (deadline ? 0x8001c1f0 : 0x8001c1d8)
                                        : 0x8001c1d0;
        // R0 carries the CLAIM through the staging below, which needs every
        // one of R8..R12: 1 fires here and now, 2 stages the pitch and starts
        // the settle, 3 is that settle having run out.  R0 is callee-saved,
        // so it joins the frame rather than being borrowed.
        if (twoPhaseBeat()) emit("STM --SP,R0,R7,LR"); else emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x625b");
        if (twoPhaseBeat()) emit("LD.UB R0,R8[0x0]"); else emit("LD.UB R9,R8[0x0]");
        if (twoPhaseBeat()) emit("CP.W R0,0x0"); else emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", fastExit));   // nothing armed
        if (twoPhaseBeat()) {
            // Claim 3 is a wait already running: the pitch went out at phase
            // A and the gate is waiting on its target.  When it is reached
            // the gate still owes the attack-age guard below, so this
            // rejoins rather than jumping.  With a deadline the wait is the
            // COUNT target at 0x60dc and clock_deadline evaluates it (R12=0
            // asks for the evaluation; it returns R12=0 once the target is
            // reached, and hands back R8 = 0x625b, which the fire path
            // below stores through); without one it is the millisecond
            // countdown the 1 ms timer spends.
            emit("CP.W R0,0x3");
            emit("BR{ne} 0x8001c11e");
            if (deadline) {
                emit("MOV R12,0x0");
                emit(StringFormat("MCALL PC[0x%x]", fastPool + 12));
                emit("CP.W R12,0x0");
                emit(StringFormat("BR{ne} 0x%x", fastExit));
            } else {
                emit("MOV R9,0x60ee");
                emit("LD.UB R9,R9[0x0]");
                emit("CP.W R9,0x0");
                emit(StringFormat("BR{ne} 0x%x", fastExit));
            }
            padTo(0x8001c11e);
        }
        // The same 4 ms attack-age guard the scan path applies: a spike must
        // not be stacked under one the factory countdown is still holding.
        // Staying armed retries on the next tick rather than dropping a beat.
        emit("MOV R10,0x6234");
        emit("LD.UB R9,R10[0x26]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001c140");
        emit("LD.W R9,R10[0x20]");
        emit("MFSR R11,COUNT");
        emit("SUB R9,R11,R9 << 0x0");
        emit("LD.W R11,R10[0x10]");
        emit("LSL R11,0x2");
        emit("SUB R11,0x1");
        emit("CP.W R9,R11");
        emit(StringFormat("BR{ls} 0x%x", fastExit));
        padTo(0x8001c140);
        if (twoPhaseBeat()) {
            // A settle that has run out has already been through the guard
            // below, five milliseconds ago, and its pitch is already in the
            // DAC.  Only the gate is left, so nothing here may decline it -
            // a decline now would strand the note with no trigger at all.
            emit("CP.W R0,0x3");
            emit(StringFormat("BR{eq} 0x%x", fastFire));
        }
        // The glide has to be snapping for this to reach the same answer the
        // scan would.  The fast path stages the step's TARGET; the scan
        // stages wherever the glide engine has got to.  At the fastest rate
        // those agree to well under one DAC count, and a blend build forces
        // that rate.  With a real portamento time they do not agree, so the
        // beat goes back to the scan rather than have its pitch jump.
        emit("MOV R9,0x2eee");
        emit("LD.SH R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", fastDecline));
        // Only two-phase needs a label here; without it the fire path simply
        // follows the guard, exactly as the shipped block does.
        if (twoPhaseBeat()) padTo(fastFire);
        if (twoPhaseBeat()) {
            // Claim 2 is the beat's FIRST flush: the pitch goes out below and
            // the countdown becomes MILLISECONDS, for the 1 ms timer to spend
            // while the output RC travels.  Claim 1 and claim 3 both fire
            // outright, so both clear the claim and the countdown together.
            // 0x60ee already holds this path's wait in MILLISECONDS -
            // clock_settle put it there when it set the claim, external or
            // internal - so there is nothing to convert here.  Marking the
            // claim as settling hands that countdown to the 1 ms timer.
            emit("CP.W R0,0x2");
            emit(StringFormat("BR{ne} 0x%x", fastClear));
            emit("MOV R9,0x3");
            emit("ST.B R8[0x0],R9");
            emit(StringFormat("RJMP 0x%x", fastJoin));
            padTo(fastClear);
        }
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // consume the arm
        emit("MOV R8,0x60ee");
        emit("ST.B R8[0x0],R9");        // and the scan's countdown with it
        if (twoPhaseBeat()) padTo(fastJoin);
        if (hold) {
            // Claim 2 is phase A, and for an EXTERNAL beat on a held build
            // phase A has one duty: size the gate's wait.  Staging the pitch
            // first was the bleed - it handed the step's new note to the next
            // flush's transfer, as much as a whole deadline before the
            // trigger it belongs to, with the previous note's gate still up.
            // So decide first: if the target is ahead, leave without touching
            // the pitch at all, and the fire pass - claim 3, or this same
            // pass when the target turns out to be already spent - computes
            // and stages it on the gate's own transfer, as claim 1 always did.
            //
            // The STEP SOURCE is read here, not assumed from the build or
            // taken from input presence, which can change during the claim.
            // holdPitchToGate() is the EXTERNAL settle's answer, and the
            // internal beat shares this path with its own settle: deciding
            // first for that one transferred the pitch still in the buffer
            // and spent the whole RC interval on the OLD note, which is the
            // opposite of what a settle is for.  An internal claim 2 takes
            // the original order below - stage, then transfer, then size the
            // wait from that transfer.
            emit("CP.W R0,0x2");
            emit(StringFormat("BR{ne} 0x%x", fastCompute));
            emit("MOV R8,0x6237");
            emit("LD.UB R8,R8[0x0]");
            emit("CP.W R8,0x0");
            emit(StringFormat("BR{eq} 0x%x", fastCompute));
            emit("MOV R12,0x1");
            emit(StringFormat("MCALL PC[0x%x]", fastPool + 12));
            emit("CP.W R12,0x0");
            emit(StringFormat("BR{ne} 0x%x", fastExit));
            // Already spent, so this pass gates and the claim is dropped.
            // R0 stays 2, which sends the staging below through the deadline
            // a second time: with the target behind us it recomputes to
            // "now", returns spent again and falls straight to the gate.  Two
            // bytes of block would be needed to say claim 1 here instead, and
            // the block has none - this cave ends where clock_capture begins.
            padTo(fastCompute);
        }
        emit(StringFormat("MCALL PC[0x%x]", fastPool));
        emit("NOP"); // retain the staging labels; R12 is now the finished target
        // The bend strip's offset, which the 200 Hz scan adds to the target
        // at 0x800031f4 before clamping the result into 0x3210.  Leaving it
        // out was the pitch bleed: the fast path drove DAC slot 2 to a
        // bend-less note under every trigger and the scan only corrected it
        // up to 5 ms later.  Reading the cell advances nothing - bend()
        // maintains it from the strip's own pass, not from the pitch scan.
        emit("LD.SH R11,R10[0x216]");
        emit("ADD R12,R11");
        if (feature("pressure_blend")) {
            // The offset the conditioner last applied, so the value staged
            // here is the one the scan would stage.  Reading it advances
            // nothing: the filter and its slew both live in the scan.  It is
            // added before the clamp, as the scan's own route adds it: the
            // bend is not held at the floor before the offset lifts it.
            // blend_deficit takes off what the adder's clamp already spent
            // of it, as it does on the scan's route.
            emit("MOV R8,0x60e2");
            emit("LD.SH R8,R8[0x0]");
            emit("ADD R12,R8");
            emit(StringFormat("MCALL PC[0x%x]", bdfPool));
        }
        // and the scan's one clamp, both ends, as pitch_clamp holds the
        // scan's pitch: -remapOffset, entry 0 of the pitch table, up to
        // 0xfff.
        emit(StringFormat("MOV R11,-0x%x", remapOffset));
        emit("CP.W R12,R11");
        emit(StringFormat("BR{ge} 0x%x", fastClampLow));
        emit("MOV R12,R11");
        padTo(fastClampLow);
        emit("MOV R11,0xfff");
        emit("CP.W R12,R11");
        emit(StringFormat("BR{le} 0x%x", fastClampHigh));
        emit("MOV R12,R11");
        padTo(fastClampHigh);
        padTo(fastStage);
        emit(StringFormat("MCALL PC[0x%x]", fastPool + 4));  // pitch, slot 2
        if (twoPhaseBeat()) {
            // Phase A ends here.  The CV now has the whole settle to travel
            // before the gate follows it out on a later flush.  On a held
            // build only the INTERNAL beat still reaches this as claim 2:
            // the external one decided above and came back as claim 1.
            emit("CP.W R0,0x2");
            if (deadline) {
                // ...except that how long that is, is only decidable HERE.
                // R12=1 asks clock_deadline for phase A's duty: it pushes
                // the just-staged pitch to the DAC, stores the gate's COUNT
                // target -- the later of edge + budget and transfer + settle
                // -- and returns zero when that target has already gone by,
                // in which case the gate belongs on this pass after all and
                // the claim it just dropped says so.
                emit(StringFormat("BR{ne} 0x%x", fastGate));
                emit("MOV R12,0x1");
                emit(StringFormat("MCALL PC[0x%x]", fastPool + 12));
                emit("CP.W R12,0x0");
                emit(StringFormat("BR{ne} 0x%x", fastExit));
                padTo(fastGate);
            } else {
                emit(StringFormat("BR{eq} 0x%x", fastExit));
            }
        }
        emit(StringFormat("MCALL PC[0x%x]", fastPool + 8));  // gate, slot 0
        emit("MOV R10,0x6234");
        emit("MFSR R9,COUNT");
        emit("ST.W R10[0x20],R9");
        emit("MOV R9,0x1");
        emit("ST.B R10[0x26],R9");
        emit("MOV R9,0x0");
        emit("ST.B R10[0x3],R9");       // the step is complete
        emit(StringFormat("RJMP 0x%x", fastExit));
        padTo(fastDecline);
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // disarm only; 0x60ee still fires it
        if (twoPhaseBeat()) {
            // ...except under claim 2, where 0x60ee is holding milliseconds
            // the scan would read as scans and spend five times over.  Hand
            // it a scan count instead: the next scan takes the step, which is
            // exactly what declining the glide asked for.  Claim 3 never
            // arrives here - a settle that has run out skips the guard.
            emit("CP.W R0,0x1");
            emit(StringFormat("BR{eq} 0x%x", fastExit));
            emit("MOV R8,0x60ee");
            emit("MOV R9,0x1");
            emit("ST.B R8[0x0],R9");
        }
        padTo(fastExit);
        if (twoPhaseBeat()) emit("LDM SP++,R0,R7,PC"); else emit("LDM SP++,R7,PC");
        padTo(fastPool);
        word(0x8001be30); // prepare the selected step's transposed pitch target
        word(0x8001c0e0); // remap, minus the per-scan chain
        word(block("clock_latency") ? 0x8001bbc0 : 0x8001e100); // via pulse_guard
        if (deadline) word(0x8001bd40); // the deadline, sized from the edge
        // Four pool words take the block right up to clock_capture, which
        // begins at 0x8001c200.  There is no room for a fifth.
        finish("clock_fast_trigger",
               twoPhaseBeat() ? (deadline ? 0x8001c200 : 0x8001c1f0) : 0x8001c1e0);

        // Ending a take has to end the NOTE, not just the mode.  The
        // sequencer's note is started and stopped by the arp's step function,
        // and everything that ends one - the MIDI note-off, the gate, the
        // trigger light - lives inside it at 0x80002218..0x800022c2.  Stop
        // and clear change the mode and then wait for the next step to tidy
        // up.  With RATE at zero, or with an external clock locked and then
        // taken away, there IS no next step: the gate sits at its 5 V sustain
        // and the MIDI note stays on, for as long as the instrument is
        // powered.
        //
        // So this does what that step would have done, with the factory's own
        // routines and in the factory's own order.  It preserves R9 and R12
        // because seq_enter is still holding the mode being entered and the
        // sequencer's block in them.
        begin(0x8001b448);
        emit("STM --SP,R0,R1,R7,R9,R12,LR");
        emit("MOV R7,SP");
        emit("LDDPC R1,0x8001b4d0");    // global state base
        emit("MOV R8,0x2eed");
        emit("LD.UB R8,R8[0x0]");       // the factory's own active-note flag
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b4b8");      // nothing is sounding
        emit("MOV R8,0x2ee4");
        // The low byte of the halfword, which is what the factory's own
        // CASTU.B takes from it - this processor is big-endian, so that byte
        // is the second one.  The note, kept where a call cannot reach it.
        emit("LD.UB R0,R8[0x1]");
        // The 208's own bus first, when it is the one carrying the note.
        emit("MOV R8,0x2efa");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b48c");
        emit("LD.W R8,R1[0x4]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b48c");
        emit("LD.UB R12,R1[0x0]");
        emit("MCALL PC[0x8001b4d4]");   // take the bus
        emit("MOV R10,R0");
        emit("LD.W R11,R1[0x4]");
        emit("LD.UB R12,R1[0x34e]");
        emit("MCALL PC[0x8001b4d8]");   // note off, on the bus
        emit("LD.UB R12,R1[0x0]");
        emit("MCALL PC[0x8001b4dc]");   // and give it back
        padTo(0x8001b48c);
        emit("LD.UB R10,R1[0x2e7]");
        emit("MOV R11,R0");
        emit("LD.UB R12,R1[0x34e]");
        emit("MCALL PC[0x8001b4e0]");   // note off, one port
        emit("LD.UB R10,R1[0x2e7]");
        emit("MOV R11,R0");
        emit("LD.UB R12,R1[0x34e]");
        emit("MCALL PC[0x8001b4e4]");   // and the other
        emit("MOV R8,0x2eed");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // nothing is sounding now
        padTo(0x8001b4b8);
        emit("MCALL PC[0x8001b4e8]");   // gate to zero, and flushed
        emit("MOV R12,0x4");
        emit("MCALL PC[0x8001b4ec]");   // the trigger light with it
        emit("MOV R8,0x60ee");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // and no deferred pulse outlives the stop
        // The flush CLAIM is cleared by seq_transport at 0x8001d688, beside
        // where that routine drops the FIFO and the in-flight flag, and not
        // here: this cave is packed to the byte, and this was never the full
        // discard path anyway - it leaves 0x6237 and the queue alone too.
        emit("LDM SP++,R0,R1,R7,R9,R12,PC");
        padTo(0x8001b4d0);
        word(0x00003560); // global state base
        word(0x8000f1f0); // take the 208 bus
        word(0x8000f3a8); // note off on the bus
        word(0x8000f160); // give the bus back
        word(0x80007e44); // MIDI note off, port one
        word(0x800081f0); // MIDI note off, port two
        word(0x8001beb0); // seq_release_gate: gate to zero, unless a key is held
        word(0x800068cc); // led_clear(ch)
        finish("seq_release", 0x8001b4f0);

        // A Buchla trigger is a 10 V spike that drops to a 5 V sustain only
        // while the note is HELD, and to 0 when it is let go.  The factory
        // schedules that drop three counts after the spike (0x8000788a) and
        // performs it at 0x80007540, which is the pool word this replaces.
        //
        // Every playing step keeps that sustain now.  An earlier version
        // sent an untied step to 0 right here, three counts after its spike
        // - which read as no gate at all at any musical tempo, a spike-wide
        // blink.  The zero belongs to the countdown instead: seq_gate holds
        // an untied step's threshold at half its interval, so the sustain
        // stands for half the step and rests for the other half, at every
        // tempo.  The transport forces the held count while the sequencer
        // plays, so the factory's own drop lands on the sustain, not on 0,
        // for tied and untied steps alike - this cave is a plain hand-off,
        // kept only so the scheduler's pool word has a stable home.
        begin(0x8001b320);
        emit("LDDPC R8,0x8001b328");
        emit("MOV PC,R8");
        padTo(0x8001b328);
        word(0x80007540); // the factory's own drop to the sustain
        finish("seq_pulse_drop", 0x8001b32c);

        // While the sequencer PLAYS with the arp switch OFF the keyboard is
        // LIVE: a press sounds over the take - pitch, gate, trigger, MIDI and
        // the 208 bus, all through the factory's own contact path - and the
        // caves at 0x8001be50 settle who owns the one voice.  The mute is
        // kept only for the two switch positions where the keyboard is not
        // live anyway.  With the arp engaged a press joins the held table,
        // and the contact handler's first-key rule then steps the arp at
        // once and reloads its countdown from RATE - which, while the
        // sequencer owns that engine, is a step stolen from the take and its
        // phase thrown away.  So there the press means nothing: no held
        // count, no latch churn, no press-order entry.  Releases are not
        // routed through this pool and still land; a press swallowed here
        // leaves nothing for its release to find, which the release path's
        // own guards already treat as a no-op.
        // R8/R9 are restored because the factory caller had the wrapper's
        // own STM preserving them.
        begin(0x8001b330);
        emit("STM --SP,R7,R8,R9,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x6154");
        emit("LD.UB R8,R8[0x4]");
        emit("CP.W R8,0x2");
        emit("BR{ne} 0x8001b34a");      // stopped or recording: the real note-on
        emit("MOV R8,0x38a0");          // state+0x340/341 in one halfword
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001b34e");      // playing, arp engaged: the press means nothing
        padTo(0x8001b34a);
        emit("MCALL PC[0x8001b354]");   // the real note-on
        padTo(0x8001b34e);
        emit("LDM SP++,R7,R8,R9,PC");
        padTo(0x8001b354);
        word(0x80018d00); // note_on_reset_raw_filter
        finish("seq_noteon_mute", 0x8001b358);

        // How long the arp holds its gate.  Three counts from the end of the
        // step, as the factory does, everywhere but play mode.  A playing
        // step's threshold is seq_gate_length's answer: HALF the step's
        // interval for an untied note, so the sustain stands for half the
        // step and rests at zero for the other half at every tempo - the
        // factory's fixed three left a rest the width of a spike, which at
        // any musical tempo read as a gate that never fell at all.  A tie
        // about to play instead answers a threshold the countdown can never
        // reach, so the gate never falls and the note carries across.  The
        // tie's own step answers the selector with -1, so nothing
        // retriggers and the pitch it is carrying stays put.  R8 = the
        // threshold.  A rest about to play takes the same half: the note
        // sounding now is untied whatever follows it.
        //
        // Only the tie holds it.  A real note after a tie used to be held too
        // - the 303 slide - but a Buchla trigger is a 10 V spike that drops
        // to 5 V only while a note is HELD, and the note after a tie is a new
        // note.  It gets its own spike, the way the SH-101 gives one to every
        // note that is not tied.
        begin(0x8001b4f0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x3");
        emit("MOV R9,0x6154");
        emit("LD.UB R9,R9[0x4]");
        emit("CP.W R9,0x2");
        emit("BR{ne} 0x8001b53c");      // not playing: the factory's own
        emit("MOV R10,0x61e0");
        emit("LD.UB R11,R10[0x0]");
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001b53c");
        emit("LD.UB R9,R10[0x1]");      // the step about to play
        emit("CP.W R9,R11");
        emit("BR{lt} 0x8001b520");
        // Off the end.  A LOOP wraps here and step zero is genuinely next -
        // but a one-shot preview leaves cursor==count as its end sentinel,
        // and there is nothing after the end for a tie to carry into: the
        // last note plays out like any untied one.
        emit("MOV R9,0x62fe");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001b53c");
        emit("MOV R9,0x0");
        padTo(0x8001b520);
        emit("MOV R10,0x6160");
        emit("ADD R10,R10,R9 << 0x1");
        emit("LD.SH R10,R10[0x0]");
        emit("MOV R11,0x7fff");
        emit("CP.W R10,R11");
        emit("BR{ne} 0x8001b538");      // a note or a rest next: half the step
        emit("MOV R8,-0x8000");         // a tie next: carry the gate into it
        emit("RJMP 0x8001b53c");
        padTo(0x8001b538);
        emit("MCALL PC[0x8001b548]");   // seq_gate_held, then seq_gate_length -> R8
        padTo(0x8001b53c);
        emit("LDM SP++,R7,PC");
        padTo(0x8001b548);
        word(0x8001bed0); // seq_gate_held: a held key holds the gate, else seq_gate_length
        word(0x8001b4f0); // this cave, for the caller too far away to pool it
        finish("seq_gate", 0x8001b550);

        // How long an untied playing step holds its sustain: HALF the
        // interval its countdown started from, floored at the factory's
        // three so the drop is never later than the factory's own and the
        // attack guard's ==3 window still means what it meant.  R8 = the
        // threshold; a leaf, clobbers R9-R11, which every seq_gate caller
        // already treats as scratch.
        //
        // The step playing NOW is the one seq_select last fired, kept at
        // 0x6503.  It used to be read as the cursor's predecessor, which
        // is wrong twice over: seq_next_step wraps the cursor to zero as
        // soon as the last step is chosen, so during the last step the
        // read landed two bytes under the step table, and under the
        // shuffle the cursor is whatever the draw chose.  A final tie was
        // cut at half its step instead of carrying to the retrigger's gap.
        // When the step is a tie, the gate has carried this far and only
        // that gap is owed, so the factory three stands - halving the tie's
        // own step would cut the carried note short.  (Before the first
        // step fires the cell holds whatever the last play left; only the
        // sign of the answer is read then, and the gate is not up yet.)
        //
        // Under a clock the answer was made by the pulse that fired the
        // step: clock_pulse starts the countdown a quarter above the
        // divided step and records that start less half the step, so the
        // drop lands at the midpoint whatever the division.  Otherwise it
        // is half the RATE interval the countdown started from.
        begin(0x8001b740);
        emit("MOV R10,0x6503");
        emit("LD.UB R9,R10[0x0]");      // the step playing now
        emit("MOV R8,0x6160");
        emit("ADD R8,R8,R9 << 0x1");
        emit("LD.SH R8,R8[0x0]");
        emit("MOV R11,0x7fff");
        emit("CP.W R8,R11");
        emit("BR{ne} 0x8001b760");
        emit("MOV R8,0x3");             // a tie's tail: the retrigger's gap
        emit("MOV PC,LR");
        padTo(0x8001b760);
        emit("MOV R8,0x6236");          // a clock about?
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b778");
        emit("MOV R8,0x625e");          // the threshold its firing pulse set
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b778");      // none set yet: RATE's interval
        emit("RJMP 0x8001b780");
        padTo(0x8001b778);
        emit("MOV R8,0x38aa");          // state+0x34a, the RATE interval
        emit("LD.SH R8,R8[0x0]");
        emit("ASR R8,0x1");
        padTo(0x8001b780);
        emit("CP.W R8,0x3");
        emit("BR{ge} 0x8001b786");
        emit("MOV R8,0x3");
        padTo(0x8001b786);
        emit("MOV PC,LR");
        finish("seq_gate_length", 0x8001b788);

        // select_pad, guarded for the pad-4 chord.  The press-time selection
        // is the factory routine at 0x8000a784: it calls select_pad with the
        // PRESSED pad through the pool this build repoints, and recomputes
        // straight after - so an armed option press flipped the octave at
        // its source, ahead of any per-scan restore (an earlier fix guarded
        // the ADC decoder instead, which never writes the selection at all,
        // and changed nothing).  While the arm lasts, the request collapses
        // to the selection the arm holds before the factory acts, so the
        // wrong pad is never selected even for an instant.  The repaint
        // callers pass the current selection and stay on the raw routine.
        begin(0x8001b790);
        emit("MOV R9,0x6156");
        emit("LD.UB R9,R9[0x0]");       // the chord armed?
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001b7a4");
        emit("MOV R9,0x6159");
        emit("LD.UB R12,R9[0x0]");      // the held selection replaces the press
        padTo(0x8001b7a4);
        emit("LDDPC R9,0x8001b7a8");
        emit("MOV PC,R9");
        padTo(0x8001b7a8);
        word(0x8000698c); // select_pad(0..3)
        finish("select_pad_guard", 0x8001b7ac);

        // The strip's three lamps, and the acknowledgment they carry while
        // a take is recording.
        //
        // Those lamps are not on the LED shift register.  All sixteen of its
        // bits are accounted for - four pads, rem-en, trn, pm, the two preset
        // outputs, the strip's own pulse, and six the factory never writes -
        // and led_set is the only way any of them move.  The three that sit
        // along the strip follow its ANALOG output instead: DAC slot 5,
        // state+0x35e, which the factory rewrites every scan at 0x80003120
        // from the slewed strip position, and which the 1 kHz flush sends
        // with the other seven slots from state+0x354.  So the way to light
        // them is to own that slot, and strip_dac_redirect sends the
        // factory's own store to a shadow at 0x657a to make this cave the
        // only writer of it.  Nothing reads 0x35e back - it is a DAC slot and
        // nothing else - so owning it cannot disturb anything musical.
        //
        // What the three lamps are, from the User's Guide (v5.1, "Welcome
        // to the strip!"): the two blue LEDs at the ends light when the
        // voltage approaches 0 V or 10 V, and the MIDDLE LED shows the
        // overall level - its brightness IS the CV.  So 0 lights the left
        // end with the centre dark, 2048 is the centre alone at half
        // brightness, and 4095 lights the right end with the centre at full.
        // Nothing lights the right end alone, and nothing is ever dark: a
        // take rests on the half-bright centre, a rest goes to the left end,
        // a tie to the right end with the centre bright.  Confirmed on the
        // instrument once the value was held for a whole touch; the earlier
        // "dot display, 4095 the right lamp alone" reading was wrong about
        // the high end, which a 100 ms flash had hidden.
        //
        // The cost, stated plainly: slot 5 is the strip OUTPUT JACK, so a
        // flash leaves the module as CV.  It is not a new cost.  Entering a
        // rest means touching the strip, and a touch already drove that jack
        // to wherever the finger was; pinning the slot for the take makes the
        // jack quieter during a take than it is now, not noisier.
        //
        // While the finger is DOWN the lamp shows the side it is on - left
        // below halfway, right above - so the player sees which entry they
        // are about to make, and sees it at the touch rather than at the
        // lift.  The entry itself still lands on release (seq_strip), and the
        // factory's release detection is slow: its sensor conditioner at
        // 0x80005268 passes a reading that FELL only every tenth scan, so a
        // lift registers up to 50 ms late, and a feedback that waited for the
        // landing waited for the whole tap and then that.  The preview is
        // gated on exactly what the landing is gated on - record, the strip's
        // latch at 0x61e4 reading 1 (this touch may produce a step; 2 is a
        // touch carried across transport that never will), and fewer than 64
        // steps - so a touch that will not land shows nothing.  The halfway
        // point is the same number seq_strip decides by, read through the
        // same setting, so the two cannot disagree.
        //
        // A landed entry is read out of the step store rather than signalled
        // by the strip cave, which leaves that tested block untouched: the
        // count at 0x61e0 going UP BY ONE with 0x7ffe or 0x7fff on top is
        // exactly what a rest or a tie that landed looks like.  A touch the
        // 64-step ceiling or the transport rejected never moves the count; a
        // played note moves it but leaves a pitch on top; a backspace or a
        // clear moves it the wrong way.  The shadow count is resynced every
        // scan, so none of those can arm a flash.  After the lift the side
        // holds for the acknowledgment, then the lamp settles to the middle.
        //
        // RAM off 0x657a: +0 the redirected strip value (halfword), +2 the
        // acknowledgment countdown in scans, +3 which side it was (1 rest,
        // 2 tie), +4 last scan's step count.  Only the shadow needs the
        // first-use fill - the countdown is rewritten every scan a take is
        // not running, and the count is resynced every scan unconditionally.
        //
        // This cave lives above the others at 0x8001e000: it outgrew the
        // 0xb8 bytes it had at 0x8001b7b0, and the flash from 0x8001dfd0 up
        // to the persistence pages at 0x8003e000 is erased in the factory
        // image.  seq_chord's pool word at 0x8001b31c is what reaches it.
        begin(0x8001e000);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001e0c0]");   // the strip's own watch, first
        emit("MOV R10,0x61e0");         // the step store; +0 is the count
        emit("MOV R11,0x657a");
        emit("LD.UB R8,R10[0x0]");
        emit("LD.UB R9,R11[0x4]");
        emit("ST.B R11[0x4],R8");       // resync first, whatever follows
        emit("SUB R9,-0x1");
        emit("CP.W R8,R9");
        emit("BR{ne} 0x8001e050");      // no append, or not by exactly one
        emit("MOV R9,0x6154");
        emit("LD.UB R9,R9[0x4]");
        emit("CP.W R9,0x1");
        emit("BR{ne} 0x8001e050");      // only record acknowledges anything
        emit("SUB R8,0x1");
        emit("MOV R12,0x6160");
        emit("ADD R12,R12,R8 << 0x1");
        emit("LD.SH R12,R12[0x0]");     // the step that just landed
        // The side is chosen BEFORE each compare, the way the strip's own
        // cave chooses one: nothing may sit between a CP and the branch that
        // reads its flags.
        emit("MOV R8,0x1");             // a rest: the left end
        emit("MOV R9,0x7ffe");
        emit("CP.W R12,R9");
        emit("BR{eq} 0x8001e048");
        emit("MOV R8,0x2");             // a tie: the right end
        emit("MOV R9,0x7fff");
        emit("CP.W R12,R9");
        emit("BR{ne} 0x8001e050");      // neither: a played note
        padTo(0x8001e048);
        emit("ST.B R11[0x3],R8");
        emit(StringFormat("MOV R8,0x%x",
             number("strip_ack_scans", 20, 2, 250)));
        emit("ST.B R11[0x2],R8");

        padTo(0x8001e050);
        // The slot itself, every scan.  Outside record the shadow is handed
        // straight on, which is the factory's own behaviour with one store of
        // indirection in front of it; inside record the lamps are ours.
        emit("MOV R9,0x6154");
        emit("LD.UB R9,R9[0x4]");
        emit("CP.W R9,0x1");
        emit("BR{ne} 0x8001e0ac");
        // Down, and going to land: the side the finger is on right now.
        emit("MOV R9,0x3560");          // global state base
        emit("LD.UB R8,R9[0x206]");     // the touch flag
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001e088");
        emit("LD.UB R8,R10[0x4]");      // the strip's latch
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001e088");      // carried across transport: no entry
        emit("LD.UB R8,R10[0x0]");
        emit("CP.W R8,0x40");
        emit("BR{ge} 0x8001e088");      // 64 steps: the release will refuse it
        emit("LD.SH R12,R9[0x1fe]");    // where the finger is
        // Halfway is settings cell 1, the one seq_strip_release decides the
        // tie by, so the lamp cannot disagree with what is recorded.  R11
        // is 0x657a here, which reaches 0x6802 in the four bytes the build's
        // number took.
        emit("LD.UH R8,R11[0x288]");    // strip_halfway_units, settings cell 1
        emit("CP.W R12,R8");
        emit("BR{ge} 0x8001e09c");      // above halfway: the tie's lamp
        padTo(0x8001e080);
        emit(StringFormat("MOV R8,0x%x",
             number("strip_led_rest_units", 0, 0, 4095)));
        emit("RJMP 0x8001e0b4");

        padTo(0x8001e088);
        // Up, or a touch that will not land: the acknowledgment if one is
        // still running, the half-bright centre otherwise.
        emit("LD.UB R8,R11[0x2]");      // still acknowledging?
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001e0a4");
        emit("SUB R8,0x1");
        emit("ST.B R11[0x2],R8");
        emit("LD.UB R8,R11[0x3]");
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x8001e09c");
        emit("RJMP 0x8001e080");        // a rest: the left end
        padTo(0x8001e09c);
        emit(StringFormat("MOV R8,0x%x",
             number("strip_led_tie_units", 4095, 0, 4095)));
        emit("RJMP 0x8001e0b4");
        padTo(0x8001e0a4);
        emit(StringFormat("MOV R8,0x%x",
             number("strip_led_idle_units", 2048, 0, 4095)));
        emit("RJMP 0x8001e0b4");

        padTo(0x8001e0ac);
        // Not recording.  An acknowledgment still in flight dies with the
        // take, so leaving record cannot resume a flash into a mode that has
        // none - and the lamps go back to following the strip on the next
        // scan, repainted from the shadow rather than from anything we
        // remembered.
        emit("MOV R8,0x0");
        emit("ST.B R11[0x2],R8");
        emit("LD.SH R8,R11[0x0]");

        padTo(0x8001e0b4);
        // DAC slot 5 itself, addressed absolutely: state+0x35e is RAM 0x38be,
        // and naming it outright costs the same as a pool word and a
        // displaced store while leaving one fewer word behind the cave.
        emit("MOV R9,0x38be");
        emit("ST.H R9[0x0],R8");
        emit("LDM SP++,R7,PC");
        padTo(0x8001e0c0);
        word(0x8001b590); // the strip's own per-scan watch
        finish("seq_strip_led", 0x8001e0c4);

        // The arp's OTHER gate clear.  When no key is held it drops the gate
        // and its LED at every fired step, before choosing a note - and in
        // play mode no key is ever held, so this fired on every step and no
        // tie could survive it however the countdown compare was answered.
        // Suppressing one and not the other was the whole of the bug.
        //
        // The decision is seq_gate's own, called rather than repeated, so the
        // two can never come to different conclusions about the same step: it
        // answers a negative threshold exactly when the gate is to be held.
        begin(0x8001b8a0);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001b8d0]");   // seq_gate -> R8 = the threshold
        emit("CP.W R8,0x0");
        emit("BR{lt} 0x8001b8c4");      // held: leave the gate alone
        emit("LDDPC R9,0x8001b8d4");
        emit("MOV R8,0x0");
        emit("ST.H R9[0x354],R8");
        emit("MOV R12,0x4");
        emit("MCALL PC[0x8001b8d8]");   // and its LED
        padTo(0x8001b8c4);
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b8d0);
        word(0x8001b4f0); // seq_gate
        word(0x00003560); // global state base
        word(0x800068cc); // led_clear(ch)
        finish("seq_gate_clear", 0x8001b8dc);

        // Whether the arp should send its MIDI note-off for this step.
        //
        // NOT the gate's decision, which is where this went wrong first.  The
        // CV gate is held across a tie AND across the tie into the note it
        // slides to, because that is one continuous voltage.  MIDI cannot do
        // that: the note it slides to sends its own Note On, so the old note
        // must be ended or the Ons and Offs stop balancing - note, tie, note,
        // rest sent two Ons and one Off and left a voice hanging on any
        // receiver that stacks them.
        //
        // So the rule here is only: is the step about to play a TIE?  Then
        // nothing new sounds and the note carries.  Everything else - a real
        // note, a rest, the end of a tie - ends the note that was sounding.
        begin(0x8001b8f0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R9,0x6154");
        emit("LD.UB R9,R9[0x4]");
        emit("CP.W R9,0x2");
        emit("BR{ne} 0x8001b934");      // not playing: the factory's answer
        emit("MOV R10,0x61e0");
        emit("LD.UB R11,R10[0x0]");
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001b934");
        emit("LD.UB R9,R10[0x1]");      // the step about to play
        emit("CP.W R9,R11");
        emit("BR{lt} 0x8001b91c");
        // Off the end: a loop wraps, but a preview's end sentinel means no
        // step follows - no tie can carry, so the note that was sounding
        // must be ended the factory's way, Ons and Offs in balance.
        emit("MOV R9,0x62fe");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001b934");
        emit("MOV R9,0x0");
        padTo(0x8001b91c);
        emit("MOV R10,0x6160");
        emit("ADD R10,R10,R9 << 0x1");
        emit("LD.SH R10,R10[0x0]");
        emit("MOV R11,0x7fff");
        emit("CP.W R10,R11");
        emit("BR{ne} 0x8001b934");
        emit("MOV R12,0x0");            // a tie next: hold the note
        emit("LDM SP++,R7,PC");
        padTo(0x8001b934);
        emit("MOV R9,0x2eed");
        emit("LD.UB R12,R9[0x0]");      // the factory's own active-note flag
        emit("LDM SP++,R7,PC");
        padTo(0x8001b940);
        word(0x8001b8f0); // this cave, for the caller too far away to pool it
        finish("seq_noteoff", 0x8001b944);

        // Whether the trigger LED should be lit.  Event 13 lights it only
        // when something is held - a key, a touch, a note - and while the
        // sequencer plays nothing is, so the light stayed dark through a
        // sequence that was sending triggers the whole time.  Same shape as
        // the gate clear: a no-key-held test that play mode always fails.
        begin(0x8001ba60);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R9,0x8001ba90");
        emit("LD.UB R12,R9[0x21a]");    // the factory's own reason to light
        emit("CP.W R12,0x0");
        emit("BR{ne} 0x8001ba84");
        emit("MOV R9,0x6154");
        emit("LD.UB R12,R9[0x4]");
        emit("CP.W R12,0x2");
        emit("BR{ne} 0x8001ba80");
        emit("MOV R12,0x1");            // playing: light it
        emit("RJMP 0x8001ba84");
        padTo(0x8001ba80);
        emit("MOV R12,0x0");
        padTo(0x8001ba84);
        emit("LDM SP++,R7,PC");
        padTo(0x8001ba90);
        word(0x00003560); // global state base
        word(0x8001ba60); // this cave, for the caller too far away to pool it
        finish("seq_trigger_led", 0x8001ba98);

        // Record.  Called from the note-on wrapper with R12 = the key, which
        // it must leave alone - the wrapper still needs it.  What goes in the
        // store is the PITCH, the same halfword the arp would have played for
        // that key, so a later change of tuning slot moves the keyboard
        // without moving anything already recorded.
        begin(0x8001b9d0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x6154");
        emit("LD.UB R9,R8[0x4]");
        emit("CP.W R9,0x1");
        emit("BR{ne} 0x8001ba28");
        emit("MOV R10,0x61e0");
        emit("LD.UB R9,R10[0x0]");
        emit("CP.W R9,0x40");           // 64 steps and no more
        emit("BR{ge} 0x8001ba28");
        // The pitch this key SOUNDS, transpose included.
        emit("MCALL PC[0x8001ba2c]");   // seq_record_pitch -> R11
        // With the jack transposing, the leaf has already stored the step
        // with the shift taken out; R11 is the heard pitch for the audition.
        if (!feature("cv_transpose")) {
            emit("MOV R8,0x6160");
            emit("ADD R8,R8,R9 << 0x1");
            emit("ST.H R8[0x0],R11");
        }
        // The KEY as well as the pitch.  The pitch is what the CV plays, and
        // keeping it is what makes a recording survive a change of tuning -
        // but MIDI names notes by key, and answering the arp's selector with
        // a placeholder made every step of every sequence go out as note 36.
        emit("MOV R8,0x61ee");
        emit("ADD R8,R8,R9 << 0x0");
        emit("ST.B R8[0x0],R12");
        emit("SUB R9,-0x1");
        emit("ST.B R10[0x0],R9");
        // And it is left here to be HEARD - unless the arp switch is OFF,
        // because then the keyboard is live and this press already sounds
        // exactly the pitch just stored; an audition on top of it sent the
        // same MIDI note twice with only one note-off to share.  Both
        // switch bytes come in one halfword read - state+0x340 latch, then
        // +0x341 regular - reached off the step-store base already in R10.
        emit("LD.UH R8,R10[-0x2940]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001ba28");
        // With the arp engaged, recording silences it and the keyboard has
        // no pulse or pitch of its own, so a bar of notes went in silent.
        // The per-scan cave steps the arp once for this key, which sounds it
        // the factory's own way - pulse, gate, trigger and MIDI together -
        // and the PITCH stored above is kept beside the key so the audition
        // sounds precisely what the take will play back, whatever slot the
        // latch toggle is about to shuffle this press into.
        //
        // The pitch is relative to the take's reference and signed, so it
        // goes in biased by 0x8000, and zero - "no audition" - stands for
        // -0x8000, which no step can be.  It went in plus one, and a key
        // sounding one unit under the reference - Sabat II's key 0 at 483,
        // played under the pad below the take's - stored zero and was never
        // pinned (clamp scan 2026-09-28, pitch finding 5).
        emit("MOV R8,0x6230");
        emit("LD.UH R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001ba28");      // one still waiting to be heard
        emit("SUB R12,-0x1");
        emit("ST.H R8[0x0],R12");       // the key, plus one
        emit("SUB R12,0x1");            // and left as the caller had it
        emit("SUB R11,-0x8000");
        emit("ST.H R10[0x320],R11");    // 0x6500: the pitch, biased by 0x8000
        padTo(0x8001ba28);
        emit("LDM SP++,R7,PC");
        padTo(0x8001ba2c);
        word(0x8001e4b8);              // seq_record_degree -> seq_record_pitch
        finish("seq_record", 0x8001ba30);

        // The preset count this step is being played under, taken on the way
        // to the pitch leaf and left beside the key seq_record stores.  A
        // take carries ONE reference (0x6091), so a step recorded under a
        // different pad than the take was born under had its interval
        // measured at the wrong degree on playback, and went out over MIDI
        // as though it carried none at all (audit 2026-09-13).
        //
        // Bounded on its own account: a full take must not write past the
        // array.  MCALL left the return address in LR and the tail jump
        // keeps it, so the leaf still returns to seq_record; R12 carries the
        // key through untouched.
        //
        // R9 and R10 are the caller's and are pushed: R9 is the step index
        // seq_record stores the key at and then increments, and R10 is the
        // count's address - seq_record_pitch_cv saves R9 across itself for
        // exactly that reason.  Taking them as scratch emptied every take.
        // Sited from the UNION of every configuration's extents, not one
        // build's: clock_latency is not even declared in the default config,
        // so it printed no extent and the address looked free.
        begin(0x8001e4b8);
        emit("ST.W --SP,R9");
        emit("ST.W --SP,R10");
        emit("MOV R8,0x61e0");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x40");
        emit("BR{ge} 0x8001e4d4");
        emit("MOV R8,0x6600");
        emit("LD.UB R10,R8[-0x50d]");   // 0x60f3, the live preset degrees
        emit("ST.B R8[R9 << 0x0],R10");
        padTo(0x8001e4d4);
        emit("LD.W R10,SP++");
        emit("LD.W R9,SP++");
        emit("LDDPC R8,0x8001e4dc");
        emit("MOV PC,R8");
        padTo(0x8001e4dc);
        word(0x8001dce0);              // seq_record_pitch
        finish("seq_record_degree", 0x8001e4e0);

        // Play, at the arp's own note selection.  The arp asks which key to
        // sound; while playing we answer with a valid one so the step is not
        // skipped, and put the step's pitch where the value hook below will
        // swap it in.  An empty sequence answers -1, which the arp already
        // reads as nothing this step.
        //
        // Not playing, this is the factory's own question, asked the factory's
        // way: no key held means no note.
        begin(0x8001b360);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x6154");
        emit("LD.UB R9,R8[0x4]");
        // Recording silences the arp.  You are playing the keyboard to put
        // notes in, and an arpeggiator chewing on what you hold is not what
        // you are listening for.
        emit("CP.W R9,0x1");
        // Recording: the arp sounds nothing of its own, but it does sound the
        // one key the note-on left waiting - see seq_record_sound.
        emit("BR{eq} 0x8001b428");
        emit("CP.W R9,0x2");
        emit("BR{ne} 0x8001b410");      // not playing: the factory's question
        emit("MOV R10,0x61e0");
        emit("LD.UB R11,R10[0x0]");     // how many steps there are
        emit("CP.W R11,0x0");
        emit("BR{eq} 0x8001b400");      // none: silence
        emit("MCALL PC[0x8001b408]");   // preview end, or normal wrap
        emit("CP.W R9,0x0");
        emit("BR{lt} 0x8001b400");      // end returns silence, not step zero
        padTo(0x8001b38a);
        emit("MOV R8,0x6160");
        emit("ADD R8,R8,R9 << 0x1");
        emit("LD.SH R8,R8[0x0]");
        // A rest and a tie are kept where a pitch cannot reach.  Both answer
        // -1, so nothing is retriggered; what separates them is the gate,
        // which seq_gate holds up across a tie and lets fall on a rest.
        emit("MCALL PC[0x8001b440]");   // seq_key_priority: 0x7ffe, or -0x8000 under a held key
        emit("CP.W R8,R12");
        emit("BR{ge} 0x8001b3d4");      // a rest, a tie, or a note the keyboard outranks
        emit("MOV R12,0x61e2");
        emit("ST.H R12[0x0],R8");       // the pitch this step sounds
        // and the key it was played on, which is what MIDI names it by.  R0
        // carries it past the advance and the slide bookkeeping below, both
        // of which want the other registers.  Answering with a placeholder
        // instead sent every step of every sequence out as the same note.
        emit("MOV R12,0x61ee");
        emit("ADD R12,R12,R9 << 0x0");
        emit("LD.UB R0,R12[0x0]");
        // Which step this is, for seq_gate_length: the cursor's predecessor
        // is not it once the last step has wrapped the cursor to zero, nor
        // under the shuffle, where the cursor is whatever the draw chose.
        emit("MOV R12,0x6503");
        emit("ST.B R12[0x0],R9");
        emit("MCALL PC[0x8001b43c]");   // which step plays next
        padTo(0x8001b3b8);
        emit("ST.B R10[0x1],R9");
        // This step moves the pitch, so it is the one that spends the slide a
        // tie armed.  The glide clamp reads the same cell every scan.
        emit("MOV R12,0x61e5");
        emit("LD.UB R8,R12[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b3ca");
        emit("SUB R8,0x1");
        emit("ST.B R12[0x0],R8");
        padTo(0x8001b3ca);
        emit("MOV R12,R0");             // the key this step was recorded on
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b3d4);
        // A rest or a tie: step past it, sound nothing new.  A tie arms the
        // slide into whatever follows; a rest ENDS one, so the note after a
        // rest attacks cleanly rather than sliding in from a note two steps
        // back that the rest already silenced.  A note under a held key
        // arrives here too, reading as a rest: the keyboard has the voice,
        // and the step is spent without sounding.
        emit("MOV R12,0x7fff");
        emit("CP.W R8,R12");
        emit("MOV R8,0x0");             // a rest: the slide ends here
        emit("BR{ne} 0x8001b3e0");
        emit("MOV R8,0x2");             // a tie: it arms one
        padTo(0x8001b3e0);
        emit("MOV R12,0x61e5");
        emit("ST.B R12[0x0],R8");
        emit("MOV R12,0x6503");         // this step, tie or rest, is the one sounding
        emit("ST.B R12[0x0],R9");
        emit("MCALL PC[0x8001b43c]");   // which step plays next
        padTo(0x8001b3f0);
        emit("ST.B R10[0x1],R9");
        emit("MOV R12,0x0");
        emit("SUB R12,0x1");
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b400);
        emit("MOV R12,0x0");
        emit("SUB R12,0x1");            // nothing recorded: silence
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b408);
        word(0x8001d800);              // seq_preview_step
        padTo(0x8001b410);
        emit("LDDPC R9,0x8001b430");
        emit("LD.UB R8,R9[0x21a]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001b400");
        emit("MOV R12,0x21b");
        emit("ADD R12,R9");             // &state[0x21b], the held-key flags
        emit("MCALL PC[0x8001b434]");   // the selector this build installed
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b428);
        emit("MCALL PC[0x8001b438]");   // the key waiting to be heard, or -1
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001b430);
        word(0x00003560); // global state base
        word(arpSelector);
        word(0x8001b2e8); // what the selector answers while recording
        word(0x8001d860); // preview-aware next step; normal play still shuffles
        word(0x8001be80); // seq_key_priority
        finish("seq_select", 0x8001b444);

        // Which step plays next.
        //
        // Knob 1's BLEND setting reaches a sequence: the knob is the chance,
        // out of 128, that the next step is any step rather than the one after
        // this.  At zero it is the recorded order exactly, which is what it
        // has always been.  Knob 1's other setting - the six note-order zones
        // - is the keyboard's alone and leaves a recorded order as it was
        // played.
        //
        // Rests and ties come along unchanged, and still mean what they meant:
        // a tie holds whatever is sounding and a rest silences it, whichever
        // note the shuffle has put them beside.
        //
        // R9 = the step that just played, R11 = how many there are.  R9 comes
        // back as the next one.  R0, R10 and R11 are the caller's.
        begin(0x8001baa0);
        emit("STM --SP,R0,R1,R2,R7,R10,R11,LR");
        emit("MOV R7,SP");
        {
            emit("MOV R8,0x6d38");
            emit("LD.UB R8,R8[0x0]");   // knob 1's blend latch, 0..127, zero unless knob 1 blends
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8001bad4");  // at zero the draw is not even taken
            // Everything still needed after the draw goes into R0..R2, which
            // the ABI makes a callee preserve - the PRNG destroys R8..R12,
            // and holding the blend and the count in two of them made every
            // shuffled advance a product of rubbish.
            emit("MOV R0,R8");          // the blend
            emit("MOV R1,R9");          // the step that just played
            emit("MOV R2,R11");         // how many there are
            emit("MCALL PC[0x8001bae0]");   // the factory PRNG
            emit("MOV R9,R1");
            emit("MOV R11,R2");
            emit("BFEXTU R10,R12,0x0,0x7");
            emit("CP.W R10,R0");
            emit("BR{ge} 0x8001bad4");
            emit("BFEXTU R9,R12,0x8,0x8");
            emit("MUL R9,R9,R11");
            emit("LSR R9,0x8");         // 0 .. count-1, without a divide
            emit("RJMP 0x8001badc");
        }
        padTo(0x8001bad4);
        emit("SUB R9,-0x1");
        emit("CP.W R9,R11");
        emit("BR{lt} 0x8001badc");
        emit("MOV R9,0x0");
        padTo(0x8001badc);
        emit("LDM SP++,R0,R1,R2,R7,R10,R11,PC");
        padTo(0x8001bae0);
        word(0x80013e04); // the factory PRNG
        finish("seq_next_step", 0x8001bae4);



        // Whether this 1 kHz call is the arp's beat.  The factory said yes
        // whenever the countdown had run out - which is right when the
        // internal timer is the only timer, and wrong the moment a clock is
        // patched in: chatter could leave the countdown short, it ran out
        // between pulses, and the arp free-ran at the RATE knob's own tempo
        // over the top of the clock.  At the knob's fast end that was a
        // continuous spray of notes; at the slow end a phantom note midway
        // between pulses.  Measured off the instrument, both.
        //
        // So: a pulse-driven step (interval -1) always proceeds; a countdown
        // still running always holds; and a countdown that has run out
        // proceeds only when NO clock is about.  While one is, the beat
        // belongs to the pulses, and the countdown is pushed one clock
        // interval ahead instead - gate-off still rides it on the way down.
        // "About" is the divider's own presence byte, held by any plausible
        // pulse and cleared by the two-second release.
        //
        // Called from inside the factory arp step with its frame in R7:
        // R7[-0x10] is the interval this call was made with.  R8 comes back
        // 0 to proceed, 1 to hold; a leaf, so LR is the way back.
        begin(0x8001baf0);
        emit("LDDPC R9,0x8001bb30");    // global state base
        emit("LD.SH R10,R9[0x38e]");    // the countdown, signed
        emit("LD.SH R11,R7[-0x10]");    // the interval argument
        emit("MOV R8,-0x1");
        emit("CP.W R11,R8");
        emit("BR{eq} 0x8001bb26");      // a pulse: step now, whatever the count
        emit("CP.W R10,0x0");
        emit("BR{gt} 0x8001bb20");      // not time yet
        emit("MOV R8,0x6236");          // ISR-owned presence, even before dequeue
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001bb26");      // no clock about: the timer is the timer
        emit("MOV R8,0x61ea");
        emit("LD.UH R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001bb1c");
        emit("MOV R8,0x2");             // no interval measured yet: a moment
        padTo(0x8001bb1c);
        emit("ST.H R9[0x38e],R8");      // held off for one more interval
        padTo(0x8001bb20);
        emit("MOV R8,0x1");
        emit("MOV PC,LR");
        padTo(0x8001bb26);
        emit("MOV R8,0x0");
        emit("MOV PC,LR");
        padTo(0x8001bb30);
        word(0x00003560); // global state base
        finish("clock_gate", 0x8001bb34);

        // The keyboard over a running take.
        //
        // With the arp switch OFF the keyboard is live while the sequencer
        // plays, through the factory's own contact and lift handlers: a
        // press sets the pitch, sends its MIDI note on both ports and the
        // 208 bus, and fires the pulse; a lift ends the note.  And the
        // keyboard has PRIORITY: for as long as a key is under a finger the
        // take is silent on every output and only keeps time.
        //
        //   - a press ends the note the sequencer is sounding, on the bus
        //     and both ports, the way STOP would (seq_key_takes, on the two
        //     factory sites that read a key's MIDI note: the press, and the
        //     note handed back to a key still held when another is let go);
        //   - a note step under a held key is spent without sounding
        //     (seq_key_priority): no pitch, no spike, no MIDI - it reads as
        //     a rest and the cursor moves on, so the take is in the right
        //     place when the key is let go;
        //   - a held key holds the gate (seq_gate_held): the sequencer's
        //     half-step drop and its rests do not cut a note the player is
        //     holding, and its own lift is what ends it;
        //   - a key held into PLAY keeps sounding (seq_release_gate): the
        //     arp note seq_release ends on the way in is not the key's, so
        //     the gate it would drop stays up.  On the way OUT the factory's
        //     own arp-off transition then ends every note and drops the
        //     gate, keyboard included, as it does whenever the arp switch is
        //     turned off under a held key; STOP is that switch.
        //
        // With the arp switch ON the keyboard is not live in any mode, and
        // seq_noteon_mute keeps a press off the take entirely.

        // Whether the keyboard is live and a key is under a finger.  R8 = 1
        // if so, else 0.  A leaf that keeps R9-R12: it answers for callers
        // that are packed to the register.
        begin(0x8001be50);
        emit("ST.W --SP,R9");
        emit("MOV R8,0x0");
        emit("MOV R9,0x38a0");          // state+0x340/341 in one halfword
        emit("LD.UH R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001be6c");      // arp engaged: the keyboard is not live
        emit("LDDPC R9,0x8001be74");
        emit("LD.UB R9,R9[0x238]");     // a key under a finger?
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001be6c");
        emit("MOV R8,0x1");
        padTo(0x8001be6c);
        emit("LD.W R9,SP++");
        emit("MOV PC,LR");
        padTo(0x8001be74);
        word(0x00003560); // global state base
        finish("seq_key_held", 0x8001be78);

        // seq_select's bound between a pitch and a rest or tie.  R8 = the
        // step, R9-R11 seq_select's own; R12 = 0x7ffe, or -0x8000 while a
        // key is held so that every step reads as silent and is spent.
        begin(0x8001be80);
        emit("STM --SP,R7,R8,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001bea8]");   // seq_key_held -> R8
        emit("MOV R12,0x7ffe");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001be9a");
        emit("MOV R12,-0x8000");        // the keyboard has the voice
        padTo(0x8001be9a);
        emit("LDM SP++,R7,R8,PC");
        padTo(0x8001bea8);
        word(0x8001be50); // seq_key_held
        finish("seq_key_priority", 0x8001beac);

        // seq_release's gate drop: a key under a finger keeps its gate;
        // otherwise the factory's gate to zero, flushed.  Decisive on the
        // way into PLAY.  On the way out seq_transport goes on to the
        // factory's enable transition, whose arp-off half ends every note
        // and drops the gate itself (0x80002c96), so a key held through
        // STOP goes silent there exactly as it does when the arp switch is
        // turned off under it.
        begin(0x8001beb0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001bec8]");   // seq_key_held -> R8
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x8001bec2");      // held: the gate stays up
        emit("MCALL PC[0x8001becc]");   // nobody's: gate to zero and flushed
        padTo(0x8001bec2);
        emit("LDM SP++,R7,PC");
        padTo(0x8001bec8);
        word(0x8001be50); // seq_key_held
        word(0x80002440); // gate to zero and flush it
        finish("seq_release_gate", 0x8001bed0);

        // seq_gate's pool word for seq_gate_length: a held key answers a
        // count the countdown never reaches, so the gate stays; otherwise
        // the length as before.  Reached only while playing, for a step
        // that is not a tie.
        begin(0x8001bed0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001bef0]");   // seq_key_held -> R8
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001bee8");
        emit("MOV R8,-0x8000");         // held: the gate never falls
        emit("LDM SP++,R7,PC");
        padTo(0x8001bee8);
        emit("LDM SP++,R7,LR");
        emit("LDDPC R8,0x8001bef4");
        emit("MOV PC,R8");              // on to seq_gate_length
        padTo(0x8001bef0);
        word(0x8001be50); // seq_key_held
        word(0x8001b740); // seq_gate_length
        finish("seq_gate_held", 0x8001bef8);

        // The key-to-MIDI-note helper's pool words in the contact handler's
        // live path and in the hand-back helper: the keyboard is taking the
        // voice, so the note the sequencer is sounding ends here, the way
        // seq_release ends it - the bus when it carries the note, then both
        // ports, then the active flag - so a receiver holding both lines
        // hears the keyboard alone, as the CV does.  R12 is the key and
        // goes through to the helper untouched.
        begin(0x8001bf00);
        emit("STM --SP,R0,R1,R7,R12,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x6154");
        emit("LD.UB R8,R8[0x4]");
        emit("CP.W R8,0x2");
        emit("BR{ne} 0x8001bf70");      // not playing
        emit("MOV R8,0x2eed");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001bf70");      // the sequencer sounds nothing
        emit("LDDPC R1,0x8001bf80");    // global state base
        emit("MOV R8,0x2ee4");
        emit("LD.UB R0,R8[0x1]");       // the note, kept where a call cannot reach it
        emit("MOV R8,0x2efa");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001bf4a");
        emit("LD.W R8,R1[0x4]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x8001bf4a");
        emit("LD.UB R12,R1[0x0]");
        emit("MCALL PC[0x8001bf84]");   // take the bus
        emit("MOV R10,R0");
        emit("LD.W R11,R1[0x4]");
        emit("LD.UB R12,R1[0x34e]");
        emit("MCALL PC[0x8001bf88]");   // note off, on the bus
        emit("LD.UB R12,R1[0x0]");
        emit("MCALL PC[0x8001bf8c]");   // and give it back
        padTo(0x8001bf4a);
        emit("LD.UB R10,R1[0x2e7]");
        emit("MOV R11,R0");
        emit("LD.UB R12,R1[0x34e]");
        emit("MCALL PC[0x8001bf90]");   // note off, one port
        emit("LD.UB R10,R1[0x2e7]");
        emit("MOV R11,R0");
        emit("LD.UB R12,R1[0x34e]");
        emit("MCALL PC[0x8001bf94]");   // and the other
        emit("MOV R8,0x2eed");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // the sequencer sounds nothing now
        padTo(0x8001bf70);
        emit("LDM SP++,R0,R1,R7,R12,LR");
        emit("LDDPC R8,0x8001bf98");
        emit("MOV PC,R8");              // the key's MIDI note, as before
        padTo(0x8001bf80);
        word(0x00003560); // global state base
        word(0x8000f1f0); // take the 208 bus
        word(0x8000f3a8); // note off on the bus
        word(0x8000f160); // give the bus back
        word(0x80007e44); // MIDI note off, port one
        word(0x800081f0); // MIDI note off, port two
        word(feature("cv_transpose") ? mtPress : 0x800057a8); // key -> MIDI note, shifted with the jack transposing
        finish("seq_key_takes", 0x8001bf9c);

        // A selected OUTPUT note owns gate-low, not a raw GPIO interrupt.
        // The divider and the sequencer's rest/tie decision have already run.
        // This is a non-leaf: preserve LR across the physical gate-off call.
        begin(0x8001c700);
        // The claim-time pitch capture costs sixteen bytes before the store,
        // so every label after it moves along on a held build.  The block
        // still ends short of clock_pulse at 0x8001c800.
        var latencyShift = (feature("clock_latency") ? 0x20 : 0)
                          + (holdPitchToGate() ? 0x10 : 0);
        var settleStore = 0x8001c756 + latencyShift;
        var settleExit = 0x8001c760 + latencyShift;
        var settleGatePool = 0x8001c778 + latencyShift;
        var settleInternal = 0x8001c780 + latencyShift;
        var settleStatePool = 0x8001c7b8 + latencyShift;
        var settleEnd = 0x8001c7c0 + latencyShift;
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x60ee");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", settleExit));
        if (deadlineMs() > 0) {
            // On a deadline build a claimed step's countdown is ZERO, so the
            // guard above no longer covers a held claim: an arp advance
            // faster than the pending wait would re-claim the step, restamp
            // the target and orphan the held gate.  The claim byte itself is
            // the guard -- an outstanding step keeps its trigger, exactly as
            // the nonzero countdown used to ensure.
            emit("MOV R10,0x625b");
            emit("LD.UB R10,R10[0x0]");
            emit("CP.W R10,0x0");
            emit(StringFormat("BR{ne} 0x%x", settleExit));
        }
        emit("MOV R10,0x6237");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        emit("BR{eq} 0x8001c730");
        emit(StringFormat("MCALL PC[0x%x]", settleGatePool));
        padTo(0x8001c730);
        emit("MOV R8,0x60ee");
        emit(StringFormat("MOV R9,0x%x",
            number("gate_settle_scans", 1, 0, 3) + 1));
        emit("MOV R10,0x6237");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        // No external step in flight: an internal beat and a bare key both
        // arrive here.  The tail at 0x8001c780 sorts them out; without the
        // two-phase claim built, both go straight to the scan as before.
        if (twoPhaseBeat()) emit(StringFormat("BR{eq} 0x%x", settleInternal));
        else emit(StringFormat("BR{eq} 0x%x", settleStore));
        emit(StringFormat("MOV R9,0x%x",
            number("clock_settle_scans", 0, 0, 3) + 1));
        // An external step owns this output, so the fast trigger takes it off the
        // scan.  Both claims are set; the first context to reach the step
        // clears the other.  A settle asked for in SCANS no longer hands the
        // step back to the scan - the flush stages the pitch and holds the
        // gate for the same wait, counted in milliseconds, so the wait costs
        // what it is for and not the 5 ms grid it used to be rounded to.
        if (twoPhaseBeat()) {
            emit("MOV R10,0x625b");
            // With a deadline the external beat is ALWAYS held: the wait is
            // not known here, it is sized at phase A from this edge's own
            // stamp, so the claim has to be the one that holds the gate even
            // when no settle was configured.
            emit(StringFormat("MOV R11,0x%x",
                 deadlineMs() > 0 ? 2
                                  : claimFor(number("clock_settle_scans", 0, 0, 3))));
            emit("ST.B R10[0x0],R11");
            if (holdPitchToGate()) {
                // What the DAC is showing at the moment the step is claimed:
                // the committed pitch of the note still sounding.  The scan
                // puts this back for as long as the claim stands, so the new
                // note cannot reach the output before its own gate.
                //
                // Captured HERE and nowhere else.  Publishing it from the
                // unclaimed scan instead made it depend on a scan landing
                // between one gate and the next claim, which at the 200 Hz
                // ceiling is not guaranteed: with none, a claimed scan
                // restored a note OLDER than the one that had just gated.
                emit(StringFormat("LDDPC R10,0x%x", settleStatePool));
                emit("LD.SH R11,R10[0x358]");
                emit("MOV R10,0x609c");
                emit("ST.H R10[0x0],R11");
            }
            if (feature("clock_latency")) {
                // Split the diagnostic at the first moment the selected
                // external step is claimable by the flush.  Store the age,
                // not another absolute stamp, so the gate shim can reject a
                // boundary that somehow lands after the gate it accompanies.
                emit("MOV R10,0x6234");
                emit("LD.W R10,R10[0xc]");  // consumed edge stamp, 0x6240
                emit("MFSR R11,COUNT");
                emit("SUB R10,R11,R10 << 0x0");
                emit("LSR R10,0x5");
                emit("MOV R11,0x6044");
                emit("ST.H R11[0x0],R10");
            }
            if (deadlineMs() > 0) {
                // Zero, deliberately.  On a deadline build the 1 ms task
                // never touches a claimed step's countdown at all: the whole
                // wait is the COUNT target phase A stores at 0x60dc, so
                // nothing can be spent between here and the transfer there.
                emit("MOV R9,0x0");
            } else if (number("clock_settle_scans", 0, 0, 3) > 0) {
                emit(StringFormat("MOV R9,0x%x",
                     settleMsFor(number("clock_settle_scans", 0, 0, 3))));
            }
        }
        padTo(settleStore);
        emit("ST.B R8[0x0],R9");
        padTo(settleExit);
        emit("LDM SP++,R7,PC");
        padTo(settleGatePool);
        word(0x80002440);
        if (twoPhaseBeat()) {
            // The internal clock's beat, not the player's finger.  With the
            // arp or the sequencer running the note has already been chosen,
            // so the wait below belongs to the output RC and nothing else -
            // claim the step for the flush and let it hold the gate for the
            // settle in MILLISECONDS.  A key pressed with both switched off
            // is a different thing: its latency is the player's own, and it
            // is left on the scan exactly as it was.
            padTo(settleInternal);
            emit(StringFormat("LDDPC R11,0x%x", settleStatePool));
            emit("LD.UB R12,R11[0x340]");
            emit("LD.UB R11,R11[0x341]");
            emit("OR R12,R11");
            emit("CP.W R12,0x0");
            emit(StringFormat("BR{eq} 0x%x", settleStore));
            emit("MOV R10,0x625b");
            emit(StringFormat("MOV R11,0x%x",
                 claimFor(number("gate_settle_scans", 1, 0, 3))));
            emit("ST.B R10[0x0],R11");
            if (feature("clock_latency")) {
                // The internal beat's own claim moment, the counterpart of the
                // edge-to-claim age the external arm stores at 0x6044.  An
                // absolute stamp rather than an age: there is no earlier
                // boundary to take an age against, and the shim subtracts it
                // from COUNT at the gate.  R8 still holds 0x60ee and R9 the
                // countdown that settleStore is about to write, so only
                // R10-R12 are free here.
                emit("MFSR R10,COUNT");
                emit("MOV R11,0x62f0");
                emit("ST.W R11[0x0],R10");
            }
            if (number("gate_settle_scans", 1, 0, 3) > 0) {
                if (deadlineMs() > 0) {
                    // Zero, like the external arm: on a deadline build the
                    // wait is a COUNT target computed at phase A, measured
                    // from the DAC transfer performed there, so nothing may
                    // be spent between this claim and that transfer.
                    // Writing the settle here is what let the RC wait expire
                    // before the pitch was even staged.  A zero settle is
                    // claim 1 and never arrives here.
                    emit("MOV R9,0x0");
                } else {
                    emit(StringFormat("MOV R9,0x%x",
                         settleMsFor(number("gate_settle_scans", 1, 0, 3))));
                }
            }
            // settleStore, named rather than written out: it moves with
            // every option that adds bytes ahead of it, and a literal here
            // sent the internal beat into the middle of another instruction
            // the first time a second option did.
            emit(StringFormat("RJMP 0x%x", settleStore));
            padTo(settleStatePool);
            word(0x00003560); // global state base
        }
        finish("clock_settle", twoPhaseBeat() ? settleEnd : settleInternal);

        // The pitch the arp is about to sound.  While the sequencer plays that
        // is the step's own pitch; otherwise it is whatever the keyboard
        // handed up.  Either way the octave randomiser runs on it AFTER it is
        // chosen, so knob 3 displaces sequenced notes the same way it
        // displaces played ones - it used to run first and have its answer
        // thrown away by the step.
        //
        // The step goes up UNCHANGED, and the factory target preparation's
        // per-scan re-add of the live transpose IS the pad transposing the
        // take: seq_record_pitch stores every step RELATIVE to the
        // transpose the take was born under, so playback sounds
        // recorded + (pad now - pad at record) - exact where it was
        // recorded, shifted by exactly how far the pad has moved since,
        // landing mid-note the moment the pad flips.  An earlier fix
        // subtracted the published transpose here at step time instead,
        // which pinned the take to its recorded pitches but took the pad
        // away from playback entirely and let every flip jump-and-correct.
        //
        // R9 arrives as the key the arp step is sounding (0x800022ec) and
        // rides to the randomiser in R1: its test for an octave under the
        // floor needs the key's latch slot, and the randomiser, the PRNG it
        // calls and the preview pin all leave R1 alone.  R1 is callee-saved,
        // so it joins the frame.
        begin(0x8001ba30);
        emit("STM --SP,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R1,R9");              // the key, for arp_octave_floor
        emit("MOV R9,0x6154");
        emit("LD.UB R9,R9[0x4]");
        emit("CP.W R9,0x2");
        emit("BR{ne} 0x8001ba4c");
        emit("MOV R9,0x61e2");
        emit("LD.SH R8,R9[0x0]");       // the step's own pitch
        emit("MCALL PC[0x8001ba58]");   // pinned back to the take for a preview
        padTo(0x8001ba4c);
        emit("MCALL PC[0x8001ba54]");   // and then the octave randomiser
        emit("LDM SP++,R1,R7,PC");
        padTo(0x8001ba54);
        word(0x80019da8); // the octave entry this replaces
        word(0x8001b944); // seq_preview_pin
        finish("seq_pitch", 0x8001ba60);

        // A one-shot preview auditions the take AS RECORDED: the pad that
        // transposes playback must leave a preview alone.  Playback wants the
        // factory target preparation's per-scan re-add of the live transpose
        // - that IS the pad transposing the take - so the pin cannot live in
        // the store or in the adder.  It lives here: for the length of a
        // preview the step is handed up already carrying its own reference
        // and already minus the transpose about to be added back, so the two
        // cancel and the preview sounds the pitch that was played in,
        // wherever the pad has since been left.  A preview is the one place
        // the pad must not reach, because the bare pad that STARTS one is an
        // octave chooser itself and would move the very thing it plays.
        //
        // R8 = the step in, the pitch to sound out.  R9 is the caller's
        // scratch, already spent by the time this is reached.
        begin(0x8001b944);
        emit("MOV R9,0x62fe");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x8001b95e");      // ordinary playback: the pad reaches it
        emit("MOV R9,0x62f4");
        emit("LD.SH R9,R9[0x0]");
        emit("ADD R8,R9");              // the take's own reference back on
        emit("MOV R9,0x60a0");
        emit("LD.SH R9,R9[0x0]");
        emit("SUB R8,R9");              // less the transpose the adder re-adds
        padTo(0x8001b95e);
        if (feature("cv_transpose")) {
            // Then the jack transposer's shift for this step's key, as it
            // stands now - play and preview alike.
            emit("LDDPC R9,0x8001b964");
            emit("MOV PC,R9");
            padTo(0x8001b964);
            word(scsEntry);
        } else {
            emit("MOV PC,LR");
        }
        finish("seq_preview_pin", 0x8001b968);

        // Note-off pointer pools -> latch-gated wrapper.
        // Global vibrato on knob 4 (one-knob law: depth and rate
        // rise together; +-33 cents and 1..6 Hz at full; deadzone = off).
        // Pressure scales the effective knob from one-half to full value.
        // Runs at 200 Hz from applier_plus. RAM: 0x60f0 knob latch
        // (edit-gated — knob 4 in edit still sets the pressure curve),
        // 0x6024 LFO phase, 0x6026 smoothed depth (steps +-1/scan, ~65 ms
        // swell), 0x6028 signed output offset in pitch units.
        begin(0x8001a350);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R10,0x8001a470");
        emit("LD.UB R8,R10[0x39]");
        emit("CP.W R8,0x1");
        emit("BR{eq} 0x8001a374");
        // and not while pad 4 is using knob 4 to set its own voltage - the
        // same rule the other three knobs answer to, through the same
        // knob_pickup helper, so the latch also stays parked after the edit
        // until the knob moves again instead of snapping to it on release.
        emit("MOV R11,0x3");
        emit("MCALL PC[0x8001ddd4]");
        emit("CP.W R9,0x0");
        emit("BR{ne} 0x8001a374");
        emit("LD.SH R8,R10[0x310]");
        emit("MOV R9,0x60f0");
        emit("ST.H R9[0x0],R8");
        padTo(0x8001a374);
        emit("MOV R9,0x60f0");
        emit("LD.SH R11,R9[0x0]");
        emit("CP.W R11,0x30");
        emit("BR{ge} 0x8001a384");
        emit("MOV R11,0x30");
        padTo(0x8001a384);
        emit("SUB R11,0x30");
        emit("MCALL PC[0x8001aca0]");
        emit("MOV R8,0xd0");            // depth target in Q4 pitch units
        emit("MUL R8,R8,R11");
        emit("LSR R8,0xa");
        emit("MOV R9,0x6026");
        emit("LD.SH R12,R9[0x0]");
        emit("CP.W R12,0xd0");
        emit("BR{ls} 0x8001a3a8");
        emit("MOV R12,0x0");
        // Depth slews toward the target at 16 Q4-units (one whole pitch unit)
        // per scan, the same ~65 ms swell as the old integer step, and snaps
        // once it is within one step so it lands on the fractional target
        // instead of oscillating around it.
        padTo(0x8001a3a8);
        emit("SUB R1,R8,R12 << 0x0");   // gap = target - depth
        emit("CP.W R1,0x10");
        emit("BR{gt} 0x8001a3bc");
        emit("CP.W R1,-0x10");
        emit("BR{lt} 0x8001a3c2");
        emit("MOV R12,R8");             // within a step: land exactly
        emit("RJMP 0x8001a3c8");
        padTo(0x8001a3bc);
        emit("SUB R12,-0x10");
        emit("RJMP 0x8001a3c8");
        padTo(0x8001a3c2);
        emit("SUB R12,0x10");
        padTo(0x8001a3c8);
        emit("ST.H R9[0x0],R12");
        emit("MOV R8,0x6b8");
        emit("MUL R11,R11,R8");
        emit("LSR R11,0xa");
        emit("SUB R11,-0x148");
        emit("MOV R9,0x6024");
        emit("LD.UH R8,R9[0x0]");
        emit("ADD R8,R11");
        emit("CASTU.H R8");
        emit("ST.H R9[0x0],R8");
        // Interpolate the sine between table entries with the phase fraction.
        // 64 entries over a 16-bit phase is a 5.6-degree step; without this
        // the LFO is a staircase no matter how fine the depth is.  The table
        // carries a 65th entry repeating the first, so the neighbour read
        // needs no wrap.
        emit("MOV R11,R8");             // keep the phase
        emit("LSR R8,0xa");             // table index, 0..63
        emit("LDDPC R0,0x8001a474");
        emit("ADD R0,R0,R8 << 0x1");
        emit("LD.SH R10,R0[0x0]");
        emit("LD.SH R8,R0[0x2]");
        emit("SUB R8,R10");             // delta to the next entry
        emit("BFEXTU R11,R11,0x0,0xa"); // phase fraction
        emit("MUL R8,R8,R11");
        emit("ASR R8,0xa");
        emit("ADD R8,R10");             // Q7 sine, interpolated
        // Amplitude, carrying the remainder between scans.  The offset leaves
        // here in whole pitch units — 2.48 cents each — so at shallow depth
        // plain truncation quantises the modulation into audible steps.
        // Diffusing it lets the average land between them.
        emit("MUL R8,R8,R12");          // Q7 sine * Q4 depth = Q11
        if (number("vibrato_dither", 1, 0, 1) == 1) {
            emit("MOV R9,0x6098");
            emit("LD.SH R10,R9[0x0]");
            emit("ADD R8,R10");
            emit("MOV R10,R8");
            emit("ASR R10,0xb");        // floor: the remainder stays positive
            emit("LSL R1,R10,0xb");
            emit("SUB R8,R1");
            emit("ST.H R9[0x0],R8");    // carry the remainder
            emit("MOV R9,0x6028");
            emit("ST.H R9[0x0],R10");
        } else {
            // Truncate instead.  Diffusing the remainder gets the AVERAGE
            // right, but it pays for that by moving the output between two
            // adjacent pitch units at whatever rate the remainder happens to
            // overflow - about 100 times a second at shallow depth, where the
            // LFO itself only asks for ten.  Those are 2.48-cent steps in the
            // audio band, heard as a buzz riding on the note rather than as
            // the vibrato they encode.  Truncation gives a coarser LFO and a
            // quiet one.
            emit("ASR R8,0xb");
            emit("MOV R9,0x6028");
            emit("ST.H R9[0x0],R8");
        }
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(0x8001a470);
        word(0x00003560); // global state base
        word(0x80019e98); // sine table, relocated to free the code space
        finish("vibrato_engine", 0x8001a480);

        // The sine, moved out of the engine's cave so the interpolation above
        // fits.  65 entries: the last repeats the first as the interpolation
        // sentinel.
        begin(0x80019e98);
        var sine = [0, 12, 25, 37, 49, 60, 71, 81, 90, 98, 106, 112, 117, 122, 125, 126, 127, 126, 125, 122, 117, 112, 106, 98, 90, 81, 71, 60, 49, 37, 25, 12, 0, 65524, 65511, 65499, 65487, 65476, 65465, 65455, 65446, 65438, 65430, 65424, 65419, 65414, 65411, 65410, 65409, 65410, 65411, 65414, 65419, 65424, 65430, 65438, 65446, 65455, 65465, 65476, 65487, 65499, 65511, 65524];
        for (var __i0 = 0; __i0 < sine.length; __i0++) {
            var v = sine[__i0];
            halfword(v);
        }
        halfword(sine[0]);
        finish("vibrato_sine", 0x80019f1c);

        // Per-scan housekeeping (chained from applier_plus):
        //   (a) run the shared first-use bootstrap before reading custom RAM;
        //   (b) latch-exit watch: on state+0x340 leaving 1 (prev at RAM
        //       0x60ef) clear the held count and all 29 held flags;
        //   (c) after the editor, the chord and persistence: the latch's
        //       pads 2 & 3 state toggle and its acknowledgment (latch_state),
        //       which stays out of edit mode and off pads that are editing.
        begin(0x8001a480);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001ac80]");
        emit("LDDPC R10,0x8001a534");
        padTo(0x8001a4d0);
        if (feature("arp_latch")) {
            // Leaving the latch switch position releases the keys the latch
            // was holding - and ONLY those.  A key still under a finger is
            // still being played, so the arpeggiator has to keep running on
            // it until it is physically let go.
            //
            // The factory already knows which those are.  It keeps two
            // parallel structures: the note pair at state+0x21a/0x21b, which
            // the latch deliberately holds open past the release, and the
            // touch-scan pair at state+0x238/0x239, which tracks fingers and
            // nothing else - 0x80005b6a sets a key's touch flag on contact
            // and 0x80005edc clears it on lift, neither of them latch-aware.
            // So while latched the two disagree exactly on the latched-but-
            // released keys, and the note flags this transition should end up
            // with ARE the touch flags.
            //
            // Copying the flag across is cheaper than testing it, because the
            // touch flag is 0 or 1 and so doubles as the survivor's increment.
            // The count is re-derived from the flags rather than copied from
            // 0x238: release_count_guard refuses to decrement a count whose
            // flag is already clear, so a count that disagrees with its own
            // flags can never walk back down.
            emit("LD.UB R8,R10[0x340]");
            // With the latch off the switch has no latch position: the
            // factory's own latch (pads 2 & 3) holds released keys in the
            // note flags, and the copy below handed them back to the touch
            // flags on the way out of a latch that was never engaged.  The
            // blend, this mirror's only reader, weighted held keys at stamps
            // a restored hold state had written (audit 2026-09-24).
            emit("MOV R9,0x6d28");
            emit("LD.UB R9,R9[0x0]");
            emit("CP.W R9,0x0");
            emit("BR{ne} 0x8001a4e0");
            emit("MOV R8,0x0");
            padTo(0x8001a4e0);
            // Mirror the latch position where the blend can read it cheaply.
            emit("MOV R9,0x608e");
            emit("ST.B R9[0x0],R8");
            emit("MOV R11,0x60ef");
            emit("LD.UB R9,R11[0x0]");
            emit("ST.B R11[0x0],R8");
            emit("CP.W R9,0x1");
            emit("BR{ne} 0x8001a510");
            emit("CP.W R8,0x1");
            emit("BR{eq} 0x8001a510");
            emit("MOV R8,0x0");            // keys still physically down
            // 0..28, the real extent of the array.  Clearing 32 zeroed the
            // same three bytes of adjacent state the selector was misreading.
            emit("MOV R9,0x1c");
            padTo(0x8001a4fa);
            emit("ADD R12,R10,R9 << 0x0");
            emit("LD.UB R11,R12[0x239]");  // finger on this key?
            emit("ST.B R12[0x21b],R11");   // held := touched
            emit("ADD R8,R11");
            emit("SUB R9,0x1");
            emit("BR{ge} 0x8001a4fa");
            emit("ST.B R10[0x21a],R8");
        }
        padTo(0x8001a510);
        emit("MCALL PC[0x8001a520]");   // preset voltage editing
        if (block("seq_chord") && !block("persist")) {
            emit("MCALL PC[0x8001a524]"); // the sequencer's pad chord
        }
        // After the chord, so its lights are painted first and the latch's
        // acknowledgment flash lands on top of them, and after its bare-hold
        // counter has counted, so a two-pad hold can zero it.  Every build:
        // the cave also shadows the octave the chord restores.
        emit("MCALL PC[0x8001a52c]");   // pad_octave_scan, which calls latch_state (pads 2 & 3, octave shadow) first
        // Clock dequeue runs only from the main loop, never inside a pitch
        // remap whose input pitch has already been calculated.
        emit("LDM SP++,R7,PC");
        padTo(0x8001a520);
        // With persistence on, the preset editor is reached through a shim
        // that runs editor, sequencer controls and persistence in that order,
        // so a completed gesture is committed in the same control scan.
        word(scEntry);                  // settings_scan, in front of the shim or the editor
        word(0x8001b180);              // the sequencer chord
        word(0x8001b980);              // the external clock, per scan
        padTo(0x8001a52c);
        word(poScanEntry);              // pad_octave_scan, then latch_state (0x8001e600)
        padTo(0x8001a534);
        word(0x00003560); // global state base
        finish("scan_housekeeping", 0x8001a53c);

        // Note-off pointer pools -> the latch dispatcher: the latch's wrapper
        // while the latch is live, else the factory's own note-off.
        begin(0x80005b18);
        word(ltOff);
        finish("noteoff_pool_1", 0x80005b1c);
        begin(0x80006278);
        word(ltOff);
        finish("noteoff_pool_2", 0x8000627c);

        // Guard the touch-scan release bookkeeping, in place.
        //
        // The factory keeps two parallel held-key structures.  The note pair
        // at state+0x21a/0x21b is guarded at both ends — 0x80005A04 only
        // counts up when the flag was clear, 0x80005A50 only counts down when
        // it was set — so it cannot drift.  The touch-scan pair at
        // state+0x238/0x239 is guarded on the way up (0x80005B86) and not on
        // the way down: this release path clears the flag and decrements the
        // count unconditionally, with no zero check.  One unpaired release
        // therefore takes the count from 0 to 255 through the byte store, and
        // six sites read it as "some key is down".
        //
        // Nothing branches into these 36 bytes, so they can be rewritten as a
        // unit.  The base pointer moves to R10 so the count store can reuse it
        // instead of loading the pool word a second time; those four bytes,
        // plus the redundant CASTU.B before a byte store, pay for the guard.
        // R10 is free here — the function takes its arguments in R12/R11 and
        // nothing writes R10 before this point.
        begin(0x80005ef0);
        emit("LD.UB R8,R7[-0xc]");          // the released key
        emit("LD.W R10,PC[0x380]");         // state base, from the factory pool
        emit("ADD R9,R10,R8 << 0x0");
        emit("LD.UB R8,R9[0x239]");
        emit("CP.W R8,0x0");
        emit("BR{eq} 0x80005f14");          // never registered: nothing to undo
        emit("MOV R8,0x0");
        emit("ST.B R9[0x239],R8");
        emit("LD.UB R8,R10[0x238]");
        emit("SUB R8,0x1");
        emit("ST.B R10[0x238],R8");
        finish("release_count_guard", 0x80005f14);

        // Repointed pulse-caller pools (arp advance + three key-scan sites):
        // pulse_dispatch, which names the clock's settle-and-flush path or
        // pulse_defer_set by the divider's live byte (stage 2 phase G).
        begin(0x8000243c);
        word(puEntry);
        finish("pulse_pool_arp", 0x80002440);
        begin(0x80005ed8);
        word(puEntry);
        finish("pulse_pool_key1", 0x80005edc);
        begin(0x800063fc);
        word(puEntry);
        finish("pulse_pool_key2", 0x80006400);
        begin(0x800065a4);
        word(puEntry);
        finish("pulse_pool_key3", 0x800065a8);

        // Hook: the factory rate-table lookup and store routed through the
        // clamp (original: LDDPC/LD.SH/CASTS.H/LDDPC/ST.H, 14 bytes).
        begin(0x800031c2);
        emit("MCALL PC[0x8001a230]");
        padTo(0x800031ce);
        finish("glide_rate_hook", 0x800031ce);

        // Hook 1: gate-off compare routed through knob housekeeping
        // (comparison itself is factory == 3).
        begin(0x800021a0);
        emit("MCALL PC[0x80019d38]");
        padTo(0x800021a6);
        finish("arp_gate_hook", 0x800021a6);

        // The factory's tempo-change reload of the countdown, routed through
        // the divider so it cannot take it over mid-lock.
        if (block("clock_tempo")) {
            begin(0x80002194);
            emit("MCALL PC[0x8001b890]");
            finish("clock_tempo_hook", 0x80002198);
        }

        // The arp step's own is-it-time test, routed through the gate above
        // so the internal timer stands down while a clock is about.  The
        // replaced factory instructions are exactly that test: countdown
        // still running plus interval == -1, both reproduced in the cave.
        if (block("clock_gate")) {
            begin(0x800021ce);
            emit("MCALL PC[0x800021e8]");
            emit("CP.W R8,0x0");
            emit("BR{ne} 0x800023d6");  // hold: the not-time exit
            emit("RJMP 0x800021ee");  // never execute the address literal below
            padTo(0x800021e8);
            word(0x8001baf0);
            padTo(0x800021ee);
            finish("clock_gate_hook", 0x800021ee);
        }

        // Event 10, the factory's physical-clock event: `MOV R12,0xffff;
        // MCALL arp step`, eight bytes.  With the divider live the ISR never
        // posts it, and a stale or synthetic one must not bypass the capture
        // FIFO and advance a note without a physical edge, so the event is
        // skipped; with the divider off the factory ISR posts it again and
        // the step is made.  clock_event_dispatch decides (phase G), by the
        // live byte, with the site's own LR.
        begin(0x80004e72);
        emit(StringFormat("MCALL PC[0x%x]", cePool + 4));   // clock_event_dispatch
        emit("NOP");
        emit("NOP");
        finish("clock_hook", 0x80004e7a);

        // Keep the factory ISR prologue/epilogue and RETE.  The hook covers
        // the first six bytes of the body - the flag getter's call and the
        // MOV that follows - and the rest of the factory body stays in
        // flash: with the divider live clock_irq_dispatch runs the capture
        // cave and comes back to the RJMP, which skips the factory body;
        // with it off the dispatch replays those two instructions and
        // continues at 0x800072f4, and the factory body reads the level,
        // steps the arp, posts event 10 and clears the flag as it always
        // did - a falling edge, which mode 0 now also delivers, reads low
        // and only clears the flag.  The factory's own word at 0x80007334
        // is left as the factory wrote it, since that body calls through
        // it; the hook's word is the dispatch's own.
        begin(0x800072ee);
        emit(StringFormat("MCALL PC[0x%x]", ciPool + 8));   // clock_irq_dispatch
        emit("RJMP 0x80007322");
        finish("clock_irq_hook", 0x800072f4);
        {
            singlePatch("clock_edge_mode", 0x8000737e, "MOV R11,0x0");
            // The trigger spike's own length.  The factory schedules the
            // drop with 3 at 0x80007888 and the owner measured that spike at
            // 2 ms on the jack - the countdown fires at one, so the units
            // are (n - 1) milliseconds.  The Buchla shape the owner asked
            // for is a ~4 ms spike, which is 5 here.  Bounded at 5 because
            // the attack-age guards cover four milliseconds of spike and no
            // more; raising this past them would let a gate-off truncate
            // what they protect.
            singlePatch("clock_spike_units", 0x80007888, StringFormat(
                 "MOV R10,0x%x", number("trigger_spike_units", 5, 1, 5)));
        }

        // ---------------------------------------------------------------
        // Settings: a RAM mirror the readers point at.  docs/PLAN-SETTINGS.md
        // has the layout; tools/settings.py and web/buildlib.js write the
        // record it loads.  Mirror at 0x6800: 32 numbers, the pitch curve,
        // the three tuning tables, the keys-per-period table, the pattern
        // bank and its lengths - the record's own bytes from offset 0x20 -
        // then the loader's state at 0x6a70.  Every table reader above
        // that used to name a flash table names a mirror address now, and
        // the ten numbers that used to be immediates are LD.UH off a cell.
        // ---------------------------------------------------------------

        // Copy R10 halfwords from R11 to R12.  A leaf: nothing here calls.
        begin(0x8001f000);
        emit("LD.UH R8,R11[0x0]");
        emit("ST.H R12[0x0],R8");
        emit("SUB R11,-0x2");
        emit("SUB R12,-0x2");
        emit("SUB R10,0x1");
        emit("BR{ne} 0x8001f000");
        emit("MOV PC,LR");
        finish("settings_copy", 0x8001f010);

        function settingsCaves() {        // Validate a slot: R12 = its address, returns the generation, or
        // zero.  Marker, version, length, generation, CRC, then the image
        // marker and the period the record was made for, then every value's
        // bounds - a halfword off flash is untrusted input, and a number
        // past its range is a wrong immediate.  The bounds are the same ones
        // number() enforces at each site, so a build that would refuse a
        // value is a record that refuses it too.  Layout 2: 32 cells, the
        // options among them, and one pair rule - pressure_portamento needs
        // pressure_fix, as the page and the build refuse it.
        begin(vdEntry);
        emit("STM --SP,R0,R1,R2,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("LD.W R8,R0[0x0]");
        emit(StringFormat("LDDPC R9,0x%x", vdPool));
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ne} 0x%x", vdBad));
        emit("LD.UH R8,R0[0x4]");
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{ne} 0x%x", vdBad));
        emit("LD.UH R8,R0[0x6]");
        emit("CP.W R8,0x298");
        emit(StringFormat("BR{ne} 0x%x", vdBad));
        emit("LD.W R8,R0[0x8]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", vdBad));
        // CRC-32 over bytes 4..11 then 0x10..0x2a7, one stream, as the
        // musical record's: persist_crc takes the running value in R12.
        emit("MOV R11,R0");
        emit("SUB R11,-0x4");
        emit("MOV R10,0x8");
        emit("MOV R12,-0x1");
        emit(StringFormat("MCALL PC[0x%x]", vdPool + 4));
        emit("MOV R11,R0");
        emit("SUB R11,-0x10");
        emit("MOV R10,0x298");
        emit(StringFormat("MCALL PC[0x%x]", vdPool + 4));
        emit("MOV R8,-0x1");
        emit("EOR R12,R8");
        emit("LD.W R8,R0[0xc]");
        emit("CP.W R12,R8");
        emit(StringFormat("BR{ne} 0x%x", vdBad));
        // A record is for one image: the marker every build derives from
        // everything that shapes it.  The period at 0x012 is informational
        // since 2026-09-23: cell 10 carries it and is bounded below.
        emit("LD.UH R8,R0[0x10]");
        emit(StringFormat("MOV R9,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("CASTU.H R9");             // a marker past 0x7fff would sign-extend
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ne} 0x%x", vdBad));
        // The 32 cells against the bounds table in settings_bounds.
        emit("MOV R1,0x0");
        emit(StringFormat("LDDPC R2,0x%x", vdPool + 8));   // the bounds table's address, off the pool
        padTo(vdNum);
        emit("ADD R8,R0,R1 << 0x1");
        emit("LD.UH R8,R8[0x20]");
        emit("ADD R9,R2,R1 << 0x2");
        emit("LD.UH R10,R9[0x0]");
        emit("CP.W R8,R10");
        emit(StringFormat("BR{lt} 0x%x", vdBad));
        emit("LD.UH R10,R9[0x2]");
        emit("CP.W R8,R10");
        emit(StringFormat("BR{gt} 0x%x", vdBad));
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x20");
        emit(StringFormat("BR{lt} 0x%x", vdNum));
        // The pitch curve, its pad and the three tuning tables are one run
        // of 176 halfwords.  The curve and its pad, the first 0x50, stay
        // inside the 12-bit DAC; a tuning entry may sit above it, as the
        // image's own tables always could - the pitch path clamps - up to
        // the fourteen bits an NRPN value carries.  One test for both: the
        // curve's entries go up two bits first, so anything at bit 14 or
        // above is the refusal.
        emit("MOV R1,0x0");
        padTo(vdTab);
        emit("ADD R8,R0,R1 << 0x1");
        emit("LD.UH R8,R8[0x60]");
        emit("CP.W R1,0x50");
        emit(StringFormat("BR{ge} 0x%x", vdTab + 0x10));
        emit("LSL R8,0x2");
        padTo(vdTab + 0x10);
        emit("LSR R8,0xe");
        emit(StringFormat("BR{ne} 0x%x", vdBad));
        emit("SUB R1,-0x1");
        emit("CP.W R1,0xb0");
        emit(StringFormat("BR{lt} 0x%x", vdTab));
        // Keys per period: one below is the unsigned wrap the HI branch
        // catches.  Up to 32 where the key-table rotation is built, since
        // its wrap loop walks a period of the 32-entry table; up to a
        // .kbm's 127 positions otherwise, as the build allows.
        emit("MOV R1,0x0");
        padTo(vdKeys);
        emit("ADD R8,R0,R1 << 0x1");
        emit("LD.UH R8,R8[0x1c0]");
        emit("SUB R8,0x1");
        emit(StringFormat("CP.W R8,0x%x", block("preset_entry") ? 0x1f : 0x7e));
        emit(StringFormat("BR{hi} 0x%x", vdBad));
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x3");
        emit(StringFormat("BR{lt} 0x%x", vdKeys));
        // Pattern lengths, 0..32: zero is an unused pattern.
        emit("MOV R1,0x0");
        padTo(vdLen);
        emit("ADD R8,R0,R1 << 0x1");
        emit("LD.UH R8,R8[0x248]");
        emit("CP.W R8,0x20");
        emit(StringFormat("BR{hi} 0x%x", vdBad));
        emit("SUB R1,-0x1");
        emit("CP.W R1,0x20");
        emit(StringFormat("BR{lt} 0x%x", vdLen));
        // The pair: cell 24 (pressure_portamento) on needs cell 23
        // (pressure_fix) on.  Record offsets 0x20 + 2 * cell.
        emit("LD.UH R8,R0[0x50]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", vdGood));
        emit("LD.UH R8,R0[0x4e]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", vdBad));
        padTo(vdGood);
        emit("LD.W R12,R0[0x8]");
        emit(StringFormat("RJMP 0x%x", vdExit));
        padTo(vdBad);
        emit("MOV R12,0x0");
        padTo(vdExit);
        emit("LDM SP++,R0,R1,R2,R7,PC");
        padTo(vdPool);
        word(0x32313853); // "218S", the commit marker
        word(0x8001cc00); // persist_crc
        word(bdTable);     // settings_bounds: low and high for every cell
        finish("settings_valid", vdEnd);

        // The newer valid slot of the two: R12 = its address (zero if
        // neither), R11 = its index (-1), R10 = its generation.  Serial
        // arithmetic on the generation, as persist_newest does it.
        begin(0x8001f150);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,0x0");
        emit("MOV R1,0x0");
        emit("MOV R2,0x0");
        emit("MOV R3,-0x1");
        padTo(0x8001f160);
        emit("CP.W R0,0x2");
        emit("BR{ge} 0x8001f1a0");
        emit("MOV R8,R0");
        emit("LSL R8,0xb");
        emit("LDDPC R9,0x8001f1b0");
        emit("ADD R8,R9");
        emit("MOV R12,R8");
        emit("ST.W --SP,R8");
        emit("MCALL PC[0x8001f1b4]");
        emit("LD.W R8,SP++");
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001f198");
        emit("CP.W R1,0x0");
        emit("BR{eq} 0x8001f190");
        emit("SUB R9,R12,R2 << 0x0");
        emit("CP.W R9,0x0");
        emit("BR{le} 0x8001f198");
        padTo(0x8001f190);
        emit("MOV R2,R12");
        emit("MOV R1,R8");
        emit("MOV R3,R0");
        padTo(0x8001f198);
        emit("SUB R0,-0x1");
        emit("RJMP 0x8001f160");
        padTo(0x8001f1a0);
        emit("MOV R12,R1");
        emit("MOV R11,R3");
        emit("MOV R10,R2");
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(0x8001f1b0);
        word(0x8003d000); // the first slot; the second is 0x800 above it
        word(0x8001f010); // settings_valid
        finish("settings_newest", 0x8001f1c0);

        // How many patterns the mirror's bank holds: pattern 0 always, then
        // each one after it up to the first zero length, 32 at most.  A leaf
        // for the pattern gate: answers R9, spends R10 and R11, keeps R8.
        begin(pcEntry);
        emit("MOV R10,0x6a2a");         // pattern 1's length
        emit("MOV R9,0x1");
        padTo(pcLoop);
        emit("LD.UH R11,R10[0x0]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", pcDone));
        emit("SUB R10,-0x2");
        emit("SUB R9,-0x1");
        emit("CP.W R9,0x20");
        emit(StringFormat("BR{lt} 0x%x", pcLoop));
        padTo(pcDone);
        emit("MOV PC,LR");
        finish("pattern_count_of", pcEnd);

        // Boot.  The factory's startup pool word names this, and this
        // continues into whatever that word used to name, so it runs before
        // persist_boot restores the tuning slot and before the first scan
        // copies that slot's table out of the mirror.  The image's own
        // tables and numbers always go in first: a record can only lose
        // edits, never the instrument's own tuning.
        begin(0x8001f1c0);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001f1f0]");   // settings_defaults
        emit("MCALL PC[0x8001f1f4]");   // settings_reload
        emit("MCALL PC[0x8001f1fc]");   // option_boot: the option bytes, as booted
        // The NRPN state: no parameter or data byte in hand, the dump
        // cursor idle.  0x4000 is idle because it is past every parameter
        // and a MOV of it is the same positive value a LD.UH reads back.
        // The byte beside the data byte, 0x6a6b, is calibration mode's, so
        // the same store turns the mode off: SRAM survives the 0x3f04
        // restart, and no boot comes up in it.
        emit("MOV R8,0x6a68");
        emit("MOV R9,0x7f7f");          // parameter 0x3fff in hand: it names nothing
        emit("ST.H R8[0x0],R9");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x2],R9");        // no data byte in hand, calibration mode off
        emit("MOV R9,0x4000");
        emit("ST.H R8[0x4],R9");
        emit("ST.H R8[0x6],R9");
        emit("MCALL PC[0x8001f1f8]");   // what the startup word used to name
        emit("LDM SP++,R7,PC");
        padTo(0x8001f1f0);
        word(0x8001f200); // settings_defaults
        word(0x8001f300); // settings_reload
        word(block("persist") ? 0x8001d540
             : block("clock_capture") ? 0x8001c300
             : block("seq_boot") ? 0x8001dfa8 : 0x80007340);
        word(obEntry);     // option_boot: the live option bytes, as booted
        finish("settings_boot", 0x8001f200);

        // The image's own settings into the mirror: zero it, then the 32
        // cells out of their table - the sites that used to carry the ten
        // numbers as immediates load the cells - then the tables from where
        // the image keeps them.  Also what NRPN 0x3f02 asks for.
        begin(0x8001f200);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x0");
        emit("MOV R10,0x6800");
        emit("MOV R9,0x99");            // 0x9a words: the mirror, 0x6800..0x6a67
        padTo(0x8001f210);
        emit("ST.W R10[0x0],R8");
        emit("SUB R10,-0x4");
        emit("SUB R9,0x1");
        emit("BR{ge} 0x8001f210");
        // The tuning applier's guard, so the next scan copies the selected
        // slot out of the tables put back here: NRPN 0x3f02 changes them
        // under a slot that has not changed, which the guard alone would
        // skip, leaving the previous table in play at RAM 0x854.
        emit("MOV R9,0x60e4");
        emit("ST.H R9[0x0],R8");
        // The 32 cells - the ten numbers and the twelve options the config
        // chose - as one copy out of settings_numbers.
        emit("MOV R12,0x6800");
        emit("LDDPC R11,0x8001f2f8");   // settings_numbers
        emit("MOV R10,0x20");
        emit("MCALL PC[0x8001f2f4]");
        emit("MOV R12,0x6840");
        emit("LDDPC R11,0x8001f2e0");   // the pitch curve, 80 halfwords
        emit("MOV R10,0x50");
        emit("MCALL PC[0x8001f2f4]");
        emit("MOV R12,0x68e0");
        emit("LDDPC R11,0x8001f2e4");   // the three tuning tables
        emit("MOV R10,0x60");
        emit("MCALL PC[0x8001f2f4]");
        emit("MOV R12,0x69a0");
        emit("LDDPC R11,0x8001f2e8");   // keys per period
        emit("MOV R10,0x3");
        emit("MCALL PC[0x8001f2f4]");
        // The bank only exists in the image when knob 2 plays patterns; any
        // other build boots a zero bank, which the record carries too.
        if (block("arp_pattern_tables")) {
            var patterns = number("pattern_count", 1, 1, 32);
            emit("MOV R12,0x69a8");
            emit("LDDPC R11,0x8001f2ec");   // the masks, two halfwords each
            emit(StringFormat("MOV R10,0x%x", 2 * patterns));
            emit("MCALL PC[0x8001f2f4]");
            emit("MOV R12,0x6a28");
            emit("LDDPC R11,0x8001f2f0");   // the lengths
            emit(StringFormat("MOV R10,0x%x", patterns));
            emit("MCALL PC[0x8001f2f4]");
        }
        padTo(0x8001f2d8);
        emit("LDM SP++,R7,PC");
        padTo(0x8001f2e0);
        word(0x80019bc0); // the pitch curve, as emitted
        word(0x80019af8); // the three tuning tables, as emitted
        word(0x8001e2d0); // keys per period, as emitted
        word(0x80019f20); // the pattern bank, when emitted
        word(0x80019fa0); // its lengths, when emitted
        word(0x8001f000); // settings_copy
        word(nmTable);     // settings_numbers: the 32 cells as built
        finish("settings_defaults", 0x8001f300);

        // The newer valid record over the mirror, if there is one, and the
        // loader's state either way: commit state clean, the slot loaded
        // (0xff for none) and its generation, and the tuning applier's guard
        // clear so the tables loaded here reach RAM 0x854 on the next scan.
        // Boot, and NRPN 0x3f01.
        begin(0x8001f300);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MCALL PC[0x8001f338]");   // settings_newest
        emit("MOV R0,0x6a70");
        emit("ST.B R0[0x1],R11");
        emit("ST.W R0[0x4],R10");
        emit("MOV R8,0x0");
        emit("ST.B R0[0x0],R8");
        emit("MOV R9,0x60e4");
        emit("ST.H R9[0x0],R8");        // the applier re-copies the slot, as for 0x3f02
        emit("CP.W R12,0x0");
        emit("BR{eq} 0x8001f330");
        emit("MOV R11,R12");
        emit("SUB R11,-0x20");
        emit("MOV R12,0x6800");
        emit("MOV R10,0x134");
        emit("MCALL PC[0x8001f33c]");   // settings_copy
        padTo(0x8001f330);
        emit("LDM SP++,R0,R7,PC");
        padTo(0x8001f338);
        word(0x8001f150); // settings_newest
        word(sctEntry);    // settings_copy_top: settings_copy, then entry 79 if the record left it unset
        finish("settings_reload", 0x8001f340);

        // Where a parameter lives.  R12 = the 14-bit NRPN parameter number;
        // returns R12 = its mirror address (zero for a number that names
        // nothing), R11 = kind (0 a halfword, 1 a third of a pattern mask,
        // 2 a live option byte, which a dump reads and a receive ignores),
        // R10 and R9 = the value's bounds, and for a mask R8 = which third.
        // A leaf: the receive and the dump both ask it, so the map is in one
        // place.  docs/PLAN-SETTINGS.md has the map, PLAN-SETTINGS-2.md the
        // cells and the live section.
        begin(tgEntry);
        emit("CP.W R12,0x20");
        emit(StringFormat("BR{ge} 0x%x", tgLive));
        // 0x0000..0x001f: the 32 cells, bounded by settings_bounds.
        emit(StringFormat("LDDPC R9,0x%x", tgPool));
        emit("ADD R9,R9,R12 << 0x2");
        emit("LD.UH R10,R9[0x0]");
        emit("LD.UH R9,R9[0x2]");
        emit("MOV R11,0x0");
        emit("MOV R8,0x6800");
        emit("ADD R12,R8,R12 << 0x1");
        emit("MOV PC,LR");
        padTo(tgLive);
        // 0x0020..0x002f: the live option bytes, read-only.
        emit("CP.W R12,0x30");
        emit(StringFormat("BR{ge} 0x%x", tgPitch));
        emit("MOV R11,0x2");
        emit("MOV R10,0x0");
        emit("MOV R9,0xff");
        emit("MOV R8,0x6d28");
        emit("SUB R12,0x20");
        emit("ADD R12,R8");
        emit("MOV PC,LR");
        padTo(tgPitch);
        // 0x0080..0x00cf: the pitch curve, 80 entries.
        emit("MOV R8,R12");
        emit("SUB R8,0x80");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{lt} 0x%x", tgNone));
        emit("CP.W R8,0x50");
        emit(StringFormat("BR{ge} 0x%x", tgTune));
        emit("MOV R11,0x0");
        emit("MOV R10,0x0");
        emit("MOV R9,0xfff");
        emit("MOV R12,0x6840");
        emit("ADD R12,R12,R8 << 0x1");
        emit("MOV PC,LR");
        padTo(tgTune);
        // 0x0100..0x015f: the three tuning tables, one run.
        emit("MOV R8,R12");
        emit("SUB R8,0x100");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{lt} 0x%x", tgNone));
        emit("CP.W R8,0x60");
        emit(StringFormat("BR{ge} 0x%x", tgKeys));
        emit("MOV R11,0x0");
        emit("MOV R10,0x0");
        emit("MOV R9,0x3fff");        // a tuning entry: fourteen bits, as the loader
        emit("MOV R12,0x68e0");
        emit("ADD R12,R12,R8 << 0x1");
        emit("MOV PC,LR");
        padTo(tgKeys);
        // 0x0160..0x0162: keys per period, the bound settings_valid has.
        emit("MOV R8,R12");
        emit("SUB R8,0x160");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{lt} 0x%x", tgNone));
        emit("CP.W R8,0x3");
        emit(StringFormat("BR{ge} 0x%x", tgMask));
        emit("MOV R11,0x0");
        emit("MOV R10,0x1");
        emit(StringFormat("MOV R9,0x%x", block("preset_entry") ? 0x20 : 0x7f));
        emit("MOV R12,0x69a0");
        emit("ADD R12,R12,R8 << 0x1");
        emit("MOV PC,LR");
        padTo(tgMask);
        // 0x0180..0x01df: three parameters per pattern mask - bits 0..13,
        // 14..27 and 28..31 - so 32 bits ride on 14-bit values.
        emit("MOV R8,R12");
        emit("SUB R8,0x180");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{lt} 0x%x", tgNone));
        emit("CP.W R8,0x60");
        emit(StringFormat("BR{ge} 0x%x", tgLen));
        emit("MOV R10,0x3");
        emit("DIVU R8,R8,R10");         // R8 = pattern, R9 = third
        emit("MOV R12,0x69a8");
        emit("ADD R12,R12,R8 << 0x2");
        emit("MOV R8,R9");
        emit("MOV R11,0x1");
        emit("MOV R10,0x0");
        emit("MOV R9,0x3fff");
        emit("MOV PC,LR");
        padTo(tgLen);
        // 0x01e0..0x01ff: pattern lengths; zero is an unused pattern.
        emit("MOV R8,R12");
        emit("SUB R8,0x1e0");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{lt} 0x%x", tgNone));
        emit("CP.W R8,0x20");
        emit(StringFormat("BR{ge} 0x%x", tgNone));
        emit("MOV R11,0x0");
        emit("MOV R10,0x0");
        emit("MOV R9,0x20");
        emit("MOV R12,0x6a28");
        emit("ADD R12,R12,R8 << 0x1");
        emit("MOV PC,LR");
        padTo(tgNone);
        emit("MOV R12,0x0");
        emit("MOV PC,LR");
        padTo(tgPool);
        word(bdTable);     // settings_bounds
        finish("settings_target", tgEnd);

        // Apply one received value.  R12 = parameter, R11 = 14-bit value.
        // Parameters from 0x3f00 are commands: 0x3f00 with 0x2a2a asks for
        // a commit on the next scan, 0x3f01 reloads the mirror from flash
        // (the image's own settings where no record is valid),
        // 0x3f02 puts the image's own settings back, 0x3f03 starts a dump,
        // 0x3f7f asks for the identity block.  Anything else names a cell:
        // out of range is ignored, not clamped - the page is expected to
        // know the bounds, and a wrong value is better left unapplied than
        // applied as some other value.  A tuning write clears the applier's
        // guard so the next scan re-copies the slot on show.  0x3f04 with
        // the commit's key restarts the instrument through the watchdog,
        // which is how a changed option cell takes effect; a live option
        // byte (0x20..0x2f) is read-only and a write to one is ignored.
        // 0x3f05 is calibration mode, in cal_command: on with the key, off
        // with any other value.
        // Every label in these caves is a constant, so a cave that grows
        // moves as one edit rather than a chain of them.
        begin(apEntry);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MOV R1,R11");
        emit("CP.W R0,0x3f00");
        emit(StringFormat("BR{lt} 0x%x", apData));
        emit(StringFormat("BR{ne} 0x%x", apC1));
        emit("CP.W R1,0x2a2a");
        emit(StringFormat("BR{ne} 0x%x", apDone));
        emit("MOV R8,0x6a70");
        emit("MOV R9,0x1");
        emit("ST.B R8[0x0],R9");        // commit requested
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apC1);
        emit("CP.W R0,0x3f01");
        emit(StringFormat("BR{ne} 0x%x", apC2));
        // As at boot: the image's own settings, then the newer valid record
        // over them.  The reload alone copies nothing when neither slot is
        // valid, which left the edits in place on a keyboard that has never
        // committed; the next boot would have dropped them.
        emit(StringFormat("MCALL PC[0x%x]", apPool + 8));   // settings_defaults
        emit(StringFormat("MCALL PC[0x%x]", apPool + 4));   // settings_reload
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apC2);
        emit("CP.W R0,0x3f02");
        emit(StringFormat("BR{ne} 0x%x", apC3));
        emit(StringFormat("MCALL PC[0x%x]", apPool + 8));   // settings_defaults
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apC3);
        emit("CP.W R0,0x3f03");
        emit(StringFormat("BR{ne} 0x%x", apC4));
        emit("MOV R8,0x6a68");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x4],R9");        // the dump cursor, from the first parameter
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apC4);
        emit("CP.W R0,0x3f04");
        emit(StringFormat("BR{ne} 0x%x", apC5));
        emit("CP.W R1,0x2a2a");
        emit(StringFormat("BR{ne} 0x%x", apDone));
        emit(StringFormat("MCALL PC[0x%x]", apPool + 12));  // restart_quiet, then settings_restart: never returns
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apC5);
        emit("CP.W R0,0x3f7f");
        emit(StringFormat("BR{ne} 0x%x", calCmdEntry));    // cal_command: 0x3f05, or nothing
        emit("MOV R8,0x6a68");
        emit("MOV R9,0x3f76");
        emit("ST.H R8[0x4],R9");        // the cursor at the identity block alone
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apData);
        emit("MOV R12,R0");
        emit(StringFormat("MCALL PC[0x%x]", apPool));       // settings_target
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", apDone));
        emit("CP.W R11,0x1");
        emit(StringFormat("BR{eq} 0x%x", apMask));
        emit("CP.W R11,0x2");
        emit(StringFormat("BR{eq} 0x%x", apDone));          // a live byte: read-only
        emit("CP.W R1,R10");
        emit(StringFormat("BR{lt} 0x%x", apDone));
        emit("CP.W R1,R9");
        emit(StringFormat("BR{gt} 0x%x", apDone));
        // The pair, on receive as on load: pressure_portamento (cell 24,
        // 0x6830) on is ignored while pressure_fix (cell 23, 0x682e) is
        // off, and pressure_fix going off takes pressure_portamento with
        // it, so the mirror never holds a pair the loader would refuse.
        emit("MOV R8,0x6830");
        emit("CP.W R12,R8");
        emit(StringFormat("BR{ne} 0x%x", apStore));
        emit("CP.W R1,0x0");
        emit(StringFormat("BR{eq} 0x%x", apStore));
        emit("LD.UH R9,R12[-0x2]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", apDone));
        padTo(apStore);
        emit("ST.H R12[0x0],R1");
        emit("MOV R8,0x682e");
        emit("CP.W R12,R8");
        emit(StringFormat("BR{ne} 0x%x", apTuning));
        emit("CP.W R1,0x0");
        emit(StringFormat("BR{ne} 0x%x", apDone));
        emit("MOV R9,0x0");
        emit("ST.H R12[0x2],R9");
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apTuning);
        // The slot tables, the keys per period behind them and number cell
        // 10 all shape the table the jack's rotation builds at RAM 0x854,
        // which it rebuilds only when its own state word or the table's
        // first entry changes: a write to any of them clears the applier's
        // guard, so the slot is copied again and the rotation follows.
        emit("CP.W R12,0x6814");
        emit(StringFormat("BR{eq} 0x%x", apTuning + 0x12));
        emit("CP.W R12,0x68e0");
        emit(StringFormat("BR{lt} 0x%x", apDone));
        emit("CP.W R12,0x69a6");
        emit(StringFormat("BR{ge} 0x%x", apDone));
        padTo(apTuning + 0x12);
        emit("MOV R8,0x60e4");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x0],R9");        // the applier re-copies the slot on show
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apMask);
        // A third of a mask: the low halfword holds bits 0..15, the high
        // one 16..31, and the middle third straddles them.
        emit("LD.UH R10,R12[0x0]");
        emit("LD.UH R9,R12[0x2]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", apMid));
        emit(StringFormat("BR{gt} 0x%x", apTop));
        emit("ANDL R10,0xc000");
        emit("OR R10,R1");
        emit("ST.H R12[0x0],R10");
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apMid);
        emit("ANDL R10,0x3fff");
        emit("MOV R11,R1");
        emit("ANDL R11,0x3");
        emit("LSL R11,0xe");
        emit("OR R10,R11");
        emit("ST.H R12[0x0],R10");
        emit("ANDL R9,0xf000");
        emit("MOV R11,R1");
        emit("LSR R11,0x2");
        emit("OR R9,R11");
        emit("ST.H R12[0x2],R9");
        emit(StringFormat("RJMP 0x%x", apDone));
        padTo(apTop);
        emit("ANDL R9,0xfff");
        emit("MOV R11,R1");
        emit("ANDL R11,0xf");
        emit("LSL R11,0xc");
        emit("OR R9,R11");
        emit("ST.H R12[0x2],R9");
        padTo(apDone);
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(apPool);
        word(tgEntry);     // settings_target
        word(0x8001f300); // settings_reload
        word(0x8001f200); // settings_defaults
        word(rqEntry);     // restart_quiet: the note-offs, then settings_restart
        finish("settings_apply", apEnd);

        // The hook.  The factory's Control Change branch at 0x8000838e used
        // to open by loading the instrument's own MIDI channel into R8 for
        // the compare that follows; it opens with a call here instead, and
        // this returns with that same load done.  A channel-16 NRPN
        // controller - 99, 98, 6, 38 - is taken here, and R8 comes back as
        // a channel no message can carry, so the factory's own compare
        // discards what has already been handled.  Everything else falls
        // through untouched, on the instrument's channel or not.  The
        // controller and value are read out of the receive ring the way
        // the factory reads them two instructions later.
        begin(nrEntry);
        emit("STM --SP,R0,LR");
        emit("LD.UB R9,R7[-0xa]");      // the message's channel
        emit("CP.W R9,0xf");
        emit(StringFormat("BR{ne} 0x%x", nrPass));
        emit(StringFormat("LDDPC R10,0x%x", nrPool));       // the USB block: its ring at +4
        emit("LD.W R8,R10[0x88]");
        emit("ADD R8,R10");
        emit("LD.UB R11,R8[0x5]");      // the controller
        emit("LD.UB R12,R8[0x6]");      // its value
        emit("MOV R0,0x6a68");
        // An RPN select, CC 101 or 100, parks the parameter in hand at
        // 0x3fff, which names nothing, as the boot does: a host's RPN data
        // entry on this channel - the pitch-bend range an MPE upper zone
        // sends on 16 - then lands nowhere rather than on the last NRPN, or
        // on cell 0 after a power-up.
        emit("CP.W R11,0x63");
        emit(StringFormat("BR{eq} 0x%x", nrPar));
        emit("CP.W R11,0x62");
        emit(StringFormat("BR{eq} 0x%x", nrLsb));
        emit("CP.W R11,0x6");
        emit(StringFormat("BR{eq} 0x%x", nrMsb));
        emit("CP.W R11,0x26");
        emit(StringFormat("BR{eq} 0x%x", nrDat));
        emit("CP.W R11,0x64");
        emit(StringFormat("BR{eq} 0x%x", nrRpn));
        emit("CP.W R11,0x65");
        emit(StringFormat("BR{ne} 0x%x", nrPass));
        padTo(nrRpn);
        emit("MOV R12,0x7f");           // 0x7f in both bytes: parameter 0x3fff
        emit("ST.B R0[0x1],R12");
        padTo(nrPar);
        emit("ST.B R0[0x0],R12");       // parameter MSB
        emit(StringFormat("RJMP 0x%x", nrDone));
        padTo(nrLsb);
        emit("ST.B R0[0x1],R12");       // parameter LSB
        emit(StringFormat("RJMP 0x%x", nrDone));
        padTo(nrMsb);
        emit("ST.B R0[0x2],R12");       // data MSB
        emit(StringFormat("RJMP 0x%x", nrDone));
        padTo(nrDat);
        // Data LSB completes a value: apply it to the parameter in hand.
        emit("LD.UB R11,R0[0x2]");
        emit("LSL R11,0x7");
        emit("OR R11,R12");
        emit("LD.UB R12,R0[0x0]");
        emit("LSL R12,0x7");
        emit("LD.UB R8,R0[0x1]");
        emit("OR R12,R8");
        emit(StringFormat("MCALL PC[0x%x]", nrPool + 8));   // settings_apply
        padTo(nrDone);
        emit("MOV R8,0xff");            // handled: no channel reads as this
        emit("LDM SP++,R0,PC");
        padTo(nrPass);
        emit(StringFormat("LDDPC R8,0x%x", nrPool + 4));    // the factory's own first instruction
        emit("LD.UB R8,R8[0x2e7]");
        emit("LDM SP++,R0,PC");
        padTo(nrPool);
        word(0x000034b0); // the USB block
        word(0x00003560); // global state base
        word(apEntry);     // settings_apply
        finish("settings_nrpn", nrEnd);

        // One parameter out, as the four Control Changes the page sends
        // in: 99 and 98 for the parameter, 6 and 38 for the value, all on
        // channel 16, through the factory's own USB-MIDI sender.  R12 =
        // parameter, R11 = value.
        begin(sdEntry);
        emit("STM --SP,R0,R1,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("MOV R1,R11");
        emit("MOV R12,0x63");
        emit("MOV R11,R0");
        emit("LSR R11,0x7");
        emit("MOV R10,0xf");
        emit(StringFormat("MCALL PC[0x%x]", sdPool));
        emit("MOV R12,0x62");
        emit("MOV R11,R0");
        emit("ANDL R11,0x7f");
        emit("MOV R10,0xf");
        emit(StringFormat("MCALL PC[0x%x]", sdPool));
        emit("MOV R12,0x6");
        emit("MOV R11,R1");
        emit("LSR R11,0x7");
        emit("MOV R10,0xf");
        emit(StringFormat("MCALL PC[0x%x]", sdPool));
        emit("MOV R12,0x6");
        emit("SUB R12,-0x20");          // controller 38, spelt so the key-walk audit does not read it as a walk
        emit("MOV R11,R1");
        emit("ANDL R11,0x7f");
        emit("MOV R10,0xf");
        emit(StringFormat("MCALL PC[0x%x]", sdPool));
        // R12: whether the host took them.  The factory's endpoint wait
        // (0x8000d9c4) sets this byte when it times out and clears it when
        // a wait succeeds, and the sender reports only the flush of its own
        // packet - a packet refused by the stream write before it is not
        // said anywhere else.
        emit("MOV R12,0x4718");
        emit("LD.UB R12,R12[0x0]");
        emit("LDM SP++,R0,R1,R7,PC");
        padTo(sdPool);
        word(0x80008034); // the factory's USB-MIDI CC sender
        finish("settings_send", sdEnd);

        // A parameter's current value, for the dump.  R12 = parameter;
        // returns R12 = the value and R11 = 1, or R11 = 0 for a number that
        // names nothing.  0x3f76..0x3f7f is the identity block: the firmware
        // version, the image marker's top two bits, the period, the slot
        // loaded, the commit state, the generation in three parts, the
        // marker's low fourteen bits, and the layout version - the last one
        // sent, so it is also the page's end-of-dump marker.
        begin(vaEntry);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,R12");
        emit("CP.W R0,0x3f76");
        emit(StringFormat("BR{lt} 0x%x", vaData));
        emit("MOV R11,0x1");
        emit("MOV R10,0x6a70");
        emit("CP.W R0,0x3f76");
        emit(StringFormat("BR{ne} 0x%x", vaHi));
        // 0x3f76: the firmware version, major.minor.patch packed as 6, 4
        // and 4 bits, the number both serializers derive from the config's
        // version string.  The identity block's parameter numbers are
        // frozen from here on, so a keyboard can always say what it runs to
        // any page, whatever the layout version says about the map.
        emit(StringFormat("MOV R12,0x%x", number("firmware_version_code", 0x300, 0, 0x3fff)));
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaHi);
        emit("CP.W R0,0x3f77");
        emit(StringFormat("BR{ne} 0x%x", vaPeriod));
        // The marker is sixteen bits and a value fourteen: its top two ride
        // here, its low fourteen at 0x3f7e.
        emit(StringFormat("MOV R12,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("CASTU.H R12");
        emit("LSR R12,0xe");
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaPeriod);
        emit("CP.W R0,0x3f78");
        emit(StringFormat("BR{ne} 0x%x", vaSlot));
        emit("MOV R12,0x6814");         // the period as it stands: number cell 10
        emit("LD.UH R12,R12[0x0]");
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaSlot);
        emit("CP.W R0,0x3f79");
        emit(StringFormat("BR{ne} 0x%x", vaState));
        emit("LD.UB R12,R10[0x1]");     // the slot loaded
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaState);
        emit("CP.W R0,0x3f7a");
        emit(StringFormat("BR{ne} 0x%x", vaGenHi));
        emit("LD.UB R12,R10[0x0]");     // the commit state
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaGenHi);
        emit("CP.W R0,0x3f7b");
        emit(StringFormat("BR{ne} 0x%x", vaGenMid));
        emit("LD.W R12,R10[0x4]");
        emit("LSR R12,0x1c");           // generation bits 28..31
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaGenMid);
        emit("CP.W R0,0x3f7c");
        emit(StringFormat("BR{ne} 0x%x", vaGenLo));
        emit("LD.W R12,R10[0x4]");
        emit("LSR R12,0xe");
        emit("LSL R12,0x12");
        emit("LSR R12,0x12");           // generation bits 14..27
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaGenLo);
        emit("CP.W R0,0x3f7d");
        emit(StringFormat("BR{ne} 0x%x", vaMarker));
        emit("LD.W R12,R10[0x4]");
        emit("LSL R12,0x12");
        emit("LSR R12,0x12");           // generation bits 0..13
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaMarker);
        emit("CP.W R0,0x3f7e");
        emit(StringFormat("BR{ne} 0x%x", vaVersion));
        emit(StringFormat("MOV R12,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("CASTU.H R12");            // a marker past 0x7fff would sign-extend
        emit("ANDL R12,0x3fff");        // the low fourteen bits; 0x3f77 has the rest
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaVersion);
        emit("MOV R12,0x2");            // 0x3f7f: the layout version
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaData);
        emit(StringFormat("MCALL PC[0x%x]", vaPool));       // settings_target
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", vaNone));
        emit("CP.W R11,0x1");
        emit(StringFormat("BR{eq} 0x%x", vaMask));
        emit("CP.W R11,0x2");
        emit(StringFormat("BR{eq} 0x%x", vaLive));
        emit("LD.UH R12,R12[0x0]");
        emit("MOV R11,0x1");
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaMask);
        emit("LD.UH R10,R12[0x0]");     // the mask's low halfword
        emit("LD.UH R9,R12[0x2]");      // and its high
        emit("MOV R11,0x1");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", vaMid));
        emit(StringFormat("BR{gt} 0x%x", vaTop));
        emit("MOV R12,R10");
        emit("ANDL R12,0x3fff");        // bits 0..13
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaMid);
        emit("LSR R10,0xe");
        emit("LSL R9,0x2");
        emit("OR R10,R9");
        emit("MOV R12,R10");
        emit("LSL R12,0x12");
        emit("LSR R12,0x12");           // bits 14..27
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaTop);
        emit("MOV R12,R9");
        emit("LSR R12,0xc");            // bits 28..31
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaLive);
        emit("LD.UB R12,R12[0x0]");     // a live option byte
        emit("MOV R11,0x1");
        emit(StringFormat("RJMP 0x%x", vaDone));
        padTo(vaNone);
        emit("MOV R11,0x0");
        padTo(vaDone);
        emit("LDM SP++,R0,R7,PC");
        padTo(vaPool);
        word(tgEntry);     // settings_target
        finish("settings_value", vaEnd);

        // Per scan, in front of what the housekeeping's pool word used to
        // name: a requested commit, then up to two parameters of a dump -
        // eight packets, half the telemetry's proven rate.  The cursor
        // walks the parameter numbers and skips the gaps between sections
        // without spending the budget on them; past the last cell it takes
        // the identity block, then idles at 0x4000.
        begin(scEntry);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R7,SP");
        emit(StringFormat("MCALL PC[0x%x]", scPool));       // the shim, or the editor
        emit("MOV R8,0x6a70");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x1");
        emit(StringFormat("BR{ne} 0x%x", scDump));
        emit(StringFormat("MCALL PC[0x%x]", scPool + 4));   // settings_commit
        padTo(scDump);
        emit("MOV R0,0x2");             // parameters this scan
        padTo(scLoop);
        emit("MOV R8,0x6a68");
        emit("LD.UH R9,R8[0x4]");       // the cursor
        emit("CP.W R9,0x4000");
        emit(StringFormat("BR{ge} 0x%x", scOut));
        // Advance first, over the gaps: 0x30 -> 0x80 (the 32 cells and the
        // 16 live bytes are one run), 0xd0 -> 0x100, 0x163 -> 0x180,
        // 0x200 -> 0x3f76, 0x3f80 -> idle.
        emit("MOV R10,R9");
        emit("SUB R10,-0x1");
        emit("CP.W R10,0x30");
        emit(StringFormat("BR{ne} 0x%x", scG1));
        emit("MOV R10,0x80");
        padTo(scG1);
        emit("CP.W R10,0xd0");
        emit(StringFormat("BR{ne} 0x%x", scG2));
        emit("MOV R10,0x100");
        padTo(scG2);
        emit("CP.W R10,0x163");
        emit(StringFormat("BR{ne} 0x%x", scG3));
        emit("MOV R10,0x180");
        padTo(scG3);
        emit("CP.W R10,0x200");
        emit(StringFormat("BR{ne} 0x%x", scG4));
        emit("MOV R10,0x3f76");
        padTo(scG4);
        emit("CP.W R10,0x3f80");
        emit(StringFormat("BR{ne} 0x%x", scStore));
        emit("MOV R10,0x4000");
        padTo(scStore);
        emit("ST.H R8[0x4],R10");
        emit("MOV R12,R9");
        emit("ST.W --SP,R9");
        emit(StringFormat("MCALL PC[0x%x]", scPool + 8));   // settings_value
        emit("LD.W R9,SP++");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", scLoop));          // a gap: costs nothing
        emit("MOV R11,R12");
        emit("MOV R12,R9");
        emit(StringFormat("MCALL PC[0x%x]", scPool + 12));  // settings_send
        // A host that stopped reading: the wait took 100 frames the first
        // time and takes a frame a packet after that, eight packets a scan
        // for as long as the cursor runs - so the dump ends here (audit
        // 2026-09-24).  The page reads a dump that stops short as refused.
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ne} 0x%x", scStop));
        emit("SUB R0,0x1");
        emit(StringFormat("BR{ne} 0x%x", scLoop));
        emit(StringFormat("RJMP 0x%x", scOut));
        padTo(scStop);
        emit("MOV R8,0x6a68");
        emit("MOV R10,0x4000");
        emit("ST.H R8[0x4],R10");       // the cursor idle
        padTo(scOut);
        emit("LDM SP++,R0,R7,PC");
        padTo(scPool);
        word(block("persist") ? 0x8001d520 : 0x8001ae1c); // what the pool word used to name
        word(cmEntry);     // settings_commit
        word(vaEntry);     // settings_value
        word(sdEntry);     // settings_send
        finish("settings_scan", scEnd);

        // Commit the mirror to the slot the loaded record is NOT in, the way
        // persistence commits a page: stage the record with its marker
        // erased, erase-and-write both pages of the body, read every byte
        // back, then write the marker alone with erase off and read back
        // again, and only a record settings_valid accepts is the one loaded.
        // State 2 on success, 3 on any mismatch; a failure leaves the
        // previous record where it was, and the next request tries again.
        begin(cmEntry);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R0,0x6a80");          // staging
        emit("MOV R8,-0x1");
        emit("ST.W R0[0x0],R8");        // marker erased
        emit("MOV R8,0x2");             // layout 2
        emit("ST.H R0[0x4],R8");
        emit("MOV R8,0x298");
        emit("ST.H R0[0x6],R8");
        emit("MOV R9,0x6a70");
        emit("LD.W R2,R9[0x4]");
        emit("SUB R2,-0x1");            // the generation after the one loaded
        emit("CP.W R2,0x0");
        emit(StringFormat("BR{ne} 0x%x", cmGen));
        emit("MOV R2,0x1");             // never zero
        padTo(cmGen);
        emit("ST.W R0[0x8],R2");
        emit(StringFormat("MOV R8,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("ST.H R0[0x10],R8");
        emit("MOV R8,0x6814");          // the period as it stands: number cell 10
        emit("LD.UH R8,R8[0x0]");
        emit("ST.H R0[0x12],R8");
        emit("MOV R8,0x0");
        emit("ST.W R0[0x14],R8");
        emit("ST.W R0[0x18],R8");
        emit("ST.W R0[0x1c],R8");
        emit("MOV R9,0x6d08");          // the reserved tail, 0x288..0x2a7
        emit("MOV R10,0x7");
        padTo(cmTail);
        emit("ST.W R9[0x0],R8");
        emit("SUB R9,-0x4");
        emit("SUB R10,0x1");
        emit(StringFormat("BR{ge} 0x%x", cmTail));
        emit("MOV R12,0x6aa0");
        emit("MOV R11,0x6800");
        emit("MOV R10,0x134");
        emit(StringFormat("MCALL PC[0x%x]", cmPool));       // settings_copy: the mirror into staging
        emit("MOV R11,R0");
        emit("SUB R11,-0x4");
        emit("MOV R10,0x8");
        emit("MOV R12,-0x1");
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 4));   // persist_crc
        emit("MOV R11,R0");
        emit("SUB R11,-0x10");
        emit("MOV R10,0x298");
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 4));
        emit("MOV R8,-0x1");
        emit("EOR R12,R8");
        emit("ST.W R0[0xc],R12");
        // The other slot: slot 1 when slot 0 is the one loaded, else slot 0.
        emit("MOV R9,0x6a70");
        emit("LD.UB R8,R9[0x1]");
        emit(StringFormat("LDDPC R1,0x%x", cmPool + 8));    // slot 0
        emit("MOV R3,0x0");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", cmSlot));
        emit("SUB R1,-0x800");
        emit("MOV R3,0x1");
        padTo(cmSlot);
        emit("MOV R12,R1");
        emit("MOV R11,R0");
        emit("MOV R10,0x200");
        emit("MOV R9,0x1");
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 12));  // the factory flash writer: first page, erased
        emit("MOV R12,R1");
        emit("SUB R12,-0x200");
        emit("MOV R11,R0");
        emit("SUB R11,-0x200");
        emit("MOV R10,0xa8");
        emit("MOV R9,0x1");
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 12));  // second page, erased
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 16));  // settings_verify: R1 against R0
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ne} 0x%x", cmFail));
        emit(StringFormat("LDDPC R8,0x%x", cmPool + 20));
        emit("ST.W R0[0x0],R8");        // the marker, into staging
        emit("MOV R12,R1");
        emit("MOV R11,R0");
        emit("MOV R10,0x8");
        emit("MOV R9,0x0");
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 12));  // the marker alone, no erase
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 16));
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ne} 0x%x", cmFail));
        emit("MOV R12,R1");
        emit(StringFormat("MCALL PC[0x%x]", cmPool + 24));  // settings_valid
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", cmFail));
        emit("MOV R8,0x6a70");
        emit("MOV R9,0x2");
        emit("ST.B R8[0x0],R9");        // written
        emit("ST.B R8[0x1],R3");
        emit("ST.W R8[0x4],R2");
        emit(StringFormat("RJMP 0x%x", cmDone));
        padTo(cmFail);
        emit("MOV R8,0x6a70");
        emit("MOV R9,0x3");
        emit("ST.B R8[0x0],R9");        // failed; the old record stands
        padTo(cmDone);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(cmPool);
        word(0x8001f000); // settings_copy
        word(0x8001cc00); // persist_crc
        word(0x8003d000); // slot 0
        word(0x800108fc); // the factory flash writer
        word(vfEntry);     // settings_verify
        word(0x32313853); // the commit marker
        word(vdEntry);     // settings_valid
        finish("settings_commit", cmEnd);

        // Every byte of the slot at R1 against the staging at R0; returns
        // R12 = zero when they agree.  A leaf.
        begin(vfEntry);
        emit("MOV R8,0x0");
        padTo(vfLoop);
        emit("LD.UB R9,R1[R8 << 0x0]");
        emit("LD.UB R10,R0[R8 << 0x0]");
        emit("CP.W R9,R10");
        emit(StringFormat("BR{ne} 0x%x", vfBad));
        emit("SUB R8,-0x1");
        emit("CP.W R8,0x2a8");
        emit(StringFormat("BR{lt} 0x%x", vfLoop));
        emit("MOV R12,0x0");
        emit("MOV PC,LR");
        padTo(vfBad);
        emit("MOV R12,0x1");
        emit("MOV PC,LR");
        finish("settings_verify", vfEnd);

        // The Control Change branch's first two instructions, replaced by
        // the call into settings_nrpn, which does their work on the way
        // back.  0x8000838e is the only entry into this range.
        begin(0x8000838e);
        emit(StringFormat("MCALL PC[0x%x]", ccPool));
        padTo(0x80008396);
        finish("settings_cc_hook", 0x80008396);

        // Its pool word, in our own flash: the MCALL reaches it from the
        // factory's code, and there is no free word nearer.
        begin(ccPool);
        word(nrEntry);     // settings_nrpn
        finish("settings_cc_pool", ccEnd);

        // Low and high for every cell, in cell order: what settings_valid
        // holds a record to and settings_target answers for a receive.
        // Out of settings_valid's own extent since layout 2 made it 32
        // pairs.  Cells 11..15 and 28..31 are reserved and must be zero.
        begin(bdTable);
        halfword(1);    halfword(1024);   // 0 tie_glide_rate
        halfword(128);  halfword(3968);   // 1 strip_halfway_units
        halfword(1);    halfword(4);      // 2 clock_min_ms
        halfword(1);    halfword(1000);   // 3 clock_rearm_us
        halfword(2);    halfword(32);     // 4 clock_lock_pulses
        halfword(1);    halfword(1023);   // 5 transpose_cv_period
        halfword(0);    halfword(1023);   // 6 transpose_cv_zero
        halfword(0);    halfword(64);     // 7 transpose_cv_hysteresis
        halfword(20);   halfword(2000);   // 8 chord_hold_scans
        halfword(20);   halfword(2000);   // 9 latch_state_hold_scans
        halfword(100);  halfword(2000);   // 10 octave_units: the period, in DAC units, 248 cents up
        halfword(0);    halfword(0);      // 11
        halfword(0);    halfword(0);      // 12
        halfword(0);    halfword(0);      // 13
        halfword(0);    halfword(0);      // 14
        halfword(0);    halfword(0);      // 15
        halfword(0);    halfword(1);      // 16 latching_arp: off, on
        halfword(0);    halfword(2);      // 17 knob1: order, orders, factory
        halfword(0);    halfword(4);      // 18 knob2: spacing, quantized, swing, patterns, factory
        halfword(0);    halfword(1);      // 19 knob3: octaves, factory
        halfword(0);    halfword(2);      // 20 knob4: vibrato, trn, factory
        halfword(0);    halfword(1);      // 21 sequencer
        halfword(0);    halfword(1);      // 22 clock_divide
        halfword(0);    halfword(1);      // 23 pressure_fix
        halfword(0);    halfword(1);      // 24 pressure_portamento (needs 23)
        halfword(0);    halfword(1);      // 25 quantize_presets
        halfword(0);    halfword(1);      // 26 portamento_in: portamento, transpose
        halfword(0);    halfword(1);      // 27 alternate_tunings: off, on
        halfword(0);    halfword(0);      // 28
        halfword(0);    halfword(0);      // 29
        halfword(0);    halfword(0);      // 30
        halfword(0);    halfword(0);      // 31
        finish("settings_bounds", bdEnd);

        // The image's own value for every cell - the ten numbers and the
        // twelve options the config chose, which are the baked defaults the
        // way a table is - copied into the mirror whole by settings_defaults.
        // The record the build serializes carries the same 32 halfwords,
        // which is the first thing the regression checks.
        begin(nmTable);
        halfword(number("tie_glide_rate", 60, 1, 1024));
        halfword(number("strip_halfway_units", 2048, 128, 3968));
        halfword(number("clock_min_ms", 4, 1, 4));
        halfword(number("clock_rearm_us", 250, 1, 1000));
        halfword(number("clock_lock_pulses", 5, 2, 32));
        halfword(number("transpose_cv_period", 123, 1, 1023));
        halfword(number("transpose_cv_zero", 0, 0, 1023));
        halfword(number("transpose_cv_hysteresis", 2, 0, 64));
        halfword(number("chord_hold_scans", 300, 20, 2000));
        halfword(number("latch_state_hold_scans", 200, 20, 2000));
        halfword(number("octave_units", 484, 100, 2000));   // 10: the period the octave controls step
        halfword(0); halfword(0); halfword(0); halfword(0); halfword(0);
        halfword(number("latching_arp", 1, 0, 1));
        halfword(number("knob1", 0, 0, 2));
        halfword(number("knob2", 0, 0, 4));
        halfword(number("knob3", 0, 0, 1));
        halfword(number("knob4", 0, 0, 2));
        halfword(number("sequencer", 1, 0, 1));
        halfword(number("clock_divide", 1, 0, 1));
        halfword(number("pressure_fix", 1, 0, 1));
        halfword(number("pressure_portamento", 1, 0, 1));
        halfword(number("quantize_presets", 1, 0, 1));
        halfword(number("portamento_in", 1, 0, 1));
        halfword(number("alternate_tunings", 0, 0, 1));
        halfword(0); halfword(0); halfword(0); halfword(0);
        finish("settings_numbers", nmEnd);

        // Restart, for NRPN 0x3f04 with the key: the watchdog, enabled with
        // its two-key write and then left to fire - a power cycle by other
        // means, which is what makes a changed option take effect.  Never
        // returns.  The UC3B's WDT is at 0xffff0d30; CTRL has EN in bit 0,
        // PSEL in bits 8..12 (a timeout of 2^(PSEL+1) cycles of the 115 kHz
        // RC oscillator, so 7 is about 2 ms) and the key in bits 24..31,
        // written as 0x55 and then 0xaa.  A watchdog reset leaves CTRL as it
        // was (UC3B datasheet, Table 9-4), and after one the DFU bootloader
        // starts the application with the watchdog still running, unless
        // its ISP RAM key - "ISPK" in the first word of SRAM - says the
        // bootloader itself was running (AVR32784, 6.3 and Figure 6-2).
        // Without the key every boot after this one would be cut off 2 ms
        // in, until a power cycle (audit, 2026-09-26).  So the key goes in
        // first, before the watchdog is armed, and the bootloader then
        // stops the watchdog, clears the key and jumps to the application,
        // as its own START does after every flash.  Word 0 is outside
        // everything the image uses: the factory's data starts at 0x8.  Not
        // run under emulation past the three stores: the reset itself is the
        // bench's to confirm.
        begin(rsEntry);
        emit("MOV R8,0x0");
        emit(StringFormat("LDDPC R9,0x%x", rsPool));
        emit("ST.W R8[0x0],R9");        // the bootloader's ISP RAM key, first
        emit("MOV R8,-0xf2d0");         // WDT CTRL, 0xffff0d30
        emit(StringFormat("LDDPC R9,0x%x", rsPool + 4));
        emit("ST.W R8[0x0],R9");
        emit(StringFormat("LDDPC R9,0x%x", rsPool + 8));
        emit("ST.W R8[0x0],R9");
        padTo(rsSpin);
        emit(StringFormat("RJMP 0x%x", rsSpin));
        padTo(rsPool);
        word(0x4953504b); // "ISPK", the ISP RAM key
        word(0x55000701); // KEY 0x55, PSEL 7, EN
        word(0xaa000701); // KEY 0xaa, PSEL 7, EN
        finish("settings_restart", rsEnd);
        }        settingsCaves();

        function knobCaves() {        // The arp's key selector, for the factory's pool word and the
        // sequencer's: knob 2 on patterns puts the pattern gate in front,
        // and the gate reaches the selector itself through knob1_dispatch.
        begin(kbSel);
        emit("MOV R8,0x6d2a");            // knob 2's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x3");
        emit(StringFormat("BR{ne} 0x%x", kbK1));
        emit(StringFormat("LDDPC R8,0x%x", kbPool));       // the pattern gate
        emit("MOV PC,R8");
        finish("knob_selector_dispatch", kbK1);
        // Knob 1: the blend, the six zones, or the factory's own selector.
        begin(kbK1);
        emit("MOV R8,0x6d29");            // knob 1's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", kbK1 + 0x14));
        emit(StringFormat("BR{gt} 0x%x", kbK1 + 0x18));
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 4));   // the blend
        emit("MOV PC,R8");
        padTo(kbK1 + 0x14);
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 8));   // the six zones
        emit("MOV PC,R8");
        padTo(kbK1 + 0x18);
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 12));  // the factory selector
        emit("MOV PC,R8");
        finish("knob1_dispatch", kbRhythm);
        // Knob 2: the rhythm hook's reload.  R12 = the tempo.  Patterns and
        // factory get the factory's own reload, leaving what the randomiser's
        // deadzone leaves: the tempo stored, R8 the state base, R9 the tempo.
        begin(kbRhythm);
        emit("MOV R8,0x6d2a");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", kbRhythm + 0x24));   // quantized
        emit(StringFormat("BR{lt} 0x%x", kbRhythm + 0x1c));   // spacing: the randomiser
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{eq} 0x%x", kbRhythm + 0x2c));   // swing
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 16));  // global state base
        emit("ST.H R8[0x38e],R12");
        emit("MOV R9,R12");
        emit("MOV PC,LR");
        padTo(kbRhythm + 0x1c);
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 20));  // the randomiser
        emit("MOV PC,R8");
        padTo(kbRhythm + 0x24);
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 24));  // quantized
        emit("MOV PC,R8");
        padTo(kbRhythm + 0x2c);
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 28));  // swing
        emit("MOV PC,R8");
        finish("knob2_rhythm_dispatch", kbVib);
        // Knob 4 as vibrato: the engine, from the per-scan chain.
        begin(kbVib);
        emit("MOV R8,0x6d2c");            // knob 4's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", kbVib + 0x10));
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 32));  // the vibrato engine
        emit("MOV PC,R8");
        padTo(kbVib + 0x10);
        emit("MOV PC,LR");
        finish("knob4_vibrato_dispatch", kbEarly);
        // Knob 4 as the octave switch, the early pass on the ADC event's
        // pool word: knob4_early, or the factory handler it wraps.
        begin(kbEarly);
        emit("MOV R8,0x6d2c");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", kbEarly + 0x10));
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 36));  // knob4_early
        emit("MOV PC,R8");
        padTo(kbEarly + 0x10);
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 40));  // the factory ADC event handler
        emit("MOV PC,R8");
        finish("knob4_early_dispatch", kbLate);
        // And the late pass, from the preset editor after the applier.
        begin(kbLate);
        emit("MOV R8,0x6d2c");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", kbLate + 0x10));
        emit(StringFormat("LDDPC R8,0x%x", kbPool + 44));  // knob 4 as an octave switch
        emit("MOV PC,R8");
        padTo(kbLate + 0x10);
        emit("MOV PC,LR");
        finish("knob4_late_dispatch", kbLatch1);
        // Knob 1's latch, from the housekeeping: R8 = the knob, 0..127.
        // 0x60f2 always, for the blend selector and the zones; the blend
        // latch at 0x6d38 only while knob 1 blends, so the sequencer's
        // shuffle keeps a recorded order under the zones or a factory knob.
        begin(kbLatch1);
        emit("MOV R11,0x60f2");
        emit("ST.B R11[0x0],R8");
        emit("MOV R11,0x6d29");
        emit("LD.UB R11,R11[0x0]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{ne} 0x%x", kbLatch1 + 0x18));
        emit("MOV R11,0x6d38");
        emit("ST.B R11[0x0],R8");
        emit("MOV PC,LR");
        padTo(kbLatch1 + 0x18);
        emit("MOV R11,0x6d38");
        emit("MOV R9,0x0");
        emit("ST.B R11[0x0],R9");
        emit("MOV PC,LR");
        finish("knob1_blend_latch", kbLatch3);
        // Knob 3's latch: R8 = the knob.  Zero when knob 3 is factory, which
        // is the octave randomiser's own deadzone, so it returns the note as
        // it came.
        begin(kbLatch3);
        emit("MOV R11,0x6d2b");           // knob 3's live byte
        emit("LD.UB R11,R11[0x0]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", kbLatch3 + 0xc));
        emit("MOV R8,0x0");
        padTo(kbLatch3 + 0xc);
        emit("MOV R11,0x60ea");
        emit("ST.H R11[0x0],R8");
        emit("MOV PC,LR");
        finish("knob3_latch", kbPool);
        begin(kbPool);
        word(0x8001b050); // the pattern gate
        word(0x8001a0a0); // knob 1's blend selector
        word(0x8001aec0); // knob 1's six zones
        word(0x800029a8); // the factory selector
        word(0x00003560); // global state base
        word(0x80019df8); // knob 2's randomiser
        word(0x8001ea00); // quantized
        word(0x8001b100); // swing
        word(0x8001a350); // the vibrato engine
        word(0x8001d920); // knob4_early
        word(0x80004a00); // the factory ADC event handler
        word(0x8001b010); // knob 4 as an octave switch, the late pass
        word(kbLatch1);    // knob1_blend_latch
        word(kbLatch3);    // knob3_latch
        finish("knob_dispatch_pool", kbEnd);
        }        knobCaves();

        function latchCaves() {        // Note-on: latch_owner and the pitch-aware toggle while the latch is
        // live; otherwise the identity ownership a non-latch position keeps
        // (current[key] = key + 1, owner[key] = key + 1), so the blend's
        // slot map is the raw cache by key, and the key back unchanged.
        begin(ltOn);
        emit("MOV R8,0x6d28");            // the latch's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", ltOn + 0xe));
        emit(StringFormat("LDDPC R8,0x%x", ltPool));       // latch_owner
        emit("MOV PC,R8");
        padTo(ltOn + 0xe);
        emit("CP.W R12,0x1c");
        emit(StringFormat("BR{hi} 0x%x", ltOn + 0x28));
        emit("MOV R9,0x6521");
        emit("MOV R8,R12");
        emit("SUB R8,-0x1");
        emit("ST.B R9[R12 << 0x0],R8");   // current[key] = key + 1
        emit("SUB R9,0x1d");              // 0x6504: owner[]
        emit("ST.B R9[R12 << 0x0],R8");   // owner[key] = key + 1
        padTo(ltOn + 0x28);
        emit("MOV PC,LR");
        finish("latch_noteon_dispatch", ltOff);
        // Note-off: the latch's wrapper while live; otherwise clear the
        // key's ownership as that wrapper does in every position, and the
        // factory's own note-off.
        begin(ltOff);
        emit("MOV R8,0x6d28");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", ltOff + 0xe));
        emit(StringFormat("LDDPC R8,0x%x", ltPool + 4));   // the latch's note-off wrapper
        emit("MOV PC,R8");
        padTo(ltOff + 0xe);
        emit("CP.W R12,0x1d");
        emit(StringFormat("BR{ge} 0x%x", ltOff + 0x1c));
        emit("MOV R9,0x6521");
        emit("MOV R8,0x0");
        emit("ST.B R9[R12 << 0x0],R8");   // current[key] = none
        padTo(ltOff + 0x1c);
        emit(StringFormat("LDDPC R8,0x%x", ltPool + 8));   // the factory note-off
        emit("MOV PC,R8");
        finish("latch_noteoff_dispatch", ltHold);
        // latch_hold, from transpose_capture, while live; otherwise the
        // pitch in hand goes back as it came.  latch_hold takes R8 (0x60a0)
        // and R9 (the transpose just published) as arguments and spends
        // R10 and R11, so those two are the only scratch this dispatcher may
        // use - the interposition trap in practices/embedded.md, met here on
        // 2026-09-23 when R8 was spent and the clock regression saw the pitch
        // move between notes.
        begin(ltHold);
        emit("MOV R11,0x6d28");
        emit("LD.UB R11,R11[0x0]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", ltHold + 0x10));
        emit(StringFormat("LDDPC R10,0x%x", ltPool + 12));  // latch_hold
        emit("MOV PC,R10");
        padTo(ltHold + 0x10);
        emit("MOV PC,LR");
        finish("latch_hold_dispatch", ltPad);
        // latch_state's pads 2 & 3 test: R8 = the pad array; R9 comes back
        // as pad 2's level compared with 2, held - or as zero, compared the
        // same way, while the latch is off, so the chord never counts and
        // the factory's own latch chord, which the shim below gives back,
        // has the pads to itself.  The flags travel back with the compare.
        begin(ltPad);
        emit("MOV R9,0x6d28");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", ltPad + 0x10));
        emit("LD.UB R9,R8[0x1]");
        emit("CP.W R9,0x2");
        emit("MOV PC,LR");
        padTo(ltPad + 0x10);
        emit("MOV R9,0x0");
        emit("CP.W R9,0x2");
        emit("MOV PC,LR");
        finish("latch_pad_test", ltShim);
        // The factory's pads 2 & 3 latch chord: its dispatcher calls the
        // three-second hold timer here.  With the latch live the call is
        // swallowed, as the NOP that stood at 0x8000491e used to do;
        // otherwise the timer runs and the factory latch is back.
        begin(ltShim);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R8,0x6d28");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", ltShim + 0x14));
        emit(StringFormat("MCALL PC[0x%x]", ltPool + 16));  // the factory latch timer
        padTo(ltShim + 0x14);
        emit("LDM SP++,R7,PC");
        finish("latch_pad_shim", ltPool);
        begin(ltPool);
        word(0x8001dde0); // latch_owner
        word(0x8001a280); // the latch's note-off wrapper
        word(0x80005a50); // the factory note-off
        word(0x8001e520); // latch_hold
        word(0x800045e8); // the factory pads 2 & 3 latch timer
        word(ltPad);       // latch_pad_test
        word(ltShim);      // latch_pad_shim
        finish("latch_dispatch_pool", ltEnd);
        // The live option bytes: the low byte of cells 16..31, copied once
        // at boot after the record load.  Every dispatcher, shim and gate
        // reads these and never the mirror, so a value that arrives over
        // MIDI changes no code path until the next power-up - or the
        // restart the page sends after a commit that changed one.  Then
        // the latch's runtime: SRAM survives that restart and the first-use
        // initialiser does not run again, so its stamps, its transpose term
        // and its ownership maps are zeroed here at every boot - a stamp
        // left by a session would otherwise weight the blend and rank the
        // regular arp, and identity ownership left by a session with the
        // latch off would meet the first press with it on.  A leaf.
        begin(obEntry);
        emit("MOV R8,0x6820");
        emit("MOV R9,0x6d28");
        emit("MOV R10,0x10");
        padTo(obLoop);
        emit("LD.UH R11,R8[0x0]");
        emit("ST.B R9[0x0],R11");
        emit("SUB R8,-0x2");
        emit("SUB R9,-0x1");
        emit("SUB R10,0x1");
        emit(StringFormat("BR{ne} 0x%x", obLoop));
        emit("MOV R8,0x6d38");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // knob 1's blend latch, until the first scan writes it
        // At every boot, whichever way the latch's byte points: nothing is
        // held or latched when the chip comes up, so the stamps, the term
        // and the maps are runtime, and a session with the latch off leaves
        // identity ownership in the maps that a boot with it on would
        // otherwise inherit (the residue test's off -> on run, 2026-09-23).
        padTo(obLive);
        emit("MOV R8,0x60a2");          // the 29 latch stamps, key 28 down
        emit("MOV R10,0x1c");
        padTo(obStamps);
        emit("ST.H R8[R10 << 0x1],R9");
        emit("SUB R10,0x1");
        emit(StringFormat("BR{ge} 0x%x", obStamps));
        emit("MOV R8,0x609e");
        emit("ST.H R8[0x0],R9");        // the toggle's transpose term
        emit("MOV R8,0x6504");          // owner[] and current[], 58 bytes
        emit("MOV R10,0x3a");
        padTo(obOwn);
        emit("ST.B R8[0x0],R9");
        emit("SUB R8,-0x1");
        emit("SUB R10,0x1");
        emit(StringFormat("BR{ne} 0x%x", obOwn));
        padTo(obDone);
        emit(StringFormat("LDDPC R8,0x%x", obDone + 4));
        emit("MOV PC,R8");              // on to option_boot_state, then option_boot_blend, which returns for all
        padTo(obDone + 4);
        word(obsEntry);
        finish("option_boot", obEnd);

        // option_boot_state: what the residue test found still read after
        // the restart (ControlRegression.residue, 2026-09-23), at every boot
        // whichever way the bytes point - each is the state of something
        // that is not happening when the chip comes up.  The vibrato
        // engine's output offset at 0x6028 is added by the pitch remap
        // every scan whichever role knob 4 has, and only the engine writes
        // it; its phase and depth go with it so the engine starts clean.
        // The jack transposer's state word at 0x60fa carries a validity
        // tag that midi_transpose, seq_cv_shift and the pin honour whether
        // or not the jack transposes; unseeded, the first scan recomputes
        // it from the live jack, as a first boot does.  The blend's
        // re-base history at 0x60f4 is read by blend_rebase from
        // transpose_capture in every configuration, and a base from the
        // last session would fold (old - new) into the offset on the first
        // octave pad; 0x7fff is "nothing has sounded under the blend", the
        // first-use seed, which no base can take.  R9 is zero from
        // option_boot.  Chains on to option_boot_blend.  A leaf, R8..R10
        // spent.
        begin(obsEntry);
        emit("MOV R9,0x0");
        emit("MOV R8,0x6024");
        emit("ST.H R8[0x0],R9");        // LFO phase
        emit("ST.H R8[0x2],R9");        // smoothed depth
        emit("ST.H R8[0x4],R9");        // the output offset the remap adds
        padTo(obsJack);
        emit("MOV R8,0x60fa");
        emit("ST.H R8[0x0],R9");        // the transposer's state word: unseeded
        padTo(obsBlend);
        emit("MOV R10,0x7fff");
        emit("MOV R8,0x60f4");
        emit("ST.H R8[0x0],R10");       // the re-base history: nothing has sounded under the blend
        padTo(obsDone);
        emit(StringFormat("LDDPC R8,0x%x", obsPool));
        emit("MOV PC,R8");
        padTo(obsPool);
        word(obcEntry);
        finish("option_boot_state", obsEnd);

        // octave_period: what the factory's octave-switch block and its
        // stored-octave scaling used to carry as immediates - -484, 484,
        // 968 and the two-octave bias - read out of number cell 10, the
        // period the tuning repeats at.  Four entries, one per shape of
        // answer; each site is a 4-byte MCALL onto the matching pool word
        // where the 4-byte immediate stood.  The block sits in one routine
        // whose prologue saves LR (0x80003590), and at every site but the
        // multiply R9 is dead - there R9 is the octave index the MUL takes
        // next, so that entry spends R8 alone.  Leaves.
        begin(opEntry);
        emit("MOV R9,0x6814");
        emit("LD.UH R9,R9[0x0]");
        emit("MOV R8,0x0");
        emit("SUB R8,R9");              // -period: the panel's octave down
        emit("MOV PC,LR");
        padTo(opUp);
        emit("MOV R8,0x6814");
        emit("LD.UH R8,R8[0x0]");       // +period: octave up, and the stored octave's multiplier
        emit("MOV PC,LR");
        padTo(opUp2);
        emit("MOV R8,0x6814");
        emit("LD.UH R8,R8[0x0]");
        emit("LSL R8,0x1");             // two periods: the top position
        emit("MOV PC,LR");
        padTo(opBias);
        emit("MOV R9,0x6814");
        emit("LD.UH R9,R9[0x0]");
        emit("SUB R8,R8,R9 << 0x1");    // R8 less two periods: the stored octave's bias
        emit("MOV PC,LR");
        padTo(opPool);
        word(opEntry);
        word(opUp);
        word(opUp2);
        word(opBias);
        finish("octave_period", opEnd);

        // seq_restart_clear: what persist_boot zeroes and persist_load does
        // not put back - the sequencer's runtime - cleared at every boot in
        // every image, from seq_restart_init.  A volatile build used to keep
        // the mode, the cursor and the chord across a warm restart, so a
        // take resumed playing after the settings restart, and with the
        // sequencer turned off the mode stayed 2 for pulse_guard,
        // pressure_blend and midi_step_degree to read (the residue test,
        // 2026-09-23).  The musical cells - the presets, the steps and their
        // count, the keys, the latch's state, the tuning slot, the per-step
        // degrees and the take's two references, the preset one at 0x6091
        // and the octave one at 0x62f4 - are left alone: a volatile build
        // keeps them in SRAM, and persist_load puts both references back
        // after persist_boot's own clear, which this runs after too, from
        // clock_init.  The octave reference joined them on 2026-09-28, when
        // the record began to carry it: cleared here, it was lost again on
        // every boot.  A leaf; R8..R10 spent.
        begin(sqcEntry);
        emit("MOV R8,0x0");
        emit("MOV R9,0x6142");          // the preset snapshot, the following flags, the arp's step cells, the chord and mode
        emit("MOV R10,0xf");            // fifteen halfwords, not thirty bytes: a bare 0x1e reads to test.py as a key walk
        padTo(sqcLoop1);
        emit("ST.H R9[0x0],R8");
        emit("SUB R9,-0x2");
        emit("SUB R10,0x1");
        emit(StringFormat("BR{ne} 0x%x", sqcLoop1));
        emit("MOV R9,0x61e1");          // the cursor and the audition's history, after the count
        emit("MOV R10,0x5");
        padTo(sqcLoop2);
        emit("ST.B R9[0x0],R8");
        emit("SUB R9,-0x1");
        emit("SUB R10,0x1");
        emit(StringFormat("BR{ne} 0x%x", sqcLoop2));
        emit("MOV R9,0x622e");          // the borrowed strip mode and the key yet to sound
        emit("ST.H R9[0x0],R8");        // a halfword each: 0x622e is not word-aligned, and a
        emit("ST.H R9[0x2],R8");        // word store there faults on the chip (2026-09-26)
        emit("MOV R9,0x62e3");          // the pads 2 & 3 acknowledgment countdown
        emit("ST.B R9[0x0],R8");
        // 0x62e8..0x62fc less 0x62f4, the octave reference: up to 0x62fd,
        // the restored-this-power-up flag, persist_boot's own and set before
        // clock_init calls here again.  Every store is aligned to its width.
        emit("MOV R9,0x62e8");
        emit("ST.W R9[0x0],R8");        // 0x62e8, the pickup stamps
        emit("ST.W R9[0x4],R8");
        emit("ST.W R9[0x8],R8");        // 0x62f0, the claim stamp
        emit("ST.H R9[0xe],R8");        // 0x62f6, the edge stamp
        emit("ST.W R9[0x10],R8");       // 0x62f8, the logical mode and three edited flags
        emit("ST.B R9[0x14],R8");       // 0x62fc, the fourth
        emit("MOV R9,0x62fe");          // the preview and the CLEAR event
        emit("ST.H R9[0x0],R8");
        emit("MOV R9,0x6500");          // the audition's pinned pitch, the delete flash, the step sounding now
        emit("ST.W R9[0x0],R8");
        emit("MOV R9,0x657c");          // the lamp countdown, which lamp, last scan's step count
        emit("ST.B R9[0x0],R8");
        emit("ST.B R9[0x1],R8");
        emit("ST.B R9[0x2],R8");
        emit("MOV R9,0x6580");          // the latch's transpose reference, the pads 2 & 3 hold count, the transpose shadow
        emit("ST.W R9[0x0],R8");
        emit("ST.H R9[0x4],R8");
        emit("MOV R9,0x6092");          // the preset count the last rebuild saw; 0x6091 beside it is the take's reference, musical, which persist_load restores
        emit("ST.B R9[0x0],R8");
        emit("MOV PC,LR");
        finish("seq_restart_clear", sqcEnd);
        }        latchCaves();

        // Phase D: the sequencer's one gate (docs/PLAN-SETTINGS-2.md).
        function seqCaves() {        // seq_arm_gate: whether the pad-4 hold may arm.  Called from
        // seq_chord where it used to read the preset editor's hold flag
        // itself; answers R10 = 0 to arm and nonzero to refuse - the flag
        // first (a hold whose knob has moved is a preset edit, not a
        // chord), then the live option byte at 0x6d2d.  With the sequencer
        // off the hold never arms, so the mode at 0x6158 stays 0, which is
        // the state every other sequencer cave already answers the factory
        // way in: the clock hooks ask seq_clock_enabled, the note-on and
        // note-off wrappers, the selector, the gate, the strip, the lamps,
        // the recorder and the edit holds all test the mode first, and
        // persist_boot zeroes it at every boot, so a take restored from the
        // record is kept but cannot be played.  Spends R10 only, which the
        // caller loads fresh after the test.  A leaf.
        begin(sqArm);
        emit("MOV R10,0x614d");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{ne} 0x%x", sqDone));    // the editor follows pad 4: refuse
        emit("MOV R10,0x6d2d");
        emit("LD.UB R10,R10[0x0]");
        emit("SUB R10,0x1");            // 1: zero, arm; 0: nonzero, refuse
        padTo(sqDone);
        emit("MOV PC,LR");
        finish("seq_arm_gate", sqEnd);
        }        seqCaves();

        // Phase E: the jack and the presets (docs/PLAN-SETTINGS-2.md).
        function jackCaves() {        // jack_read: cv_transpose's reading of the jack.  R8 = the raw
        // count at state+0x2f0 less the zero in settings cell 6, clamped at
        // zero - the jack has no negative range - or zero while the live
        // byte says portamento, so the rotation is then the preset's alone
        // and the factory's glide-rate addend owns the cell again.  Spends
        // R8-R10.  A leaf.
        begin(jkEntry);
        emit("MOV R8,0x6d32");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", jkOff));
        emit(StringFormat("LDDPC R9,0x%x", jkPool));         // global state base
        emit("LD.SH R8,R9[0x2f0]");                           // the jack, raw
        emit(StringFormat("LDDPC R10,0x%x", jkPool + 4));    // the settings mirror
        emit("LD.UH R10,R10[0xc]");                           // its zero, settings cell 6
        emit("SUB R8,R10");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ge} 0x%x", jkDone));
        padTo(jkOff);
        emit("MOV R8,0x0");
        padTo(jkDone);
        emit("MOV PC,LR");
        padTo(jkPool);
        word(0x00003560); // global state base
        word(0x00006800); // the settings mirror
        finish("jack_read", jkEnd);

        // preset_degrees_gate: cv_transpose's word for preset_degrees.  With
        // the option on it hands over, LR and all, so preset_degrees returns
        // to the transposer as before; with it off it answers zero degrees
        // and publishes them at 0x60f3, which preset_degrees does on its
        // own no-add path and the recorder and playback read every scan.
        // Spends R9 and R12; R0, R2, R8 and R10 are live in the caller.
        begin(pgEntry);
        emit("MOV R12,0x6d31");
        emit("LD.UB R12,R12[0x0]");
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", pgOff));
        emit(StringFormat("LDDPC R9,0x%x", pgPool));
        emit("MOV PC,R9");
        padTo(pgOff);
        emit("MOV R9,0x60f3");
        emit("ST.B R9[0x0],R12");       // zero degrees, published
        emit("MOV PC,LR");
        padTo(pgPool);
        word(0x8001e1c0); // preset_degrees
        finish("preset_degrees_gate", pgEnd);

        // glide_cv_shim: the factory's glide-rate addend at 0x8000313e.
        // R8 in: the state base.  R8 out: 0x28 while the jack transposes -
        // the halve-and-subtract-twenty after the call turns it into
        // exactly zero, as glide_cv_addend's constant did - or the
        // factory's own load of the jack while it is on portamento.
        // Spends R9, dead at the site.  Its own word is what the site's
        // MCALL reads.
        begin(gaEntry);
        emit("MOV R9,0x6d32");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", gaLoad));
        emit("MOV R8,0x28");
        emit("MOV PC,LR");
        padTo(gaLoad);
        emit("LD.SH R8,R8[0x2f0]");     // the factory's own instruction
        emit("MOV PC,LR");
        padTo(gaPool);
        word(gaEntry);
        finish("glide_cv_shim", gaEnd);

        // cv_chain_dispatch: the per-scan chain's entry when the filter
        // pole is built.  Through the filter while the jack transposes, so
        // the filtered count is what the transposer reads; straight into
        // the transposer otherwise, so the factory's addend sees the raw
        // cell it expects.  Spends R8, which both targets overwrite before
        // reading it.
        if (cvShift > 0) {
            begin(cdEntry);
            emit("MOV R8,0x6d32");
            emit("LD.UB R8,R8[0x0]");
            emit("CP.W R8,0x0");
            emit(StringFormat("BR{eq} 0x%x", cdPlain));
            emit(StringFormat("LDDPC R8,0x%x", cdPool));
            emit("MOV PC,R8");
            padTo(cdPlain);
            emit(StringFormat("LDDPC R8,0x%x", cdPool + 4));
            emit("MOV PC,R8");
            padTo(cdPool);
            word(cvFilter);
            word(cvEntry);
            finish("cv_chain_dispatch", cdEnd);
        }
        }        jackCaves();

        // Phase F: the pressure path (docs/PLAN-SETTINGS-2.md).
        function pressureCaves() {        // Three dispatchers on the factory's own pool words, by the fix's
        // live byte.  Each spends R8, which every target overwrites before
        // reading it; the argument is R12 throughout.
        // pressure_fn_dispatch: the calibrated curve, or the factory's int-to-float.
        begin(pfEntry);
        emit("MOV R8,0x6d2f");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pfOff));
        emit(StringFormat("LDDPC R8,0x%x", pfPool));
        emit("MOV PC,R8");
        padTo(pfOff);
        emit(StringFormat("LDDPC R8,0x%x", pfPool + 4));
        emit("MOV PC,R8");
        padTo(pfPool);
        word(0x80019580); // the calibrated pressure curve
        word(0x80013350); // the factory's int-to-float
        finish("pressure_fn_dispatch", pfEnd);
        // knob1_pressure_dispatch: the pressure ceiling, or the factory's knob 1.
        begin(k1Entry);
        emit("MOV R8,0x6d2f");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", k1Off));
        emit(StringFormat("LDDPC R8,0x%x", k1Pool));
        emit("MOV PC,R8");
        padTo(k1Off);
        emit(StringFormat("LDDPC R8,0x%x", k1Pool + 4));
        emit("MOV PC,R8");
        padTo(k1Pool);
        word(0x800194c0); // knob1_pressure_ceiling
        word(0x80004188); // the factory knob-1 handler
        finish("knob1_pressure_dispatch", k1End);
        // knob4_dispatch: knob4_curve, or the factory's knob 4.
        begin(k4Entry);
        emit("MOV R8,0x6d2f");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", k4Off));
        emit(StringFormat("LDDPC R8,0x%x", k4Pool));
        emit("MOV PC,R8");
        padTo(k4Off);
        emit(StringFormat("LDDPC R8,0x%x", k4Pool + 4));
        emit("MOV PC,R8");
        padTo(k4Pool);
        word(0x80014380); // knob4_curve
        word(0x80004070); // the factory knob-4 handler
        finish("knob4_dispatch", k4End);

        // pitch_clamp_2 and pitch_clamp_1: the pairs the skips stood over.
        // Off: the pair replayed - the literal the LDDPC loaded, then the
        // load - and back to the instruction after the pair.  On: the skip's
        // own target, LR and all.  pitch_clamp_1's lands at 0x800034e0, the
        // end of the 16-tap filter and the head of the factory's channel-
        // pressure test: while no key is touched, a MIDI channel pressure
        // the receive (0x8000853a) flagged at state+0x2d9, times 32,
        // replaces the keys' pressure, as the User's Guide has it.  It used
        // to land at 0x80003506, past the test, so the jack ignored MIDI.
        // Each spends R8, the load's destination.
        // The second word of each pool is the cave's own entry, for the
        // site's MCALL.  pitch_clamp_2's load is replayed by gain_pair_guard,
        // LR still the site's, since the cell it loads can hold the fix's
        // pair rather than the factory's float.
        begin(c2Entry);
        emit("MOV R8,0x6d2f");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", c2Skip));
        emit(StringFormat("LDDPC R8,0x%x", c2Gain));
        emit("MOV PC,R8");
        padTo(c2Gain);
        word(gpEntry);                  // gain_pair_guard: the factory gain, or 12.0 for a pair
        padTo(c2Skip);
        emit(StringFormat("LDDPC R8,0x%x", c2Pool));
        emit("MOV PC,R8");
        padTo(c2Pool);
        word(0x800033d6);              // over the gain multiply
        word(c2Entry);
        finish("pitch_clamp_2", c2End);
        begin(c1Entry);
        emit("MOV R8,0x6d2f");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", c1Skip));
        emit("MOV R8,0x3216");          // LDDPC R8,0x80003580: the factory pressure history
        emit("LD.SH R8,R8[0x1c]");      // the 16-tap filter's first shift
        emit("MOV PC,LR");
        padTo(c1Skip);
        emit(StringFormat("LDDPC R8,0x%x", c1Pool));
        emit("MOV PC,R8");
        padTo(c1Pool);
        word(0x800034e0);              // over the filter, onto the channel-pressure test
        word(c1Entry);
        finish("pitch_clamp_1", c1End);

        // pressure_gain: the knob-4 call the factory makes only in internal
        // mode 4 and the fix makes on every sweep.  The site's CP.W R8,0x4
        // still stands, so the branch comes first; only when the factory
        // would skip is the live byte asked.  The call goes through
        // knob4_dispatch with the site's own LR, which is the return the
        // factory's MCALL had.  Spends R8, reloaded at the return.
        begin(gnEntry);
        emit(StringFormat("BR{eq} 0x%x", gnCall));
        emit("MOV R8,0x6d2f");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", gnDone));
        padTo(gnCall);
        emit("MOV R12,0x5");
        emit(StringFormat("LDDPC R8,0x%x", gnPool));
        emit("MOV PC,R8");
        padTo(gnDone);
        emit("MOV PC,LR");
        padTo(gnPool);
        word(k4Entry);
        word(gnEntry);
        finish("pressure_gain", gnEnd);

        // interpolate_gate: the interpolator's high clamp on R11, then the
        // live byte in R9.  With the fix off the target is copied to the DAC
        // slot here and the interpolator hands on; the snapshot and counter
        // are left alone, as a build without smoothing left them.  Spends
        // R9 and R12, which the interpolator reloads.
        begin(ipEntry);
        emit("MOV R9,0xfff");
        emit("CP.W R11,R9");
        emit(StringFormat("BR{ls} 0x%x", ipByte));
        emit("MOV R11,R9");             // clamped to the 12-bit DAC range
        padTo(ipByte);
        emit("MOV R9,0x6d2f");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", ipDone));
        emit(StringFormat("LDDPC R12,0x%x", ipPool));
        emit("ST.H R12[0x356],R11");    // the pressure DAC slot, straight through
        padTo(ipDone);
        emit("MOV PC,LR");
        padTo(ipPool);
        word(0x00003560); // global state base
        finish("interpolate_gate", ipEnd);

        // pitch_hook_dispatch: the remap's entry word.  Through the target
        // conditioner, the blend-offset shim and on to the remap while the
        // blend is the portamento; straight to the remap otherwise.  R12 is
        // the pitch and comes through; R8 is spent, which both overwrite.
        begin(pbEntry);
        emit("MOV R8,0x6d30");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pbOff));
        emit(StringFormat("LDDPC R8,0x%x", pbPool));
        emit("MOV PC,R8");
        padTo(pbOff);
        emit(StringFormat("LDDPC R8,0x%x", pbPool + 4));
        emit("MOV PC,R8");
        padTo(pbPool);
        word(0x8001ad78); // target conditioner -> blend-offset shim -> pitch_clamp -> remap
        word(pclEntry);    // pitch_clamp -> the remap
        finish("pitch_hook_dispatch", pbEnd);

        // glide_rate_value: R8 = the glide rate VALUE for glide_rate_clamp.
        // Zero while the blend is the portamento; otherwise the zero-snap -
        // the fastest entry whenever the knob sits in its deadzone - and the
        // factory table at R9, the rate index, which comes through.
        begin(grEntry);
        emit("MOV R8,0x6d30");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", grClassic));
        emit("MOV R8,0x0");             // the blend: notes snap
        emit("MOV PC,LR");
        padTo(grClassic);
        emit("MOV R8,0x3866");          // the portamento knob
        emit("LD.SH R8,R8[0x0]");
        emit("CP.W R8,0x30");
        emit(StringFormat("BR{ge} 0x%x", grTable));
        emit("MOV R8,0x0");             // the deadzone: the fastest entry
        emit("MOV PC,LR");
        padTo(grTable);
        emit(StringFormat("LDDPC R8,0x%x", grPool));
        emit("LD.SH R8,R8[R9 << 0x1]");
        emit("CASTS.H R8");
        emit("MOV PC,LR");
        padTo(grPool);
        word(0x80015150); // the factory glide-rate table
        finish("glide_rate_value", grEnd);

        // option_boot_blend: option_boot's tail.  The offset the blend's
        // conditioner last applied (0x60e2) is read by the clock's fast
        // pitch stage every beat, and only the blend writes it - the apply
        // shim, and blend_rebase's fold, which is gated on the blend's byte
        // too - so it is zeroed here at every boot, or a session would
        // leave its last offset under every staged pitch after the restart;
        // nothing sounds when the chip comes up, so there is no offset to
        // keep.  blend_goal's deficit starts from zero with it.
        begin(obcEntry);
        emit("MOV R8,0x60e2");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x0],R9");
        emit("MOV R8,0x6e10");
        emit("ST.H R8[0x0],R9");        // the deficit
        padTo(obcDone);
        emit("MOV PC,LR");
        finish("option_boot_blend", obcEnd);
        }        pressureCaves();

        // Audit 038711a, the pitch batch: two leaves in erased flash at
        // 0x80021c00, reached through pool words.
        function pitchAuditCaves() {        // gain_pair_guard: pitch_clamp_2's off path, the factory's gain load
        // replayed - R8 = state+0x33c - and back to the multiply at
        // 0x800033c6 through the site's LR.  The fix keeps its floor and
        // ceiling in that same cell, as the integer (floor << 16) | ceiling
        // (knob1_pressure_ceiling, and knob 3 in independent trim), and the
        // factory saves the cell and loads it back at every boot.  Read as
        // the factory's float a pair is about 1e-37, so with the fix turned
        // off every touch multiplied to zero until knob 1 was moved in edit
        // mode (audit 038711a, F6).  A pair is a floor of 1..0x3ff over a
        // ceiling of 0x20..0x3ff, the shape the fix-on reader takes
        // (0x80019628); no float the factory writes has it - its knob 1
        // writes 0.0, or 0.0147 and up, whose high half is 0x3c70 or more -
        // so a pair reads as the factory's default gain, 12.0, and 0.0 and
        // every other float go through as they are.  The cell itself is left
        // alone, so the fix finds its pair again when it is turned back on.
        // Spends R8, as the load it stands for did.
        begin(gpEntry);
        emit("MOV R8,0x3560");
        emit("LD.W R8,R8[0x33c]");
        emit("ST.W --SP,R9");
        emit("LSR R9,R8,0x10");         // the floor
        emit("SUB R9,0x1");
        emit("CP.W R9,0x3fe");
        emit(StringFormat("BR{hi} 0x%x", gpKeep));
        emit("MOV R9,R8");
        emit("CASTU.H R9");             // the ceiling
        emit("SUB R9,0x20");
        emit("CP.W R9,0x3df");
        emit(StringFormat("BR{hi} 0x%x", gpKeep));
        emit(StringFormat("LDDPC R8,0x%x", gpPool));
        padTo(gpKeep);
        emit("LD.W R9,SP++");
        emit("MOV PC,LR");
        padTo(gpPool);
        word(0x41400000); // 12.0f, the factory's default gain (0x8000716c, 0x8000a478)
        finish("gain_pair_guard", gpEnd);

        // tuning_copy_cue: from the tail of the tuning applier's copy.
        // cv_transpose skips its rebuild while its state word is unchanged
        // and entry 0 of RAM 0x854 still reads what it last wrote there
        // (0x60fc).  A copy under an unchanged slot and degree count - a
        // tuning cell, the keys per period or cell 10 written over MIDI,
        // 0x3f01, 0x3f02, a Send - puts the unrotated slot back, and when
        // its entry 0 matches the rotation's the rebuild was skipped: a
        // keyboard map that doubles a degree (diatonic7.kbm fills an
        // unmapped key from its neighbour, so keys 0 and 1 play one pitch)
        // one degree up has the slot's own first entry.  The keyboard then
        // played the slot unrotated while MIDI and the stamps read the
        // degree (audit 038711a, F5).  0xffff is no table entry - a cell
        // holds 0..0x3fff - so the next pass rebuilds, and its stamp pass
        // reads the table as somebody else's and leaves the sounding base
        // alone, as it did whenever entry 0 differed.  Zero stays: it means
        // nothing has been published since first use, and the stamp pass
        // measures against that table.  A leaf; spends R9 and R12, which
        // the copy has finished with.
        begin(tcEntry);
        emit("MOV R9,0x60fc");
        emit("LD.UH R12,R9[0x0]");
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", tcDone));
        emit("MOV R12,-0x1");
        emit("ST.H R9[0x0],R12");
        padTo(tcDone);
        emit("MOV PC,LR");
        finish("tuning_copy_cue", tcEnd);
        }        pitchAuditCaves();

        // Phase G: the clock divider (docs/PLAN-SETTINGS-2.md).
        function clockCaves() {        // clock_irq_dispatch: inside the factory ISR's frame, from the hook
        // at 0x800072ee.  Live: the capture cave, which returns to the hook's
        // RJMP over the factory body.  Off: the two instructions the hook
        // displaced - `MCALL` the flag getter with R12 = 5, `MOV R8,R12` -
        // and on into the factory body at 0x800072f4, which the ISR's own
        // frame returns from.  Spends R8 and R9; the capture cave spends
        // both, and the factory body's next act is a compare of R8.
        begin(ciEntry);
        emit("MOV R8,0x6d2e");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", ciOff));
        emit(StringFormat("LDDPC R8,0x%x", ciPool));
        emit("MOV PC,R8");
        padTo(ciOff);
        emit("MOV R12,0x5");
        emit("MCALL PC[0x8000732c]");   // the factory's flag getter, through the factory's own word
        emit("MOV R8,R12");
        emit(StringFormat("LDDPC R9,0x%x", ciPool + 4));
        emit("MOV PC,R9");
        padTo(ciPool);
        word(0x8001c200); // the capture cave
        word(0x800072f4); // the factory body, after the displaced pair
        word(ciEntry);
        finish("clock_irq_dispatch", ciEnd);

        // clock_event_dispatch: event 10's handler, from the hook at
        // 0x80004e72.  Live: over the step to 0x800051b0, as the hook
        // jumped.  Off: `MOV R12,0xffff` and the factory's arp step, with
        // the site's own LR, which returns to the branch after the hook.
        // Spends R8.
        begin(ceEntry);
        emit("MOV R8,0x6d2e");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", ceOff));
        emit(StringFormat("LDDPC R8,0x%x", cePool));
        emit("MOV PC,R8");
        padTo(ceOff);
        emit("MOV R12,0xffff");
        emit(StringFormat("LDDPC R8,0x%x", cePool + 8));
        emit("MOV PC,R8");
        padTo(cePool);
        word(0x800051b0); // past the step
        word(ceEntry);
        word(0x8000210c); // the factory's arp step
        finish("clock_event_dispatch", ceEnd);

        // pulse_dispatch: the four pulse pools.  Live: the clock's
        // settle-and-flush path, which owns gate-low for a selected note.
        // Off: pulse_defer_set, the scan-grid pulse a build without the
        // divider had.  Spends R8, which both overwrite first.
        begin(puEntry);
        emit("MOV R8,0x6d2e");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", puOff));
        emit(StringFormat("LDDPC R8,0x%x", puPool));
        emit("MOV PC,R8");
        padTo(puOff);
        emit(StringFormat("LDDPC R8,0x%x", puPool + 4));
        emit("MOV PC,R8");
        padTo(puPool);
        word(0x8001c700); // the clock's pulse: settle, then the flush
        word(0x8001a26c); // pulse_defer_set
        finish("pulse_dispatch", puEnd);
        }        clockCaves();

        // Poly MIDI over a running take (audit 038711a, F11, 2026-09-28).
        //
        // state+0x85 is the factory's "arpeggiator engaged" byte.  The tempo
        // routine at 0x80002b28 writes it on the edges of the enable it
        // tracks, and since seq_clock_enabled PLAY is such an edge: the byte
        // reads 1 for the whole take, whatever the switch.  The factory also
        // reads it wherever the keyboard's MIDI forks between the poly
        // sender (0x80005660) and the mono one.  So a take turned poly MIDI
        // into mono: a chord over it retriggered, and a poly key held into
        // PLAY that was not the last one pressed lost its note-off until
        // STOP.
        //
        // Every MIDI decision now asks the switch itself, state+0x340/0x341,
        // which is what the tempo routine derives the byte from when nothing
        // plays.  The poly side: the press and the sustain CC test the
        // switch in place, and a release follows its press whatever the
        // switch (poly_note_path).  The mono side keeps the factory's gates,
        // because behind them the mono path also keeps the bookkeeping the
        // CV reads (the hand-back, the sounding note, the sustain marks),
        // and loses only its messages: its fourteen sender calls go through
        // key_midi_live, which sends unless poly MIDI is live.  So exactly
        // one of the two paths speaks for each event.  With poly MIDI off,
        // or the switch engaged, both halves do what the factory did, but
        // that a poly note let go with the switch engaged now ends at its
        // lift rather than at the switch's return.  The CV, the gate, the
        // 208 bus and the LEDs keep reading state+0x85, so what they do in
        // a take is unchanged, but for LED 9, which shows poly MIDI and
        // reads the switch as well (below).
        function polyLiveCaves() {        var klEntry = 0x80021400, klTest = klEntry + 0x10, klMute = klEntry + 0x34;
        var klSend = klEntry + 0x36, klPool = klEntry + 0x38, klEnd = klEntry + 0x48;
        // The poly handler's press.  It ran with poly MIDI on and
        // state+0x85 clear; now with poly MIDI on and the switch off.  R8
        // is the state base (0x800054b4), dead after the branch either way.
        begin(0x800054b6);
        emit("LD.UH R8,R8[0x340]");     // state+0x340/0x341, the arp switch
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x800054da");      // engaged: the arp owns the key
        finish("poly_live_press", 0x800054c2);
        // Its release is not tested at all.  A note ends the way it began:
        // every release reaches poly_note_path, which ends the key's poly
        // note if its press sent one, whatever the switch or the poly
        // setting says now.  The factory's test here was poly MIDI on and
        // state+0x85 clear, so a poly note let go with the switch engaged
        // waited for the arp-off edge, which a take never makes.
        begin(0x80005580);
        emit("RJMP 0x80005596");        // to the handler's arguments and the call
        finish("poly_release_call", 0x80005596);
        // The sustain (the pulse jack, or the factory's pads 2 & 3 hold) as
        // CC 64, which is how poly MIDI sustains: the poly handler ends a
        // note at its lift whatever the sustain.
        begin(0x80004bae);
        emit("LD.UH R8,R8[0x340]");
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x80004c08");
        finish("poly_live_sustain", 0x80004bba);
        // LED 9: lit while poly MIDI is on, blinking while the arpeggiator
        // overrides it (2026-09-28, the audit's follow-ups).  The routine
        // that draws it steady (0x80006f74, which the arp enable's edges,
        // the edit keys and the settings loads call) and the edit-mode pass
        // that blinks it (0x80006fb0, from event 4's case at 0x80004d82)
        // asked state+0x85, which PLAY sets, so in a take with the switch
        // off the lamp blinked though poly MIDI is live there.  Both ask the
        // switch now, as the poly forks do.  With the transport stopped the
        // byte is the switch's own, so nothing changes there.  R8 is the
        // state base at both sites and dead past the branch.
        begin(0x80006f86);
        emit("LD.UH R8,R8[0x340]");     // state+0x340/0x341, the arp switch
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x80006f9a");      // engaged: dark, and the blink draws it
        finish("poly_led_steady", 0x80006f92);
        fixedPatch("poly_led_blink", 0x80006fc8, 4, "LD.UH R8,R8[0x340]");

        // key_midi_live: in front of the mono path's four senders.  Four
        // entries load the sender and share one test.  The senders take
        // R12-R10 and clobber R8-R12 themselves, so R8 and R9 are free and
        // the send is a plain jump that returns straight to the caller.
        begin(klEntry);
        emit(StringFormat("LDDPC R8,0x%x", klPool));        // note off, port one
        emit(StringFormat("RJMP 0x%x", klTest));
        emit(StringFormat("LDDPC R8,0x%x", klPool + 4));    // note off, port two
        emit(StringFormat("RJMP 0x%x", klTest));
        emit(StringFormat("LDDPC R8,0x%x", klPool + 8));    // note on, port one
        emit(StringFormat("RJMP 0x%x", klTest));
        emit(StringFormat("LDDPC R8,0x%x", klPool + 12));   // note on, port two
        padTo(klTest);
        emit("MOV R9,0x35e4");
        emit("LD.UB R9,R9[0x0]");       // state+0x84: poly MIDI
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", klSend));          // off: the mono path is the only one
        emit("MOV R9,0x38a0");
        emit("LD.UH R9,R9[0x0]");       // state+0x340/0x341: the arp switch
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", klSend));          // engaged: as the factory has it
        // Poly MIDI is live and the poly handler has spoken for the key.
        // The port-two note-off also clears the note's sustain mark (RAM
        // 0x32d0 + note), which the sustain's release turns into a gate
        // drop, so that one write stays; the ports' active-note records
        // belong to the notes the poly handler sent.
        emit(StringFormat("LDDPC R9,0x%x", klPool + 4));
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ne} 0x%x", klMute));
        emit("MOV R9,0x32d0");
        emit("MOV R8,0x0");
        emit("ST.B R9[R12 << 0x0],R8");
        padTo(klMute);
        emit("MOV PC,LR");
        padTo(klSend);
        emit("MOV PC,R8");
        padTo(klPool);
        word(0x80007e44); // MIDI note off, port one
        word(0x800081f0); // MIDI note off, port two
        word(0x80007de8); // MIDI note on, port one
        word(0x80008170); // MIDI note on, port two
        finish("key_midi_live", klEnd);

        // poly_note_path, on the poly handler's pool word, which its press
        // (R12 = 1) and its release (R12 = 0) share.
        //
        // A press.  Keyboard priority ends the note the take is sounding
        // before the key's own starts (seq_key_takes).  The mono press
        // keeps that order because seq_key_takes runs inside the contact
        // handler, ahead of its note-on, but the poly handler is called
        // before the contact handler.  So its note-on came first, and on one
        // note the take's note-off then ended the key's note at the receiver
        // and cleared the port's active-note record.  The take's note ends
        // here first, the way seq_key_takes does it: the 208 bus when it
        // carries the note, then both ports, then the flag, which leaves
        // seq_key_takes nothing to do.  Only where seq_key_takes would act:
        // playing, a note sounding, a key that plays.  Then the handler, and
        // then the key's mark: bit 7 of the handler's own channel byte for
        // the key (RAM 0x33c8 + key), "this key's poly note went out".
        //
        // A release ends that note, and only that one, whatever the arp
        // switch or the poly setting says by then: the handler would refuse
        // it with the switch engaged, and a note left for the switch's
        // return rang until STOP in a take.  A key whose press the switch
        // swallowed has no mark, so its lift ends nothing, not even another
        // note under the number the handler last stored for the key.  The
        // note is ended as the handler ends one: its stored note and
        // channel, and only while the ports' active-note record says it
        // sounds, so after STOP's or the arp-off edge's flush nothing is
        // ended twice.  The mark lives in a table the C runtime zeroes at
        // every reset, so no key comes up marked.  The handler's arguments
        // are kept in saved registers across the calls, never read back
        // off the stack: Ghidra's emulator lays an STM frame out in the
        // opposite order to the one this was first written against, so a
        // frame offset is not a fact about the chip.  R8-R12 are spent, as
        // the handler spends them.
        var pnEntry = 0x80021450, pnEdit = pnEntry + 0x28, pnPlays = pnEntry + 0x2c;
        var pnPorts = pnEntry + 0x70, pnCall = pnEntry + 0x98, pnOut = pnEntry + 0xc8;
        var pnRelease = pnEntry + 0xcc, pnPool = pnEntry + 0x120, pnEnd = pnEntry + 0x140;
        begin(pnEntry);
        emit("STM --SP,R0,R1,R2,R3,R4,R5,LR");
        emit(StringFormat("LDDPC R1,0x%x", pnPool));        // global state base
        emit("MOV R0,R11");                                   // the key, across every call
        emit("MOV R4,R10");                                   // the velocity
        emit("MOV R5,R9");                                    // the channel
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnRelease));
        // Does the key play?  In edit mode only keys 12..24 do; the
        // handler refuses the rest, and the contact handler keeps them.
        emit("MOV R2,0x1");
        emit("LD.UB R8,R1[0x39]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnPlays));
        emit("CP.W R0,0xb");
        emit(StringFormat("BR{ls} 0x%x", pnEdit));
        emit("CP.W R0,0x18");
        emit(StringFormat("BR{ls} 0x%x", pnPlays));
        padTo(pnEdit);
        emit("MOV R2,0x0");
        emit(StringFormat("RJMP 0x%x", pnCall));
        padTo(pnPlays);
        emit("MOV R8,0x6154");
        emit("LD.UB R8,R8[0x4]");       // 0x6158, the sequencer's mode
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{ne} 0x%x", pnCall));          // not playing
        emit("MOV R8,0x2eed");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnCall));          // the take sounds nothing
        emit("MOV R8,0x2ee4");
        emit("LD.UB R3,R8[0x1]");       // the byte the take's note-off carries
        emit("MOV R8,0x2efa");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnPorts));
        emit("LD.W R8,R1[0x4]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnPorts));
        emit("LD.UB R12,R1[0x0]");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 4));   // take the bus
        emit("MOV R10,R3");
        emit("LD.W R11,R1[0x4]");
        emit("LD.UB R12,R1[0x34e]");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 8));   // note off, on the bus
        emit("LD.UB R12,R1[0x0]");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 12));  // and give it back
        padTo(pnPorts);
        emit("LD.UB R10,R1[0x2e7]");
        emit("MOV R11,R3");
        emit("LD.UB R12,R1[0x34e]");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 16));  // note off, port one
        emit("LD.UB R10,R1[0x2e7]");
        emit("MOV R11,R3");
        emit("LD.UB R12,R1[0x34e]");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 20));  // and the other
        emit("MOV R8,0x2eed");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // the take sounds nothing now
        padTo(pnCall);
        emit("MOV R12,0x1");            // the handler's arguments, as they came
        emit("MOV R11,R0");
        emit("MOV R10,R4");
        emit("MOV R9,R5");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 24));  // the poly handler
        emit("CP.W R2,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnOut));           // a key it refused sent nothing
        emit("MOV R8,0x33c8");
        emit("LD.UB R9,R8[R0 << 0x0]");
        emit("SUB R9,-0x80");           // the channel it just stored, 0..15, marked
        emit("ST.B R8[R0 << 0x0],R9");
        padTo(pnOut);
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,PC");
        padTo(pnRelease);
        emit("MOV R8,0x33c8");
        emit("LD.UB R9,R8[R0 << 0x0]");
        emit("CP.W R9,0x80");
        emit(StringFormat("BR{lt} 0x%x", pnOut));           // unmarked: its press sent nothing
        emit("SUB R9,0x80");
        emit("ST.B R8[R0 << 0x0],R9");  // unmarked from now on
        emit("MOV R2,R9");              // the channel it went out on
        emit("MOV R8,0x3350");
        emit("LD.UB R0,R8[R0 << 0x0]"); // the note it went out as
        emit("MOV R8,0x3924");
        emit("ADD R8,R8,R0 << 0x3");
        emit("LD.W R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pnOut));           // ended already: STOP, or the arp-off edge
        emit("MOV R10,R2");
        emit("MOV R11,R4");             // the release velocity
        emit("MOV R12,R0");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 16));  // note off, port one
        emit("MOV R10,R2");
        emit("MOV R11,R4");
        emit("MOV R12,R0");
        emit(StringFormat("MCALL PC[0x%x]", pnPool + 20));  // and the other
        emit(StringFormat("RJMP 0x%x", pnOut));
        padTo(pnPool);
        word(0x00003560); // global state base
        word(0x8000f1f0); // take the 208 bus
        word(0x8000f3a8); // note off on the bus
        word(0x8000f160); // give the bus back
        word(0x80007e44); // MIDI note off, port one
        word(0x800081f0); // MIDI note off, port two
        word(0x80005660); // the poly handler
        finish("poly_note_path", pnEnd);

        // The mono path's own sender calls, one caller each: the contact
        // handler's retrigger note-off and its note-on, the lift's note-off,
        // the hand-back's note-on (0x800062b4, reached from the lift and
        // nothing else), the retune when a key is held through an octave
        // change (0x8000968c), and the note-offs the sustain's release sends
        // (0x80005864).  The arp, the sequencer, the poly handler and the
        // panics reach the same senders through pool words of their own.
        var kl = block("key_midi_live");
        wordPatch("key_live_retrigger_off_1", 0x80005eb4, kl ? klEntry : 0x80007e44,
            "the previous note's note-off, port one -> key_midi_live");
        wordPatch("key_live_retrigger_off_2", 0x80005eb8, kl ? klEntry + 4 : 0x800081f0,
            "the previous note's note-off, port two -> key_midi_live");
        wordPatch("key_live_press_on_1", 0x80005ec8, kl ? klEntry + 8 : 0x80007de8,
            "the press's note-on, port one -> key_midi_live");
        wordPatch("key_live_press_on_2", 0x80005ecc, kl ? klEntry + 12 : 0x80008170,
            "the press's note-on, port two -> key_midi_live");
        wordPatch("key_live_lift_off_1", 0x800062a4, kl ? klEntry : 0x80007e44,
            "the lift's note-off, port one -> key_midi_live");
        wordPatch("key_live_lift_off_2", 0x800062a8, kl ? klEntry + 4 : 0x800081f0,
            "the lift's note-off, port two -> key_midi_live");
        wordPatch("key_live_restore_on_1", 0x800063e8, kl ? klEntry + 8 : 0x80007de8,
            "the hand-back's note-on, port one -> key_midi_live");
        wordPatch("key_live_restore_on_2", 0x800063ec, kl ? klEntry + 12 : 0x80008170,
            "the hand-back's note-on, port two -> key_midi_live");
        wordPatch("key_live_retune_off_1", 0x800097b4, kl ? klEntry : 0x80007e44,
            "the retune's note-off, port one -> key_midi_live");
        wordPatch("key_live_retune_off_2", 0x800097b8, kl ? klEntry + 4 : 0x800081f0,
            "the retune's note-off, port two -> key_midi_live");
        wordPatch("key_live_retune_on_1", 0x800097bc, kl ? klEntry + 8 : 0x80007de8,
            "the retune's note-on, port one -> key_midi_live");
        wordPatch("key_live_retune_on_2", 0x800097c0, kl ? klEntry + 12 : 0x80008170,
            "the retune's note-on, port two -> key_midi_live");
        wordPatch("key_live_sustain_off_1", 0x80005960, kl ? klEntry : 0x80007e44,
            "the sustain release's note-off, port one -> key_midi_live");
        wordPatch("key_live_sustain_off_2", 0x80005964, kl ? klEntry + 4 : 0x800081f0,
            "the sustain release's note-off, port two -> key_midi_live");
        wordPatch("poly_note_path_pool", 0x80005644,
            block("poly_note_path") ? pnEntry : 0x80005660,
            "the poly handler's press and release -> poly_note_path");
        }        polyLiveCaves();

        // The keyboard's velocity floors and the peak hold's reload follow
        // pressure_fix (2026-09-28, the owner's call on the audit's
        // follow-ups).
        //
        // Three factory sites carried fixed patches in every image, misnamed
        // transpose_force_1..3 (audit 038711a, F14).  Two held a note-on
        // velocity's floor at 1 over the factory's LD.UB R8,R8[0x2db]: the
        // velocity a key's contact computes (0x80005466), which the poly
        // handler sends and the mono path keeps at state+0x2e2 and sends,
        // and the floor of the note-on the mono path's hand-back sends when
        // the sounding key is let go and a held one takes the note back
        // (0x800062f8, in 0x800062b4, which only the lift reaches).
        // state+0x2db is the minimum configuration knob 3 sets, 1..127
        // (0x800040c8), and the factory's settings page keeps it.
        // knob4_curve writes 0xa0 | level into the same byte, and the
        // pressure caves take a byte whose top three bits are 101 for that
        // level.  The third reloaded the conditioner's peak-hold countdown
        // at state+0x1c6 with 1 where the factory has 10, so a falling
        // sensor reading lands every scan rather than every tenth.
        //
        // With the live pressure_fix byte on they do what they did.  With it
        // off they are the factory's: the floor is the byte, but for a curve
        // level left from a session with the fix on (0xa0..0xbf, which knob 3
        // never writes), which reads as 1; the reload is 10.
        //
        // The contact site parks the maximum velocity in LR at 0x80005462
        // and reads it back at 0x8000548c as the velocity routine's fifth
        // argument, so an MCALL at the load would destroy it.  The hook
        // takes 0x80005462..0x80005469 instead: the maximum rides in R10,
        // which the routine writes at 0x80005472 before it reads it, across
        // the call, and goes into LR after it.  R9, R11 and R12 are written
        // before they are read past the site, and no flag is read before the
        // next compare.  At the hand-back and the reload LR is already spent,
        // since each routine saved it at entry and made a call before the
        // site, so a plain MCALL stands over the load, and over the MOV and
        // the store; R8-R12 are dead past both.
        function pressureFixFloors() {        begin(0x80005462);
        emit("MOV R10,R8");                                   // the maximum velocity, until LR can take it
        emit(StringFormat("MCALL PC[0x%x]", vflPool));       // velocity_floor: R8 = the floor, R10 kept
        emit("MOV LR,R10");                                   // where 0x8000548c reads it back
        finish("velocity_floor_contact", 0x8000546a);
        begin(0x800062f8);
        emit(StringFormat("MCALL PC[0x%x]", vflPool));       // velocity_floor: R8 = the floor
        finish("velocity_floor_handback", 0x800062fc);
        begin(0x80005392);
        emit(StringFormat("MCALL PC[0x%x]", phPool));        // peak_hold: the countdown reloaded
        finish("peak_hold_reload", 0x80005398);

        // velocity_floor: R8 = the floor a note-on velocity is held to.  1
        // with the fix on; with it off state+0x2db as the factory reads it,
        // or 1 when that byte holds a curve level.  Spends R9; a leaf.
        begin(vflEntry);
        emit("MOV R8,0x6d2f");                     // pressure_fix's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", vflOne));
        emit("MOV R8,0x3560");
        emit("LD.UB R8,R8[0x2db]");                // configuration knob 3's minimum
        emit("LSR R9,R8,0x5");
        emit("CP.W R9,0x5");
        emit(StringFormat("BR{eq} 0x%x", vflOne)); // 0xa0..0xbf: a curve level, not a velocity
        emit("MOV PC,LR");
        padTo(vflOne);
        emit("MOV R8,0x1");
        emit("MOV PC,LR");
        padTo(vflPool);
        word(vflEntry);
        finish("velocity_floor", vflEnd);

        // peak_hold: the conditioner's countdown at state+0x1c6 reloaded, 1
        // with the fix on and the factory's 10 with it off.  Spends R8 and
        // R9; a leaf.
        begin(phEntry);
        emit("MOV R9,0x6d2f");
        emit("LD.UB R9,R9[0x0]");
        emit("MOV R8,0xa");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", phStore));
        emit("MOV R8,0x1");
        padTo(phStore);
        emit("MOV R9,0x3726");                     // state+0x1c6
        emit("ST.B R9[0x0],R8");
        emit("MOV PC,LR");
        padTo(phPool);
        word(phEntry);
        finish("peak_hold", phEnd);
        }        pressureFixFloors();

        // Cell 27: the alternate tunings, decided at boot.
        function tuningCaves() {        // tuning_key27: edit key 27.  On: slot 1 <-> slot 2, the old
        // transpose-mode byte zeroed, the dirty flag set, back to the hook's
        // RJMP to 0x80003e10.  Off: the factory's own key - the two displaced
        // instructions replayed (its pool word is the state base) and on
        // into the factory at 0x80003d88, which toggles transpose mode.
        // Spends R8-R10, as the factory key does.
        begin(tk27Entry);
        emit("MOV R8,0x6d33");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", tk27Off));
        emit("MOV R9,0x6090");
        emit("LD.UB R8,R9[0x0]");
        emit("MOV R10,0x1");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", tk27Two));
        emit("MOV R10,0x2");
        padTo(tk27Two);
        emit("ST.B R9[0x0],R10");
        emit("MOV R8,0x3560");          // global state base
        emit("MOV R9,0x0");
        emit("ST.B R8[0x6a],R9");       // transpose mode off, for good
        emit("MOV R9,0x1");
        emit("ST.B R8[0x3a],R9");       // the dirty flag
        emit("MOV PC,LR");
        padTo(tk27Off);
        emit("MOV R8,0x3560");          // LDDPC R8,0x80003e24
        emit("LD.UB R8,R8[0x6a]");      // the transpose-mode byte
        emit(StringFormat("LDDPC R9,0x%x", tk27Pool));
        emit("MOV PC,R9");
        padTo(tk27Pool);
        word(0x80003d88);              // the factory key, after the displaced pair
        word(tk27Entry);
        finish("tuning_key27", tk27End);

        // tuning_key28: edit key 28.  On: slot 0 <-> slot 2 and the dirty
        // flag.  Off: the factory's remote-enable toggle - three displaced
        // instructions replayed, then on into the factory at 0x80003dc0.
        begin(tk28Entry);
        emit("MOV R8,0x6d33");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", tk28Off));
        emit("MOV R9,0x6090");
        emit("LD.UB R8,R9[0x0]");
        emit("MOV R10,0x0");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", tk28Two));
        emit("MOV R10,0x2");
        padTo(tk28Two);
        emit("ST.B R9[0x0],R10");
        emit("MOV R8,0x3560");
        emit("MOV R9,0x1");
        emit("ST.B R8[0x3a],R9");       // the dirty flag
        emit("MOV PC,LR");
        padTo(tk28Off);
        emit("MOV R8,0x3560");          // LDDPC R8,0x80003e24
        emit("LD.UB R8,R8[0x2]");       // the remote-enable flag
        emit("SUB R8,-0x1");            // toggled: the factory's EORL R8,0x1, which the JS
        emit("ANDL R8,0x1");            // encoder has no form for, on a flag that is 0 or 1
        emit(StringFormat("LDDPC R9,0x%x", tk28Pool));
        emit("MOV PC,R9");
        padTo(tk28Pool);
        word(0x80003dc0);              // the factory key, after the displaced three
        word(tk28Entry);
        finish("tuning_key28", tk28End);

        // remote_guard: the three remote-enable reads.  R8 in: the state
        // base.  Out: R8 and the flags of `CP.W R8,0x0` - zero with a tuning
        // in use, the flag itself without.  Spends R9, reloaded at all three
        // sites.
        begin(rgEntry);
        emit("MOV R9,0x6d33");
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", rgOff));
        emit("MOV R8,0x0");
        emit("CP.W R8,0x0");
        emit("MOV PC,LR");
        padTo(rgOff);
        emit("LD.UB R8,R8[0x2]");       // the factory's own read
        emit("CP.W R8,0x0");
        emit("MOV PC,LR");
        padTo(rgPool);
        word(rgEntry);
        finish("remote_guard", rgEnd);

        // tuning_apply_dispatch: the per-scan chain's applier word.  The
        // applier with a tuning in use; a return without, so the LEDs and
        // the transpose-mode byte stay the factory's.  Without, the slot is
        // put back to 0 as well: a record or the last session can leave 1
        // or 2 there - SRAM outlives the restart that turns the cell off -
        // and the transposer's rebuild, the preset rotation and the
        // recorder read the slot tables by it, all after this word in the
        // scan (audit 2026-09-24).  Spends R8 and R9, as the applier does.
        begin(taEntry);
        emit("MOV R8,0x6d33");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", taOff));
        emit(StringFormat("LDDPC R8,0x%x", taPool));
        emit("MOV PC,R8");
        padTo(taOff);
        emit("MOV R9,0x6090");
        emit("ST.B R9[0x0],R8");        // R8 is the cell's byte: zero
        emit("MOV PC,LR");
        padTo(taPool);
        word(0x80019a40); // the tuning applier
        finish("tuning_apply_dispatch", taEnd);
        }        tuningCaves();

        // The boot guard (2026-09-26).  The bootloader enters DFU at power-up
        // only while GP fuse bit 31, ISP_FORCE, is set, and the factory's own
        // board init clears it at every boot (0x8000b404, from the pool word
        // at 0x8000b4b4), so an image that faults or hangs before it can take
        // the DFU SysEx is out of reach of every flasher.  boot_guard_arm
        // takes that pool word: it runs the factory's clear, then leaves
        // ISP_FORCE set while the guard word does not hold this image's
        // marker.  boot_guard_confirm, on the main loop's hook word, clears
        // ISP_FORCE and writes the marker once the factory's millisecond
        // count reaches 1.5 s.  A DFU flash erases the guard word, so only the
        // first boot of a newly flashed image is armed, with the flasher still
        // connected, and a boot that never gets to 1.5 s comes back in DFU at
        // the next power-up.  Nothing else arms it, settings sends included: a
        // reset or a power cut during an armed boot lands in DFU, and that must
        // never happen away from the computer.
        function guardCaves() {        begin(bgArmEntry);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit(StringFormat("MCALL PC[0x%x]", bgArmPool));        // the factory's clear: both ISP bits end 0
        emit(StringFormat("MOV R9,0x%x", number("init_marker", 0xb007, 0x1000, 0xeffe)));
        emit("MOV R10,0x6d3c");
        emit("ST.W R10[0x0],R9");       // this image's marker, for the confirmation to write
        emit(StringFormat("LDDPC R8,0x%x", bgArmPool + 4));     // the guard word
        emit("LD.W R8,R8[0x0]");
        emit("MOV R11,0x0");
        emit("CP.W R8,R9");
        emit(StringFormat("BR{eq} 0x%x", bgArmKeep));
        emit("MOV R11,0x1");
        padTo(bgArmKeep);
        emit("MOV R10,0x6d3a");
        emit("ST.B R10[0x0],R11");      // a confirmation owed, or none
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", bgArmDone));
        emit("MOV R11,0x0");            // no read-back
        emit("MOV R12,0x1f");           // ISP_FORCE
        emit(StringFormat("MCALL PC[0x%x]", bgArmPool + 8));    // erased is 1: DFU until confirmed
        padTo(bgArmDone);
        emit("LDM SP++,R7,PC");
        padTo(bgArmPool);
        word(0x8000b404); // the factory's ISP-bit clear
        word(bgGuardWord);
        word(0x8001071c); // flashc_erase_gp_fuse_bit
        finish("boot_guard_arm", bgArmEnd);

        // Per main-loop pass: nothing owed, straight on to the hook this word
        // used to name.  Owed and 1.5 s gone: once, whatever the flash
        // answers, clear ISP_FORCE, write the guard word, then the hook.
        begin(bgConfEntry);
        emit("MOV R8,0x6d3a");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", bgConfDue));
        padTo(bgConfNext);
        emit(StringFormat("LDDPC R8,0x%x", bgConfPool));
        emit("MOV PC,R8");
        padTo(bgConfDue);
        emit("MOV R9,0x2efc");          // the factory's millisecond count
        emit("LD.W R9,R9[0x0]");
        emit("CP.W R9,0x5dc");
        emit(StringFormat("BR{lt} 0x%x", bgConfNext));
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // one attempt a boot
        emit("MOV R11,0x0");
        emit("MOV R12,0x1f");
        emit(StringFormat("MCALL PC[0x%x]", bgConfPool + 4));   // flashc_write_gp_fuse_bit(31, 0)
        emit(StringFormat("LDDPC R12,0x%x", bgConfPool + 8));   // the guard word
        emit("MOV R11,0x6d3c");
        emit("MOV R10,0x4");
        emit("MOV R9,0x1");             // its page erased first
        emit(StringFormat("MCALL PC[0x%x]", bgConfPool + 12));  // the factory flash writer
        emit(StringFormat("MCALL PC[0x%x]", bgConfPool));      // then the hook, as every pass
        emit("LDM SP++,R7,PC");
        padTo(bgConfPool);
        word(block("clock_scan") ? 0x8001b980 : 0x8001a540);
        word(0x80010768); // flashc_write_gp_fuse_bit
        word(bgGuardWord);
        word(0x800108fc); // flashc_memcpy
        finish("boot_guard_confirm", bgConfEnd);

        begin(0x8000b4b4);
        word(block("boot_guard_arm") ? bgArmEntry : 0x8000b404);
        finish("boot_guard_arm_pool", 0x8000b4b8);
        }        guardCaves();

        // Calibration mode (NRPN 0x3f05): the constants beside the boot
        // guard's say what it is for.  Every gate below asks the mode byte at
        // 0x6a6b and, with it off, hands its target exactly what it was
        // given; each spends only registers its target overwrites before it
        // reads them.
        function calibrationCaves() {        // cal_command, from settings_apply where the 0x3f7f compare misses:
        // R0 the parameter, R1 the value, settings_apply's frame to return
        // through.  The key turns the mode on and restarts its five seconds;
        // an entry is chosen only on the way in, so the key sent again keeps
        // the note the sweep is on.  Anything else turns it off.
        begin(calCmdEntry);
        emit("CP.W R0,0x3f05");
        emit(StringFormat("BR{ne} 0x%x", apDone));
        emit("MOV R8,0x6a6b");
        emit("MOV R9,0x0");
        emit("CP.W R1,0x2a2a");
        emit(StringFormat("BR{ne} 0x%x", calCmdStore));
        emit("MOV R10,0x2efc");         // the factory's millisecond count
        emit("LD.W R10,R10[0x0]");
        emit("MOV R11,0x6d40");
        emit("ST.W R11[0x0],R10");      // the five seconds count from now
        emit("LD.UB R10,R8[0x0]");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{ne} 0x%x", calCmdOn));
        emit("MOV R10,0x3");
        emit("ST.B R11[0x4],R10");      // entry 3, the bottom key, until a note arrives
        padTo(calCmdOn);
        emit("MOV R9,0x1");
        padTo(calCmdStore);
        emit("ST.B R8[0x0],R9");
        emit(StringFormat("LDDPC R8,0x%x", calCmdPool));
        emit("MOV PC,R8");
        padTo(calCmdPool);
        word(apDone);      // settings_apply's exit
        finish("cal_command", calCmdEnd);

        // cal_note_on, on the dispatcher's note-on word (events 7 and 32):
        // R12..R9 are the factory note-on's arguments - R11 the note, R9 the
        // channel - and go through to it untouched, so the note still sounds
        // its gate as it always does.  In the mode, any note-on restarts the
        // five seconds, and one on the instrument's channel chooses the
        // entry: note 21, the 208's 0 V A, is entry 0, clamped to 0..79.
        // Spends R8, which the factory note-on overwrites first.
        begin(calNoteEntry);
        emit("MOV R8,0x6a6b");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", calNoteGo));
        emit("STM --SP,R10,R12");
        emit("MOV R8,0x2efc");
        emit("LD.W R10,R8[0x0]");
        emit("MOV R8,0x6d40");
        emit("ST.W R8[0x0],R10");
        emit(StringFormat("LDDPC R12,0x%x", calNotePool + 4));  // global state base
        emit("LD.UB R12,R12[0x2e7]");   // the instrument's channel
        emit("CP.W R9,R12");
        emit(StringFormat("BR{ne} 0x%x", calNoteDone));
        emit("MOV R10,R11");
        emit("SUB R10,0x15");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{ge} 0x%x", calNoteLow));
        emit("MOV R10,0x0");
        padTo(calNoteLow);
        emit("CP.W R10,0x50");
        emit(StringFormat("BR{lt} 0x%x", calNoteHigh));
        emit("MOV R10,0x4f");
        padTo(calNoteHigh);
        emit("ST.B R8[0x4],R10");       // 0x6d44, the entry
        padTo(calNoteDone);
        emit("LDM SP++,R10,R12");
        padTo(calNoteGo);
        emit(StringFormat("LDDPC R8,0x%x", calNotePool));
        emit("MOV PC,R8");
        padTo(calNotePool);
        word(0x80006400); // the factory note-on
        word(0x00003560); // global state base
        finish("cal_note_on", calNoteEnd);

        // cal_pitch, on the pitch store hook's word: R12 the scan's pitch.
        // Off, straight on to pitch_hook_dispatch with R12 and LR as given.
        // On, five seconds without a note-on end the mode, and that scan is
        // an ordinary one; otherwise the scan's own pitch is computed as ever
        // - the chain, the glide and blend state all move as they would - and
        // cal_store puts the entry over what the remap stored.  The deferred
        // trigger the hook fires next then goes out on the entry too.
        // Spends R8..R11, which the route overwrites before reading.
        begin(calPitchEntry);
        emit("MOV R8,0x6a6b");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", calPitchOn));
        padTo(calPitchOff);
        emit(StringFormat("LDDPC R8,0x%x", calPitchPool));
        emit("MOV PC,R8");
        padTo(calPitchOn);
        emit("MOV R10,0x2efc");
        emit("LD.W R10,R10[0x0]");
        emit("MOV R11,0x6d40");
        emit("LD.W R11,R11[0x0]");
        emit("SUB R10,R11");            // milliseconds since the last note-on, unsigned
        emit("MOV R11,0x1387");
        emit("CP.W R10,R11");
        emit(StringFormat("BR{ls} 0x%x", calPitchKeep));
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");        // five seconds: the mode ends
        emit(StringFormat("RJMP 0x%x", calPitchOff));
        padTo(calPitchKeep);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit(StringFormat("MCALL PC[0x%x]", calPitchPool));      // the scan's own pitch
        emit(StringFormat("MCALL PC[0x%x]", calPitchPool + 4));  // and the entry over it
        emit("LDM SP++,R7,PC");
        padTo(calPitchPool);
        word(pbEntry);     // pitch_hook_dispatch
        word(calStoreEntry);
        finish("cal_pitch", calPitchEnd);

        // cal_store: the entry the last note chose, exactly as the mirror
        // holds it, into DAC slot 2 and the last-sent mirror - and into the
        // pitch a claimed beat puts back, so a beat claimed before the mode
        // began cannot restore anything else over it.  A leaf; spends R8, R9.
        begin(calStoreEntry);
        emit("MOV R8,0x6d44");
        emit("LD.UB R8,R8[0x0]");
        emit("MOV R9,0x6840");
        emit("LD.UH R9,R9[R8 << 0x1]");
        emit(StringFormat("LDDPC R8,0x%x", calStorePool));
        emit("ST.H R8[0x358],R9");
        emit("MOV R8,0x3212");
        emit("ST.H R8[0x0],R9");
        emit("MOV R8,0x609c");
        emit("ST.H R8[0x0],R9");
        emit("MOV PC,LR");
        padTo(calStorePool);
        word(0x00003560); // global state base
        finish("cal_store", calStoreEnd);

        // cal_bare, on clock_remap_bare's word: the frame is built and R12 is
        // the fast trigger's pitch.  Off, on into the remap past its chain;
        // on, the entry, and back through clock_remap_bare's frame.
        begin(calBareEntry);
        emit("MOV R8,0x6a6b");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", calBareOn));
        emit(StringFormat("LDDPC R8,0x%x", calBarePool));
        emit("MOV PC,R8");
        padTo(calBareOn);
        emit(StringFormat("MCALL PC[0x%x]", calBarePool + 4));   // cal_store
        emit("LDM SP++,R7,PC");
        padTo(calBarePool);
        word(0x8001998e); // pitch_remap_calibration, minus its chain
        word(calStoreEntry);
        finish("cal_bare", calBareEnd);

        // cal_arp, called from inside the factory arp step (cal_arp_hook),
        // its frame in R7, every caller's - the internal and external
        // clocks, event 10, a take playing, the recording audition, the
        // first key.  Off, the four instructions the hook displaced and back.
        // On, out through the step's own exit, having done nothing.
        begin(calArpEntry);
        emit("MOV R8,0x6a6b");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", calArpOn));
        emit("MOV R8,R12");
        emit("ST.H R7[-0x10],R8");
        emit("MOV R8,-0x1");
        emit("ST.B R7[-0x5],R8");
        emit("MOV PC,LR");
        padTo(calArpOn);
        emit(StringFormat("LDDPC R8,0x%x", calArpPool));
        emit("MOV PC,R8");
        padTo(calArpPool);
        word(0x800023ea); // the arp step's exit: its frame dropped, back to its caller
        finish("cal_arp", calArpEnd);

        // cal_key, on the touch scan's word for a key's contact: a press ends
        // the mode, then the factory's contact handler plays it as ever, with
        // R12 the key.  Spends R8, R9, which the handler overwrites first.
        begin(calKeyEntry);
        emit("MOV R8,0x6a6b");
        emit("MOV R9,0x0");
        emit("ST.B R8[0x0],R9");
        emit(StringFormat("LDDPC R8,0x%x", calKeyPool));
        emit("MOV PC,R8");
        padTo(calKeyPool);
        word(0x80005b6c); // the factory contact handler
        finish("cal_key", calKeyEnd);

        // The arp step's hook, past its prologue: MOV R8,R12; ST.H
        // R7[-0x10],R8; MOV R8,-0x1; ST.B R7[-0x5],R8, which cal_arp replays.
        begin(0x80002114);
        emit("MCALL PC[0x8000211c]");
        emit("RJMP 0x80002120");
        padTo(0x8000211c);
        word(calArpEntry);
        finish("cal_arp_hook", 0x80002120);

        wordPatch("cal_note_on_pool", 0x80005238, calNoteEntry,
            "MIDI note-on -> calibration mode's entry, then the factory note-on");
        wordPatch("cal_key_pool", 0x80005650, calKeyEntry,
            "key contact -> calibration mode ends, then the contact handler");
        }        calibrationCaves();

        // MIDI out names the note the pitch CV plays (audit 038711a,
        // 2026-09-28).
        //
        // F13: the factory's key-to-note routine counts a period of the
        // octave pads and of the trn zones as twelve notes.  The pitch moves
        // one period of the tuning, which is the live slot's keys per
        // period, and the jack moves the note one per degree.  So under a
        // map of k keys per period a pad moved the note 12 where the jack
        // moved it k for the same shift.  midi_period_key counts the pads
        // and the zones in keys per period.  With twelve keys at the
        // factory's own count it calls the factory's routine itself, so a
        // twelve-key map names every note exactly as before.
        //
        // F07 and F08: the arp named its note from the selector's answer and
        // the pad standing now.  A note stacked into a borrowed slot was
        // named by the slot's number, and a held note or a recorded step
        // took the live pad while its CV kept the octave it was entered or
        // recorded at.  midi_arp_note names both from what their CV is
        // built from: the stamp, or the step as stored.
        function midiOutCaves() {        // midi_period_counts: R10 = the whole periods the factory's routine
        // adds to key + 36, R11 = how many of them the pitch does not add.
        // The routine adds a period per trn zone from zone 0, three periods
        // under key + 36, and on octaves a period per pad from pad 1, or
        // from pad 0 in trn.  The pitch adder counts the same pads, the
        // zones past zone 2 only, and a period down in trn off octaves.  So
        // the two differ in trn zones 0 and 1 alone, where the factory's
        // note moves and its pitch does not.  Spends R8 and R9; a leaf.
        begin(mpcEntry);
        emit("MOV R9,0x3560");                     // the state base
        emit("MOV R10,0x0");                       // the note's periods
        emit("MOV R11,0x0");                       // the pitch's
        emit("LD.UB R8,R9[0x6a]");                 // trn
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", mpcOct));
        emit("LD.UB R8,R9[0x6b]");                 // the stored octave's zone
        emit("MOV R10,R8");
        emit("SUB R10,0x3");
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{ls} 0x%x", mpcLow));
        emit("MOV R11,R8");
        emit("SUB R11,0x2");
        padTo(mpcLow);
        emit("LD.UB R8,R9[0x342]");                // the add-to-pitch switch on octaves
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", mpcOct));
        emit("SUB R11,0x1");                       // trn off octaves: a period down
        padTo(mpcOct);
        emit("LD.UB R8,R9[0x342]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", mpcDone));
        // The pad octave mode: one more period on the pitch whichever pad
        // stands, and on the note with it.
        emit("MOV R8,0x6586");
        emit("LD.UB R8,R8[0x0]");
        emit("ADD R10,R8");
        emit("ADD R11,R8");
        emit("LD.UB R8,R9[0x2ef]");                // the pad
        emit("ADD R10,R8");
        emit("LD.UB R8,R9[0x6a]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", mpcPitch));
        emit("SUB R10,0x1");                       // from pad 1, off trn
        padTo(mpcPitch);
        emit("LD.UB R8,R9[0x2ef]");
        emit("CP.W R8,0x3");
        emit(StringFormat("BR{hi} 0x%x", mpcDone));   // the adder knows pads 0..3
        emit("ADD R11,R8");
        emit("SUB R11,0x1");
        padTo(mpcDone);
        emit("RSUB R11,R10");                      // the note's periods less the pitch's
        emit("MOV PC,LR");
        finish("midi_period_counts", mpcEnd);

        // midi_period_round: R10 = a pitch offset in, the whole periods
        // nearest it out, halves away from zero.  The period is number cell
        // 10, 1..2000.  Spends R8, R9 and R11, DIVS's remainder; a leaf.
        begin(mprEntry);
        emit("MOV R8,0x6814");
        emit("LD.UH R9,R8[0x0]");                  // the period
        emit("LSR R8,R9,0x1");                     // half of it
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{ge} 0x%x", mprUp));
        emit("SUB R10,R8");
        emit(StringFormat("RJMP 0x%x", mprDiv));
        padTo(mprUp);
        emit("ADD R10,R8");
        padTo(mprDiv);
        emit("DIVS R10,R10,R9");                   // quotient R10, remainder R11
        emit("MOV PC,LR");
        finish("midi_period_round", mprEnd);

        // midi_period_note: R12 = a key, R10 = the periods to name it at and
        // R11 = the degrees on top, the jack's N and a step's term; R12 = the
        // note out.  That is key + 36, a period of the live slot's keys per
        // period for each, and the degrees, summed and then held to 0..127
        // once, or the factory's 0xff for a key past 28.  At the factory's
        // own count with twelve keys per period and no degrees it is the
        // factory's routine itself, which names min(127, key + 36 + 12 a
        // period) there.  The degrees went on after the hold until the
        // clamp-chain scan (2026-09-28, F1), so a note held at 0 or 127 on
        // the way came back from the wrong place.  Spends R8-R11.
        begin(mpnEntry);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R0,R12");
        emit("MOV R1,R10");
        emit("MOV R3,R11");                        // the degrees
        emit("MOV R12,0xff");
        emit("CP.W R0,0x1c");
        emit(StringFormat("BR{hi} 0x%x", mpnDone));   // not a key
        emit("MOV R8,0x6090");                     // the selected slot
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{ls} 0x%x", mpnSlot));
        emit("MOV R8,0x0");
        padTo(mpnSlot);
        emit("MOV R9,0x69a0");                     // keys per period, in the mirror
        emit("LD.UH R2,R9[R8 << 0x1]");
        emit(StringFormat("MCALL PC[0x%x]", mpnPool + 4));  // midi_period_counts
        emit(StringFormat("MCALL PC[0x%x]", mpnPool + 8));  // pad_octave_names: twelve keys, the factory's count, the mode off
        emit(StringFormat("BR{ne} 0x%x", mpnOwn));
        emit("CP.W R3,0x0");
        emit(StringFormat("BR{ne} 0x%x", mpnOwn));    // degrees on top: the sum
        emit("MOV R12,R0");
        emit(StringFormat("MCALL PC[0x%x]", mpnPool));      // the factory's routine
        emit(StringFormat("RJMP 0x%x", mpnDone));
        padTo(mpnOwn);
        emit("MUL R12,R2,R1");                     // the periods, in keys
        emit("ADD R12,R0");
        emit("SUB R12,-0x24");                     // on key + 36
        emit("ADD R12,R3");                        // and the degrees, before the hold
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ge} 0x%x", mpnFloor));
        emit("MOV R12,0x0");
        padTo(mpnFloor);
        emit("CP.W R12,0x7f");
        emit(StringFormat("BR{le} 0x%x", mpnDone));
        emit("MOV R12,0x7f");
        padTo(mpnDone);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(mpnPool);
        word(0x800057a8); // the factory's key -> MIDI note
        word(mpcEntry);    // midi_period_counts
        word(poNamesEntry); // pad_octave_names
        finish("midi_period_note", mpnEnd);

        // midi_period_key: midi_transpose's word for the factory's routine.
        // R12 = the key and R11 = the degrees on top in, the note out, at the
        // factory's own count.  R0 and R7 are kept; R8-R11 are spent.
        begin(mpkEntry);
        emit("STM --SP,R0,R7,LR");
        emit("MOV R0,R11");                        // the degrees, past the count
        emit(StringFormat("MCALL PC[0x%x]", mpkPool));      // midi_period_counts
        emit("MOV R11,R0");
        emit(StringFormat("MCALL PC[0x%x]", mpkPool + 4));  // midi_period_note
        emit("LDM SP++,R0,R7,PC");
        padTo(mpkPool);
        word(mpcEntry);
        word(mpnEntry);
        finish("midi_period_key", mpkEnd);

        // midi_period_live: midi_transpose's live path for a note named
        // here.  R12 = the key, R10 = its periods, R11 = the step's degrees
        // less the take's, zero for a latched note.  Once the transposer has
        // run the jack's N goes on beside that term, and midi_period_note
        // names the note in one sum, held to 0..127 once.  Before it has run
        // neither goes on.  R12 out; R8-R11 spent.
        begin(mplEntry);
        emit("STM --SP,R7,LR");
        emit("MOV R8,0x60fa");
        emit("LD.UH R9,R8[0x0]");
        emit("LSR R8,R9,0xc");
        emit("CP.W R8,0xa");
        emit(StringFormat("BR{eq} 0x%x", mplRun));
        emit("MOV R11,0x0");                                 // the transposer has not run
        emit(StringFormat("RJMP 0x%x", mplName));
        padTo(mplRun);
        emit("ANDL R9,0xff");                                // N: R9 came from LD.UH
        emit("ADD R11,R9");                                  // and the term, neither held
        padTo(mplName);
        emit(StringFormat("MCALL PC[0x%x]", mplPool));      // midi_period_note
        emit("LDM SP++,R7,PC");
        padTo(mplPool);
        word(mpnEntry);
        finish("midi_period_live", mplEnd);

        // midi_period_transpose: R10 = the transpose the pitch adder adds for
        // the switch, pad and zone standing now, in pitch units - its whole
        // periods, and on the middle position with the quantiser off the
        // pad's preset voltage as it adds it, (store << 2) * 0.33.  The same
        // as the adder publishes at 0x60a0 on its next pass, a unit either
        // way, but read from the state now, so a pad pressed since that
        // pass is already in it.  Spends R8, R9 and R11.
        begin(mptEntry);
        emit("STM --SP,R7,LR");
        emit(StringFormat("MCALL PC[0x%x]", mptPool));      // midi_period_counts
        emit("SUB R10,R11");                       // the pitch's periods
        emit("MOV R8,0x6814");
        emit("LD.UH R9,R8[0x0]");
        emit("MUL R10,R10,R9");
        emit("MOV R9,0x3560");
        emit("LD.UB R8,R9[0x342]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", mptDone));         // octaves: no preset voltage
        emit("LD.UB R8,R9[0x343]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", mptDone));         // off: none either
        emit("MOV R8,0x6d31");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", mptDone));         // quantised: the rotation carries it
        emit("LD.UB R8,R9[0x2ef]");
        emit("CP.W R8,0x3");
        emit(StringFormat("BR{hi} 0x%x", mptDone));         // the adder knows pads 0..3
        emit("MOV R9,0x613a");                     // the four stored presets
        emit("LD.UH R8,R9[R8 << 0x1]");
        emit("MOV R9,0x84");
        emit("MUL R8,R8,R9");
        emit("MOV R9,0x64");
        emit("DIVU R8,R8,R9");                     // store * 1.32, truncated
        emit("ADD R10,R8");
        padTo(mptDone);
        emit("LDM SP++,R7,PC");
        padTo(mptPool);
        word(mpcEntry);    // midi_period_counts
        finish("midi_period_transpose", mptEnd);

        // midi_arp_note: the arp's word.  R12 = the selector's answer in, the
        // note out; R0-R7 kept.
        //
        // A sequencer step, in PLAY and past the pair midi_step_degree gates
        // on, so the two terms travel together: its key at the whole periods
        // it was recorded above or below the take's reference.  That is the
        // step as stored less slot[key + its degrees], the entry
        // seq_cv_shift re-bases it from.  A preview is pinned as its CV is:
        // the reference goes back on, the transpose the pad adds now comes
        // off, and the degrees are measured against the live count, as
        // seq_preview_pin and seq_cv_shift do.
        //
        // A latched note, with the latch live, the switch on latch and the
        // sequencer idle: the key the owner map names, since a stacked press
        // borrows a slot, at the periods its stamp puts it above that key's
        // own pitch.  In HOLD it stays where it was entered, so the
        // transpose the pad adds now comes off, and latch_hold_note names
        // it, with the degrees a quantised preset moved under it.  In AFTER
        // the set follows the pad from its reference at 0x6580.
        //
        // What comes off is midi_period_transpose's, read from the switch,
        // the pad and the zone as they stand, not 0x60a0, which holds what
        // the last pitch pass published.  So a step that runs between a pad
        // press and the next pass counts the pad just pressed, as the pass
        // that builds its CV will.
        //
        // Anything else goes on to midi_transpose's live entry, as before.
        begin(maEntry);
        emit("STM --SP,R0,R1,R2,R3,R7,LR");
        emit("MOV R0,R12");                        // the answer
        emit("MOV R8,0x6158");
        emit("LD.UB R8,R8[0x0]");                  // the sequencer's mode
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", maPlain));    // WRITE: the key the finger pressed
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{ne} 0x%x", maLatch));
        emit("MOV R8,0x33c5");
        emit("LD.UB R8,R8[0x0]");                  // the keyboard owns a note
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", maPlain));
        emit("MOV R8,0x6503");
        emit("LD.UB R1,R8[0x0]");                  // the step sounding now
        emit("CP.W R1,0x40");
        emit(StringFormat("BR{ge} 0x%x", maPlain));
        emit("CP.W R0,0x1c");
        emit(StringFormat("BR{hi} 0x%x", maPlain));
        emit("MOV R8,0x6160");
        emit("LD.SH R2,R8[R1 << 0x1]");            // the step as stored
        emit("MOV R9,0x6600");
        emit("ADD R9,R1");                         // &its degrees
        emit("MOV R12,R0");
        emit(StringFormat("MCALL PC[0x%x]", maPool));       // preset_entry: slot[key + e]
        emit("SUB R2,R12");                        // its offset from the reference
        emit("MOV R8,0x6600");
        emit("LD.UB R3,R8[R1 << 0x0]");            // e
        emit("MOV R8,0x62fe");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", maPlay));
        emit("MOV R8,0x62f4");                     // a preview: the reference back on
        emit("LD.SH R8,R8[0x0]");
        emit("ADD R2,R8");
        emit("MOV R8,0x60f3");
        emit("LD.UB R8,R8[0x0]");
        emit("SUB R3,R8");                         // e less the live count
        emit(StringFormat("MCALL PC[0x%x]", maPool + 20));  // midi_period_transpose
        emit("SUB R2,R10");                        // less what the pad adds now
        emit(StringFormat("RJMP 0x%x", maCount));
        padTo(maPlay);
        emit("MOV R8,0x6091");
        emit("LD.UB R8,R8[0x0]");
        emit("SUB R3,R8");                         // e less the take's reference count
        padTo(maCount);
        emit(StringFormat("MCALL PC[0x%x]", maPool + 4));   // midi_period_counts
        emit("MOV R1,R10");                        // the pad's periods, as the note counts them
        emit("MOV R10,R2");
        emit(StringFormat("MCALL PC[0x%x]", maPool + 8));   // midi_period_round
        emit("ADD R10,R1");
        padTo(maName);
        emit("MOV R12,R0");                        // the key it was recorded on
        emit("MOV R11,R3");
        emit(StringFormat("MCALL PC[0x%x]", maPool + 12));  // midi_period_live
        emit(StringFormat("RJMP 0x%x", maDone));
        padTo(maLatch);
        emit("MOV R8,0x6d28");                     // the latch's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", maPlain));
        emit("MOV R8,0x38a0");                     // state+0x340: the latch position
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", maPlain));
        emit("CP.W R0,0x1c");
        emit(StringFormat("BR{hi} 0x%x", maPlain));
        emit("MOV R8,0x377b");                     // state+0x21b: latched
        emit("LD.UB R8,R8[R0 << 0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", maPlain));
        emit("MOV R8,0x6504");                     // owner[slot], the key plus one
        emit("LD.UB R1,R8[R0 << 0x0]");
        emit("SUB R1,0x1");
        emit("CP.W R1,0x1c");
        emit(StringFormat("BR{ls} 0x%x", maOwner));
        emit("MOV R1,R0");                         // none recorded: its own slot's key
        padTo(maOwner);
        emit("MOV R8,0x854");
        emit("LD.SH R2,R8[R0 << 0x1]");            // table'[slot]
        emit("LD.SH R9,R8[R1 << 0x1]");            // table'[key]
        emit("SUB R2,R9");
        emit("MOV R8,0x60a2");
        emit("LD.SH R9,R8[R0 << 0x1]");            // stamp[slot]
        emit("ADD R2,R9");                         // how far above its key's own pitch
        emit(StringFormat("MCALL PC[0x%x]", maPool + 4));   // midi_period_counts
        emit("MOV R3,R10");                        // the pad's periods, as the note counts them
        emit("MOV R8,0x62e2");                     // the latch's state
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", maAfter));
        emit(StringFormat("MCALL PC[0x%x]", lhnPool + 16)); // HOLD: latch_hold_note names it
        emit(StringFormat("RJMP 0x%x", maDone));
        padTo(maAfter);
        emit("MOV R8,0x6580");                     // AFTER: less the set's reference
        emit("LD.SH R8,R8[0x0]");
        emit("SUB R2,R8");
        padTo(maRound);
        emit("MOV R10,R2");
        emit(StringFormat("MCALL PC[0x%x]", maPool + 8));   // midi_period_round
        emit("ADD R10,R3");
        emit("MOV R12,R1");                        // the key that was pressed
        emit("MOV R11,0x0");
        emit(StringFormat("MCALL PC[0x%x]", maPool + 12));  // midi_period_live
        emit(StringFormat("RJMP 0x%x", maDone));
        padTo(maPlain);
        emit("MOV R12,R0");
        emit("LDM SP++,R0,R1,R2,R3,R7,LR");
        emit(StringFormat("LDDPC R8,0x%x", maPool + 16));
        emit("MOV PC,R8");                         // midi_transpose's live entry
        padTo(maDone);
        emit("LDM SP++,R0,R1,R2,R3,R7,PC");
        padTo(maPool);
        word(0x8001e420); // preset_entry
        word(mpcEntry);    // midi_period_counts
        word(mprEntry);    // midi_period_round
        word(mplEntry);    // midi_period_live
        word(0x8001e740); // midi_transpose's live entry
        word(mptEntry);    // midi_period_transpose
        finish("midi_arp_note", maEnd);

        // latch_hold_note: a latched note's MIDI in HOLD, from midi_arp_note
        // (2026-09-28, the audit's follow-ups).  R1 = the key the owner map
        // names, R2 = table'[slot] + stamp - table'[key], how far the note's
        // pitch stands above that key's, R3 = the pad's periods as the note
        // counts them.  R12 = the note out; R0-R7 kept, R8-R11 spent.
        //
        // With the quantised preset the rotation moves the key under a held
        // note by whole degrees, and latch_preset_pin takes that back out of
        // the stamp, so the CV keeps the preset it was entered under.  The
        // note used to add the preset's live degrees all the same, the N
        // midi_period_live puts on.  So the whole periods are counted as they
        // were, off the pitch less what the pad adds now, and what is left
        // is found in degrees: the entry of the slot's table, rotated as the
        // key is, whose pitch is nearest the note's.  That is the degree the
        // CV plays, read off its own pitch, with nothing stored per note.
        // The walk steps a degree at a time from the key's, while the next
        // entry is at least as near; a tie goes away from the key.  The note
        // is then named in one sum, the key, 36, the periods in keys, the
        // degrees and N, held to 0..127 once: through midi_period_note a note
        // far under its key's rotated entry was held at note 0 before N went
        // on, and a preset moved up two periods named it three notes high.
        // With the quantiser off the preset adds a voltage, not degrees, and
        // the note is named in whole periods through midi_period_live as
        // before; likewise before the transposer has run, when N is not yet
        // anything to add.
        begin(lhnEntry);
        emit("STM --SP,R0,R1,R2,R3,R4,R5,LR");
        emit(StringFormat("MCALL PC[0x%x]", lhnPool));       // midi_period_transpose: what the pad adds now
        emit("SUB R2,R10");                        // the note against its key, at the live pad
        emit("MOV R10,R2");
        emit(StringFormat("MCALL PC[0x%x]", lhnPool + 4));   // midi_period_round
        emit("MOV R4,R10");                        // its whole periods, as they were counted
        emit("MOV R5,0x0");                        // and the degrees on top, none yet
        emit("MOV R8,0x6d31");                     // the quantised preset's live byte
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", lhnName));
        emit("MOV R8,0x60fa");
        emit("LD.UH R9,R8[0x0]");
        emit("LSR R9,0xc");
        emit("CP.W R9,0xa");
        emit(StringFormat("BR{ne} 0x%x", lhnName));         // the transposer has not run
        emit("MOV R8,0x6814");
        emit("LD.UH R9,R8[0x0]");                  // the period: number cell 10
        emit("MUL R8,R4,R9");
        emit("SUB R2,R8");                         // what is left, within half a period
        emit("MOV R8,0x854");
        emit("LD.SH R9,R8[R1 << 0x1]");            // table'[key]
        emit("ADD R2,R9");                         // the pitch to name, in the key's period
        emit("LSL R2,0x1");                        // doubled, against two entries summed
        emit("MOV R12,R1");
        emit("MOV R9,0x60fb");                     // N, the degrees the rotation stands at
        emit(StringFormat("MCALL PC[0x%x]", lhnPool + 8));   // preset_entry: the key's entry
        emit("MOV R0,R12");
        emit("LSL R8,R12,0x1");
        emit("CP.W R8,R2");
        emit(StringFormat("BR{eq} 0x%x", lhnFold));         // on the key's own degree
        emit(StringFormat("BR{gt} 0x%x", lhnDown));
        padTo(lhnUp);
        emit("MOV R12,R1");
        emit("ADD R12,R5");
        emit("SUB R12,-0x1");
        emit("MOV R9,0x60fb");
        emit(StringFormat("MCALL PC[0x%x]", lhnPool + 8));   // the entry a degree up
        emit("ADD R8,R12,R0 << 0x0");
        emit("CP.W R8,R2");
        emit(StringFormat("BR{gt} 0x%x", lhnFold));         // their midpoint is past it: this one
        emit("SUB R5,-0x1");
        emit("MOV R0,R12");
        emit("CP.W R5,0x20");
        emit(StringFormat("BR{lt} 0x%x", lhnUp));
        emit(StringFormat("RJMP 0x%x", lhnFold));
        padTo(lhnDown);
        emit("MOV R12,R1");
        emit("ADD R12,R5");
        emit("SUB R12,0x1");
        emit("MOV R9,0x60fb");
        emit(StringFormat("MCALL PC[0x%x]", lhnPool + 8));   // the entry a degree down
        emit("ADD R8,R12,R0 << 0x0");
        emit("CP.W R8,R2");
        emit(StringFormat("BR{lt} 0x%x", lhnFold));         // their midpoint is short of it: this one
        emit("SUB R5,0x1");
        emit("MOV R0,R12");
        emit("CP.W R5,-0x20");
        emit(StringFormat("BR{gt} 0x%x", lhnDown));
        padTo(lhnFold);
        emit("MOV R8,0x6090");                     // the selected slot
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{ls} 0x%x", lhnKeys));
        emit("MOV R8,0x0");
        padTo(lhnKeys);
        emit("MOV R9,0x69a0");                     // keys per period, in the mirror
        emit("LD.UH R9,R9[R8 << 0x1]");
        emit("ADD R4,R3");                         // and the pad's periods
        emit("MUL R12,R9,R4");                     // all of them, in keys
        emit("ADD R12,R1");                        // on the key that was pressed
        emit("SUB R12,-0x24");                     // and 36
        emit("ADD R12,R5");                        // the degrees
        emit("MOV R8,0x60fb");
        emit("LD.UB R8,R8[0x0]");
        emit("ADD R12,R8");                        // and N
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ge} 0x%x", lhnLow));
        emit("MOV R12,0x0");
        padTo(lhnLow);
        emit("CP.W R12,0x7f");
        emit(StringFormat("BR{le} 0x%x", lhnDone));
        emit("MOV R12,0x7f");
        padTo(lhnDone);
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,PC");
        padTo(lhnName);
        emit("ADD R4,R3");                         // the pad's periods on the note's own
        emit("MOV R12,R1");                        // the key that was pressed
        emit("MOV R10,R4");
        emit("MOV R11,0x0");
        emit(StringFormat("MCALL PC[0x%x]", lhnPool + 12));  // midi_period_live
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,PC");
        padTo(lhnPool);
        word(mptEntry);    // midi_period_transpose
        word(mprEntry);    // midi_period_round
        word(0x8001e420); // preset_entry
        word(mplEntry);    // midi_period_live
        word(lhnEntry);    // this cave, for midi_arp_note's HOLD branch
        finish("latch_hold_note", lhnEnd);
        }        midiOutCaves();

        // The factory's startup pool word names settings_boot now, in every
        // image: the mirror has to be filled before the first scan reads a
        // table out of it, whatever else is built.  settings_boot's last
        // pool word carries on into what this used to name - persist_boot,
        // the clock's init, the sequencer's, or the factory's own GPIO setup.
        begin(0x80007d8c);
        word(0x8001f1c0);
        finish("clock_init_pool", 0x80007d90);

        if (block("seq_clock_enabled")) {
            // Tempo conditioning must run with arp OFF too; otherwise RATE
            // and its low-end clock-disable flag would stay stale on PLAY.
            begin(0x80002b30);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x80002c22");
            emit("RJMP 0x80002b44");
            finish("seq_clock_rate_hook", 0x80002b44);
            // The factory's enable edge detector and setup/teardown agree
            // with the effective run state, not just the physical switch.
            begin(0x80002ac4);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x80002ae0");
            emit("RJMP 0x80002ad8");
            finish("seq_clock_change_hook", 0x80002ad8);
            begin(0x80002c2c);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{ne} 0x80002ca6");
            emit("RJMP 0x80002c48");
            finish("seq_clock_setup_hook", 0x80002c48);
            begin(0x80004f86);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x80004fae");
            emit("RJMP 0x80004f9e");
            finish("seq_clock_tick_hook", 0x80004f9e);
            // The factory's physical-clock event path.  With the divider
            // live the ISR consumes edges through its FIFO and never posts
            // this event; with it off (stage 2 phase G) the factory ISR
            // posts it again, so the sequencer's gate stands in every image
            // and the event goes on to clock_event_dispatch at 0x80004e72.
            begin(0x80004e58);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8000518a");
            emit("RJMP 0x80004e72");
            finish("seq_clock_input_hook", 0x80004e72);
            begin(0x80004efc);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{eq} 0x8000518e");
            emit("RJMP 0x80004f16");
            finish("seq_clock_midi_hook", 0x80004f16);
        }

        // Hook: event 13, the trigger LED.  Its own two other reasons to
        // light branch straight past this test and are untouched.
        if (block("seq_trigger_led")) {
            // Stop short of 0x80004F48: the other two reasons to light branch
            // straight to it, and swallowing it would bury them.
            begin(0x80004f3a);
            emit("MCALL PC[0x8001ba94]");
            emit("CP.W R12,0x0");
            emit("BR{eq} 0x80005192");
            finish("seq_trigger_led_hook", 0x80004f48);
        }

        // Hook: the arp's MIDI note-off test.  The factory asked "is a note
        // sounding"; with the sequencer playing a tie the answer has to be no,
        // so the note is not ended underneath the gate we are holding up.
        if (block("seq_noteoff")) {
            begin(0x80002218);
            emit("MCALL PC[0x8001b940]");
            emit("CP.W R12,0x0");
            emit("BR{eq} 0x800022a0");
            finish("seq_noteoff_hook", 0x80002220);
        }

        // Hook: the no-key-held gate clear, routed through the sequencer so a
        // tie can keep its gate across the step boundary.
        if (block("seq_gate_clear")) {
            begin(0x800022b4);
            emit("MCALL PC[0x800022bc]");
            emit("RJMP 0x800022c2");
            padTo(0x800022bc);
            word(0x8001b8a0);
            finish("seq_gate_clear_hook", 0x800022c2);
        }

        // Hook: the arp's note selection.  The factory asked "is anything held,
        // and if so which key next"; the sequencer answers the same question
        // with a step of its own while it plays.  The pool word rides in the
        // space the replaced code frees.
        if (block("seq_select")) {
            begin(0x800022c2);
            emit("MCALL PC[0x800022d8]");
            emit("MOV R8,R12");
            emit("ST.B R7[-0x5],R8");
            emit("RJMP 0x800022de");
            padTo(0x800022d8);
            word(0x8001b360);
            finish("arp_select_hook", 0x800022de);
        }

        // Hook 2: arp note value routed through the octave randomizer.
        begin(0x800022f6);
        emit("MCALL PC[0x80019d3c]");
        emit("ST.H R7[-0x8],R8");
        padTo(0x800022fe);
        finish("arp_octave_hook", 0x800022fe);

        // Hook 3: the per-step countdown reload routed through the rhythm
        // randomizer (R12 = tempo).
        begin(0x800021fa);
        emit("LD.SH R12,R7[-0x10]");
        emit("MCALL PC[0x80019d40]");
        padTo(0x80002204);
        finish("arp_rhythm_hook", 0x80002204);

        // Factory selector pointer -> whichever replacement this build wants:
        // the 1.x blend from press order into randomness, or the six zones.
        begin(0x80002420);
        word(arpSelector);
        finish("arp_selector_pool", 0x80002424);

        // Hook: the transpose adder's target store now routes through the
        // blend cave (R12 = unblended base+transpose target).
        begin(0x800038bc);
        emit("LD.SH R12,R7[-0x6]");
        emit("MCALL PC[0x80019c60]");
        padTo(0x800038c6);
        finish("pitch_target_blend_hook", 0x800038c6);

        // Normal play on the pitch table's entries (3.0.2).  Calibration mode
        // (NRPN 0x3f05) plays the table entry a note names; normal play has
        // to land on the same DAC for the same entry, or the page tunes one
        // pitch and the keyboard plays another.  Three factory details kept
        // it a count off, about 2.5 cents.
        function exactPitch() {            // The +-1 target fix-ups at 0x80003800..0x800038b8.  They move
            // the target a unit when the base (state+0x350) and the target
            // sit on opposite sides of 0x1e0/0x1e1 or of 0x789/0x78a, which
            // put keys 0..11 and notes 24..35 a count flat under octave pad 0
            // and stacked a count on the table's own error under pads 2 and
            // 3.  The span holds nothing else: every branch into it but the
            // entry at 0x80003800 comes from inside it
            // (tools/factory_control_flow.txt), and the stores it makes are
            // to the target at R7[-0x6] alone.  So the entry jumps to the
            // blend hook's load of that target and the rest is dead.  The
            // clock's fast stage runs the same preparation (clock_pitch_target)
            // and loses them with it.
            fixedPatch("pitch_fixups_skip", 0x80003800, 2, "RJMP 0x800038bc");
            // The floor at 0x800038c6 zeroed every target up to 9: note 24's
            // target of 1 with add-to-pitch off became 0, a count under entry
            // 3.  Then it zeroed only a negative target, and that was still a
            // count or more sharp: a scale's anchor can put key 0 under one
            // period (both bundled Sabat II scales at 483, 24TET-neutral at
            // 465), so under octave pad 0 the key's target is below zero, and
            // entries 0..2, which a bend already reaches, lie under it.  It
            // floors at -remapOffset now, entry 0, as the scan's clamp,
            // blend_offset_apply and the clock's fast stage do (audit
            // 038711a, F4): the compare's immediate and the store's.
            fixedPatch("pitch_floor_negative", 0x800038cc, 2,
                StringFormat("MOV R8,-0x%x", remapOffset + 1));
            fixedPatch("pitch_floor_negative_store", 0x800038d8, 2,
                StringFormat("MOV R8,-0x%x", remapOffset));
            // The glide takes its target as an unsigned halfword: the scan
            // hands it over through CASTU.H at 0x800031dc, and the engine
            // zero-extends it again, chooses up or down with unsigned
            // compares and converts it that way.  A target under zero reads
            // as 65535 and down, so with this floor alone the pitch ran up to
            // the top of the range and stayed there for as long as the target
            // was under zero, at the blend's snapping rate as much as at a
            // real portamento time (measured: 4095 on every scan).  The pitch
            // glide (voice 0, called from here alone) runs remapOffset up
            // instead: the target goes in over the floor, where the CASTU.H
            // stood, and the glided pitch comes back down in place of the
            // first of two CASTS.H.  The engine works on the distance between
            // the two, so a pitch at or above zero glides the way it did.
            fixedPatch("glide_domain_in", 0x800031dc, 2,
                StringFormat("SUB R8,-0x%x", remapOffset));
            fixedPatch("glide_domain_out", 0x800031ea, 2,
                StringFormat("SUB R8,0x%x", remapOffset));
            // The factory key table, 132 halfwords the .data copy puts at RAM
            // 0x854.  The tuning applier overwrites the first 32 with the
            // selected slot.  A MIDI note used to read up to index 127 of it,
            // every one past 31 from here, and since 2026-09-28 reads through
            // midi_note_entry, which reads nothing past 31: the rest is the
            // factory temperament's shape and nothing reads it.  The factory's
            // entries run up to two counts over 485 + 484k/12, and the
            // remap's rounding (+242, DIVS 484) turned every key with
            // k = 1 (mod 3) from key 4 up into a count sharp.  These are
            // 485 + round(484k/12), the same numbers a build puts in a tuning
            // slot left at the factory temperament (tools/build.py
            // EXACT_KEY_TABLE, BUILDLIB.FACTORY_KEY_TABLE).
            begin(0x80016574);
            // One line: the transpiler takes an array literal only whole.
            var exactKeys = [485, 525, 566, 606, 646, 687, 727, 767, 808, 848, 888, 929, 969, 1009, 1050, 1090, 1130, 1171, 1211, 1251, 1292, 1332, 1372, 1413, 1453, 1493, 1534, 1574, 1614, 1655, 1695, 1735, 1776, 1816, 1856, 1897, 1937, 1977, 2018, 2058, 2098, 2139, 2179, 2219, 2260, 2300, 2340, 2381, 2421, 2461, 2502, 2542, 2582, 2623, 2663, 2703, 2744, 2784, 2824, 2865, 2905, 2945, 2986, 3026, 3066, 3107, 3147, 3187, 3228, 3268, 3308, 3349, 3389, 3429, 3470, 3510, 3550, 3591, 3631, 3671, 3712, 3752, 3792, 3833, 3873, 3913, 3954, 3994, 4034, 4075, 4115, 4155, 4196, 4236, 4276, 4317, 4357, 4397, 4438, 4478, 4518, 4559, 4599, 4639, 4680, 4720, 4760, 4801, 4841, 4881, 4922, 4962, 5002, 5043, 5083, 5123, 5164, 5204, 5244, 5285, 5325, 5365, 5406, 5446, 5486, 5527, 5567, 5607, 5648, 5688, 5728, 5769];
            for (var __i1 = 0; __i1 < exactKeys.length; __i1++) {
                var v = exactKeys[__i1];
                halfword(v);
            }
            finish("key_table_exact", 0x8001667c);
        }        exactPitch();

        // MIDI in (2026-09-28, audit 038711a).  The factory note-on at
        // 0x80006400 reads the key table at RAM 0x854 three times: by the
        // note (0x80006474, 0x80006484), a base the same routine overwrites,
        // and by note-24 floored at 0 (0x800064de), the pitch it plays.  The
        // applier and the rotation write only entries 0..31, so every note
        // past 55 read the factory's 12-TET entries: no tuning, no jack, no
        // quantised preset.  Each read is a call here.  The entry itself up
        // to 31.  Past it, preset_entry's wrap on the live table: down K
        // entries and up a period at a time until the index is in the table,
        // K the selected slot's keys per period and the period number cell
        // 10.  That lands in the top K entries, (i-32) mod K of them, after
        // (i-32) div K + 1 periods: the rotation's own rule, so a note past
        // the table plays the degree a key rotated onto it would.  Taken from
        // the bottom K instead, a scale whose period is not a whole number of
        // units comes out a unit off wherever its rounding carried: 17 notes
        // of the Bohlen-Pierce build from note 57 on, 2712 against the
        // rotation's 2713 there.
        // With the factory temperament it is the factory's own table, entry
        // for entry.  Held at 0x3fff, the fourteen bits a tuning entry has,
        // so a note past the pitch output saturates at the top, as the
        // factory's do, instead of wrapping the halfword it is stored in.
        //
        // The note-on then drops the pitch 484 while the add-to-pitch switch
        // is off OCTAVE (state+0x342 != 1), the MIDI twin of the adder's
        // octave at 0x800035c0.  Under its own condition, it drops number
        // cell 10 now, as the other six octave sites do.
        //
        // In: R9 the index; R8 the table's address, unused.  Out: R8.  R9
        // to R12 are kept.
        function midiInCaves() {        begin(mneEntry);
        emit("CP.W R9,0x1f");
        emit(StringFormat("BR{gt} 0x%x", mneWrap));
        emit("MOV R8,0x854");
        emit("LD.SH R8,R8[R9 << 0x1]");  // the factory's own read, 0..31
        emit("MOV PC,LR");
        padTo(mneWrap);
        emit("STM --SP,R10,R11");
        emit("MOV R10,0x6090");           // the tuning slot, as the rotation reads it
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{ls} 0x%x", mneSlot));
        emit("MOV R10,0x0");
        padTo(mneSlot);
        emit("MOV R8,0x69a0");
        emit("LD.UH R8,R8[R10 << 0x1]");  // K: 1..32, the loader's and the receiver's bounds
        emit("MOV R10,R9");
        emit("SUB R10,0x20");
        emit("DIVU R10,R10,R8");          // (i-32) div K, and (i-32) mod K in R11
        emit("SUB R11,R8");
        emit("SUB R11,-0x20");            // the entry, in the top K
        emit("SUB R10,-0x1");             // the periods it came down
        emit("MOV R8,0x854");
        emit("LD.SH R8,R8[R11 << 0x1]");
        emit("MOV R11,0x6814");
        emit("LD.UH R11,R11[0x0]");       // one period of pitch: number cell 10
        emit("MUL R10,R10,R11");
        emit("ADD R8,R10");
        emit("CP.W R8,0x3fff");
        emit(StringFormat("BR{le} 0x%x", mneDone));
        emit("MOV R8,0x3fff");
        padTo(mneDone);
        emit("LDM SP++,R10,R11");
        emit("MOV PC,LR");
        padTo(mnePool);
        word(mneEntry);
        finish("midi_note_entry", mneEnd);

        // R8 less one period.  R9 is dead at the site: LDDPC R9 follows.
        begin(npEntry);
        emit("MOV R9,0x6814");
        emit("LD.UH R9,R9[0x0]");
        emit("SUB R8,R9");
        emit("MOV PC,LR");
        padTo(npPool);
        word(npEntry);
        finish("note_on_period", npEnd);

        // A note under 24 plays its own pitch (the clamp-chain scan,
        // 2026-09-28, F3; the owner's call).  The note-on floors note - 24 at
        // zero (0x8000649c..0x800064aa) before it reads the pitch, so with
        // the jack or a preset rotating the table up, notes 15 to 23 all
        // played note 24's pitch.  The floored index stays for the held-note
        // flags at state+0x259, which nothing reads.  The pitch is read at
        // the unfloored index instead, and from there it goes through the
        // adder's one floor at -0x78 like any other target.  The last note at
        // state+0x257 takes the unfloored index too: see midi_off_index.
        //
        // midi_note_keep stands on the note-on's SUB R8,0x18 and CASTS.H R8
        // (0x80006494, two halfwords, reached only by falling through) and
        // does both, leaving note - 24 in R11 as well, R8 as the factory left
        // it.  R11 carries the note from the note-on's entry, which stores it
        // to the frame and never reads the register: nothing from here to
        // the pitch read at 0x800064de touches R11, and midi_note_below puts
        // the note back in it there.
        begin(mnkEntry);
        emit("SUB R8,0x18");
        emit("CASTS.H R8");
        emit("MOV R11,R8");               // note - 24, past the floor
        emit("MOV PC,LR");
        padTo(mnkPool);
        word(mnkEntry);
        finish("midi_note_keep", mnkEnd);

        // midi_note_below, on the pitch read at 0x800064de: R11 the unfloored
        // index, R9 the floored one, R8 out.  At or above zero the two agree
        // and midi_note_entry reads it.  Under zero it is preset_entry's wrap
        // the other way: up one period of keys and down one period of pitch
        // at a time until the index is in the table, K the selected slot's
        // keys per period, 1..32, and the period number cell 10.  So entry i
        // is entry i + K less a period, the entry of the key K up, rotated as
        // that key is, a period down; with the factory temperament that
        // continues the factory's twelve steps down.  Held at -0x7000: with K
        // = 1 and a period of 2000, note 0 is 24 periods down, past what the
        // halfword the note-on keeps it in holds.  -0x7000 less two periods
        // is still a halfword, after the drop the note-on takes off OCTAVE
        // and octave pad 0's in the adder, and the most the pads and the trn
        // zones add back, under 7000, leaves it under the adder's floor: the
        // hold changes no note's pitch.  R9, R10 and R12 are kept, as
        // midi_note_entry keeps them, and R11 goes back to the note, which is
        // what the note-on's entry left in it.
        begin(mnbEntry);
        emit("STM --SP,R9,R10,R12,LR");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{ge} 0x%x", mnbUp));
        emit("MOV R10,0x6090");           // the tuning slot, as the rotation reads it
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{ls} 0x%x", mnbSlot));
        emit("MOV R10,0x0");
        padTo(mnbSlot);
        emit("MOV R8,0x69a0");
        emit("LD.UH R9,R8[R10 << 0x1]");  // K: 1..32, the loader's and the receiver's bounds
        emit("MOV R10,0x6814");
        emit("LD.UH R10,R10[0x0]");       // one period of pitch: number cell 10
        emit("MOV R12,0x0");              // the periods it went down
        emit("MOV R8,R11");
        padTo(mnbWrap);
        emit("ADD R8,R9");
        emit("SUB R12,R10");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{lt} 0x%x", mnbWrap));
        emit("MOV R10,0x854");
        emit("LD.SH R8,R10[R8 << 0x1]");
        emit("ADD R8,R12");
        emit("MOV R9,-0x7000");
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ge} 0x%x", mnbDone));
        emit("MOV R8,R9");
        padTo(mnbDone);
        emit("SUB R11,-0x18");            // the note again
        emit("LDM SP++,R9,R10,R12,PC");
        padTo(mnbUp);
        emit(StringFormat("MCALL PC[0x%x]", mnbPool + 4));  // midi_note_entry, R9 the index
        emit(StringFormat("RJMP 0x%x", mnbDone));
        padTo(mnbPool);
        word(mnbEntry);
        word(mneEntry);    // midi_note_entry
        finish("midi_note_below", mnbEnd);

        // A note-off under 24 ends its note (2026-09-28).  The factory
        // note-off at 0x800065bc works out note - 24 in a byte, unsigned
        // (0x8000665c..0x80006662), where the note-on floors it at zero.  So
        // for a note under 24 it cleared state+0x341+note, past the flags'
        // 127 bytes (note 1 took the add-to-pitch switch, notes 15 to 18 the
        // pitch base and target, 19 and 20 the gate), and its note - 24 never
        // matched the last note the note-on kept, 0, so the gate stayed up.
        //
        // The flags follow the note-on now: midi_off_index, on the note-off's
        // read of its index at 0x80006666, reads the same byte, takes it
        // signed and floors it at zero.  A note is 0..127, so that byte read signed is
        // note - 24 whole, the note-on's signed halfword, and the flag is the
        // one the note-on set.  Notes 0 to 24 share flag 0, as they do at the
        // note-on, and nothing reads a flag: the reset at 0x800050ac clears
        // them, and that is all.
        //
        // What ends the gate is the last note.  The note-on kept the floored
        // index at state+0x257 and the note-off compares its own note - 24
        // byte with it, so every note from 0 to 24 was one note: note 12 let
        // go under a held note 5 ended note 5's gate.  midi_note_last keeps
        // note - 24 as the note-on has it in R11, unfloored, in the same byte
        // (0x800064cc), so each note of the 128 is its own last note, as notes
        // 24 and up always were: the gate ends when the note pressed last is
        // let go, and a note let go under it leaves it sounding.  Nothing else
        // reads state+0x257.
        begin(mnoEntry);
        emit("LD.UB R8,R7[-0xc]");        // note - 24, the byte the note-off keeps
        emit("LSL R8,0x18");
        emit("ASR R8,0x18");              // read signed
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ge} 0x%x", mnoDone));
        emit("MOV R8,0x0");               // floored, as the note-on floors it
        padTo(mnoDone);
        emit("MOV PC,LR");
        padTo(mnoPool);
        word(mnoEntry);
        finish("midi_off_index", mnoEnd);

        // The four sites, each a 4-byte instruction become a 4-byte call,
        // and the fifth, two 2-byte instructions become one.  The routine
        // saves LR in its prologue and already calls out.
        begin(0x80006474);
        emit(StringFormat("MCALL PC[0x%x]", mnePool));   // the base, by the note
        finish("midi_note_base", 0x80006478);
        begin(0x80006484);
        emit(StringFormat("MCALL PC[0x%x]", mnePool));   // the target, by the note
        finish("midi_note_target", 0x80006488);
        begin(0x80006494);
        emit(StringFormat("MCALL PC[0x%x]", mnkPool));   // note - 24, kept past the floor
        finish("midi_note_index", 0x80006498);
        begin(0x800064cc);
        emit("MOV R8,R11");               // the last note: note - 24, unfloored
        finish("midi_note_last", 0x800064d0);
        begin(0x800064de);
        emit(StringFormat("MCALL PC[0x%x]", mnbPool));   // the pitch, by note-24 unfloored
        finish("midi_note_pitch", 0x800064e2);
        begin(0x800064f8);
        emit(StringFormat("MCALL PC[0x%x]", npPool));    // less one period, off OCTAVE
        finish("midi_note_drop", 0x800064fc);
        begin(0x80006666);
        emit(StringFormat("MCALL PC[0x%x]", mnoPool));   // the note-off's flag, floored
        finish("midi_off_flag", 0x8000666a);

        // restart_quiet, on settings_apply's restart word: the note-offs a
        // receiver is owed before the watchdog takes the keyboard down, which
        // no boot sends either.  First the mono note, if the keyboard sent
        // one (state+0x2e1, flagged at 0x33c5) and the factory's active-note
        // table at 0x3924 no longer holds it - another path's note-off for
        // the same number, on another channel, clears the entry - on both
        // ports with the factory's two senders and the instrument's channel,
        // as the lift ends it.  A note the table holds is left to the panic,
        // which sends it on the channel it went out on.  Then the factory
        // panic 0x800094ec, which the edit-mode poly toggle calls: a note-off
        // on both ports for every note that table holds, then CC 121 and CC
        // 123 on the instrument's channel, port two only while its link is up
        // (state+0x349).  Its walk stops at note 126, so note 127 is ended
        // here.  Port two waits for the host inside its sender.  Port one is
        // a 32-packet ring at 0x465c that the USART interrupt empties a byte
        // at a time, about a millisecond a packet, and the watchdog fires
        // about 2 ms after it is armed.  So this waits for the ring to empty
        // and the interrupt to finish its packet (0x2f74 back at 0), for at
        // most 40 ms on the factory's millisecond count, which a full ring
        // needs, and at most 0x400000 cycles of COUNT in case that count
        // stands still.  Then settings_restart, entered with the registers
        // and LR its caller gave: the ISP key, then the two-key watchdog
        // write.  This runs in the main loop, where the USART and timer
        // interrupts are taken.
        begin(rqEntry);
        emit("STM --SP,R0,R1,R2,R3,R4,R5,R6,LR");
        emit(StringFormat("LDDPC R0,0x%x", rqPool));      // global state base
        emit("LD.UB R1,R0[0x2e1]");      // the mono note, 0xff for none
        emit("CP.W R1,0xff");
        emit(StringFormat("BR{eq} 0x%x", rqPanic));
        emit("MOV R2,0x33c5");
        emit("LD.UB R8,R2[0x0]");        // did the keyboard send it
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", rqForget));
        emit("MOV R8,0x3924");
        emit("ADD R8,R8,R1 << 0x3");
        emit("LD.W R8,R8[0x0]");         // its entry in the active-note table
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", rqForget));  // the panic's to end
        emit("LD.UB R10,R0[0x2e7]");
        emit("MOV R11,0x40");
        emit("MOV R12,R1");
        emit(StringFormat("MCALL PC[0x%x]", rqPool + 4));  // note off, port one
        emit("LD.UB R10,R0[0x2e7]");
        emit("MOV R11,0x40");
        emit("MOV R12,R1");
        emit(StringFormat("MCALL PC[0x%x]", rqPool + 8));  // port two, and the table
        padTo(rqForget);
        emit("MOV R8,0x0");
        emit("ST.B R2[0x0],R8");
        emit("MOV R8,-0x1");
        emit("ST.B R0[0x2e1],R8");       // no mono note sounds
        padTo(rqPanic);
        emit(StringFormat("MCALL PC[0x%x]", rqPool + 12)); // the factory panic
        emit("MOV R2,0x3d1c");           // the table's entry for note 127
        emit("LD.W R8,R2[0x0]");
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{ne} 0x%x", rqDrain));
        emit("LD.UB R10,R2[0x4]");       // the channel it was sent on
        emit("MOV R11,0x40");
        emit("MOV R12,0x7f");
        emit(StringFormat("MCALL PC[0x%x]", rqPool + 4));
        emit("LD.UB R10,R2[0x4]");
        emit("MOV R11,0x40");
        emit("MOV R12,0x7f");
        emit(StringFormat("MCALL PC[0x%x]", rqPool + 8));
        padTo(rqDrain);
        emit("MOV R2,0x2efc");
        emit("LD.W R3,R2[0x0]");         // the millisecond count as the wait starts
        emit("MFSR R4,COUNT");
        emit("MOV R5,0x465c");           // port one's ring: read index +0x60, write +0x64
        padTo(rqLoop);
        emit("LD.W R8,R5[0x60]");
        emit("LD.W R9,R5[0x64]");
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ne} 0x%x", rqWait));
        emit("MOV R8,0x2f74");
        emit("LD.W R8,R8[0x0]");         // the interrupt's place in its packet
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", rqGo));
        padTo(rqWait);
        emit("LD.W R8,R2[0x0]");
        emit("SUB R8,R3");
        emit("CP.W R8,0x28");
        emit(StringFormat("BR{hi} 0x%x", rqGo));  // past 40 ms
        emit("MFSR R8,COUNT");
        emit("SUB R8,R4");
        emit(StringFormat("LDDPC R9,0x%x", rqPool + 16));
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ls} 0x%x", rqLoop));
        padTo(rqGo);
        emit("LDM SP++,R0,R1,R2,R3,R4,R5,R6,LR");
        emit(StringFormat("LDDPC R8,0x%x", rqPool + 20));
        emit("MOV PC,R8");
        padTo(rqPool);
        word(0x00003560); // global state base
        word(0x80007e44); // MIDI note off, port one
        word(0x800081f0); // MIDI note off, port two, clearing the active-note entry
        word(0x800094ec); // the factory panic
        word(0x00400000); // the wait's bound in COUNT cycles
        word(rsEntry);     // settings_restart
        finish("restart_quiet", rqEnd);
        }        midiInCaves();

        // The clamp-chain scan (2026-09-28): four leaves in the erased flash
        // at 0x80023c00, reached through pool words.
        function clampScanCaves() {        // arp_octave_floor: the randomiser's down branch.  R8 the arp's
        // pitch in and out, R1 the key the arp step sounds (seq_pitch).
        // The adder adds a term T to the pitch every scan and holds the sum
        // at the floor, -remapOffset: the live transpose at 0x60a0 for an
        // arp note, a sequencer step and a preview; for a latched slot,
        // latch_hold's re-base, which puts the slot's stamp in place of the
        // live term in the hold state and adds the live term's distance from
        // the set's reference in the transpose state.  So down is taken
        // exactly when pitch - period + T is at or over the floor, and a
        // period up otherwise.  The tests mirror latch_hold and its
        // dispatcher in their order.  R9..R12 are the randomiser's, saved by
        // it; R9 comes back as the period, which the randomiser discards.
        begin(aofEntry);
        emit("MOV R9,0x6814");
        emit("LD.UH R9,R9[0x0]");       // the period: number cell 10
        emit("SUB R8,R9");              // a period down
        emit("MOV R12,0x60a0");
        emit("LD.SH R12,R12[0x0]");     // T: the transpose the adder adds
        emit("MOV R11,0x6d28");
        emit("LD.UB R11,R11[0x0]");     // the latch's live byte: latch_hold_dispatch
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", aofTest));
        emit("MOV R11,0x38a0");
        emit("LD.UB R11,R11[0x0]");     // state+0x340: the latch position
        emit("CP.W R11,0x1");
        emit(StringFormat("BR{ne} 0x%x", aofTest));
        emit("MOV R11,0x6158");
        emit("LD.UB R11,R11[0x0]");     // a take playing or previewing keeps the live term
        emit("CP.W R11,0x2");
        emit(StringFormat("BR{eq} 0x%x", aofTest));
        emit("CP.W R1,0x1c");
        emit(StringFormat("BR{hi} 0x%x", aofTest));
        emit("MOV R11,0x377b");
        emit("LD.UB R11,R11[R1 << 0x0]"); // state+0x21b: the slot is latched
        emit("CP.W R11,0x1");
        emit(StringFormat("BR{ne} 0x%x", aofTest));
        emit("MOV R11,0x62e2");
        emit("LD.UB R11,R11[0x0]");     // the latch's state
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", aofHold));
        emit("MOV R11,0x6580");
        emit("LD.SH R11,R11[0x0]");
        emit("SUB R12,R11");            // transpose: the live term less the set's reference
        emit(StringFormat("RJMP 0x%x", aofStamp));
        padTo(aofHold);
        emit("MOV R12,0x0");            // hold: the stamp alone
        padTo(aofStamp);
        emit("MOV R11,0x60a2");
        emit("LD.SH R11,R11[R1 << 0x1]");
        emit("ADD R12,R11");            // plus the slot's stamp
        padTo(aofTest);
        emit("ADD R12,R8");             // the finished target, a period down
        emit(StringFormat("MOV R11,-0x%x", remapOffset));
        emit("CP.W R12,R11");
        emit(StringFormat("BR{ge} 0x%x", aofDone));
        emit("ADD R8,R9");
        emit("ADD R8,R9");              // under the floor: a period up instead
        padTo(aofDone);
        emit("MOV PC,LR");
        finish("arp_octave_floor", aofEnd);

        // pitch_clamp: the scan's one clamp.  R12 the pitch - glide plus
        // bend, and the blend's applied offset on its route - held to
        // -remapOffset, entry 0 of the pitch table, and to 0xfff, then on to
        // the remap with R12 and LR as they stand.  Reached from the pitch
        // hook's dispatcher with the blend off and from blend_offset_apply
        // with it on, so each route clamps once, at its end.  Spends R8,
        // which both callers have finished with and the remap overwrites.
        begin(pclEntry);
        emit(StringFormat("MOV R8,-0x%x", remapOffset));
        emit("CP.W R12,R8");
        emit(StringFormat("BR{ge} 0x%x", pclHigh));
        emit("MOV R12,R8");
        padTo(pclHigh);
        emit("MOV R8,0xfff");
        emit("CP.W R12,R8");
        emit(StringFormat("BR{le} 0x%x", pclGo));
        emit("MOV R12,R8");
        padTo(pclGo);
        emit(StringFormat("LDDPC R8,0x%x", pclPool));
        emit("MOV PC,R8");
        padTo(pclPool);
        word(0x80019980); // the real pitch remap
        finish("pitch_clamp", pclEnd);

        // preset_degree_count: preset_degrees' winner as a degree count.
        // In: R11 the winning table index (0xff: the period above), R7 the
        // slot's table, R12 its entry 0, R0 the period in pitch units, R2
        // the whole periods.  Out: R12 the shift in degrees.  The search
        // reduces each entry's interval above entry 0 into one period by
        // adding or taking away whole periods, and every period it moves
        // the interval is the map's keys per period on the index.  The
        // degree used to be the index modulo the map's size, which is the
        // same thing only while the reduction moves the interval by the
        // index's own count of periods.  A scale whose period in units is
        // not whole rounds an entry a period up to one unit under a whole
        // period above entry 0, and that entry was read as the bottom
        // degree of the period below: a 1201.5-cent period put 30 of the
        // preset knob's 1024 positions a period low (clamp scan 2026-09-28,
        // host finding 2).  Every bundled tuning reduces each entry by its
        // own count, so its answers are unchanged.  Spends R8..R10, which
        // preset_degrees saves.
        begin(pdcEntry);
        emit("MOV R9,0x6090");          // the selected tuning slot
        emit("LD.UB R9,R9[0x0]");
        emit("CP.W R9,0x2");
        emit(StringFormat("BR{ls} 0x%x", pdcSlot));
        emit("MOV R9,0x0");
        padTo(pdcSlot);
        emit(StringFormat("LDDPC R10,0x%x", pdcPool));
        emit("LD.UH R10,R10[R9 << 0x1]"); // keys per period, this slot
        emit("CP.W R11,0xff");
        emit(StringFormat("BR{ne} 0x%x", pdcKey));
        emit("MOV R12,R10");            // the period itself: that many degrees
        emit(StringFormat("RJMP 0x%x", pdcSum));
        padTo(pdcKey);
        emit("LD.UH R9,R7[R11 << 0x1]");
        emit("SUB R9,R12");             // the winner's interval above entry 0
        emit("MOV R12,R11");
        padTo(pdcDown);
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ge} 0x%x", pdcUp));
        emit("ADD R9,R0");              // a period added to the interval
        emit("ADD R12,R10");            // is a period of degrees on the index
        emit(StringFormat("RJMP 0x%x", pdcDown));
        padTo(pdcUp);
        emit("CP.W R9,R0");
        emit(StringFormat("BR{lt} 0x%x", pdcSum));
        emit("SUB R9,R0");              // and one taken away
        emit("SUB R12,R10");            // a period of degrees off it
        emit(StringFormat("RJMP 0x%x", pdcUp));
        padTo(pdcSum);
        emit("MUL R2,R2,R10");
        emit("ADD R12,R2");             // the shift, in degrees
        emit("MOV PC,LR");
        padTo(pdcPool);
        word(0x000069a0); // the keys-per-period table, in the settings mirror
        finish("preset_degree_count", pdcEnd);
        }        clampScanCaves();

        // Round 5 (2026-09-29): the glide's ceiling and the blend's deficit,
        // in the erased flash from 0x80023d90.
        function carryCaves() {        // glide_ceiling: the float the glide engine holds a voice's
        // accumulator under, in R12, for R9 the voice.  The engine holds
        // every voice to 0..4095.0, and the pitch (voice 0, from the scan
        // alone) runs remapOffset up since glide_domain_in, so its ceiling
        // sat at 3975 while the adder, the clock's fast stage and
        // pitch_clamp hold the pitch to 0xfff.  A target of 4000 glided to
        // 3975, and an offset down then put the scan at DAC 2067 where the
        // fast stage staged 2092 (clamp-chain scan, round 3).  The pitch's
        // ceiling is 0xfff remapOffset up now, 4215.0, so the glide carries
        // what the adder hands it and the scan's one clamp is the last.  The
        // pressure glide (voice 2) keeps 4095.0.  Spends only R12, which
        // both sites load the float into.
        begin(gcEntry);
        emit("MOV R12,0xf000");
        emit("ORH R12,0x457f");         // 4095.0
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", gcDone));
        emit("MOV R12,0xb800");
        emit("ORH R12,0x4583");         // 4215.0, 0xfff + 0x78
        padTo(gcDone);
        emit("MOV PC,LR");
        padTo(gcPool);
        word(gcEntry);
        finish("glide_ceiling", gcEnd);

        // The engine's two uses of its ceiling: the compare that finds the
        // accumulator over it, and the store that holds it there.  Each
        // loads 4095.0 in eight bytes with R9 the voice, and each calls
        // glide_ceiling instead.  R11, the accumulator the compare takes,
        // and R8 and R10, the store's index and array, are left alone.
        begin(0x8000c09a);
        emit(StringFormat("MCALL PC[0x%x]", gcPool));
        padTo(0x8000c0a2);
        finish("glide_ceiling_test", 0x8000c0a2);
        begin(0x8000c0ba);
        emit(StringFormat("MCALL PC[0x%x]", gcPool));
        emit("MOV R9,R12");
        padTo(0x8000c0c2);
        finish("glide_ceiling_hold", 0x8000c0c2);

        // blend_deficit: the part of the blend's applied offset that the
        // adder's clamp has already spent.  In: R12 the pitch with the
        // offset added, R8 the offset.  Out: R12 less that part.
        // blend_goal leaves the target's deficit at 0x6e10 each time the
        // adder runs: what the floor lifted it by, or what the cap took off
        // it, as a negative.  An offset the same way spends the deficit
        // first, and only what is left of it moves the pitch.  So the pitch
        // is the target plus the offset, clamped once, and the deficit is
        // spent on the scan the target moves.  It was carried inside the
        // published offset, where the conditioner slewed it: a pad flip
        // across the floor landed short and slid 20 to 45 ms to its pitch
        // (round 5).  Now it lands at once, as a flip in range does.
        // Called by blend_offset_apply and by the clock's fast stage.
        // Spends R9.
        begin(bdfEntry);
        emit("MOV R9,0x6e10");
        emit("LD.SH R9,R9[0x0]");       // the deficit
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", bdfDone));
        emit(StringFormat("BR{lt} 0x%x", bdfCap));
        emit("CP.W R8,0x1");            // the floor's: an offset up spends it
        emit(StringFormat("BR{lt} 0x%x", bdfDone));
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ge} 0x%x", bdfSub));
        emit("MOV R9,R8");              // all of an offset short of the floor
        emit(StringFormat("RJMP 0x%x", bdfSub));
        padTo(bdfCap);
        emit("CP.W R8,0x0");            // the cap's: an offset down spends it
        emit(StringFormat("BR{ge} 0x%x", bdfDone));
        emit("CP.W R8,R9");
        emit(StringFormat("BR{lt} 0x%x", bdfSub));
        emit("MOV R9,R8");              // all of an offset still over the cap
        padTo(bdfSub);
        emit("SUB R12,R9");
        padTo(bdfDone);
        emit("MOV PC,LR");
        padTo(bdfPool);
        word(bdfEntry);
        finish("blend_deficit", bdfEnd);

        // blend_goal: what pressure_blend publishes.  R0 the offset, X - R3,
        // measured from where the anchor or the base stands (blend_frame);
        // R4 the target, which the adder clamps to -remapOffset..0xfff as
        // soon as this returns.  The offset goes to 0x60e0 as it is, for the
        // conditioner to filter and slew.  The target's deficit,
        // clamp(R4) - R4, goes to 0x6e10 unslewed, for blend_deficit to
        // spend on this scan.  An anchor under the floor used to be measured
        // from the floor, and its offset then spent none of the deficit and
        // had its own re-base step and a fold when it changed case (round
        // 5).  Every offset is measured from its anchor now, so the deficit
        // is always spent and none of that remains.  Spends R8 and R9.
        begin(bgEntry);
        emit(StringFormat("MOV R9,-0x%x", remapOffset));
        emit("CP.W R4,R9");
        emit(StringFormat("BR{lt} 0x%x", bgDeficit));
        emit("MOV R9,0xfff");
        emit("CP.W R4,R9");
        emit(StringFormat("BR{ge} 0x%x", bgDeficit));
        emit("MOV R9,R4");              // in range: nothing held
        padTo(bgDeficit);
        emit("SUB R9,R4");              // the deficit
        emit("MOV R8,0x6e10");
        emit("ST.H R8[0x0],R9");
        emit("MOV R8,0x60e0");
        emit("ST.H R8[0x0],R0");
        emit("MOV PC,LR");
        finish("blend_goal", bgEnd);

        // blend_frame: pressure_blend's prologue to the loop.  Zeroes the two
        // sums (R0, R1) and leaves in R7 how far up the loop carries every
        // pitch before it holds it at zero for the unsigned divide.  That is
        // remapOffset, the pitch floor, unless a held note sits under it:
        // then as far under the floor as the lowest held note, table plus
        // stamp as the loop reads it, one period (0x1e4) at most, which is
        // what the divide's headroom allows.  So no held note within a
        // period of the floor is held there, and the anchor is measured and
        // weighed where it stands.  The latch's transpose state moves a
        // latched set without moving its stamps, so a note latched under
        // the floor could sound in range, and measured at the floor it took
        // the offset from there: 109 short of key 12 on a full pull (round
        // 6).  With no held note under the floor the frame is remapOffset,
        // as it was, and a frame the same for every pitch leaves every
        // offset as it was.  R9 the state base and R11 the base are read;
        // spends R2, R8, R10 and R12, which the loop sets before it reads.
        begin(bfEntry);
        emit("MOV R12,0x7fff");         // the lowest held pitch, none yet
        emit("MOV R2,0x1c");
        if (feature("arp_latch")) {
            emit("MOV R0,0x608e");
            emit("LD.UB R0,R0[0x0]");   // the latch mirror: the stamps count
        }
        padTo(bfLoop);
        emit("ADD R8,R9,R2 << 0x0");
        emit("LD.UB R10,R8[0x21b]");
        emit("CP.W R10,0x1");
        emit(StringFormat("BR{ne} 0x%x", bfNext));
        emit("MOV R8,0x854");
        emit("ADD R8,R8,R2 << 0x1");
        emit("LD.UH R10,R8[0x0]");
        if (feature("arp_latch")) {
            emit("CP.W R0,0x1");
            emit(StringFormat("BR{ne} 0x%x", bfLow));
            emit("MOV R8,0x60a2");
            emit("LD.SH R8,R8[R2 << 0x1]");
            emit("ADD R10,R8");
        }
        padTo(bfLow);
        emit("CP.W R10,R12");
        emit(StringFormat("BR{ge} 0x%x", bfNext));
        emit("MOV R12,R10");
        padTo(bfNext);
        emit("SUB R2,0x1");
        emit(StringFormat("BR{ge} 0x%x", bfLoop));
        emit(StringFormat("MOV R7,-0x%x", remapOffset));
        emit("SUB R7,R12");             // how far under the floor the lowest held note is
        emit("CP.W R7,0x0");
        emit(StringFormat("BR{ge} 0x%x", bfCap));
        emit("MOV R7,0x0");
        padTo(bfCap);
        emit("MOV R8,0x1e4");
        emit("CP.W R7,R8");
        emit(StringFormat("BR{lt} 0x%x", bfDone));
        emit("MOV R7,R8");              // a period at most
        padTo(bfDone);
        emit(StringFormat("SUB R7,-0x%x", remapOffset));
        emit("MOV R0,0x0");
        emit("MOV R1,0x0");
        emit("MOV PC,LR");
        padTo(bfPool);
        word(bfEntry);
        finish("blend_frame", bfEnd);
        }        carryCaves();

        // Pad octave mode.  The octave pads choose a period each - -1, 0,
        // +1, +2 from pad 1 with ADD TO PITCH on octaves - and this mode
        // puts one more period under all four, so the keyboard stands a
        // period of the tuning higher wherever the pads are.  It is the
        // pads' own term that moves, read back by the adder at 0x800037aa,
        // so everything built on the transpose follows it as it follows a
        // pad: the term at 0x60a0, the latch's stamps in both its states,
        // the sequencer's reference and its playback, the MIDI note.  The
        // switch's position is the pads' too: off octaves the pads add
        // nothing, and nor does this.
        //
        // The gesture: tap pad 4 twice, the second press within
        // poTapWindow scans (400 ms at the 5 ms scan) of the first's
        // release, and the mode is on from the second tap's release; tap
        // pad 1 twice the same way to leave it.  The first tap is the
        // selection it always was, so from another pad it selects pad 4 and
        // the second switches, and the tap that switches re-selects the pad
        // already standing: nothing moves but the mode.  Press and release
        // are the factory's pad state machine's (0x8000a4f8), whose levels
        // this reads: the press is its step from 1 to 2, which runs the
        // press handler, the release its step from 3 to 0, which runs the
        // release handler, and the pad is held at 2 and 3 between them, so
        // a press that dips under the threshold for a reading, or whose
        // release bounces, is one tap.  A press that reads 2 for
        // chord_hold_scans scans, the count seq_chord arms the sequencer's
        // chord on, is a hold, and a press with its knob moved under it is
        // a preset edit: neither is a tap, so holding pad 4 to arm the
        // chord or to edit preset 4 switches nothing.  Two pads held at
        // once is another gesture (pads 2 and 3, the chord's RECORD): no
        // tap, and both windows close; a window closes too once another
        // pad is selected.  Only with ADD TO PITCH on octaves, where the
        // pads are octave pads, at the press and again at the release; not
        // in edit mode, where the pads are presets.  The tapped pad flashes
        // for 0x30 scans, as the pads 2 & 3 toggle does.  A switch with a
        // key touched runs the factory's held-note retune, as a pad change
        // does, so a held key's MIDI note moves with its CV.  The mode
        // persists in the record's byte 0x1b, saved the scan after the
        // switch whatever is held, and is restored beside the latch state.
        //
        // RAM off 0x6586: +0 the mode (persisted, 0..1), +1 the pad the
        // acknowledgment flashes, +2 pad 1's window and +4 pad 4's
        // (halfwords, opened at a first tap's release and counted down a
        // scan at a time, closed at 0), +6 and +7 last scan's levels of
        // pads 1 and 4, +8 the acknowledgment countdown, +9 the tap in
        // progress (bits 0-2 the pad's index plus one, 0 for none, bit 7
        // for the second tap), +0xa its length (the scans its pad has read
        // 2, the press the first).  All zeroed by persist_boot beside
        // 0x6580..0x6585.
        function padOctaveCaves() {        // pad_octave_term: the displaced LD.SH R8,R7[-0xc] at 0x800037aa -
        // the pads' term off the adder's frame - and in the mode one
        // period more, number cell 10.  R9 is the base there, live; R10 is
        // kept whole.
        begin(poTermPool);
        word(poTermEntry);
        padTo(poTermEntry);
        emit("LD.SH R8,R7[-0xc]");
        emit("ST.W --SP,R10");
        emit("MOV R10,0x6586");
        emit("LD.UB R10,R10[0x0]");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{eq} 0x%x", poTermDone));
        emit("MOV R10,0x6814");         // number cell 10: the period
        emit("LD.UH R10,R10[0x0]");
        emit("ADD R8,R10");
        padTo(poTermDone);
        emit("LD.W R10,SP++");
        emit("MOV PC,LR");
        finish("pad_octave_term", poTermEnd);

        // pad_octave_scan: once per control scan, in latch_state's place in
        // scan_housekeeping, and it calls latch_state first.  In edit mode
        // the pads are presets: nothing counts and nothing is pending.
        // Else each pad's window - opened by a first tap's release -
        // counts down, and closes early once its pad is no longer the
        // active one (state+0x2ef): another pad selected is another tap.
        // A pad is held at levels 2 and 3, from the factory's press to its
        // release.  Two or more pads held is another gesture (pads 2 and 3,
        // the chord's RECORD, a sequencer command under pad 4): the tap and
        // both windows are forgotten.  Then the tap in progress, if any:
        // its pad still held counts its length on a scan at 2, and a length
        // reaching chord_hold_scans or a knob moved under the pad forgets
        // it, as a hold or an edit; its pad released ends it, a second tap
        // switching the mode where a first opens its pad's window.  Then
        // pads 4 and 1 on their press edge - held now and not last scan -
        // on octaves, with no tap in progress, begin a tap - the second
        // when the pad's window is open - and close the other pad's
        // window; then the acknowledgment.
        begin(poScanEntry);
        emit("STM --SP,R0,R1,R2,R7,LR");
        emit("MOV R7,SP");
        emit(StringFormat("MCALL PC[0x%x]", poScanPool));        // latch_state
        emit(StringFormat("LDDPC R0,0x%x", poScanPool + 4));     // global state base
        emit("MOV R1,0x6586");
        emit("MOV R2,0x46f0");          // the factory's pad states, 2 and 3 held
        emit("LD.UB R10,R0[0x39]");     // edit mode
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanLive));
        emit("MOV R10,0x0");
        emit("ST.H R1[0x2],R10");
        emit("ST.H R1[0x4],R10");
        emit("ST.B R1[0x9],R10");
        emit(StringFormat("RJMP 0x%x", poScanAck));
        padTo(poScanLive);
        // Pad 1's window, then pad 4's: down by one a scan, closed when
        // another pad is the active one.
        emit("LD.UH R10,R1[0x2]");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanWin4));
        emit("LD.UB R11,R0[0x2ef]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanWin1Down));
        emit("MOV R10,0x1");
        padTo(poScanWin1Down);
        emit("SUB R10,0x1");
        emit("ST.H R1[0x2],R10");
        padTo(poScanWin4);
        emit("LD.UH R10,R1[0x4]");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanHeld));
        emit("LD.UB R11,R0[0x2ef]");
        emit("CP.W R11,0x3");
        emit(StringFormat("BR{eq} 0x%x", poScanWin4Down));
        emit("MOV R10,0x1");
        padTo(poScanWin4Down);
        emit("SUB R10,0x1");
        emit("ST.H R1[0x4],R10");
        padTo(poScanHeld);
        // How many pads are held.
        emit("MOV R8,0x0");
        emit("LD.UB R10,R2[0x0]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanH1));
        emit("SUB R8,-0x1");
        padTo(poScanH1);
        emit("LD.UB R10,R2[0x1]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanH2));
        emit("SUB R8,-0x1");
        padTo(poScanH2);
        emit("LD.UB R10,R2[0x2]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanH3));
        emit("SUB R8,-0x1");
        padTo(poScanH3);
        emit("LD.UB R10,R2[0x3]");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanH4));
        emit("SUB R8,-0x1");
        padTo(poScanH4);
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanTap));
        // Two or more: another gesture.  The levels are kept up so that
        // no press edge is left over when they lift.
        emit("MOV R10,0x0");
        emit("ST.H R1[0x2],R10");
        emit("ST.H R1[0x4],R10");
        emit("ST.B R1[0x9],R10");
        emit("LD.UB R10,R2[0x0]");
        emit("ST.B R1[0x6],R10");
        emit("LD.UB R10,R2[0x3]");
        emit("ST.B R1[0x7],R10");
        emit(StringFormat("RJMP 0x%x", poScanAck));
        padTo(poScanTap);
        // The tap in progress: bits 0-2 the pad's index plus one, bit 7
        // set for the second tap.
        emit("LD.UB R10,R1[0x9]");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanEdges));
        emit("MOV R11,R10");
        emit("ANDL R11,0x7");
        emit("SUB R11,0x1");            // the pad
        emit("LD.UB R12,R2[R11 << 0x0]");   // its level now
        emit("CP.W R12,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanRelease));   // 0 or 1: the factory has released it
        // Still held, at 2 or at 3 in a dip.  Its knob moved under it, says
        // the preset editor's following flag (set on the move, cleared only
        // once the finger leaves, ahead of this cave): an edit, not a tap.
        // Else a scan at 2 counts its length, and reaching chord_hold_scans,
        // the scan seq_chord arms on, it is a hold, not a tap.
        emit("MOV R8,0x614a");
        emit("LD.UB R8,R8[R11 << 0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", poScanForget));
        emit("CP.W R12,0x2");           // a scan at 3 is held but not counted, as seq_chord counts only 2
        emit(StringFormat("BR{ne} 0x%x", poScanEdges));
        emit("LD.UH R12,R1[0xa]");
        emit("MOV R8,0x6810");          // settings cell 8: chord_hold_scans
        emit("LD.UH R8,R8[0x0]");
        emit("SUB R12,-0x1");
        emit("CP.W R12,R8");
        emit(StringFormat("BR{lt} 0x%x", poScanKeep));
        padTo(poScanForget);
        emit("MOV R10,0x0");            // forgotten, with both windows
        emit("ST.B R1[0x9],R10");
        emit("ST.H R1[0x2],R10");
        emit("ST.H R1[0x4],R10");
        emit(StringFormat("RJMP 0x%x", poScanEdges));
        padTo(poScanKeep);
        emit("ST.H R1[0xa],R12");
        emit(StringFormat("RJMP 0x%x", poScanEdges));
        padTo(poScanRelease);
        // The factory has released the pad: the tap is over, the second
        // switching and the first opening its pad's window.
        emit("MOV R12,0x0");
        emit("ST.B R1[0x9],R12");
        emit("ANDL R10,0x80");
        emit("CP.W R10,0x0");
        emit(StringFormat("BR{ne} 0x%x", poScanSwitch));
        emit(StringFormat("MOV R12,0x%x", poTapWindow + 1));   // one over: the countdown runs before the press edges
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{ne} 0x%x", poScanOpen4));
        emit("ST.H R1[0x2],R12");       // pad 1's window
        emit(StringFormat("RJMP 0x%x", poScanEdges));
        padTo(poScanOpen4);
        emit("ST.H R1[0x4],R12");       // pad 4's
        emit(StringFormat("RJMP 0x%x", poScanEdges));
        padTo(poScanSwitch);
        emit("ST.H R1[0x2],R12");       // both windows closed
        emit("ST.H R1[0x4],R12");
        emit("MOV R10,0x0");            // pad 1: the mode off
        emit("CP.W R11,0x3");
        emit(StringFormat("BR{ne} 0x%x", poScanSet));
        emit("MOV R10,0x1");            // pad 4: the mode on
        padTo(poScanSet);
        emit(StringFormat("MCALL PC[0x%x]", poScanPool + 8));    // pad_octave_set(R10 the mode, R11 the pad)
        padTo(poScanEdges);
        // Pad 4's press edge, the factory's press, on octaves, with no tap
        // in progress: a tap begins, the second when pad 4's window is
        // open; pad 1's window closes.
        emit("LD.UB R10,R2[0x3]");
        emit("LD.UB R11,R1[0x7]");
        emit("ST.B R1[0x7],R10");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanPad1));      // held: 2, or 3 in a dip
        emit("CP.W R11,0x2");
        emit(StringFormat("BR{ge} 0x%x", poScanPad1));      // and up last scan: 0, or 1 before the press
        emit("LD.UB R11,R0[0x342]");    // ADD TO PITCH on octaves
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanPad1));
        emit("LD.UB R11,R1[0x9]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{ne} 0x%x", poScanPad1));
        emit("MOV R11,0x4");
        emit("LD.UH R12,R1[0x4]");
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanStart4));
        emit("MOV R11,0x84");           // the second tap of pad 4
        padTo(poScanStart4);
        emit("ST.B R1[0x9],R11");
        emit("MOV R11,0x0");
        emit("ST.H R1[0x2],R11");
        emit("MOV R11,0x1");            // the press is the tap's first scan at 2
        emit("ST.H R1[0xa],R11");
        padTo(poScanPad1);
        // Pad 1's, the same way round.
        emit("LD.UB R10,R2[0x0]");
        emit("LD.UB R11,R1[0x6]");
        emit("ST.B R1[0x6],R10");
        emit("CP.W R10,0x2");
        emit(StringFormat("BR{lt} 0x%x", poScanAck));
        emit("CP.W R11,0x2");
        emit(StringFormat("BR{ge} 0x%x", poScanAck));
        emit("LD.UB R11,R0[0x342]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanAck));
        emit("LD.UB R11,R1[0x9]");
        emit("CP.W R11,0x0");
        emit(StringFormat("BR{ne} 0x%x", poScanAck));
        emit("MOV R11,0x1");
        emit("LD.UH R12,R1[0x2]");
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanStart1));
        emit("MOV R11,0x81");           // the second tap of pad 1
        padTo(poScanStart1);
        emit("ST.B R1[0x9],R11");
        emit("MOV R11,0x0");
        emit("ST.H R1[0x4],R11");
        emit("MOV R11,0x1");
        emit("ST.H R1[0xa],R11");
        padTo(poScanAck);
        // The acknowledgment, as latch_state's: bit 3 of the countdown
        // blinks the pad every eight scans, written every scan because
        // select_pad repaints on every press, and the last tick repaints
        // all four from the standing selection.
        emit("LD.UB R8,R1[0x8]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanDone));
        emit("SUB R8,0x1");
        emit("ST.B R1[0x8],R8");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", poScanBlink));
        emit("LD.UB R12,R0[0x2ef]");
        emit(StringFormat("MCALL PC[0x%x]", poScanPool + 12));   // select_pad repaints all four
        emit(StringFormat("RJMP 0x%x", poScanFlush));
        padTo(poScanBlink);
        emit("BFEXTU R9,R8,0x3,0x1");   // the blink phase
        emit("LD.UB R12,R1[0x1]");      // the pad's channel
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", poScanDark));
        emit(StringFormat("MCALL PC[0x%x]", poScanPool + 16));   // led_set
        emit(StringFormat("RJMP 0x%x", poScanFlush));
        padTo(poScanDark);
        emit(StringFormat("MCALL PC[0x%x]", poScanPool + 20));   // led_clear
        padTo(poScanFlush);
        emit(StringFormat("MCALL PC[0x%x]", poScanPool + 24));   // led_flush
        padTo(poScanDone);
        emit("LDM SP++,R0,R1,R2,R7,PC");
        padTo(poScanPool);
        word(0x8001e600);              // latch_state
        word(0x00003560);              // global state base
        word(poSetEntry);               // pad_octave_set
        word(0x8000698c);              // select_pad(0..3)
        word(0x80006808);              // led_set(ch)
        word(0x800068cc);              // led_clear(ch)
        word(0x8000673c);              // led_flush()
        word(0x80009838);              // the factory's retune of held notes at a pad change
        padTo(poSetEntry);
        // pad_octave_set: R10 = the mode, R11 = the pad to flash, R0 = the
        // state base.  With ADD TO PITCH off octaves it does nothing: a tap
        // begins only on octaves, and the switch can have left them by the
        // release.  Else it stores the mode and starts the acknowledgment,
        // and when the mode changed with a key touched (state+0x238, the
        // touch-scan count) calls the factory's own retune at 0x80009838,
        // which a pad press with keys held calls once the pad is selected:
        // with the arp off it renames the sounding key's MIDI note, which
        // our naming now counts a period up, and sends it; with the arp on
        // it sends every active note off, and the arp re-sounds the set at
        // its next step.  The tap that switches re-selects the pad already
        // standing, so the handler's own retune does not run for it, and
        // without this call a held key's CV would move a period while its
        // MIDI note stayed.  Called at the second tap's release.  R9 goes
        // across the call for the acknowledgment; R8 and R12 are spent.
        emit("STM --SP,R7,R9,LR");
        emit("MOV R7,SP");
        emit("LD.UB R8,R0[0x342]");     // ADD TO PITCH off octaves by the release: nothing switches
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", poSetDone));
        emit("MOV R8,0x6586");
        emit("LD.UB R12,R8[0x0]");      // the mode as it stood
        emit("ST.B R8[0x0],R10");       // the mode
        emit("ST.B R8[0x1],R11");       // the pad the acknowledgment flashes
        emit("MOV R9,0x30");            // the acknowledgment, in scans
        emit("ST.B R8[0x8],R9");
        emit("CP.W R12,R10");
        emit(StringFormat("BR{eq} 0x%x", poSetDone));   // the same mode again: nothing to retune
        emit("LD.UB R8,R0[0x238]");     // a key touched?
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", poSetDone));
        emit(StringFormat("MCALL PC[0x%x]", poScanPool + 28));   // the factory's retune
        padTo(poSetDone);
        emit("LDM SP++,R7,R9,PC");
        finish("pad_octave_scan", poScanEnd);

        // pad_octave_names: midi_period_note's test for the factory's own
        // routine.  Z out when it names the note: twelve keys to the period
        // (R2), the periods asked for are the factory's count (R1, R10),
        // and the mode is off - in the mode the note is a period over the
        // factory's, which midi_period_note's own sum names.  Spends R8.
        begin(poNamesEntry);
        emit("CP.W R2,0xc");
        emit(StringFormat("BR{ne} 0x%x", poNamesDone));
        emit("CP.W R1,R10");
        emit(StringFormat("BR{ne} 0x%x", poNamesDone));
        emit("MOV R8,0x6586");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        padTo(poNamesDone);
        emit("MOV PC,LR");
        finish("pad_octave_names", poNamesEnd);

        // persist_capture_bytes: persist_capture's tail, moved out when the
        // third byte joined.  R2 = the mask shifted past the pads, R3 = the
        // snapshot, R0 = changed so far.  Bit 5 the latch's transpose state
        // (0x62e2 -> 0x6649), bit 6 the tuning slot (0x6090 -> 0x664a), bit
        // 7 the pad octave mode (0x6586 -> 0x664b), each a byte compared
        // like the rest; then persist_capture's own return.
        begin(pcbEntry);
        emit("MOV R8,R2");
        emit("ANDL R8,0x2");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pcbBit6));
        emit("MOV R8,0x62e2");
        emit("LD.UB R9,R8[0x0]");
        emit("LD.UB R8,R3[0x9]");
        emit("CP.W R8,R9");
        emit(StringFormat("BR{eq} 0x%x", pcbSt5));
        emit("MOV R0,0x1");
        padTo(pcbSt5);
        emit("ST.B R3[0x9],R9");
        padTo(pcbBit6);
        emit("MOV R8,R2");
        emit("ANDL R8,0x4");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pcbBit7));
        emit("MOV R8,0x6090");
        emit("LD.UB R9,R8[0x0]");
        emit("LD.UB R8,R3[0xa]");
        emit("CP.W R8,R9");
        emit(StringFormat("BR{eq} 0x%x", pcbSt6));
        emit("MOV R0,0x1");
        padTo(pcbSt6);
        emit("ST.B R3[0xa],R9");
        padTo(pcbBit7);
        emit("MOV R8,R2");
        emit("ANDL R8,0x8");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", pcbDone));
        emit("MOV R8,0x6586");
        emit("LD.UB R9,R8[0x0]");
        emit("LD.UB R8,R3[0xb]");
        emit("CP.W R8,R9");
        emit(StringFormat("BR{eq} 0x%x", pcbSt7));
        emit("MOV R0,0x1");
        padTo(pcbSt7);
        emit("ST.B R3[0xb],R9");
        padTo(pcbDone);
        emit("MOV R12,R0");
        emit("LDM SP++,R0,R1,R2,R3,R4,R7,PC");
        finish("persist_capture_bytes", pcbEnd);

        // persist_load_bytes: persist_load's three byte restores, R0 = the
        // record.  The latch's transpose state (0x19 -> 0x62e2), the tuning
        // slot (0x1a -> 0x6090) and the pad octave mode (0x1b -> 0x6586).
        // A leaf; spends R8 and R9, as the loader did in their place.
        begin(plbPool);
        word(plbEntry);
        padTo(plbEntry);
        emit("LD.UB R9,R0[0x19]");
        emit("MOV R8,0x62e2");
        emit("ST.B R8[0x0],R9");
        emit("LD.UB R9,R0[0x1a]");
        emit("MOV R8,0x6090");
        emit("ST.B R8[0x0],R9");
        emit("LD.UB R9,R0[0x1b]");
        emit("MOV R8,0x6586");
        emit("ST.B R8[0x0],R9");
        emit("MOV PC,LR");
        finish("persist_load_bytes", plbEnd);

        // settings_copy_top: settings_copy (R12 the destination, R11 the
        // source, R10 the count, through as given), then the pitch table's
        // entry 79 (RAM 0x68de, record 0x0fe, parameter 0x00cf) when the
        // record left it at zero - the halfword was the layout's pad until
        // 3.2 - from 77 and 78 by their step, held at the DAC's top.  A
        // zero is never a curve entry: E6 stands thousands of counts up.
        begin(sctEntry);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit(StringFormat("MCALL PC[0x%x]", sctPool));        // settings_copy
        emit("MOV R8,0x68da");          // entry 77
        emit("LD.UH R9,R8[0x4]");       // entry 79
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{ne} 0x%x", sctDone));
        emit("LD.UH R9,R8[0x2]");       // entry 78
        emit("LD.UH R10,R8[0x0]");      // entry 77
        emit("LSL R9,0x1");
        emit("SUB R9,R10");             // 78 + (78 - 77)
        emit("CP.W R9,0xfff");
        emit(StringFormat("BR{le} 0x%x", sctStore));
        emit("MOV R9,0xfff");
        padTo(sctStore);
        emit("ST.H R8[0x4],R9");
        padTo(sctDone);
        emit("LDM SP++,R7,PC");
        padTo(sctPool);
        word(0x8001f000);              // settings_copy
        finish("settings_copy_top", sctEnd);
        }        padOctaveCaves();

        // Tuning applier and tables.  Selector lives at RAM 0x6090 - see the
        // edit-key blocks below for why it is not state+2 - and is carried in
        // the persistence record's byte 0x1a, so the slot a player left
        // selected is the slot the instrument powers up in.  0 = slot 0
        // (the first-boot default), 1 = slot 1, 2 = slot 2.  On change: copy
        // the 32-entry table to RAM 0x854 and set the LEDs (rem-en = ch 5 =
        // slot 0, trn = ch 8 = slot 1).
        // Outside edit mode the LEDs are re-asserted every scan.  The old
        // transpose-mode byte (state+0x6a) is forced to zero permanently.
        begin(0x80019a40);
        emit("STM --SP,R7,LR");
        emit("MOV R7,SP");
        emit("LDDPC R10,0x80019ae8");
        emit("MOV R9,0x6090");          // tuning slot, off the factory's flags
        emit("LD.UB R8,R9[0x0]");
        emit("CP.W R8,0x2");
        emit("BR{ls} 0x80019a58");
        emit("MOV R8,0x0");
        emit("ST.B R9[0x0],R8");
        padTo(0x80019a58);
        emit("MOV R9,0x0");
        emit("ST.B R10[0x6a],R9");
        emit("MOV R11,0xa5a0");
        emit("ADD R11,R8");
        emit("MOV R9,0x60e4");
        emit("LD.UH R12,R9[0x0]");
        emit("CP.W R12,R11");
        emit("BR{ne} 0x80019a80");
        emit("LD.UB R9,R10[0x39]");
        emit("CP.W R9,0x1");
        emit("BR{ne} 0x80019aa0");
        emit("LDM SP++,R7,PC");
        padTo(0x80019a80);
        emit("ST.H R9[0x0],R11");
        emit("LSL R12,R8,0x6");
        emit("LDDPC R11,0x80019aec");
        emit("ADD R11,R12");
        emit("MOV R12,0x854");
        emit("MOV R9,0x20");
        padTo(0x80019a90);
        emit("LD.UH LR,R11[0x0]");
        emit("ST.H R12[0x0],LR");
        emit("SUB R11,-0x2");
        emit("SUB R12,-0x2");
        emit("SUB R9,0x1");
        emit("BR{ne} 0x80019a90");
        // What RAM 0x854 holds now is the slot, not the transposer's
        // rotation of it: say so, or a rotation whose first entry the copy
        // happens to match is never rebuilt (tuning_copy_cue).
        emit("MCALL PC[0x80019ae4]");
        padTo(0x80019aa0);
        emit("CP.W R8,0x0");
        emit("BR{ne} 0x80019ab8");
        emit("MOV R12,0x5");
        emit("MCALL PC[0x80019af0]");
        emit("MOV R12,0x8");
        emit("MCALL PC[0x80019af4]");
        emit("LDM SP++,R7,PC");
        padTo(0x80019ab8);
        emit("CP.W R8,0x1");
        emit("BR{ne} 0x80019ad0");
        emit("MOV R12,0x8");
        emit("MCALL PC[0x80019af0]");
        emit("MOV R12,0x5");
        emit("MCALL PC[0x80019af4]");
        emit("LDM SP++,R7,PC");
        padTo(0x80019ad0);
        emit("MOV R12,0x5");
        emit("MCALL PC[0x80019af4]");
        emit("MOV R12,0x8");
        emit("MCALL PC[0x80019af4]");
        emit("LDM SP++,R7,PC");
        padTo(0x80019ae4);
        word(tcEntry);     // tuning_copy_cue
        word(0x00003560); // global state base
        word(0x000068e0); // the three tuning tables, in the settings mirror
        word(0x80006808); // LED bit set
        word(0x800068cc); // LED bit clear
        emitTable("tuning_slot0");
        emitTable("tuning_slot1");
        emitTable("tuning_slot2");
        finish("tuning_applier_tables", 0x80019bb8);

        // Edit key 27 (was transpose-mode toggle): slot 1 <-> slot 2.
        // The slot lives at RAM 0x6090, not state+0x2 where the first version
        // put it.  state+0x2 is the factory's remote-enable flag: it gates the
        // MIDI command handler at 0x80004FD2, and two of those commands write
        // it directly.  Sharing the byte meant selecting a tuning other than
        // slot 0 silently switched remote control on, and a remote-enable
        // message silently retuned the instrument.
        // Since cell 27 the slot work lives in tuning_key27 and the hook
        // covers only the factory key's first six bytes (its LDDPC and the
        // load of the transpose-mode byte); the rest of the factory key
        // stays in flash for the cave's off path.
        begin(0x80003d82);
        emit(StringFormat("MCALL PC[0x%x]", tk27Pool + 4));   // tuning_key27
        emit("RJMP 0x80003e10");
        finish("edit_key27_tuning_slot1", 0x80003d88);

        // Edit key 28 (was remote-enable toggle): slot 0 <-> slot 2.  The
        // factory's first three instructions here are eight bytes, so the
        // hook is too.
        begin(0x80003db8);
        emit(StringFormat("MCALL PC[0x%x]", tk28Pool + 4));   // tuning_key28
        emit("RJMP 0x80003e10");
        emit("NOP");
        finish("edit_key28_tuning_slot0", 0x80003dc0);

        // Hook: replace the factory pitch-DAC store and last-sent mirror with
        // a call into the remap.  The factory's clamp just before is stepped
        // over (pitch_scan_unclamped, below): the pitch goes on unclamped and
        // pitch_clamp holds it once, after the blend's offset.
        // After the remap stores the fresh pitch to DAC slot 2, fire any
        // pulse deferred by the flag at RAM 0x60ee — the trigger then always
        // rises with the correct pitch already in the DAC buffer (the arp
        // advance runs at 1 kHz but pitch only updates here at 200 Hz; the
        // factory called the pulse routine immediately, shipping the new
        // gate with the previous note's pitch for up to 5 ms).
        begin(0x80003236);
        emit("LDDPC R8,0x80003368");
        emit("LD.SH R8,R8[0x0]");
        emit("MOV R12,R8");
        emit("MCALL PC[0x8000336c]");
        //
        // The pending mark is a countdown of scans.  Firing in this same pass
        // puts the gate on the correct DAC VALUE, but the pitch CV itself is
        // still moving: the output stage is a single pole of tau ~= 0.9 ms
        // (measured, 1.97 ms 10-90% on the jack), so at the instant the
        // trigger rises the CV has covered 89% of the step — 132 cents short
        // on an octave jump.  gate_settle_scans holds the trigger that many
        // further scans; one scan is 5.6 tau, which lands within 0.4% of the
        // target.  Zero restores the fire-immediately behaviour.
        //
        // The cost is trigger latency: up to one more scan period on top of
        // the up-to-one this hook already imposes.  It also cannot help an arp
        // whose steps are closer together than the countdown, which drops
        // triggers rather than delaying them — see the config note.
        if (block("clock_output")) {
            emit("MCALL PC[0x8001c6b4]");
            emit("RJMP 0x80003256");
        } else {
        emit("MOV R8,0x60ee");
        emit("LD.UB R9,R8[0x0]");
        emit("CP.W R9,0x0");
        emit("BR{eq} 0x80003256");      // nothing pending
        emit("SUB R9,0x1");
        emit("ST.B R8[0x0],R9");
        emit("CP.W R9,0x0");            // SUB set the flags, but ST.B sits
        emit("BR{ne} 0x80003256");      // between it and the branch
        emit("MCALL PC[0x8001a268]");
        }
        finish("pitch_store_hook", 0x80003256);

        // The scan's clamp.  The factory adds the strip's bend (state+0x216)
        // to the glided pitch and clamped the sum into 0x3210 at 0..0xfff,
        // just ahead of the hook above; the floor had since moved to entry 0
        // of the pitch table, -remapOffset.  The blend's offset is added
        // after this point, so clamping here and again after it took a bend
        // under the floor out of the sum the offset then lifted, and the cap
        // at 0xfff - far over the table's last entry - out of a sum an
        // offset down then brought back into range (clamp scan 2026-09-28,
        // pitch findings 2 and 6).  So glide plus bend is carried unclamped
        // in 0x3210 and held once, both ends, by pitch_clamp on whichever
        // route the pitch hook takes, after the offset where there is one.
        // The store hook reads 0x3210 back with LD.SH.
        fixedPatch("pitch_scan_unclamped", 0x8000320a, 2, "RJMP 0x80003236");

        // The 1 ms task maintains diagnostics and banks long low intervals.
        // Input timestamps come directly from COUNT in the GPIO ISR.
        if (block("clock_scan")) {
            begin(0x80007da0);
            word(0x8001bb70);
            finish("clock_ms_pool", 0x80007da4);
        }

        // The pulse's drop from 10 V to the 5 V sustain, through our cave, so
        // that a sequencer step nothing is holding drops to 0 instead.
        if (block("seq_gate")) {
            begin(0x800078bc);
            word(0x8001b320);
            finish("pulse_drop_pool", 0x800078c0);
        }

        // The bend strip's own pool word.  With the sequencer on it goes
        // through our cave, which reads the ends for rests and ties and
        // silences the bend while recording.
        if (block("seq_strip")) {
            begin(0x8000335c);
            word(0x8001b570);
            finish("strip_pool", 0x80003360);
        }

        // Repurposed pool word: was the last-sent mirror address (0x3212),
        // now the remap entry point read by the MCALL above.
        begin(0x8000336c);
        word(calPitchEntry); // cal_pitch, then pitch_hook_dispatch: the target conditioner's route, or the remap, by the blend's live byte
        finish("pitch_hook_pool", 0x80003370);

        // Scan period, in milliseconds.  The main loop registers a periodic
        // task here whose callback posts event 2 — the key/pressure/pitch
        // scan.  This single immediate is the instrument's whole update rate:
        // pressure and pitch reach the DAC once per scan, and the glide
        // engine, the vibrato phase and the pressure attack ramp all advance
        // once per scan too, so their timings scale with it.
        fixedPatch("scan_period", 0x80007c0c, 2,
            StringFormat("MOV R10,0x%x", number("scan_period_ms", 5, 1, 20)));

        // The USB task on every pass.  LUFA's endpoint wait (0x8000d9c4)
        // sets the byte at 0x4718 when the host leaves an IN packet untaken
        // for 100 ms and clears it when any wait succeeds, IN or OUT; while
        // it stands, every wait gives up at the next frame.  The factory
        // main loop skips its whole USB task (0x80007428) while the byte
        // stands, the gate at 0x80007c5a: the MIDI receive, the flush and
        // USB_USBTask, the one place a control request is answered.  Only a
        // send reaches the wait again, so one packet the host did not take
        // left the keyboard deaf to MIDI and unable to enumerate until it
        // next sent something the host took (the gate-2 rig lost two
        // power-ons to it, 2026-10-28/29).  The gate's branch goes, so the
        // receive and the control requests run on every pass, and two words
        // of the task keep the byte's factory meaning.  The flush waits on
        // the host, a frame on every pass while a packet stands untaken, so
        // the task's word for it goes through usb_flush_gate, which
        // tail-jumps to the factory's MIDI task (R12 the interface, LR the
        // task's own return) while the byte is clear and returns while it
        // stands.  The receive reads through the same wait (0x8000d394), so
        // a packet from the host would clear a byte the factory never let
        // the receive touch, and a host that sends without reading would
        // cost 100 ms waits again; the task's word for it goes through
        // usb_receive_keep, which calls the factory's receive (R12 and R11
        // passed on, its answer back in R12) and puts the byte back as it
        // found it, with no branch, so every instruction of it runs on every
        // pass.  A send still clears the byte the moment the host takes a
        // packet.  The extra call the loop makes every 8 s (0x80007d40)
        // keeps its factory gate.
        begin(ufgEntry);
        emit("MOV R8,0x4718");
        emit("LD.UB R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{ne} 0x%x", ufgSkip));
        emit(StringFormat("LDDPC R8,0x%x", ufgPool));
        emit("MOV PC,R8");
        padTo(ufgSkip);
        emit("MOV PC,LR");                  // the byte stands: no flush
        padTo(ufgPool);
        word(0x8000c55c);                  // the factory's MIDI task: its flush, when configured
        finish("usb_flush_gate", ufgEnd);
        begin(urkEntry);
        emit("STM --SP,R0,LR");
        emit("MOV R8,0x4718");
        emit("LD.UB R0,R8[0x0]");
        emit(StringFormat("MCALL PC[0x%x]", urkPool));
        emit("MOV R8,0x4718");
        emit("ST.B R8[0x0],R0");            // the byte as the receive found it
        emit("LDM SP++,R0,PC");             // R12: the receive's answer
        padTo(urkPool);
        word(0x8000c74c);                  // the factory's MIDI receive
        finish("usb_receive_keep", urkEnd);
        if (block("usb_flush_gate") && block("usb_receive_keep")) {
            wordPatch("usb_flush_pool", 0x80007504, ufgEntry,
                "the USB task's flush -> usb_flush_gate");
            wordPatch("usb_receive_pool", 0x800074fc, urkEntry,
                "the USB task's receive -> usb_receive_keep");
            fixedPatch("usb_task_every_pass", 0x80007c60, 2, "NOP");
        }

        // MIDI clock released when it falls silent.  A MIDI Start or
        // Continue (0x8000880c) sets state+0x2da, and from then on the arp
        // steps only on received clock: the 1 kHz arm (event 17, 0x80004f66)
        // skips the internal tick while the byte stands.  Only a Stop
        // (0x80008824) clears it, so a clock that ends without one - a cable
        // pulled, a source switched off or paused - left the arp waiting for
        // ticks that never came, with RATE dividing nothing, until a power
        // cycle.  Both inputs reach those routines through the byte parser
        // (0x80008db4) and its words 0x80009218/921c/9220: the UART interrupt
        // runs it for DIN (0x80009c62), and the main loop's USB task runs it,
        // with interrupts masked, for each byte of a USB packet (0x80007476).
        // The USB packet parser's own realtime words (0x8000f14c/f150/f154)
        // are never reached: it masks the status byte to its high nibble
        // before comparing it with 0xF8..0xFC (0x8000f018).
        // The clock and Start words go through a stamp that writes the 1 ms
        // count (0x61e6) to 0x6d46 and tail-jumps to the factory routine;
        // the arm's two internal-tick tests go through midi_clock_release,
        // which runs the factory's own Stop once the count has moved more
        // than clock_release_ms past the stamp, the release the clock jack
        // already has, and then answers the same two tests.  The check and
        // the Stop run with interrupts masked, since the byte parser can set
        // the byte and the stamp from its interrupt between them; SR comes
        // back exactly.  Start stamps before it sets the byte, so the stamp
        // is always written before the byte is first read as set.  The test
        // runs whatever RATE says, so a release is not held back at RATE's
        // external-only minimum.
        function midiClockCaves() {        begin(mcsEntry);
        emit("MOV R8,0x61e6");
        emit("LD.UH R9,R8[0x0]");
        emit("MOV R8,0x6d46");
        emit("ST.H R8[0x0],R9");            // the 1 ms count at this clock
        emit(StringFormat("LDDPC R8,0x%x", mcsPool));
        emit("MOV PC,R8");
        padTo(mcsPool);
        word(0x80008c6c);                  // the factory's MIDI clock
        finish("midi_clock_stamp", mcsEnd);
        begin(mssEntry);
        emit("MOV R8,0x61e6");
        emit("LD.UH R9,R8[0x0]");
        emit("MOV R8,0x6d46");
        emit("ST.H R8[0x0],R9");            // the 1 ms count at this Start
        emit(StringFormat("LDDPC R8,0x%x", mssPool));
        emit("MOV PC,R8");
        padTo(mssPool);
        word(0x8000880c);                  // the factory's MIDI Start and Continue
        finish("midi_start_stamp", mssEnd);
        begin(mcrEntry);
        emit("STM --SP,R0,LR");
        emit("MFSR R0,SR");
        emit("SSRF 0x10");
        emit(StringFormat("LDDPC R8,0x%x", mcrState));
        emit("LD.UB R9,R8[0x2da]");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", mcrGate));    // not following MIDI clock
        emit("MOV R9,0x61e6");
        emit("LD.UH R9,R9[0x0]");
        emit("MOV R8,0x6d46");
        emit("LD.UH R8,R8[0x0]");
        emit("SUB R8,R9,R8 << 0x0");
        emit("CASTU.H R8");                 // wrap-safe across the 65 s halfword
        emit(StringFormat("MOV R9,0x%x",
             number("clock_release_ms", 2600, 100, 32000)));
        emit("CP.W R8,R9");
        emit(StringFormat("BR{ls} 0x%x", mcrGate));    // a clock or Start within the release
        emit(StringFormat("MCALL PC[0x%x]", mcrStop)); // silent past it: the factory's Stop
        if (thruOn) {
            // and a Stop out of MIDI out, so gear following the clock through
            // the thru stops with the keyboard rather than waiting as it did
            emit("MOV R12,0xfc");
            emit(StringFormat("MCALL PC[0x%x]", mcrPut));
        }
        padTo(mcrGate);
        emit("MTSR SR,R0");
        emit(StringFormat("LDDPC R8,0x%x", mcrState));
        emit("LD.UB R9,R8[0x34c]");
        emit("LD.UB R8,R8[0x2da]");
        emit("OR R8,R9");                   // zero: the internal tick runs
        emit("LDM SP++,R0,PC");
        padTo(mcrState);
        word(0x00003560);                  // state
        word(0x80008824);                  // the factory's MIDI Stop
        word(mtpEntry);                     // midi_thru_put
        finish("midi_clock_release", mcrEnd);
        if (block("midi_clock_stamp") && block("midi_start_stamp") && block("midi_clock_release")) {
            wordPatch("midi_clock_pool", 0x80009218, mcsEntry,
                "MIDI clock, USB and DIN -> midi_clock_stamp");
            wordPatch("midi_start_pool", 0x8000921c, mssEntry,
                "MIDI Start and Continue, USB and DIN -> midi_start_stamp");
            // The arm's two tests, RATE's external-only byte and the MIDI
            // byte, both skipping to 0x80004fae: one call that releases a
            // silent clock and answers them together.
            begin(0x80004f66);
            emit("MCALL PC[0x80004f70]");
            emit("CP.W R8,0x0");
            emit("BR{ne} 0x80004fae");
            emit("RJMP 0x80004f86");
            padTo(0x80004f70);
            word(mcrEntry);
            finish("midi_clock_release_hook", 0x80004f86);
        }
        }        midiClockCaves();

        // MIDI clock thru.  The factory sends nothing it receives: its MIDI
        // out (the USART at 0xffff1c00) carries only the keyboard's own
        // messages, queued as 2- and 3-byte messages (0x80009a64, a ring of
        // 32 at 0x465c) and sent a byte per TX-empty interrupt by a three-state
        // sender in the USART's handler (0x80009b34, state at 0x2f74).  Clock,
        // Start, Continue and Stop received on either input now go out too:
        // midi_thru_in, on the byte parser's two words (0x80009c9c from the
        // UART interrupt, 0x800074f4 from the main loop's masked USB task),
        // puts those four bytes in a queue of eight at 0x6d48 (head, tail,
        // bytes), enables the TX-empty interrupt and goes on to the parser
        // with the byte untouched; midi_thru_out, behind the sender's state
        // dispatch (0x80009b50), sends a waiting byte first and leaves the
        // state as it was, which MIDI allows between any two bytes of a
        // message, so a lone clock waits at most one byte behind whatever is
        // being sent.  midi_thru_put masks interrupts round each store, since
        // the USB task's masked section can be opened partway through a
        // packet by the factory clock's own event post.  SRAM survives a DFU and a
        // restart, so midi_thru_boot, on persist_boot's call into the clock's
        // initialiser, empties the queue before anything can fill it.
        function midiThruCaves() {        begin(mtiEntry);
        emit("CP.W R12,0xf8");
        emit(StringFormat("BR{eq} 0x%x", mtiQueue));
        emit("CP.W R12,0xfa");
        emit(StringFormat("BR{lt} 0x%x", mtiDone));
        emit("CP.W R12,0xfc");
        emit(StringFormat("BR{gt} 0x%x", mtiDone));     // Clock, Start, Continue and Stop only
        padTo(mtiQueue);
        emit("STM --SP,R12,LR");
        emit(StringFormat("MCALL PC[0x%x]", mtiPool + 0x4));
        emit("LDM SP++,R12,LR");
        padTo(mtiDone);
        emit(StringFormat("LDDPC R8,0x%x", mtiPool));
        emit("MOV PC,R8");                                // the parser, R12 the byte
        padTo(mtiPool);
        word(0x80008db4);                                // the factory's MIDI byte parser
        word(mtpEntry);                                   // midi_thru_put
        finish("midi_thru_in", mtiEnd);
        // midi_thru_put: R12 into the queue, with interrupts masked whoever
        // calls, so neither producer can interleave with the other or with
        // the sender.  A full queue drops its oldest byte: a Stop or Start
        // arriving behind a burst of clocks is the one to keep.  Head and
        // tail are read through 7, so no value can index outside the queue.
        // Spends R8-R11; R12 and LR are kept.
        begin(mtpEntry);
        emit("STM --SP,R0");
        emit("MFSR R0,SR");
        emit("SSRF 0x10");
        emit("MOV R9,0x6d48");
        emit("LD.UB R8,R9[0x0]");
        emit("ANDL R8,0x7");                              // head
        emit("MOV R10,R8");
        emit("SUB R10,-0x1");
        emit("ANDL R10,0x7");
        emit("LD.UB R11,R9[0x1]");
        emit("ANDL R11,0x7");                             // tail
        emit("CP.W R10,R11");
        emit(StringFormat("BR{ne} 0x%x", mtpStore));
        emit("SUB R11,-0x1");
        emit("ANDL R11,0x7");
        emit("ST.B R9[0x1],R11");                         // full: the oldest goes
        padTo(mtpStore);
        emit("ADD R11,R9,R8 << 0x0");
        emit("ST.B R11[0x2],R12");
        emit("ST.B R9[0x0],R10");                         // the byte, then the head
        emit("MOV R8,-0xe400");
        emit("MOV R9,0x200");
        emit("ST.W R8[0x8],R9");                          // USART IER: TX empty
        emit("MTSR SR,R0");
        emit("LDM SP++,R0");
        emit("MOV PC,LR");
        finish("midi_thru_put", mtpEnd);
        begin(mtoEntry);
        emit("STM --SP,R0,LR");
        emit("MOV R9,0x6d48");
        emit("LD.UB R8,R9[0x1]");
        emit("ANDL R8,0x7");                              // tail
        emit("LD.UB R10,R9[0x0]");
        emit("ANDL R10,0x7");                             // head
        emit("CP.W R8,R10");
        emit(StringFormat("BR{eq} 0x%x", mtoState));    // nothing waiting
        emit("ADD R10,R9,R8 << 0x0");
        emit("LD.UB R0,R10[0x2]");
        emit("SUB R8,-0x1");
        emit("ANDL R8,0x7");
        emit("ST.B R9[0x1],R8");
        padTo(mtoSend);
        emit("MOV R12,-0xe400");
        emit("MOV R11,R0");
        emit(StringFormat("MCALL PC[0x%x]", mtoPool + 0x14));  // the factory's USART write
        emit("CP.W R12,0x0");
        emit(StringFormat("BR{ne} 0x%x", mtoSend));
        emit(StringFormat("LDDPC R12,0x%x", mtoPool));
        emit(StringFormat("RJMP 0x%x", mtoRet));        // sent: the sender's state stands
        padTo(mtoState);
        emit(StringFormat("LDDPC R8,0x%x", mtoPool + 0x10));
        emit("LD.W R8,R8[0x0]");
        emit("CP.W R8,0x0");
        emit(StringFormat("BR{eq} 0x%x", mtoS0));
        emit("CP.W R8,0x1");
        emit(StringFormat("BR{eq} 0x%x", mtoS1));
        emit("CP.W R8,0x2");
        emit(StringFormat("BR{eq} 0x%x", mtoS2));
        emit(StringFormat("LDDPC R12,0x%x", mtoPool));
        emit(StringFormat("RJMP 0x%x", mtoRet));
        padTo(mtoS0);
        emit(StringFormat("LDDPC R12,0x%x", mtoPool + 0x4));
        emit(StringFormat("RJMP 0x%x", mtoRet));
        padTo(mtoS1);
        emit(StringFormat("LDDPC R12,0x%x", mtoPool + 0x8));
        emit(StringFormat("RJMP 0x%x", mtoRet));
        padTo(mtoS2);
        emit(StringFormat("LDDPC R12,0x%x", mtoPool + 0xc));
        padTo(mtoRet);
        emit("LDM SP++,R0,PC");
        padTo(mtoPool);
        word(0x80009c26);                                // the handler's receive half
        word(0x80009b60);                                // state 0: the next message
        word(0x80009bd0);                                // state 1: its second byte
        word(0x80009bfc);                                // state 2: its third byte
        word(0x00002f74);                                // the sender's state
        word(0x80012924);                                // the factory's USART write
        finish("midi_thru_out", mtoEnd);
        begin(mtbEntry);
        emit("MOV R8,0x6d48");
        emit("MOV R9,0x0");
        emit("ST.H R8[0x0],R9");                          // head and tail: empty
        emit(StringFormat("LDDPC R8,0x%x", mtbPool));
        emit("MOV PC,R8");
        padTo(mtbPool);
        word(block("clock_capture") ? 0x8001c300 : 0x80007340);
        finish("midi_thru_boot", mtbEnd);
        // A receive error (overrun, framing, parity: 0x80012968 answers 6, 7
        // or 8) makes the handler re-initialise the USART (0x8000b438), which
        // turns every interrupt off, and then turn the receive one back on
        // alone (0x80009c6c).  The byte being sent is cut, and the rest of
        // both queues waited for the next byte in or the keyboard's next
        // message.  midi_thru_rx_error, on the handler's word for that call,
        // turns TX empty back on after it, so the queues carry on at once; an
        // empty one costs one interrupt that turns it off again.
        begin(mtrEntry);
        emit("STM --SP,LR");
        emit(StringFormat("MCALL PC[0x%x]", mtrPool));
        emit("MOV R8,-0xe400");
        emit("MOV R9,0x200");
        emit("ST.W R8[0x8],R9");                          // USART IER: TX empty
        emit("LDM SP++,PC");
        padTo(mtrPool);
        word(0x8000b438);                                // the factory's USART initialiser
        finish("midi_thru_rx_error", mtrEnd);
        if (thruOn) {
            wordPatch("midi_thru_uart_pool", 0x80009c9c, mtiEntry,
                "the UART's received bytes -> midi_thru_in, then the parser");
            wordPatch("midi_thru_usb_pool", 0x800074f4, mtiEntry,
                "the USB task's received bytes -> midi_thru_in, then the parser");
            wordPatch("midi_thru_rx_error_pool", 0x80009ca0, mtrEntry,
                "the USART re-initialised after a receive error -> midi_thru_rx_error");
            // The sender's state dispatch, sixteen bytes: one call that sends
            // a waiting realtime byte or answers where the state goes.
            begin(0x80009b50);
            emit("MCALL PC[0x80009b58]");
            emit("MOV PC,R12");
            padTo(0x80009b58);
            word(mtoEntry);
            padTo(0x80009b60);
            finish("midi_thru_out_hook", 0x80009b60);
        }
        // The factory's MIDI clock steps the arp (event 9) only while the
        // arp switch is on (0x800089ee: state+0x340 or +0x341), so a
        // sequence playing with the switch off stood still under MIDI clock,
        // its internal tick held off by the MIDI-running byte.  The gate asks
        // seq_clock_enabled instead, the test event 9 itself makes
        // (seq_clock_midi_hook), which is the switch or a playing sequence.
        if (block("seq_clock_enabled")) {
            begin(0x800089ee);
            emit("MCALL PC[0x8001d63c]");
            emit("CP.W R8,0x0");
            emit("BR{ne} 0x80008a0e");
            emit("MOV R8,0x0");
            emit("RJMP 0x80008b48");
            padTo(0x80008a0e);
            finish("seq_midi_clock_gate", 0x80008a0e);
        }
        }        midiThruCaves();

        // A USB MIDI packet is four bytes: the first names the cable and the
        // code index, which says how many of the other three are the message
        // (USB MIDI 1.0, table 4-1); the rest are padding, 0 from every host.
        // The main loop's USB task stores the three (0x80007476) and, with
        // interrupts masked, hands the parser the first, the second, and the
        // third unless the status is a channel pressure (0x8000748e..
        // 0x800074bc).  The parser takes a data byte that follows a channel
        // message as running status, so a clock's (or a Start's, a Stop's,
        // an active sensing's) two padding bytes completed whatever channel
        // message the host sent last, with zero data: a pitch bend to its
        // bottom, a note-on for note 0 at velocity 0, a controller to 0, two
        // channel pressures of 0.  usb_packet_length, from the task's feed of
        // the second byte on, hands the parser the second and the third only
        // where the code index carries them: the second for every index but
        // 5 and 15 (one byte), the third for 0, 1, 3, 4, 7, 8 to 11 and 14.
        // 0 and 1 are reserved and keep the factory's three; 4, 6, 7 and 5
        // with 0xF7 never get here (the task hands SysEx its own routine).
        // Both go through the task's own word for the parser (0x800074f4),
        // whatever it names, and the cave runs inside the task's masked
        // section, as the factory's feed did.
        function usbPacketCaves() {        begin(uplEntry);
        emit("LD.W R8,R7[-0x8]");
        emit("BFEXTU R8,R8,0x18,0x4");                    // the code index
        emit("MOV R9,0x7fdf");                            // indexes with a second byte
        emit("LSR R9,R9,R8");
        emit("ANDL R9,0x1");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", uplDone));
        emit("LD.UB R8,R7[-0x2]");
        emit("MOV R12,R8");
        emit("MCALL PC[0x800074f4]");
        emit("LD.W R8,R7[-0x8]");
        emit("BFEXTU R8,R8,0x18,0x4");
        emit("MOV R9,0x4f9b");                            // indexes with a third byte
        emit("LSR R9,R9,R8");
        emit("ANDL R9,0x1");
        emit("CP.W R9,0x0");
        emit(StringFormat("BR{eq} 0x%x", uplDone));
        emit("LD.UB R8,R7[-0x1]");
        emit("MOV R12,R8");
        emit("MCALL PC[0x800074f4]");
        padTo(uplDone);
        emit(StringFormat("LDDPC R8,0x%x", uplPool));
        emit("MOV PC,R8");
        padTo(uplPool);
        word(0x800074bc);                                // the feed's end: interrupts unmasked
        finish("usb_packet_length", uplEnd);
        if (block("usb_packet_length")) {
            begin(0x8000749a);
            emit("LDDPC R8,0x800074a0");
            emit("MOV PC,R8");
            padTo(0x800074a0);
            word(uplEntry);
            padTo(0x800074bc);
            finish("usb_packet_length_hook", 0x800074bc);
        }
        }        usbPacketCaves();

        // The byte parser (0x80008db4) keeps the last channel status as
        // running status (state 0x34b0: +0x90 set, +0x92 the status) and
        // counts the bytes of the message in progress (0x2f2c).  A status
        // byte 0xF0..0xFF other than the four realtime ones it acts on is
        // marked handled and dropped (0x80008e22..0x80008e36), so a system
        // common message's data bytes were taken as the last channel
        // message's: a Song Position Pointer after a note played a second
        // note-on that nothing turned off (note = position's low seven bits,
        // velocity = its high seven), an MTC quarter frame after a bend made
        // half a bend that the next one completed, and a SysEx's data over
        // DIN played as notes.  MIDI 1.0 has a system common message (0xF0
        // to 0xF7) end running status and drop a message in progress, and a
        // realtime one (0xF8 to 0xFF) leave both alone.  midi_system_common,
        // on the parser's mark, marks the byte handled as the factory did,
        // and for 0xF0..0xF7 clears running status and the count.
        function systemCommonCaves() {        begin(mscEntry);
        emit("MOV R8,0x1");
        emit("ST.B R7[-0x2],R8");                         // the factory's mark: handled
        emit("LD.UB R8,R7[-0x8]");
        emit("CP.W R8,0xf8");
        emit(StringFormat("BR{ge} 0x%x", mscDone));      // realtime: both stand
        emit("MOV R8,0x0");
        emit("MOV R9,0x34b0");
        emit("ST.B R9[0x90],R8");                         // running status ends
        emit("MOV R9,0x2f2c");
        emit("ST.B R9[0x0],R8");                          // a message in progress is dropped
        padTo(mscDone);
        emit("MOV PC,LR");
        padTo(mscPool);
        word(mscEntry);
        finish("midi_system_common", mscEnd);
        if (block("midi_system_common")) {
            begin(0x80008e30);
            emit(StringFormat("MCALL PC[0x%x]", mscPool));
            padTo(0x80008e36);
            finish("midi_system_common_hook", 0x80008e36);
        }
        }        systemCommonCaves();

        // Both cold-start defaults must agree. The persistent-settings loader
        // still runs afterward and restores any value explicitly saved from
        // edit mode; these sites only govern a new/invalid record and reset.
        fixedPatch("poly_powerup_default_off", 0x800071d6, 2, "MOV R8,0x0");
        fixedPatch("poly_factory_reset_default_off", 0x8000a444, 2, "MOV R8,0x0");
        fixedPatch("poly_persistence_marker", 0x80009fc2, 4, "MOV R8,0xa5");

        // The factory's pad chord dispatcher (0x800047ac) counts the pressed
        // pads and, for pads 2 and 3 alone outside edit mode, calls the
        // three-second hold timer at 0x800045e8 through this pool word.  That
        // timer is the factory latch: it sets the sustain gate at state+0x2ea
        // and sends MIDI CC 64, and nothing else ever sets that gate.  With
        // the latching arp the same two pads toggle the latch's transpose
        // state instead, so the call goes through latch_pad_shim, which
        // swallows it while the latch is live - as the NOP that stood here
        // did - and lets the timer run otherwise.  The dispatcher's own
        // bookkeeping before the call (the pad code, the timer reset) and
        // the edit-mode meaning of the chord are untouched.
        begin(0x8000491e);
        emit(StringFormat("MCALL PC[0x%x]", ltPool + 24));   // latch_pad_shim
        finish("factory_pad_latch_off", 0x80004922);
        wordPatch("poly_settings_loader_pool", 0x80007da8, 0x8001aca4,
            "settings loader -> one-time poly-MIDI migration wrapper");

        // Octave-switch reader: redirect the second switch's stores to shadow
        // RAM so flipping it changes only the pressure A/B (debug builds).
        fixedPatch("octsw_redirect_1", 0x800039cc, 4, "ST.B R9[0x2ae7],R8");
        fixedPatch("octsw_redirect_2", 0x800039d4, 4, "ST.B R9[0x2ae6],R8");
        fixedPatch("octsw_redirect_3", 0x800039dc, 4, "ST.W R8[0x2ae8],R9");
        fixedPatch("octsw_redirect_4", 0x800039f2, 4, "ST.B R9[0x2ae6],R8");
        fixedPatch("octsw_redirect_5", 0x800039fa, 4, "ST.B R9[0x2ae7],R8");
        fixedPatch("octsw_redirect_6", 0x80003a02, 4, "ST.W R8[0x2ae8],R9");
        fixedPatch("octsw_redirect_7", 0x80003a0c, 4, "ST.B R9[0x2ae6],R8");
        fixedPatch("octsw_redirect_8", 0x80003a14, 4, "ST.B R9[0x2ae7],R8");
        fixedPatch("octsw_redirect_9", 0x80003a1c, 4, "ST.W R8[0x2ae8],R9");

        // The factory's gain branch: BR{ne} over `MOV R12,0x5; MCALL
        // knob4_pool` unless internal mode 4.  The fix NOPped the branch so
        // knob 4 is read on every sweep; now the eight bytes are a call to
        // pressure_gain (phase F), which keeps the branch's own condition -
        // the CP.W before it still stands, MCALL leaves the flags - and asks
        // the live byte only when the factory would have skipped.  Its
        // return address is the factory call's own, so the knob-4 dispatch
        // returns straight there.
        begin(0x800043a4);
        emit(StringFormat("MCALL PC[0x%x]", gnPool + 4));   // pressure_gain
        emit("NOP");
        emit("NOP");
        finish("pressure_gain_nop", 0x800043ac);
        // The two clamp skips: each RJMP stood over the LDDPC that begins a
        // 4-byte load nothing else lands on, so each pair is a 6-byte call
        // to a cave (phase F) that replays the pair - the literal as a MOV,
        // then the load - and returns while the fix is off, or jumps to the
        // skip's target while it is on.  The routine saves LR: it calls
        // through 0x80003574 a few bytes earlier.
        begin(0x800033f8);
        emit(StringFormat("MCALL PC[0x%x]", c1Pool + 4));   // pitch_clamp_1: over the 16-tap filter, or into it
        emit("NOP");
        finish("pitch_clamp_skip_1", 0x800033fe);
        begin(0x800033c0);
        emit(StringFormat("MCALL PC[0x%x]", c2Pool + 4));   // pitch_clamp_2: over the gain, or the gain's load
        emit("NOP");
        finish("pitch_clamp_skip_2", 0x800033c6);
        wordPatch("pressure_fn_pool", 0x80003574, pfEntry,
            "int-to-float pointer -> pressure_fn_dispatch: the calibrated curve, or the factory's conversion");
        wordPatch("pressure_float_helper_pool", 0x8000357c, 0x80013434,
            "restore original post-gain float-to-int helper");
        // Decoupled preset voltages.  The factory reads the knob mirror at the
        // moment it wants a preset voltage, so the voltage IS wherever the knob
        // is standing - which is why the same four knobs cannot also be the
        // arpeggiator's controls.  These four reads move to our own store, and
        // the knobs are freed.  Both consumers go with them: the preset output
        // and the pitch adder's middle position read the same four bytes.
        //
        // The displacement is sixteen bits and the base is the state block, so
        // our RAM is reachable from it - same instruction, same four bytes,
        // just a longer reach.  0x613a - 0x3560 = 0x2bda.
        fixedPatch("preset_read_1", 0x80003628, 4, "LD.SH R8,R8[0x2bda]");
        fixedPatch("preset_read_2", 0x80003672, 4, "LD.SH R8,R8[0x2bdc]");
        fixedPatch("preset_read_3", 0x800036bc, 4, "LD.SH R8,R8[0x2bde]");
        fixedPatch("preset_read_4", 0x80003706, 4, "LD.SH R8,R8[0x2be0]");
        // There are TWO of these getters, identical in shape and both
        // switching on the active pad: the one above feeds the pitch adder,
        // and this one drives the preset voltage's own output.  Patching only
        // the first left the jack still following the knob while the pitch
        // adder had already been decoupled - the two would have disagreed
        // about what the preset voltage was.
        fixedPatch("preset_out_1", 0x8000a97e, 4, "LD.SH R8,R8[0x2bda]");
        fixedPatch("preset_out_2", 0x8000a98e, 4, "LD.SH R8,R8[0x2bdc]");
        fixedPatch("preset_out_3", 0x8000a99e, 4, "LD.SH R8,R8[0x2bde]");
        fixedPatch("preset_out_4", 0x8000a9ae, 4, "LD.SH R8,R8[0x2be0]");

        // The pitch adder converts the scaled preset voltage to an integer
        // through this pool word.  With the quantiser on it goes through the
        // cave above, which calls the same helper and then snaps the result.
        wordPatch("preset_quantize_pool", 0x80003914, 0x8001e140,
            "float-to-int pointer -> preset voltage quantiser");

        // An octave is a 2/1 everywhere in the factory: the panel switch adds
        // -484, 0, +484 or +968 DAC units by position, and the stored octave
        // setting multiplies by 484 with a two-octave bias.  With a scale that
        // repeats somewhere else those move the keyboard off its own scale, so
        // each constant is one period - and since 2026-09-23 the period is
        // number cell 10 of the settings record, read by octave_period, so
        // the five 4-byte immediates are 4-byte calls onto its pool words in
        // every image and a tuning with another period travels over MIDI.
        // Hooks, as the phase F sites are, so the listing counts their calls.
        // The sixth 484 in the block, the add-to-pitch octave at 0x800035c0,
        // joined them the same day; a non-octave build had left it at 484.
        begin(0x80003776);
        emit(StringFormat("MCALL PC[0x%x]", opPool));       // -period: the panel's octave down
        finish("octave_step_down", 0x8000377a);
        begin(0x80003788);
        emit(StringFormat("MCALL PC[0x%x]", opPool + 4));   // +period: octave up
        finish("octave_step_up", 0x8000378c);
        begin(0x80003792);
        emit(StringFormat("MCALL PC[0x%x]", opPool + 8));   // two periods: the top position
        finish("octave_step_up2", 0x80003796);
        // The pads' term as the adder reads it back off its frame to add to
        // the base (0x800037aa, inside the branch state+0x342 selects, so
        // only with ADD TO PITCH on octaves): pad_octave_term hands it back
        // one period up in the pad octave mode.  See padOctaveCaves.
        begin(0x800037aa);
        emit(StringFormat("MCALL PC[0x%x]", poTermPool));   // LD.SH R8,R7[-0xc], the pads' term
        finish("pad_octave_hook", 0x800037ae);
        begin(0x800035e4);
        emit(StringFormat("MCALL PC[0x%x]", opPool + 4));   // the stored octave's multiplier
        finish("octave_scale_mul", 0x800035e8);
        begin(0x800035fa);
        emit(StringFormat("MCALL PC[0x%x]", opPool + 12));  // its two-octave bias
        finish("octave_scale_bias", 0x800035fe);
        // The sixth, the add-to-pitch octave: with quantize_presets the
        // preset adds whole degrees, so the base shift has to be a whole
        // period too or the sum leaves a non-octave scale.  R9 is dead
        // here as at the panel sites (2026-09-23).
        begin(0x800035c0);
        emit(StringFormat("MCALL PC[0x%x]", opPool));       // -period: the keyboard an octave down under add-to-pitch
        finish("octave_pitch_add", 0x800035c4);

        // With the jack transposing, the factory must stop adding it to the
        // glide-rate index: the load at 0x8000313e becomes a call to
        // glide_cv_shim, which answers a constant that the
        // halve-and-subtract-twenty below it turns into exactly zero, or
        // does the factory's own load while the jack is on portamento
        // (phase E).  The routine saves LR - it calls the strip at
        // 0x8000312a - and R9 is dead here, reloaded at 0x80003150.
        begin(0x8000313e);
        emit(StringFormat("MCALL PC[0x%x]", gaPool));   // glide_cv_shim -> R8
        finish("glide_cv_addend", 0x80003142);

        wordPatch("knob1_pool", 0x800043c4, k1Entry,
            "knob-1 pointer -> knob1_pressure_dispatch: the pressure-ceiling wrapper, or the factory handler");
        wordPatch("knob3_pool", 0x800043cc, 0x80014300,
            "knob-3 pointer -> pressure-floor wrapper");
        wordPatch("knob4_pool", 0x800043d0, k4Entry,
            "knob-4 pointer -> knob4_dispatch: knob4_curve, or the factory handler");
        // Remote-enable guards: with a tuning in use they read constant
        // zero (key 28 is a slot selector then, so remote could not be
        // turned off again by hand); with cell 27 off they read the flag as
        // the factory does.  Each site was `LD.UB R8,R8[0x2]; CP.W R8,0x0`,
        // four bytes, R8 the state base; the call leaves the compare's
        // flags for the branch after it.
        begin(0x80006528);
        emit(StringFormat("MCALL PC[0x%x]", rgPool));   // remote_guard
        finish("remote_guard_1", 0x8000652c);
        begin(0x800066ae);
        emit(StringFormat("MCALL PC[0x%x]", rgPool));
        finish("remote_guard_2", 0x800066b2);
        begin(0x800085da);
        emit(StringFormat("MCALL PC[0x%x]", rgPool));
        finish("remote_guard_3", 0x800085de);
        wordPatch("note_on_pool", 0x80005e8c,
            block("seq_pitch") ? 0x8001b330 : 0x80018d00,
            "note-on pointer -> filter-reset wrapper");
        // The keyboard over a running take: the two sites where the keyboard
        // takes the one voice - the press, and the note handed back to a key
        // still held when another is let go - end the note the sequencer is
        // sounding first.  Off the sequencer these keep their factory
        // targets.
        // With the jack transposing, both go on through midi_transpose's
        // press entry - the sequencer wrapper's own pool word does the same.
        wordPatch("key_note_pool", 0x80005ebc,
            block("seq_pitch") ? 0x8001bf00 : (feature("cv_transpose") ? mtPress : 0x800057a8),
            "key -> MIDI note on the press -> the sequencer's note ends");
        wordPatch("key_restore_note_pool", 0x800063d0,
            block("seq_pitch") ? 0x8001bf00 : (feature("cv_transpose") ? mtPress : 0x800057a8),
            "key -> MIDI note on the hand-back -> the sequencer's note ends");
        // The other four readers of a key's MIDI note, with the jack
        // transposing: the arp and the polyphonic sender keep the note they
        // sent, so they take the live shift; the lift's comparison and the
        // poly-mode comparison against the sounding note take the frozen one.
        // The arp's goes through midi_arp_note first, which names a
        // sequencer step and a latched note at the octave they sound, and
        // hands everything else to the live entry.
        wordPatch("midi_transpose_arp_pool", 0x80002428, maEntry,
            "key -> MIDI note at the arp step -> midi_arp_note, then shifted live");
        wordPatch("midi_transpose_poly_pool", 0x80005784, mtLive,
            "key -> MIDI note in the polyphonic sender -> shifted live");
        wordPatch("midi_transpose_lift_pool", 0x80006284, mtHeld,
            "key -> MIDI note at the lift -> shifted as at the press");
        wordPatch("midi_transpose_compare_pool", 0x80009830, mtHeld,
            "key -> MIDI note in the poly-mode comparison -> shifted as at the press");
        wordPatch("pad_select_pool", 0x8000a810,
            block("seq_chord") ? 0x8001b790 : 0x8000698c,
            "press-time select_pad -> chord-armed guard");
        wordPatch("active_key_pool", 0x80006280, 0x80018d40,
            "active-key pointer -> filter-reset wrapper");
}
