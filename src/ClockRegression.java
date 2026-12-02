// Execute the emitted firmware, including the GPIO ISR and output hook.
// Run with tools/test_clock.py. No board is accessed.
//@category Buchla218.Tests
import ghidra.app.script.GhidraScript;
import ghidra.app.emulator.EmulatorHelper;
import java.util.ArrayList;
import java.util.List;

public class ClockRegression extends GhidraScript {
    static final long S = 0x3560, GPIO = 0xffff1000L;
    EmulatorHelper e;
    int frequency, advances, periodicAdvances, checks, maxIrqSteps, dispatches, callbacks, msTicks;
    boolean sequencer, periodic;
    // What the configuration built, handed in by the runner: the internal
    // beat's settle (gate_settle_scans scans of scan_period_ms), the
    // external beat's (clock_settle_scans of them), and whether the pressure
    // blend is the portamento.  tools/test_clock.py works each out of
    // tools/options.py for its mode, override included.  The settle checks
    // used to ask the image under test what settle it carried and hold it to
    // that answer, so a settle cut short passed and a lost one turned its
    // tests into SKIPs.
    int expectedInternalSettleMs=-1, expectedExternalSettleMs=-1, expectedBlend=-1;
    // Entries to the factory DAC transfer clock_deadline performs at phase A.
    // Counting it is how a test tells a settle build from a held one without
    // being told: the deadline calls it only when a settle was configured for
    // the source, which is the same thing as the pitch being MEANT to leave
    // ahead of the gate.
    int transfers;
    // What DAC slot 2 held at each of those transfers.  A settle is a wait
    // for the OUTPUT to travel, so the value it is spent on is the whole
    // point: a transfer that carried the previous note's pitch spends the
    // interval on the wrong one and the new pitch gets no settling at all.
    final List<Integer> transferPitches = new ArrayList<>();
    long nowUs;
    final List<Integer> pitches = new ArrayList<>();
    final List<Integer> dac = new ArrayList<>();
    final List<Long> outputTimes = new ArrayList<>();
    final List<Long> beatTimes = new ArrayList<>();
    final List<Long> fireTimes = new ArrayList<>();

    long pc() { return e.getExecutionAddress().getOffset(); }
    void jump(long p) { e.writeRegister(e.getPCRegister(), p); }
    static String regName(int n) { return n==13?"SP":n==14?"LR":n==15?"PC":"R"+n; }
    long reg(int n) { return e.readRegister(regName(n)).longValue() & 0xffffffffL; }
    void setReg(int n, long v) { e.writeRegister(regName(n), v); }
    void w(long a, int n, long v) { e.writeMemoryValue(toAddr(a), n, v); }
    long r(long a, int n) {
        if (reads != null) for (long x=a; x<a+n; x++) if (watched(x)) reads.add(x);
        long v = 0;
        for (byte b : e.readMemory(toAddr(a), n)) v = (v << 8) | (b & 255);
        return v;
    }
    // The same assertion with the measurement that failed it, so a red line
    // says what the firmware answered and not only what was wanted.
    void check(String name, boolean ok, String detail) throws Exception {
        check(ok ? name : name + " (" + detail + ")", ok);
    }
    void check(String name, boolean ok) throws Exception {
        checks++;
        if (!ok) throw new Exception("FAIL " + name + " at us=" + nowUs
            + " advances=" + advances + " outputs=" + outputTimes.size()
            + " head/tail=" + r(0x6234,1) + "/" + r(0x6235,1)
            + " busy=" + r(0x6237,1) + " pending=" + r(0x60ee,1)
            + " claim=" + r(0x625b,1) + " target=" + r(0x60dc,4)
            + " period=" + r(0x61ea,2) + " run=" + r(0x61ec,1));
    }
    void step() throws Exception {
        if (pc() == 0x800021e8L) throw new Exception("executed clock-gate literal");
        // Hardware-only boundaries: interrupt-controller registration, SPI
        // transfer, and physical pulse/timer peripherals. Gate-low state
        // writes, selectors, period/division and pitch remap execute normally.
        if (pc() == 0x80007340L) { jump(e.readRegister("LR").longValue()); return; }
        // The main-loop hook must chain to the factory dispatcher once. Its
        // event-17 and pitch-store paths are driven separately below.
        if (pc() == 0x80004c64L) { dispatches++; jump(e.readRegister("LR").longValue()); return; }
        if (pc() == 0x800076b0L) {
            check("1 ms hook preserves task argument", e.readRegister("R12").longValue()==0x7010);
            callbacks++; jump(e.readRegister("LR").longValue()); return;
        }
        if (pc() == 0x8000ba9cL) { transfers++; transferPitches.add((int)r(S+0x358,2)); }
        if (pc() == 0x80002456L) { jump(0x8000245aL); return; }
        if (pc() == 0x80007572L) { jump(0x80007576L); return; }
        if (pc() == 0x800077f8L) {
            pitches.add((int)r(0x61e2,2));
            dac.add((int)r(S+0x358,2));
            outputTimes.add(nowUs);
            w(S+0x354,2,0xfff);
            jump(e.readRegister("LR").longValue());
            return;
        }
        if (pc() == 0x8001c8e0L) advances++;
        // The pulse-driven step itself, wherever clock_pulse keeps its firing
        // path: the factory advance entered with interval -1 is that and
        // nothing else, so a test can time from it on any layout.
        if (pc() == 0x8000210cL && reg(12)==0xffff) fireTimes.add(nowUs);
        if (pc() == 0x800022deL && periodic) { periodicAdvances++; beatTimes.add(nowUs); }
        int ins = (int)r(pc(),2);
        // Installed AVR32 SLEIGH mis-models BFINS: it inserts the field at the
        // wrong bit offset (0x7f into bits 8..15 where bit 24 was asked for).
        // Nothing we assemble uses BFINS, but 195 factory sites do, including
        // __floatunsisf -- so every glide step returned rubbish, the slew never
        // moved off zero and the pitch scan remapped 0 on every note. BFEXTU
        // and BFEXTS next door are correct and are left to SLEIGH; the three
        // share 0xe1d0 | Rd<<9 | Rs and differ only in the second halfword,
        // which is opcode<<10 | bp<<5 | width. No site uses width 0 or runs
        // bp+width past 32. bitFieldInstructions() asserts all of this.
        if ((ins & 0xe1f0) == 0xe1d0 && (int)r(pc()+2,2)>>10 == 0x34) {
            int lo = (int)r(pc()+2,2);
            int bp = (lo>>5)&0x1f, width = lo&0x1f, rd = (ins>>9)&0xf;
            long mask = ((1L<<width)-1) << bp;
            long v = ((reg(rd) & ~mask) | ((reg(ins&0xf)<<bp) & mask)) & 0xffffffffL;
            setReg(rd, v);
            e.writeRegister("Z", v==0 ? 1 : 0);
            e.writeRegister("N", (v>>>31)&1);
            jump(pc()+4);
            return;
        }
        // Installed AVR32 SLEIGH lacks the branch p-code for MOV PC,Rs.
        if ((ins & 0xe1ff) == 0x009f) {
            int n = (ins >> 9) & 15;
            jump(e.readRegister(n==13 ? "SP" : n==14 ? "LR" : n==15 ? "PC" : "R"+n).longValue());
            return;
        }
        if (!e.step(monitor)) throw new Exception("PC=" + Long.toHexString(pc()) + " " + e.getLastError());
    }
    int call(long entry, long end) throws Exception { return call(entry, end, 20000); }
    // The startup hook.  A laid settings record is checked (its CRC over
    // 0x2a0 bytes) and copied before the rest of the boot, which takes it
    // past the 20000 steps every other call is held to.
    int startup() throws Exception { return call(0x80007bf4L,0x80007bf8L,500000); }
    int call(long entry, long end, int budget) throws Exception {
        e.writeRegister("SP",0x7800);
        e.writeRegister("LR",0x100);
        e.writeRegister("R7",0x7600);
        jump(entry);
        for (int i=0; i<budget; i++) {
            if (pc()==end) return i;
            step();
        }
        throw new Exception("instruction budget at " + Long.toHexString(pc()));
    }
    // COUNT only. The millisecond counter at 0x61e6 belongs to the firmware:
    // clock_ms_tick is its only writer, and the release compares it against
    // the stamp the capture ISR took from it. A fixture that wrote the cell
    // here supplied both sides of that comparison, so the three instructions
    // that advance it could be deleted with every clock assertion still
    // green. Milliseconds now pass only when the 1 ms task runs -- bank(),
    // or idle() for a stretch of them.
    void time(long us) {
        nowUs=us;
        e.writeRegister("COUNT", ((us * frequency) / 1000000L) & 0xffffffffL);
    }
    // Run the 1 ms scheduled task for every millisecond between here and
    // `until`, which is what the instrument does while nothing else happens.
    // Use it wherever a test's claim rests on elapsed milliseconds; a bare
    // time() jump moves COUNT and leaves the firmware's counter where the
    // firmware left it, because no tick ran.
    void idle(long until) throws Exception {
        for (long t=((nowUs/1000)+1)*1000; t<=until; t+=1000) bank(t);
        time(until);
    }
    void fresh(int divisor, int hz) throws Exception {
        if (e != null) e.dispose();
        e = AlignGuard.install(new EmulatorHelper(currentProgram));
        // The configuration this run is under, as a committed send leaves
        // it (SettingsRecord); the boot below loads it.
        byte[] laid=SettingsRecord.named();
        if (laid != null) SettingsRecord.lay(e,laid);
        e.writeMemory(toAddr(0),new byte[0x8000]);
        e.writeMemory(toAddr(8),e.readMemory(toAddr(0x80015d28L),0x2ecc));
        w(0x2ed4,4,0xffffffffL);
        for (int i=0;i<=12;i++) e.writeRegister("R"+i,0);
        e.writeRegister("SR",0);
        for (String f : new String[]{"C","N","V","Z"}) e.writeRegister(f,0);
        frequency=hz; time(0);
        // The only write this fixture makes to the millisecond counter: a
        // cold machine reads zero. Everything after this is the firmware's.
        w(0x61e6,2,0);
        w(0x29cc,4,hz); w(GPIO+0x60,4,0); w(GPIO+0xd0,4,0);
        startup(); // actual startup hook/pool
        check("CPU-frequency-derived timebase", r(0x6244,4)==hz/1000);
        check("clock RAM initialized", r(0x6234,4)==0 && r(0x6258,2)==0);
        // Run the real mode-setting call (not interrupt-controller setup).
        call(0x8000737eL,0x80007386L);
        check("both edge mode explicitly selected", r(GPIO+0xa8,4)==32 && r(GPIO+0xb8,4)==32);
        w(S+0x340,1,1); w(S+0x21a,1,1); w(S+0x21b,1,1);
        w(S+0x34a,2,20); w(S+0x38e,2,100);
        // Divisor 8 is written OVER-RANGE on purpose: the raw channel reads
        // past 0x3ff at the top of the knob (the factory clamps it at every
        // read, 0x800079e0), and the top of the knob is /8 now.  Unclamped
        // the shift carries straight past /8; before the ends were swapped
        // the same over-range silenced /1 while /2../8 played on.
        w(S+0x2fc,2,divisor==8?0x420:(divisor-1)*128);
        w(0x2ee0,2,20); w(0x2ee6,2,1023);
        if (sequencer) {
            w(0x6158,1,2); w(0x61e0,1,16);
            for (int k=0;k<16;k++) { w(0x6160+2*k,2,485+40*k); w(0x61ee+k,1,k); }
        } else {
            // A held key must also be present in the press-order list, just
            // as the real note-on wrapper appends it before arp selection.
            e.writeRegister("R12",0); call(0x8001a020L,0x100);
        }
        w(GPIO+0xc4,4,32); w(0xffff1c08L,4,1);
        w(0xffff2404L,4,0); w(0xffff2410L,4,0x202); // SPI TX ready/empty
        advances=0; periodicAdvances=0; periodic=false; transfers=0; msTicks=0;
        transferPitches.clear();
        traceOn();
        pitches.clear(); dac.clear(); outputTimes.clear(); beatTimes.clear(); fireTimes.clear();
    }
    // What a check reads of what a configuration sets, when the runner asks
    // (REWIRED_READ_TRACE=1): the same watch as PersistenceRegression's -
    // the mirror, the live option bytes and the settings slots, read after
    // the boot in fresh() by the firmware outside the settings loader, or
    // through r().
    static final long[][] WATCHED={{0x6800,0x6a68},{0x6d28,0x6d39},{0x8003d000L,0x8003e000L}};
    static final boolean TRACE="1".equals(System.getenv("REWIRED_READ_TRACE"));
    java.util.TreeSet<Long> reads;
    Object tracing;
    static boolean watched(long a) { for(long[] w:WATCHED) if(a>=w[0]&&a<w[1]) return true; return false; }
    void traceOn() {
        if(reads==null||e==null||tracing==e) return;
        tracing=e;
        final ghidra.program.model.address.AddressSpace memory=e.getProgram().getAddressFactory().getDefaultAddressSpace();
        final EmulatorHelper mine=e;
        e.getEmulator().addMemoryAccessFilter(new ghidra.app.emulator.MemoryAccessFilter() {
            @Override protected void processRead(ghidra.program.model.address.AddressSpace space,long offset,int size,byte[] values) {
                java.util.TreeSet<Long> into=reads;
                if(into==null||space!=memory||mine.getEmulateExecutionState()==ghidra.pcode.emulate.EmulateExecutionState.INSTRUCTION_DECODE) return;
                if(PersistenceRegression.loader(mine.getExecutionAddress().getOffset())) return;
                for(long a=offset;a<offset+size;a++) if(watched(a)) into.add(a);
            }
            @Override protected void processWrite(ghidra.program.model.address.AddressSpace space,long offset,int size,byte[] values) {}
        });
    }
    static String ranges(java.util.Set<Long> s) {
        StringBuilder out=new StringBuilder(); long start=-1, last=-2;
        for(long a:s) {
            if(a!=last+1) { if(start>=0) out.append(String.format(" %x-%x",start,last+1)); start=a; }
            last=a;
        }
        if(start>=0) out.append(String.format(" %x-%x",start,last+1));
        return out.toString().trim();
    }
    // A run's checks in order, by name, each one's reads printed when
    // tracing; the first failure ends the run as before.
    void each(Class<?> in,String... names) throws Exception {
        for(String name:names) {
            if(TRACE) { reads=new java.util.TreeSet<>(); traceOn(); }
            try { PersistenceRegression.declared(in,name).invoke(this); }
            catch(java.lang.reflect.InvocationTargetException ex) {
                Throwable c=ex.getCause();
                if(c instanceof Exception) throw (Exception)c;
                throw new Exception(c);
            }
            finally { if(TRACE) { println("READS "+name+": "+ranges(reads)); reads=null; } }
        }
    }
    void sweep() throws Exception {
        for (int hz : new int[]{10,150,180,199,200})
            for (double duty : new double[]{0.1,0.5,0.75,0.9})
                for (int phase : new int[]{0,250}) square(hz,duty,phase);
    }
    // The configuration a run's arguments name, against the one the boot
    // loaded: the record laid for it (SettingsRecord), and the sequencer and
    // divider bytes the fixtures below assume.
    void settingsLanded(boolean seq, boolean divider) throws Exception {
        fresh(1,25000000);
        byte[] laid=SettingsRecord.named();
        String why=laid==null?"":SettingsRecord.landed(e,laid);
        check("the laid record boots", why==null||why.isEmpty(), why);
        check("the sequencer and divider bytes are the run's: sequencer="+seq+", divider="+divider,
              (r(0x6d2d,1)!=0)==seq && (r(0x6d2e,1)!=0)==divider,
              "0x6d2d="+r(0x6d2d,1)+" 0x6d2e="+r(0x6d2e,1));
    }
    void irq(long us, boolean high) throws Exception {
        time(us);
        w(GPIO+0x60,4,high?32:0); w(GPIO+0xd0,4,32);
        // Stop at RETE: hardware's exception frame is not synthesized here.
        maxIrqSteps=Math.max(maxIrqSteps,call(0x800072e4L,0x80007328L));
        check("ISR restores its stack", e.readRegister("SP").longValue()==0x7800);
        check("ISR acknowledged pin 5", r(GPIO+0xd8,4)==32);
        w(GPIO+0xd0,4,0); // model write-one-to-clear hardware
    }
    void service(long us) throws Exception {
        time(us); int before=dispatches;
        call(0x80007c66L,0x80007c6aL); // actual main-loop hook/pool
        check("clock service chains to dispatcher once", dispatches==before+1);
    }
    void bank(long us) throws Exception {
        time(us); int before=callbacks;
        e.writeRegister("R12",0x7010);
        call(r(0x80007da0L,4),0x100); // real 1 ms callback pointer
        check("1 ms callback chained once", callbacks==before+1);
        // How many milliseconds this machine has actually been given, so a
        // test can hold the firmware's own counter against it rather than
        // against a number the fixture worked out from microseconds.
        msTicks++;
    }
    // The 1 kHz DAC flush, entered the way the dispatcher enters it: through
    // jump-table entry 17, which this firmware repoints at the interpolator
    // cave. Stop where the cave hands back to the factory handler; the SPI
    // transfer and the factory event-17 tempo path are separate boundaries
    // (the latter is what internal() drives).
    void flush(long us) throws Exception {
        time(us);
        call(r(0x8001485cL,4),0x80004f66L);
    }
    // The 200 Hz pitch pass, entered at the head of the block that computes
    // the pitch word: glide-rate lookup, slew engine, bend offset, clamp,
    // then our store hook and the remap. Nothing here may supply 0x3210 --
    // the harness cannot tell a right pitch from a wrong one if the fixture
    // is what put the value there.
    void scan(long us) throws Exception {
        time(us);
        call(0x800031b8L,0x80003256L);
    }
    // The same pass entered one block earlier, at 0x8000313a, where the
    // factory works the glide-rate index out of the PORTAMENTO knob
    // (state+0x306) and the jack's addend and stores it at state+0x3a2.
    // scan() starts at the rate lookup that reads that index back, so under
    // it the knob does nothing: the index stays at the zero fresh() left and
    // every glide snaps.  Only the glide tests move the knob.
    void knobScan(long us) throws Exception {
        time(us);
        call(0x8000313aL,0x80003256L);
    }
    void internal(long us) throws Exception {
        time(us); periodic=true;
        call(0x80004f66L,0x80004faeL);
        periodic=false;
    }
    // ONE dispatch of event 17, both halves in the order the instrument runs
    // them: the wrapper's (where the fast trigger lives) and then the
    // factory's (where the arp advance claims the next beat). The two are not
    // separable on hardware -- the dispatcher pops one event and runs the
    // whole handler -- so any test that withholds dispatches must withhold
    // both halves together.
    void dispatch(long us) throws Exception { flush(us); internal(us); }
    // Let a step that has been selected actually complete. Which context
    // finishes it depends on the build: with no settle configured the next
    // flush does, with one configured the flush stages the pitch and the 1 ms
    // timer spends the wait before a later flush raises the gate, and if the
    // glide declines the whole thing the pitch scan still does. Ticking all
    // three for a few milliseconds covers every one of those.
    void finishStep(long until) throws Exception {
        for (long tick=((nowUs/1000)+1)*1000; tick<=until; tick+=1000) {
            bank(tick); service(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
    }
    // Tick the two parts of the main loop that COMPLETE a claimed step -- the
    // 1 ms timer, which spends the wait, and the flush, which gates it --
    // without dequeuing anything new or running a scan.
    //
    // A fixture that drives only service() and scan() models a machine whose
    // DAC never flushes. That used to go unnoticed because an external step
    // with no settle was claim 1 and the pitch scan could finish it; with a
    // deadline the flush is the only context that may, since a scan reaching
    // it first would put the gate back on the 5 ms grid the deadline exists
    // to remove. So the tests below say so explicitly.
    void settleStep(long from, long until) throws Exception {
        for (long t=((from/1000)+1)*1000; t<=until; t+=1000) { bank(t); flush(t); }
    }
    // Phase A and then the gate: flush at `from`, and if the gate did not go
    // out there, run the 1 ms timer and the flush on until it does. Returns
    // the microsecond it went out on. Without a deadline that is always
    // `from`; with one it is the edge plus the deadline, a few milliseconds
    // later, and tests that need to know when the gate happened must ask
    // rather than assume the flush they called.
    long gateAt(long from, long until) throws Exception {
        int before=outputTimes.size();
        flush(from);
        if (outputTimes.size()>before) return from;
        for (long t=((from/1000)+1)*1000; t<=until; t+=1000) {
            bank(t); flush(t);
            if (outputTimes.size()>before) return t;
        }
        throw new Exception("no gate between "+from+" and "+until
                            +" (claim="+r(0x625b,1)+" pending="+r(0x60ee,1)+")");
    }
    // One bare pending-output pass: the call the main-loop wrapper makes
    // around the dispatcher on a deadline build, without the dequeue and
    // without popping an event. Entered exactly as the wrapper enters it.
    void pending(long us) throws Exception {
        time(us);
        call(0x8001c100L,0x100);
    }
    // What settle the emitted image gives the internal beat, in milliseconds,
    // asked of the firmware and then held to what the configuration asked
    // for. A deadline build spends the wait as a COUNT target computed at
    // phase A from the actual DAC transfer, so claim a beat and let one
    // flush run phase A, then read the target back; an older build writes
    // the milliseconds at the claim. 0 when the build claims 1 and holds no
    // gate at all. Asking alone was the whole check once: an image with the
    // settle cut to 1 ms held itself to 1 ms and passed, and one that lost
    // it turned the settle tests into SKIPs. Runs on a fresh machine and
    // leaves it dirty -- call before the fixture's own fresh().
    int askInternalSettleMs() throws Exception {
        fresh(1,25000000);
        w(0x6236,1,0); w(0x60ee,1,0); w(0x625b,1,0); w(S+0x340,1,1);
        time(50000);
        call(0x8001c700L,0x100);        // the claim
        int claim=(int)r(0x625b,1), ms;
        if (claim!=2) ms=0;
        else if (!deadlineBuild()) ms=(int)r(0x60ee,1);
        else {
            flush(50000);                // phase A stores the target
            long target=r(0x60dc,4);
            long now=(50000L*frequency)/1000000L;
            ms=(int)((target-now)/(frequency/1000));
        }
        check("the internal beat's settle is the configured "
              +expectedInternalSettleMs+" ms, gate_settle_scans x scan_period_ms",
              ms==expectedInternalSettleMs,
              "the image gives "+ms+" ms under claim "+claim);
        return ms;
    }
    // The same question for the external beat, whose gate waits for the
    // later of two legs: edge + deadline + settle, bounded by half the
    // acquired period, and transfer + settle.  Only the second is the settle
    // alone, and it stands alone only before a period is acquired, so ask on
    // a session's first edge: its dequeue pass claims it and runs phase A,
    // which sends the pitch ahead and targets transfer + settle when a
    // settle is configured, and targets the transfer itself when none is.
    // Held to the configuration like the internal one.  Deadline builds
    // only; runs on a fresh machine and leaves it dirty.
    int askExternalSettleMs() throws Exception {
        fresh(1,25000000);
        int sent=transfers;
        irq(50000,true);
        service(50000);                  // the dequeue pass: claim, then phase A
        long target=r(0x60dc,4);
        long now=(50000L*frequency)/1000000L;
        int ms=target==0 ? -1 : (int)((target-now)/(frequency/1000));
        check("the external beat's settle is the configured "
              +expectedExternalSettleMs+" ms, clock_settle_scans x scan_period_ms",
              ms==expectedExternalSettleMs, "the image gives "+ms+" ms");
        check("phase A sends the pitch ahead of the gate exactly when an"
              +" external settle is configured",
              (transfers>sent)==(expectedExternalSettleMs>0),
              (transfers-sent)+" transfer(s) at phase A");
        return ms;
    }
    void abiAndNoise() throws Exception {
        fresh(1,25000000);
        e.writeRegister("R0",0x685b); e.writeRegister("R1",0x12345678);
        irq(10000,true); service(10000); finishStep(25000);
        check("no literal-pool register corruption", e.readRegister("R1").longValue()==0x12345678);
        check("callee-saved R0 preserved", e.readRegister("R0").longValue()==0x685b);
        check("one actual note/trigger", advances==1 && outputTimes.size()==1);
        w(S+0x354,2,0xfff);
        for (int i=0;i<12;i++) {
            irq(20000+i*2000,true); service(nowUs);
            check("unqualified high cannot clear gate", r(S+0x354,2)==0xfff);
        }
        for (int i=0;i<12;i++) {
            irq(50000+i*2000,false); irq(50100+i*2000,true); service(nowUs);
        }
        check("no fail-open after repeated chatter", advances==1 && outputTimes.size()==1);
        irq(80000,false); irq(81000,true); service(81000); finishStep(95000);
        check("fresh qualified low recovers immediately", advances==2 && outputTimes.size()==2);
        irq(95100,false); irq(95200,true); service(95200);
        check("low interval cannot be reused", advances==2);
        // Event 10 is no longer an unqualified ingress.
        call(0x80004e58L,0x800051b0L);
        check("synthetic legacy event cannot step", advances==2);
        for (long sr : new long[]{0,0x10000}) {
            e.writeRegister("SR",sr); service(96000);
            check("caller interrupt mask preserved", (e.readRegister("SR").longValue()&0x10000)==sr);
        }
        e.writeRegister("SR",0);
        println("PASS ABI, IRQ gate ownership, chatter, spent lows, SR");
    }
    void square(int hz, double duty, int phase) throws Exception {
        fresh(1,25000000);
        long period=1000000L/hz;
        long rise=10000+phase, fall=rise+Math.round(1000000.0/hz*duty);
        int edges=0;
        long until=10000+phase+1000000L;
        for (long tick=10000; tick<=until+20000; tick+=1000) {
            while (Math.min(rise,fall)<=tick && Math.min(rise,fall)<until) {
                if (rise<=fall) {
                    irq(rise,true); edges++;
                    rise=10000+phase+Math.round(edges*1000000.0/hz);
                } else {
                    irq(fall,false);
                    fall=10000+phase+Math.round((edges-1+duty)*1000000.0/hz);
                    if (fall<=nowUs) fall=10000+phase+Math.round((edges+duty)*1000000.0/hz);
                }
            }
            bank(tick); service(tick); internal(tick); flush(tick);
            if (tick%5000==0) scan(tick);
            if (!outputTimes.isEmpty() && tick-outputTimes.get(outputTimes.size()-1)<3000)
                check("range attack survives first 3 ms", r(S+0x354,2)==0xfff);
        }
        check("range "+hz+" Hz duty="+duty+" phase="+phase+" edges="+edges,
              edges==hz && advances==edges && outputTimes.size()==edges && periodicAdvances==0 && r(0x6258,2)==0);
        if (sequencer) for (int i=0;i<edges;i++)
            check("ordered pitch at output "+i, pitches.get(i)==485+40*(i%16));
        println("PASS range "+hz+" Hz duty="+duty+" phase="+phase+" inputs/outputs="+edges+"/"+outputTimes.size());
    }
    // Dispatches are withheld and delivered by hand here. They are delivered
    // WHOLE: this used to drive the factory half alone, and passed because a
    // beat left on the scan's countdown could be completed by the scan. With
    // a deadline the external beat is claimed for the flush and only the
    // flush completes it -- which costs nothing on the instrument, since the
    // scan is event 3 out of the same ring and a dispatcher that is not
    // running event 17 is not running the scan either.
    void dispatchJitter() throws Exception {
        fresh(1,25000000);
        irq(1004000,true); service(1004000); scan(1005000);
        irq(1006500,false); irq(1009000,true);
        scan(1010000); service(1011000);
        dispatch(1011000);
        irq(1011500,false); dispatch(1012000); dispatch(1013000);
        irq(1014000,true); service(1014000); dispatch(1014000);
        // The second beat gated at 1011000 -- on the service pass, since a
        // pending service places the gate at its target instead of waiting
        // for a dispatch -- so its spike is three milliseconds old here and
        // the attack-age guard must still be holding the countdown off.
        check("factory countdown cannot cut a just-emitted attack", r(S+0x354,2)==0xfff);
        scan(1015000); dispatch(1015000);
        // At 1015000 the spike is exactly four milliseconds old and the
        // countdown MAY legitimately cut it: that is the nominal spike
        // width, not a truncation.  The old expectation of a still-high gate
        // here was the dispatch-starved fixture stretching the spike, since
        // the countdown only fell when a dispatch ran.
        service(1016000); dispatch(1016000); dispatch(1017000);
        // With the pending service the third edge dequeues AND gates at
        // 1016000 (it is past its 2 ms period-bounded deadline); without one
        // it is the second edge that dequeues here.  Either way the newest
        // spike is a millisecond old and must be intact.
        check("queued step cannot truncate previous attack",
              advances==(deadlineBuild()?3:2) && r(S+0x354,2)==0xfff);
        // The 1 ms task is on the TIMER, not the ring: a stalled dispatcher
        // does not stop it, and it is what spends a deadline. Run both on,
        // banking every millisecond, far enough for the third beat to gate
        // and for the spikes to fall -- the deadline moves each of those
        // later by at most its own length, and a beat that was already late
        // is not moved at all.
        int gateOffs=0, wasHigh=(int)r(S+0x354,2);
        for (long t=1018000; t<=1044000; t+=1000) {
            bank(t); dispatch(t);
            // clock_service refuses to dequeue while a pulse is pending, and
            // a deadline is pending for as long as it runs. The main loop
            // calls it every pass and so retries; calling it once, on one
            // hand-picked microsecond, does not.
            if (t>=1019000) service(t);
            if (t==1020000) scan(t);
            int now=(int)r(S+0x354,2);
            if (wasHigh!=0 && now==0) gateOffs++;
            wasHigh=now;
        }
        check("deferred countdown gate-off still happens",
              gateOffs>=1 && r(S+0x354,2)==0);
        check("jitter does not merge outputs", advances==3 && outputTimes.size()==3);
        check("period is edge time, not dispatch time", r(0x61ea,2)==5);
        if (sequencer) check("jitter preserves pitches", pitches.equals(List.of(485,525,565)));
        check("pitch DAC updated between notes", !sequencer || (dac.get(0)<dac.get(1) && dac.get(1)<dac.get(2)));
        println("PASS delayed dispatch: three edges, three ordered pitches/triggers");
    }
    // Walk a steady, locked clock across the 5 ms scan grid and measure the
    // spread of accepted-edge-to-trigger-rise delays. The fall is scheduled
    // from the edge itself; the rise used to come from the 5 ms pitch scan,
    // which put it anywhere in that period - measured here at 0..4800 us,
    // uniform, with no fixed component. It now rides the 1 kHz DAC flush, so
    // one tick is the whole budget.
    void riseJitter() throws Exception {
        fresh(1,25000000);
        final long period=26200;   // whole 5 ms scans plus 200 us of walk
        final int warm=10, beats=35;
        final List<Long> edges=new ArrayList<>();
        final List<Integer> staged=new ArrayList<>(), rescanned=new ArrayList<>();
        boolean pending=false;
        long rise=10000, fall=rise+period/2, end=10000+period*beats+20000;
        for (long tick=10000; tick<=end; tick+=1000) {
            while (Math.min(rise,fall)<=tick) {
                if (rise<=fall) {
                    if (edges.size()>=beats) { rise=end+period; continue; }
                    irq(rise,true); edges.add(rise); rise+=period;
                } else {
                    irq(fall,false); fall+=period;
                }
            }
            bank(tick);
            // The gate can go out inside service() now -- the wrapper calls
            // the pending-output service around the dispatcher -- so the
            // sample window covers service and flush together.
            int before=outputTimes.size();
            long phase=r(0x6024,2), depth=r(0x6026,2), offset=r(0x6028,2);
            service(tick);
            flush(tick);
            if (outputTimes.size()>before) {
                // The fast path enters the remap PAST its per-scan chain. If
                // it ever entered at the top instead, the vibrato engine
                // would run at 1 kHz and its rate would quintuple.
                check("fast trigger leaves the per-scan vibrato chain alone",
                      r(0x6024,2)==phase && r(0x6026,2)==depth && r(0x6028,2)==offset);
                staged.add((int)r(S+0x358,2));
                pending=true;
            }
            if (tick%5000==0) {
                scan(tick);
                // Same DAC word the 5 ms scan reaches, or the pitch would
                // step at the scan boundary after every trigger.
                if (pending) { rescanned.add((int)r(S+0x358,2)); pending=false; }
            }
        }
        check("jitter fixture is a locked /1 clock, one output per edge",
              r(0x6233,1)==1 && r(0x6236,1)==1
              && edges.size()==beats && outputTimes.size()==beats);
        long lo=Long.MAX_VALUE, hi=Long.MIN_VALUE;
        StringBuilder each=new StringBuilder();
        for (int i=warm;i<beats;i++) {
            long delay=outputTimes.get(i)-edges.get(i);
            lo=Math.min(lo,delay); hi=Math.max(hi,delay);
            each.append(" ").append(delay);
        }
        println("rise delay us, beats "+warm+".."+(beats-1)+":"+each);
        println("edge to trigger: min="+lo+" max="+hi+" spread="+(hi-lo)+" us");
        check("every trigger's pitch was re-checked by a later scan",
              rescanned.size()>=beats-1 && staged.size()==beats);
        // The scan runs the real glide, whose fastest rate covers 99.946% of
        // the remaining distance per scan, so the first scan after a step
        // lands a fraction of a raw count short of the target: measured at 1
        // DAC count over this fixture's 40-count steps, 0 in arp mode. One
        // count is the hardware quantisation floor, so that is the tightest
        // this can be. A pitch the fast path got structurally wrong is far
        // outside it -- see bendMissingFromFastTrigger, which diverges by 60.
        for (int i=0;i<rescanned.size();i++)
            check("staged pitch "+i+" survives the scan within the glide's "
                  +"residual: "+staged.get(i)+" vs "+rescanned.get(i),
                  Math.abs(staged.get(i)-rescanned.get(i))<=1);
        check("under a 1 ms fixture the trigger rides the flush claim, not the "
              +"5 ms scan (fixture-bounded: NOT a hardware jitter figure)", hi-lo<=1000);
        println("PASS trigger on the flush claim, "+(hi-lo)+" us under a 1 ms "
                +"fixture -- see loopModelJitter for the queue term");
    }
    // Drive a locked /1 clock with the bend strip at a given offset and return
    // {the DAC word the fast trigger staged, the DAC word the next scan left}.
    // The bend check needs room under the bottom key: without the pitch
    // offset the four entries from 0 to the bottom key all read 0 V, and a
    // clamp landing on any of them would look like the floor.  So it lays
    // the curve an offset build has, the image's own curve three entries
    // earlier, continued at its last step, in the mirror every table reader
    // addresses.
    boolean offsetCurve;
    void layOffsetCurve() throws Exception {
        int[] t=new int[80];
        for (int k=0;k<80;k++) t[k]=(int)r(0x6840+2*k,2);
        if (t[0]!=t[3]) return;              // the image carries the offset already
        int step=t[79]-t[78];
        for (int k=0;k<80;k++)
            w(0x6840+2*k,2,k<=76 ? t[k+3] : Math.min(4095,t[79]+step*(k-76)));
    }
    int[] fastVersusScan(int bend) throws Exception {
        fresh(1,25000000);
        if (offsetCurve) layOffsetCurve();
        w(S+0x216,2,bend & 0xffff);
        final long period=26200;
        long rise=10000, fall=rise+period/2, end=10000+period*14;
        int beats=0; Integer staged=null, rescanned=null; boolean pending=false;
        for (long tick=10000; tick<=end; tick+=1000) {
            while (Math.min(rise,fall)<=tick) {
                if (rise<=fall) { irq(rise,true); beats++; rise+=period; }
                else { irq(fall,false); fall+=period; }
            }
            bank(tick);
            int before=outputTimes.size();
            service(tick);
            flush(tick);
            if (outputTimes.size()>before && beats>=10 && staged==null) {
                staged=(int)r(S+0x358,2); pending=true;
            }
            if (tick%5000==0) {
                scan(tick);
                if (pending) { rescanned=(int)r(S+0x358,2); pending=false; }
            }
        }
        check("bend fixture produced a fast rise and a later scan, bend="+bend,
              staged!=null && rescanned!=null);
        return new int[]{staged, rescanned};
    }
    // The fast trigger stages the step's pitch on the 1 kHz flush; the 200 Hz
    // scan reaches its own answer up to 5 ms later. They have to be the same
    // DAC word, or every trigger drops a wrong pitch under the gate until the
    // scan overwrites it - which is the bleed the instrument showed when the
    // fast path staged state+0x352 without the bend strip's offset. The
    // centred case is the control; the pushed cases carry the defect, 4000
    // drives the sum past the top of the scan's clamp and -1200 past its
    // floor. -600 does not reach the floor: this fixture's note sits near 850
    // raw, so the floor needs the larger bend, and the case asserts it
    // arrived there - entry 0 of the pitch table - or it would compare two
    // pitches the floor never touched.
    void bendAgreesWithTheScan() throws Exception {
        offsetCurve=true;
        try {
        for (int bend : new int[]{0, 60, -240, 4000, -600, -1200}) {
            int[] r = fastVersusScan(bend);
            check("the curve has room under the bottom key: entries 0 to 3 differ",
                  r(0x6840,2)<r(0x6842,2)&&r(0x6842,2)<r(0x6844,2)&&r(0x6844,2)<r(0x6846,2));
            println("bend "+bend+": fast trigger staged "+r[0]
                    +", the scan reached "+r[1]);
            check("the fast trigger and the scan stage the same DAC word at "
                  +"bend "+bend+": "+r[0]+" vs "+r[1], r[0]==r[1]);
            if (bend == -1200)
                check("bend -1200 reaches the floor, entry 0 of the pitch table: "
                      +r[1]+" vs "+r(0x6840,2), r[1]==r(0x6840,2));
        }
        } finally { offsetCurve=false; }
        println("PASS fast trigger and scan agree across the bend range, both clamps included");
    }
    // The pitch scan and the 1 kHz DAC flush are separate dispatcher events
    // and nothing orders them within a millisecond. Run a whole clock both
    // ways round: every edge must produce exactly one trigger either way.
    void scanFlushOrder() throws Exception {
        for (boolean scanFirst : new boolean[]{true,false}) {
            fresh(1,25000000);
            long period=26200;
            int beats=12;
            long rise=10000, fall=rise+period/2, end=10000+period*beats+20000;
            int edges=0;
            for (long t=10000; t<=end; t+=1000) {
                while (Math.min(rise,fall)<=t) {
                    if (rise<=fall) {
                        if (edges>=beats) { rise=end+period; continue; }
                        irq(rise,true); edges++; rise+=period;
                    } else { irq(fall,false); fall+=period; }
                }
                bank(t); service(t);
                if (scanFirst) {
                    if (t%5000==0) scan(t);
                    flush(t);
                } else {
                    flush(t);
                    if (t%5000==0) scan(t);
                }
            }
            check("one trigger per edge with the "
                  +(scanFirst?"scan":"flush")+" first: "
                  +edges+" edges, "+outputTimes.size()+" outputs",
                  edges==beats && advances==beats && outputTimes.size()==beats);
        }
        println("PASS one trigger per edge whichever of scan and flush runs first");
    }

    void divideAndSlow() throws Exception {
        for (int divisor : new int[]{1,2,8}) {
            fresh(divisor,25000000);
            // Establish once, then test an exact phase independently of
            // acquisition's intentional initial /1 pulses.
            long t=10000;
            for (int i=0;i<8;i++) {
                irq(t,true); service(t); scan(t+5000);
                settleStep(t+5000,t+15000);
                irq(t+50000,false); t+=100000;
            }
            check("clock acquired", r(0x6233,1)==1);
            w(0x61ed,1,0);
            int before=advances, outBefore=outputTimes.size();
            for (int i=0;i<16;i++) {
                irq(t,true); service(t); scan(t+5000);
                settleStep(t+5000,t+15000);
                irq(t+50000,false); t+=100000;
            }
            check("exact /"+divisor, advances-before==16/divisor && outputTimes.size()-outBefore==16/divisor);
        }
        fresh(8,25000000);
        irq(1000000,true); service(1000000); scan(1005000);
        // Let this one finish too, or it is still in flight when the loop
        // below asks for the next dequeue and every edge shifts by one.
        settleStep(1005000,1015000);
        w(0x61ec,1,5); w(0x6233,1,1); w(0x61ed,1,3); w(0x61ea,2,100);
        int before=advances; long t=1000000;
        for (int interval : new int[]{115,150,100,100,100}) {
            irq(t+10000,false); t+=interval*1000;
            irq(t,true); service(t); scan(t+5000);
            settleStep(t+5000,t+15000);
            check("divider remains latched through disagreement", r(0x6233,1)==1);
        }
        check("jitter retains /8 phase", advances-before==1);
        fresh(1,25000000);
        t=10000;
        // The seconds between these edges are spent, not jumped: the release
        // counts milliseconds off 0x61e6, and the only thing that advances
        // that cell is the 1 ms task this runs 2001 times per beat. A jump
        // would leave the counter still and every timeout below would pass
        // on a firmware that never ticked at all.
        for (int i=0;i<9;i++) {
            irq(t,true); service(t); scan(t+5000);
            settleStep(t+5000,t+15000);
            idle(t+1000000); irq(t+1000000,false);
            idle(t+2000000); service(t+2000000);
            check("0.5 Hz presence does not time out", r(0x6236,1)==1);
            idle(t+2001000);
            t+=2001000;
        }
        check("0.5 Hz + jitter clock remains acquired", r(0x6233,1)==1 && advances==9 && outputTimes.size()==9);
        check("and the firmware has counted every one of those milliseconds",
              r(0x61e6,2)==(msTicks&0xffff), "0x61e6="+r(0x61e6,2)+" after "+msTicks+" ticks");
        idle(t+700000); service(t+700000);
        check("absence releases divider and confidence", r(0x6236,1)==0 && r(0x6233,1)==0 && r(0x61ec,1)==0);
        w(S+0x38e,2,0); internal(t+701000);
        check("internal clock resumes after release", periodicAdvances>0);
        println("PASS /1 /2 /8, phase under jitter, 0.5 Hz and timeout");
    }
    // The firmware's own millisecond clock. Three instructions in
    // clock_ms_tick are its only writer, the capture ISR stamps it at every
    // accepted edge, and clock_service releases presence when the difference
    // passes clock_release_ms. Until the fixture stopped writing the cell
    // those three instructions could be deleted with the whole clock suite
    // still green -- and on the instrument the arpeggiator would then never
    // resume after the clock was unplugged.
    void millisecondTimebase() throws Exception {
        fresh(1,25000000);
        check("a cold machine's millisecond counter reads zero", r(0x61e6,2)==0);
        for (int i=1;i<=8;i++) {
            bank(i*1000);
            check("1 ms task "+i+" advanced the counter by one",
                  r(0x61e6,2)==i, "0x61e6="+r(0x61e6,2));
        }
        // And nothing else may move it: the main loop, the DAC flush, the
        // pitch scan and both GPIO edges all run without the 1 ms task.
        long held=r(0x61e6,2);
        service(9000); flush(9000); scan(10000); irq(11000,true); irq(12000,false);
        check("only the 1 ms task advances it", r(0x61e6,2)==held,
              "0x61e6="+r(0x61e6,2)+" was "+held);

        // The release, at its boundary. clock_release_ms is asked of the
        // image rather than assumed: the init stores it scaled by the
        // cycles/ms word beside it.
        fresh(1,25000000);
        idle(5000);
        irq(6000,true); service(6000); scan(11000);
        settleStep(11000,21000);
        check("the capture ISR stamped the edge with the firmware's count",
              r(0x62f6,2)==5, "0x62f6="+r(0x62f6,2));
        long release=r(0x6250,4)/r(0x6244,4);
        check("the image carries a release to test against",
              release>=100 && release<=32000, "clock_release_ms="+release);
        while (r(0x61e6,2) < 5+release) bank(nowUs+1000);
        service(nowUs);
        check("presence holds on the last millisecond before the release",
              r(0x6236,1)==1, release+" ms since the edge");
        bank(nowUs+1000); service(nowUs);
        check("and goes on the one past it", r(0x6236,1)==0,
              (release+1)+" ms since the edge");
        println("PASS the firmware owns 0x61e6 and the release is counted off it");
    }

    // The 4 ms refractory, from both sides. docs/CLOCK.md says accepted
    // rising transitions are at least clock_min_ms apart, and until now no
    // fixture ever presented two closer than 5 ms: the frequency sweep tops
    // out at 200 Hz and every hand-built case spaces them wider. The
    // rejecting branch was therefore never taken, and storing the window in
    // milliseconds instead of COUNT cycles -- 160 ns at 25 MHz -- left the
    // whole suite green while a ringing source had both of its edges
    // accepted and the divider measured half the period.
    //
    // A rise only reaches the refractory once a low has qualified, so each
    // pair here is rise, fall, rise with the low run wider than the chatter
    // window beside it.
    void refractoryRejectsACloseEdge() throws Exception {
        long window=r(0x624c,4)/r(0x6244,4);   // clock_min_ms, asked of the image
        check("the image carries a refractory to test against",
              window>=1 && window<=4, "clock_min_ms="+window);
        for (boolean close : new boolean[]{false,true}) {
            long second=close ? window-1 : window+1;   // ms after the first rise
            long rise=10000+second*1000;
            fresh(1,25000000);
            // Nine milliseconds on the counter before the first edge, so the
            // ms stamp the ISR takes is a number and not the zero a fresh
            // machine would give either way.
            idle(9000);
            irq(10000,true);
            check("the first edge is accepted and acquires (close="+close+")",
                  r(0x6236,1)==1 && r(0x6234,1)==1,
                  "presence="+r(0x6236,1)+" head="+r(0x6234,1));
            irq(10500,false);            // low, wider than the chatter window
            idle(rise-1000);             // and the counter moves while it is low
            long stamp=r(0x623c,4), msStamp=r(0x62f6,2), head=r(0x6234,1);
            check("the counter moved under the low, so the stamps differ",
                  r(0x61e6,2)!=msStamp, "0x61e6="+r(0x61e6,2)+" stamp="+msStamp);
            irq(rise,true);
            if (close) {
                check("a rise inside the refractory moves neither timestamp",
                      r(0x623c,4)==stamp && r(0x62f6,2)==msStamp,
                      "count "+r(0x623c,4)+" vs "+stamp+", ms "+r(0x62f6,2)+" vs "+msStamp);
                check("and queues nothing", r(0x6234,1)==head,
                      "head "+r(0x6234,1)+" was "+head);
            } else {
                check("a rise past the refractory takes both timestamps",
                      r(0x623c,4)!=stamp && r(0x62f6,2)==r(0x61e6,2),
                      "count "+r(0x623c,4)+" vs "+stamp+", ms "+r(0x62f6,2)+" vs "+r(0x61e6,2));
                check("and queues an entry", r(0x6234,1)==head+1,
                      "head "+r(0x6234,1)+" was "+head);
            }
            // Drain whatever is queued: the first edge gates either way, and
            // the second only if it was taken.
            service(rise); finishStep(rise+20000);
            service(nowUs); finishStep(nowUs+20000);
            check("the gate count matches what the FIFO was allowed to hold",
                  outputTimes.size()==(close?1:2),
                  outputTimes.size()+" outputs for a "+second+" ms interval");
        }
        println("PASS the "+window+" ms refractory rejects the close edge and passes the next");
    }
    // The refractory and the rearm follow settings cells 2 and 3 without a
    // restart.  A received write changes the mirror and nothing else; the
    // next pass of the main-loop wrapper works the COUNT thresholds out
    // again, and the capture ISR compares against those.  Each case is a
    // rise, a low and a rise that the cells as booted - 4 ms, 250 us -
    // would decide the other way; the last case is the control, the same
    // pair at the booted cells.  (Audit 2026-09-24, finding 5: clock_init
    // worked the thresholds out once, at boot, and an NRPN write reached
    // the dump but not the clock.)
    void thresholdsFollowTheCells() throws Exception {
        // clock_min_ms, clock_rearm_us, the fall, the second rise, taken
        long[][] cases={{1,250,10500,12000,1},{4,1000,15500,16000,0},{4,250,15500,16000,1}};
        for (long[] c : cases) {
            fresh(1,25000000);
            long perMs=r(0x6244,4);
            check("at boot the image's own cells, 4 ms and 250 us, as COUNT thresholds",
                  r(0x6804,2)==4 && r(0x6806,2)==250 && r(0x624c,4)==perMs*4 && r(0x6248,4)==perMs*250/1000,
                  "cells "+r(0x6804,2)+","+r(0x6806,2)+" thresholds "+r(0x624c,4)+","+r(0x6248,4));
            w(0x6804,2,c[0]); w(0x6806,2,c[1]);
            service(9000);
            check("one pass of the wrapper later the thresholds are "+c[0]+" ms and "+c[1]+" us",
                  r(0x624c,4)==perMs*c[0] && r(0x6248,4)==perMs*c[1]/1000,
                  "min="+r(0x624c,4)+" rearm="+r(0x6248,4));
            irq(10000,true);
            check("the first rise is taken", r(0x6236,1)==1 && r(0x6234,1)==1,
                  "presence="+r(0x6236,1)+" head="+r(0x6234,1));
            irq(c[2],false);
            long head=r(0x6234,1);
            irq(c[3],true);
            check("a rise "+(c[3]-10000)/1000.0+" ms after the first, "+(c[3]-c[2])+" us after the low, "
                  +(c[4]==1?"is taken":"is refused")+" at "+c[0]+" ms and "+c[1]+" us",
                  r(0x6234,1)==head+c[4], "head "+r(0x6234,1)+" was "+head);
        }
        println("PASS the refractory and the rearm follow cells 2 and 3 on the next pass, without a restart");
    }
    // The lock follows settings cell 4, clock_lock_pulses.  The count of
    // agreeing intervals starts at one on the first edge, starts again at
    // one on the second (there is no earlier interval to agree with), goes
    // up by one per agreeing interval and stops at the cell; the lock is
    // taken when the count reaches the cell.  So a steady clock locks on
    // edge N+1 for a cell of N.  (2026-09-24, beside the audit's finding 5:
    // the lock compared the count with the build's number while the count
    // stopped at the cell, so a cell below the build's number never locked.)
    void lockFollowsTheCell() throws Exception {
        for (int pulses : new int[]{2,8}) {
            fresh(1,25000000);
            w(0x6808,2,pulses);
            long t=10000; int locked=0;
            for (int i=1;i<=12 && locked==0;i++) {
                irq(t,true); service(t); scan(t+5000);
                settleStep(t+5000,t+15000);
                irq(t+50000,false);
                if (r(0x6233,1)==1) locked=i;
                t+=100000;
            }
            check("with cell 4 at "+pulses+" a steady clock locks on edge "+(pulses+1)+": it locked on "
                  +(locked==0?"none of twelve":"edge "+locked), locked==pulses+1);
        }
        println("PASS the clock locks where cell 4 says, below the build's number and above it");
    }
    void overflowAndWrap() throws Exception {
        fresh(1,25000000);
        for (int i=0;i<40;i++) { irq(10000+i*5000,true); irq(12500+i*5000,false); }
        check("bounded FIFO reports overflow", r(0x6258,2)==9 && r(0x6234,1)==31 && r(0x6235,1)==0);
        // These edges are hundreds of milliseconds old, so every one of them
        // is already past its deadline and gates on the first flush.
        for (int i=0;i<31;i++) {
            service(225000+i*5000); scan(225000+i*5000);
            settleStep(225000+i*5000,225000+i*5000+4000);
        }
        check("overflow preserved every queued entry", advances==31 && outputTimes.size()==31);
        check("FIFO drained safely", r(0x6234,1)==r(0x6235,1));
        fresh(1,60000000);
        long start=0xffffffffL*1000000L/frequency-2000;
        irq(start,true); service(start); scan(start+1000);
        // The falling edge first, then the flushes: this beat IS fresh, so a
        // deadline holds its gate for a few milliseconds and clock_service
        // will not dequeue the next edge until it has gone out.
        settleStep(start+1000,start+2400);
        irq(start+2500,false);
        settleStep(start+2500,start+4800);
        irq(start+5000,true);
        // clock_service will not cut a 4 ms attack, and the deadline moved
        // the previous gate later, so this dequeue has to be RETRIED the way
        // the main loop retries it -- every pass -- and not attempted once on
        // a hand-picked microsecond.
        finishStep(start+26000);
        check("COUNT wrap keeps 5 ms interval", r(0x61ea,2)==5 && advances==2 && outputTimes.size()==2);
        println("PASS bounded FIFO overrun/drain and COUNT wrap at 60 MHz");
    }
    void longLowAndTies() throws Exception {
        fresh(1,25000000);
        bank(1000);
        check("continuous long low banked", r(0x6232,1)==2);
        long wrapped=0x100000000L*1000000L/frequency+100;
        irq(wrapped,true); service(wrapped); scan(wrapped+5000);
        settleStep(wrapped+5000,wrapped+5500);
        check("first pulse after idle COUNT wrap is kept", advances==1 && outputTimes.size()==1);
        w(GPIO+0x60,4,0); bank(wrapped+6000);
        check("spent low cannot be re-banked", r(0x6232,1)==0);
        irq(wrapped+7000,false);
        w(GPIO+0xd0,4,32); bank(wrapped+8000);
        check("pending transition cannot qualify low", r(0x6232,1)==1);
        fresh(1,25000000);
        irq(10000,true); service(10000); scan(15000);
        settleStep(15000,25000);
        service(3000000); irq(3001000,false);
        bank(3002000);
        irq(100000000,true); service(100000000); scan(100005000);
        settleStep(100005000,100015000);
        check("long output age is unsigned", advances==2 && outputTimes.size()==2);
        if (sequencer) {
            fresh(1,25000000);
            w(0x61e0,1,4);
            w(0x6160,2,485); w(0x6162,2,0x7fff);
            w(0x6164,2,525); w(0x6166,2,0x7ffe);
            irq(10000,true); service(10000); scan(15000);
            settleStep(15000,25000);
            w(S+0x354,2,0x7ff); // factory spike has fallen to sustain
            irq(60000,false); irq(110000,true); service(110000);
            check("tie's input does not cut gate", r(S+0x354,2)==0x7ff);
            scan(115000);
            settleStep(115000,125000);
            check("tie does not add a trigger", outputTimes.size()==1 && r(0x6237,1)==0);
            irq(160000,false); irq(210000,true); service(210000);
            // The retrigger is marked by the CLAIM now. With a deadline the
            // countdown is written at phase A, not here, so 0x60ee is still
            // zero at this point and is no longer the thing that says a pulse
            // is owed.
            check("note after tie explicitly retriggers",
                  r(S+0x354,2)==0 && (r(0x60ee,1)==1 || r(0x625b,1)!=0));
            scan(215000);
            settleStep(215000,225000);
            irq(260000,false); irq(310000,true); service(310000); scan(315000);
            settleStep(315000,325000);
            check("rest completes without a trigger", outputTimes.size()==2 && r(0x6237,1)==0);
        }
        println("PASS long-idle qualification, pending-edge race, rests/ties");
    }
    void warmRestart() throws Exception {
        fresh(1,25000000);
        // A first beat has no acquired period and completes at once, so the
        // held trigger has to be a SECOND beat: with a deadline built it sits
        // as claim 3 on a stored COUNT target, without one as the claim or
        // the scan countdown, depending on where the build parks the wait.
        irq(10000,true); service(10000); finishStep(19000);
        irq(35000,false); irq(60000,true); service(60000);
        int outs=outputTimes.size();
        check("restart fixture has an in-flight trigger",
              (r(0x60ee,1)==1 || r(0x625b,1)!=0) && r(0x6237,1)==1);
        w(0x6234,1,7); w(0x6235,1,5); w(0x6258,2,29);
        w(GPIO+0x60,4,0); time(61000);
        startup();
        check("warm restart clears FIFO and ownership", r(0x6234,4)==0 && r(0x6258,2)==0);
        check("warm restart cancels pre-restart trigger",
              r(0x60ee,1)==0 && r(0x625b,1)==0);
        // Every completing context: the scan, a bare pending pass, and a
        // whole flush. None may emit the cancelled trigger.
        scan(65000); pending(66000); flush(67000); bank(68000);
        check("warm restart cannot emit a stale trigger",
              outputTimes.size()==outs);
        println("PASS warm restart clears queued and pending clock work");
    }
    // Step the three bit-field forms where the factory actually uses them and
    // check them against hand-computed results: BFINS through the workaround
    // in step(), BFEXTU and BFEXTS as SLEIGH executes them. If a later Ghidra
    // fixes BFINS, or breaks one of the other two, the glide silently returns
    // rubbish again -- so assert all three rather than trust them.
    void bitFieldInstructions() throws Exception {
        fresh(1,25000000);
        e.writeRegister("SP",0x7800); e.writeRegister("LR",0x100);
        // BFINS R12,R10,0x18,0x8 -- __floatunsisf placing an exponent. This is
        // the one SLEIGH gets wrong; without the workaround it yields 0x7f00.
        e.writeRegister("R12",0x01000000L); e.writeRegister("R10",0x7fL);
        jump(0x800133f8L); step();
        check("BFINS inserts at bit 24 and leaves the rest", reg(12)==0x7f000000L);
        // BFEXTU R9,R11,0x18,0x8 -- __extendsfdf2 taking a float's exponent.
        e.writeRegister("R11",0x87e50000L); e.writeRegister("R9",0xdeadbeefL);
        jump(0x80013476L); step();
        check("BFEXTU extracts bits 24..31", reg(9)==0x87);
        // BFEXTS R9,R8,0x0,0x10 -- the slew tail narrowing its result to int16.
        e.writeRegister("R8",0x1234ffffL); e.writeRegister("R9",0xdeadbeefL);
        jump(0x8000c104L); step();
        check("BFEXTS sign-extends a negative halfword", reg(9)==0xffffffffL);
        e.writeRegister("R8",0x12347fffL); e.writeRegister("R9",0xdeadbeefL);
        jump(0x8000c104L); step();
        check("BFEXTS leaves a positive halfword alone", reg(9)==0x7fff);
        // End to end: the soft-float library the glide runs on, exact IEEE.
        e.writeRegister("R12",485); call(0x800133c4L,0x100);
        check("__floatunsisf(485) == 43f28000", reg(12)==0x43f28000L);
        e.writeRegister("R12",0x40000000L); e.writeRegister("R11",0x40400000L);
        call(0x8001326cL,0x100);
        check("__mulsf3(2.0,3.0) == 40c00000", reg(12)==0x40c00000L);
        e.writeRegister("R12",0x43f28000L); call(0x8001346cL,0x100);
        check("__extendsfdf2(485.0) == 407e5000:00000000",
              reg(11)==0x407e5000L && reg(10)==0);
        println("PASS bit-field instructions and factory soft-float");
    }
    // The internal clock's beat is the factory tempo path inside event 17,
    // not a GPIO edge, so clock_settle takes its "no external clock" branch:
    // a wait of gate_settle_scans+1 SCANS, and no claim on the 1 kHz flush.
    // The wait itself is a measured RC fact and stays - the output pole is
    // tau 0.9 ms, so a gate raised with the pitch store sits 132 cents short
    // on an octave jump. What it should not ALSO cost is the scan grid: the
    // settle is milliseconds, and quantising it to 5 ms scans is the whole
    // of the beat's jitter. Walk the tempo across that grid and measure.
    void internalJitter() throws Exception {
        // Ask the FIRMWARE what settle this build carries, and hold it to the
        // configuration's. On a deadline build the wait is the COUNT target
        // phase A stores; on an older one it is the countdown clock_settle
        // writes. askInternalSettleMs() reads whichever this image is.
        final int settleMs=askInternalSettleMs();
        println("internal settle this build asks for: "+settleMs+" ms");
        fresh(1,25000000);
        // 26 ms is a whole number of milliseconds and NOT a multiple of the
        // 5 ms scan, so successive beats land on every phase of the grid.
        w(S+0x34a,2,26); w(S+0x38e,2,1);
        for (long tick=10000; tick<=760000; tick+=1000) {
            bank(tick); service(tick); internal(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
        // ...and again with the scan AHEAD of the flush. The claim is dropped
        // by whichever context completes the step, so a scan that reaches a
        // beat first must fire it once and leave nothing for the flush; the
        // count below is what catches a second spike if it does not.
        int beforeBeats=beatTimes.size(), beforeOut=outputTimes.size();
        for (long tick=761000; tick<=1200000; tick+=1000) {
            bank(tick); service(tick); internal(tick);
            if (tick%5000==0) scan(tick);
            flush(tick);
        }
        check("scan before flush: still one trigger per internal beat",
              beatTimes.size()-beforeBeats>=10
              && outputTimes.size()-beforeOut==beatTimes.size()-beforeBeats);
        check("jitter fixture is the INTERNAL clock, no external presence",
              r(0x6236,1)==0 && r(0x6233,1)==0 && periodicAdvances>=20);
        check("one trigger per internal beat",
              outputTimes.size()==beatTimes.size() && beatTimes.size()>=20);
        long lo=Long.MAX_VALUE, hi=Long.MIN_VALUE;
        StringBuilder each=new StringBuilder();
        for (int i=5;i<beforeBeats;i++) {
            long delay=outputTimes.get(i)-beatTimes.get(i);
            lo=Math.min(lo,delay); hi=Math.max(hi,delay);
            each.append(" ").append(delay);
        }
        println("internal beat to trigger us, beats 5..."+(beforeBeats-1)+":"+each);
        println("internal beat to trigger: min="+lo+" max="+hi+" spread="+(hi-lo)+" us");
        // The settle is not given up to buy the promptness.
        check("every internal beat still gets its full "+expectedInternalSettleMs
              +" ms settle", lo>=expectedInternalSettleMs*1000L, "min "+lo+" us");
        // The target is 1-2 ms peak to peak, on every build, on both clocks.
        check("under a 1 ms fixture the internal beat rides the flush claim "
              +"(fixture-bounded: NOT a hardware jitter figure)", hi-lo<=2000);
        println("PASS internal clock trigger jitter "+(hi-lo)+" us peak to peak");
    }
    // clock_settle is reached from the arp's own advance AND from three
    // key-scan sites, and both take the "no external clock" branch. Only the
    // BEAT is claimed for the flush: with the arp and the sequencer both off
    // the note is a key under a finger, its latency is the player's own, and
    // it is left on the scan exactly as it was. Drive the routine at both
    // settings and check which of them arms.
    void keyboardKeepsTheScan() throws Exception {
        fresh(1,25000000);
        w(0x6236,1,0); w(0x60ee,1,0); w(0x625b,1,0);
        w(S+0x340,1,0); w(S+0x341,1,0);
        call(0x8001c700L,0x100);
        // Unclaimed, the countdown is what it always was: SCANS, one more
        // than the settle asked for, and the pitch scan is what spends it.
        // The count itself depends on the build; that it is the SCAN's does
        // not, and the claim being clear is what says so.
        check("a key with the arp and sequencer off is not claimed by the flush",
              r(0x625b,1)==0 && r(0x60ee,1)>=1);
        // Claimed, the flush owns it: claim 1 fires on the next flush, claim
        // 2 stages the pitch and holds the gate for the settle.  What holds
        // the wait depends on the build: a deadline build leaves 0x60ee at
        // ZERO -- phase A computes the whole wait as a COUNT target from the
        // actual transfer, and anything spent before that transfer would be
        // the settle-before-pitch defect -- while an older build writes the
        // settle in MILLISECONDS here, not in scans.
        w(0x60ee,1,0); w(0x625b,1,0); w(S+0x340,1,1);
        call(0x8001c700L,0x100);
        // Which of the two is the configuration's to say: claim 2 holds the
        // gate for a settle, and claim 1 is right only where none was asked
        // for. This accepted either, however built.
        int beatClaim=(int)r(0x625b,1);
        check("the internal beat is claimed by the flush: claim "
              +(expectedInternalSettleMs>0?2:1)+" for a "+expectedInternalSettleMs
              +" ms settle", beatClaim==(expectedInternalSettleMs>0?2:1),
              "claim "+beatClaim);
        check("a held claim leaves the wait where this build spends it",
              beatClaim!=2 || (deadlineBuild() ? r(0x60ee,1)==0
                                               : r(0x60ee,1)>=1));
        w(0x60ee,1,0); w(0x625b,1,0); w(S+0x340,1,0); w(S+0x341,1,1);
        call(0x8001c700L,0x100);
        check("a playing sequence is a beat too", r(0x625b,1)==beatClaim);
        println("PASS the keyboard alone keeps the scan; the beat takes the flush");
    }
    // ---- The factory main loop, modeled -----------------------------------
    //
    // riseJitter() and internalJitter() above drive service() and flush()
    // every 1000 us, so the spread they measure cannot exceed one tick
    // whatever the firmware does.  What they prove is that the trigger takes
    // the flush CLAIM instead of waiting for the 5 ms pitch scan; they were
    // never a measurement of its latency, and the bounds they assert are the
    // fixture's tick rather than the firmware's behaviour.
    //
    // The instrument runs no 1 kHz loop.  0x80007c5a calls clock_service and
    // then the factory dispatcher at 0x80004c64, which takes ONE event from
    // its 32-entry ring per pass.  Event 17 is POSTED at 1 kHz by the timer
    // and the 200 Hz pitch pass is a separate ring event, so 1200 posts per
    // second compete for one pop per pass and the trigger waits behind
    // whatever is ahead of it. Queue depth is one real term, but the scan-rate
    // experiment bounded it as small and moving the dequeue onto the punctual
    // 1 ms task did not change the hardware distribution. The fixture sets
    // both waits to zero and cannot localise synchronous note selection.
    //
    // Hardware for comparison -- image 1a5b8110, external clock, n=1150:
    // min 258 us, mean 1.55 ms, max 3.62 ms, sigma 1.04 ms, so 3.36 ms peak
    // to peak.  Identical for a square wave and a descending saw, and not
    // Gaussian (range/sigma 3.23 where noise at that count gives ~6.5), so
    // the spread is not analog and not the input conditioning.
    static final int EV_FLUSH = 17, EV_SCAN = 3;

    // competingHz is the factory traffic this harness cannot execute -- MIDI,
    // USB, the keyboard scan, pressure -- posted into the same ring.  Only the
    // SLOT is modeled, not the handler's run time, so this is a lower bound on
    // what real traffic costs the trigger.  It is a free parameter precisely
    // because nothing in the repo pins it; the sweep exists to find what value
    // reproduces the instrument, not to assert one.
    //
    // {min, max, spread, mean, outputs} in microseconds, or null if the ring
    // overflowed: a loop that cannot drain its posts is not a model of an
    // instrument that plays.
    long[] loopModel(int loopHz, int competingHz) throws Exception {
        return loopModel(loopHz,competingHz,loopHz);
    }

    // serviceHz is an artificial rate for clock_service polling the FIFO.
    // This sweep once motivated moving the dequeue to the 1 ms task because a
    // 250-300 Hz value reproduces the scale. Hardware directly refuted that
    // wait: the move left the 3.4 ms range unchanged. Keep the sweep as the
    // honest limit of the model, not as evidence that this is the real rate.
    long[] loopModel(int loopHz, int competingHz, int serviceHz) throws Exception {
        fresh(1,25000000);
        final long period=26200;   // whole 5 ms scans plus 200 us of walk
        final int warm=6, beats=20;
        final long loopUs=1000000L/loopHz;
        final List<Integer> ring=new ArrayList<>();
        final List<Long> edges=new ArrayList<>();
        long rise=10000, fall=rise+period/2, end=10000+period*beats+20000;
        long tTimer=10000, tLoop=10000;
        final long competeUs=competingHz>0?1000000L/competingHz:0;
        long tCompete=competeUs>0?10000:Long.MAX_VALUE;
        final long serviceUs=1000000L/serviceHz;
        long tService=10000;
        boolean overflow=false;
        while (tTimer<=end || tLoop<=end) {
            long t=Math.min(Math.min(tTimer<=end?tTimer:Long.MAX_VALUE,
                                     tLoop<=end?tLoop:Long.MAX_VALUE),
                   Math.min(tCompete<=end?tCompete:Long.MAX_VALUE,
                            tService<=end?tService:Long.MAX_VALUE));
            while (Math.min(rise,fall)<=t) {
                if (rise<=fall) {
                    if (edges.size()>=beats) { rise=end+period; continue; }
                    irq(rise,true); edges.add(rise); rise+=period;
                } else { irq(fall,false); fall+=period; }
            }
            if (t==tTimer) {
                bank(t);
                // The timer POSTS; it does not dispatch.
                if (ring.size()>=32) overflow=true; else ring.add(EV_FLUSH);
                if (t%5000==0) {
                    if (ring.size()>=32) overflow=true; else ring.add(EV_SCAN);
                }
                tTimer+=1000;
            }
            if (t==tCompete) {
                if (ring.size()>=32) overflow=true; else ring.add(0);
                tCompete+=competeUs;
            }
            if (t==tService) {
                service(t);                    // the FIFO dequeue, on its own rate
                tService+=serviceUs;
            }
            if (t==tLoop) {
                if (!ring.isEmpty()) {         // the dispatcher takes exactly one
                    int ev=ring.remove(0);
                    // A foreign handler costs the trigger its slot; the
                    // harness cannot run the factory's, so it costs only that.
                    if (ev==EV_FLUSH) flush(t); else if (ev==EV_SCAN) scan(t);
                }
                // A deadline build's wrapper services pending output around
                // the dispatcher on every pass, so the model must too:
                // phase A runs a pass behind the claim and the gate goes out
                // on the pass its target expires, whatever the ring holds.
                if (deadlineBuild()) pending(t);
                tLoop+=loopUs;
            }
        }
        if (overflow) return null;
        if (outputTimes.size()<beats || edges.size()<beats) return null;
        long lo=Long.MAX_VALUE, hi=Long.MIN_VALUE, sum=0;
        int n=0;
        for (int i=warm;i<beats;i++) {
            long delay=outputTimes.get(i)-edges.get(i);
            lo=Math.min(lo,delay); hi=Math.max(hi,delay); sum+=delay; n++;
        }
        return new long[]{lo,hi,hi-lo,sum/n,outputTimes.size()};
    }

    // Hardware, image 1a5b8110, n=1150.
    static final long HW_MIN=258, HW_MEAN=1550, HW_MAX=3620;

    // The fast path declines when 0x2eee != 0 -- a real portamento time --
    // because it stages the step's TARGET while the scan stages wherever the
    // glide has got to.  The decline block at 0x8001c1dc drops the claim and
    // arms the scan's countdown, so the 5 ms scan gates the beat, on the
    // glide's own position.
    //
    // 0x2eee is the scan's to write.  glide_rate_value (0x8001ef10) answers
    // zero while the pressure blend's live byte 0x6d30 is set, zero while
    // the PORTAMENTO knob (0x3866, state+0x306) sits in its deadzone below
    // 0x30, and otherwise the factory table at the index the scan works out
    // of the knob; seq_glide (0x8001b610) asks the same knob first while the
    // sequencer plays, blend or not.  This probe used to drive 0x2ee0 and
    // 0x2ee6, the arp's tempo mirrors, which nothing on that path reads, and
    // scan() never ran the block that turns the knob into the index: 0x2eee
    // came out zero in every mode, and the probe printed "decline
    // unreachable" on the pressure-off build too, where the instrument
    // declines every beat once the knob is past its deadzone.  Now it moves
    // the knob, holds 0x2eee to that rule at every corner of it, and
    // wherever the rule says this build declines, asserts what the decline
    // does.
    void declinedGlideJitter() throws Exception {
        fresh(1,25000000);
        final int live=(int)r(0x6d30,1);
        // The seq fixture plays its take (fresh() starts the transport), so
        // there seq_glide is the writer; the arp fixture never plays one.
        final boolean playing=r(0x6158,1)==2;
        check("the blend's live byte is what the configuration built, "
              +"pressure_portamento="+expectedBlend,
              (live!=0)==(expectedBlend!=0), "0x6d30="+live);
        for (int transport : new int[]{0,2})
            for (int knob : new int[]{0,0x2f,0x30,0x200,0x3ff}) {
                fresh(1,25000000);
                w(0x6158,1,transport);
                w(S+0x306,2,knob);
                knobScan(10000);
                long rate=r(0x2eee,2), entry=r(0x80015150L+2L*knob,2);
                boolean glides=knob>=0x30 && (live==0 || transport==2);
                check("knob 0x"+Integer.toHexString(knob)+", sequencer "
                      +(transport==2?"playing":"stopped")+", blend "
                      +(live!=0?"on":"off")+": 0x2eee is "
                      +(glides?"the table's "+entry:"zero"),
                      glides ? rate!=0 && rate==entry : rate==0,
                      "0x2eee="+rate);
            }
        // Twenty edges of a locked /1 clock over the scan grid, with the
        // knob at zero and then raised, over the same notes.
        final int warm=6, beats=20;
        List<Long> edges=glideTrain(0,beats);
        check("knob at zero: one gate per edge",
              edges.size()==beats && advances==beats && outputTimes.size()==beats,
              edges.size()+" edges, "+advances+" advances, "+outputTimes.size()+" gates");
        check("knob at zero: 0x2eee is zero on every scan", glideScans==0,
              glideScans+" of "+trainScans+" scans glided");
        for (int i=warm;i<beats;i++)
            check("knob at zero: the flush gates beat "+i, !gatedOnScan.get(i),
                  "the scan gated it");
        final List<Integer> snapped=new ArrayList<>(dac);
        long[] snap=edgeToGate(edges,warm);
        println("  knob 0 (snapping): edge to gate min="+snap[0]+" max="+snap[1]
                +" spread="+(snap[1]-snap[0])+" us");
        edges=glideTrain(0x200,beats);
        check("knob at 0x200: one gate per edge on a locked clock",
              edges.size()==beats && advances==beats && outputTimes.size()==beats
              && r(0x6233,1)==1,
              edges.size()+" edges, "+advances+" advances, "+outputTimes.size()
              +" gates, lock="+r(0x6233,1));
        long[] up=edgeToGate(edges,warm);
        println("  knob 0x200 (0x2eee="+r(0x2eee,2)+"): edge to gate min="+up[0]
                +" max="+up[1]+" spread="+(up[1]-up[0])+" us");
        if (live!=0 && !playing) {
            // The blend is the portamento and no take is playing: every
            // corner of the rule above answered zero, so there is no decline
            // to measure, and the knob must leave the trigger exactly where
            // it was.
            check("knob at 0x200, blend on, arp: 0x2eee is zero on every scan",
                  glideScans==0, glideScans+" of "+trainScans+" scans glided");
            for (int i=warm;i<beats;i++)
                check("knob at 0x200, blend on, arp: the flush still gates beat "+i,
                      !gatedOnScan.get(i), "the scan gated it");
            println("PASS glide probe: with the blend on and no take playing the"
                    +" knob leaves 0x2eee at zero, so this build never declines");
            return;
        }
        // The decline, beat by beat.  It shows as where each gate goes out
        // and on which DAC word, so the notes move under the fixture - the
        // take's steps, or two held keys in the arp: a beat repeating one
        // note gives a gate that staged the target and a gate that took the
        // glide the same word, and nothing here could tell them apart.
        check("knob at 0x200: 0x2eee is nonzero on every scan",
              glideScans==trainScans, glideScans+" of "+trainScans+" scans glided");
        for (int i=warm;i<beats;i++) {
            check("knob at 0x200: beat "+i+" gates on the scan's glide position: "
                  +dac.get(i)+" vs "+scanWords.get(i),
                  dac.get(i).equals(scanWords.get(i)));
            check("knob at 0x200: the decline hands beat "+i+" to the 5 ms scan",
                  gatedOnScan.get(i), "the flush gated it");
            check("knob at 0x200: beat "+i+" gates mid-glide, not on its note's"
                  +" own word "+snapped.get(i)+", so a gate that staged the"
                  +" target would show", !dac.get(i).equals(snapped.get(i)),
                  "gated "+dac.get(i));
        }
        check("knob at 0x200: the declined beats spread over at most one scan"
              +" period, "+(up[1]-up[0])+" us", up[1]-up[0]<=SCAN_US);
        println("PASS glide decline: every beat from "+warm+" on declined to the"
                +" scan and gated on its glide; spread "+(up[1]-up[0])+" us, one"
                +" scan period at most, where the 1-2 ms target is "
                +TARGET_SPREAD_US+" us");
    }
    // The fixture's pitch scan period, and so the most a declined beat can
    // wait for the scan that gates it.
    static final long SCAN_US=5000;
    // One locked /1 clock of `beats` edges walked over the scan grid, with
    // the PORTAMENTO knob at `knob` and every scan entered where it works
    // the glide index out of it.  An arp image holds a second key a fifth
    // up, so every beat changes note the way a take's steps do.  Records,
    // per gate, whether a scan raised it and the DAC word the first scan at
    // or after it left: the glide's own position at that gate.
    final List<Boolean> gatedOnScan=new ArrayList<>();
    final List<Integer> scanWords=new ArrayList<>();
    int glideScans, trainScans;
    List<Long> glideTrain(int knob, int beats) throws Exception {
        fresh(1,25000000);
        if (!sequencer) {
            w(S+0x21a,1,2); w(S+0x21b+7,1,1);
            e.writeRegister("R12",7); call(0x8001a020L,0x100);
        }
        w(S+0x306,2,knob);
        gatedOnScan.clear(); scanWords.clear(); glideScans=0; trainScans=0;
        final long period=26200;
        final List<Long> edges=new ArrayList<>();
        long rise=10000, fall=rise+period/2, end=10000+period*beats+20000;
        for (long tick=10000; tick<=end; tick+=1000) {
            while (Math.min(rise,fall)<=tick) {
                if (rise<=fall) {
                    if (edges.size()>=beats) { rise=end+period; continue; }
                    irq(rise,true); edges.add(rise); rise+=period;
                } else { irq(fall,false); fall+=period; }
            }
            bank(tick); service(tick); flush(tick);
            while (gatedOnScan.size()<outputTimes.size()) gatedOnScan.add(false);
            if (tick%SCAN_US==0) {
                knobScan(tick);
                trainScans++;
                if (r(0x2eee,2)!=0) glideScans++;
                while (gatedOnScan.size()<outputTimes.size()) gatedOnScan.add(true);
                while (scanWords.size()<outputTimes.size()) scanWords.add((int)r(S+0x358,2));
            }
        }
        return edges;
    }
    // {min, max} of edge-to-gate over the edges from `from` on.
    long[] edgeToGate(List<Long> edges, int from) {
        long lo=Long.MAX_VALUE, hi=Long.MIN_VALUE;
        for (int i=from;i<edges.size();i++) {
            long d=outputTimes.get(i)-edges.get(i);
            lo=Math.min(lo,d); hi=Math.max(hi,d);
        }
        return new long[]{lo,hi};
    }

    void loopModelJitter() throws Exception {
        println("main-loop model: one dispatcher pop per pass; hardware was"
                +" min="+HW_MIN+" mean="+HW_MEAN+" max="+HW_MAX+" us");
        long widest=0;
        int matches=0, usable=0;
        for (int loopHz : new int[]{2500,2000,1600,1400}) {
            for (int competingHz : new int[]{0,400,800,1200}) {
                long[] m=loopModel(loopHz,competingHz);
                if (m==null) {
                    println("  loop "+loopHz+" Hz + "+competingHz+" Hz other:"
                            +" ring overflowed or lost an output");
                    continue;
                }
                usable++;
                // Within 25% on all three moments: close enough to say the
                // queue reproduces the instrument, loose enough not to
                // pretend a four-parameter model is a measurement.
                boolean near=Math.abs(m[0]-HW_MIN)<=HW_MIN/4+100
                          && Math.abs(m[3]-HW_MEAN)<=HW_MEAN/4
                          && Math.abs(m[1]-HW_MAX)<=HW_MAX/4;
                if (near) matches++;
                println("  loop "+loopHz+" Hz + "+competingHz+" Hz other: min="+m[0]
                        +" max="+m[1]+" spread="+m[2]+" mean="+m[3]+" us"
                        +(near?"   <== reproduces the instrument":""));
                widest=Math.max(widest,m[2]);
            }
        }
        println("  models reproducing all three hardware moments: "+matches);
        // The instrument says the flush is punctual and only the external
        // clock spreads.  The FIFO dequeue is the one stage the internal beat
        // never uses, so sweep it alone against a 1 kHz dispatcher.
        println("dequeue-starved model: dispatcher punctual at 1 kHz,"
                +" clock_service polling slower");
        for (int serviceHz : new int[]{1000,600,400,300,250,200}) {
            long[] m=loopModel(2000,0,serviceHz);
            if (m==null) { println("  service "+serviceHz+" Hz: lost an output"); continue; }
            usable++;
            boolean near=Math.abs(m[0]-HW_MIN)<=HW_MIN/4+100
                      && Math.abs(m[3]-HW_MEAN)<=HW_MEAN/4
                      && Math.abs(m[1]-HW_MAX)<=HW_MAX/4;
            if (near) matches++;
            println("  service "+serviceHz+" Hz ("+(1000000/serviceHz)+" us): min="+m[0]
                    +" max="+m[1]+" spread="+m[2]+" mean="+m[3]+" us"
                    +(near?"   <== reproduces the instrument":""));
            widest=Math.max(widest,m[2]);
        }
        println("  models reproducing all three hardware moments: "+matches);
        // Two different properties, depending on what was built.
        //
        // Without a deadline the model must be ABLE to show a spread the 1 ms
        // fixture cannot, or this test is as blind as the one it supplements
        // and the instrument's 3.36 ms has no explanation here.
        //
        // With one, the same model is the measurement of the fix: the gate is
        // placed a fixed time after the ACCEPTED EDGE, so every queueing
        // configuration that reproduced the instrument must now come in under
        // the 1-2 ms target. These are model microseconds and the model
        // charges the dispatch slot but not the handler's run time, so the
        // absolute figure is a lower bound -- but before and after are the
        // same model, and the ratio is what this asserts.
        // A spread of zero from no model at all is not a measurement: with
        // every configuration overflowing the ring the check below passed
        // on nothing.  Some must have run for either verdict to mean much.
        check("at least one queueing model ran to completion ("+usable+")", usable>0);
        if (deadlineBuild())
            check("the deadline brings every modeled loop rate inside the"
                  +" 1-2 ms target", widest<=TARGET_SPREAD_US);
        else
            check("the loop model can exceed the 1 ms fixture's bound", widest>1000);
        println("PASS main-loop model, widest spread "+widest+" us"
                +(deadlineBuild() ? " (deadline built; was 3.4-4.2 ms without one)"
                                  : ""));
    }

    // Where the internal beat's settle actually starts: at the DAC TRANSFER.
    // An earlier build spent the countdown from the claim -- deliberately,
    // to take the phase-A dispatch out of the mean -- and that was the
    // audit's P1: the settle is a wait for the output RC, and spending it
    // before the pitch has been staged, let alone transferred, meant a
    // delayed dispatch could exhaust the whole configured interval while the
    // OLD pitch was still at the output, and the first flush then staged the
    // pitch and raised the gate on the same millisecond.  This test's
    // predecessor asserted that behaviour as a success.
    //
    // On a deadline build the wait is a COUNT target computed at phase A,
    // after the transfer clock_deadline performs there, and the main-loop
    // wrapper's pending-output service both runs phase A without any
    // dispatch and raises the gate when the target expires.  On a countdown
    // build the 1 ms task spends 0x60ee under claim 3 only, so the wait
    // still cannot begin before phase A's dispatch has sent the pitch out.
    void settleStartsAtTheTransfer() throws Exception {
        fresh(1,25000000);
        w(S+0x340,1,1); w(S+0x34a,2,26); w(S+0x38e,2,1);
        long t=10000;
        internal(t);                      // the arp advance claims the beat
        int claim=(int)r(0x625b,1);
        println("internal claim="+claim+" countdown="+r(0x60ee,1)
                +" target="+r(0x60dc,4));
        // Which claim is the configuration's to say. This used to SKIP on
        // whatever claim the image took, so an image that lost its settle
        // skipped the one test that times it.
        check("the internal beat takes claim "+(expectedInternalSettleMs>0?2:1)
              +" for a "+expectedInternalSettleMs+" ms settle",
              claim==(expectedInternalSettleMs>0?2:1), "claim "+claim);
        if (claim!=2) {
            println("SKIP settle start: no internal settle configured, so"
                    +" there is no held gate to start");
            return;
        }
        if (!deadlineBuild()) {
            // Countdown build: the same property in its legacy form.
            long settle=r(0x60ee,1);
            check("a claimed beat carries the configured "+expectedInternalSettleMs
                  +" ms in the countdown", settle==expectedInternalSettleMs,
                  "countdown "+settle);
            for (long k=1;k<=settle+3;k++) bank(t+k*1000);
            check("the countdown is not spent before phase A has transferred",
                  r(0x60ee,1)==settle && r(0x625b,1)==2 && outputTimes.isEmpty());
            long tA=t+(settle+4)*1000;
            flush(tA);                    // phase A: stage, transfer, claim 3
            check("phase A hands the countdown to the timer", r(0x625b,1)==3);
            for (long k=1;k<=settle;k++) bank(tA+k*1000);
            check("the countdown runs from phase A", r(0x60ee,1)==0);
            check("an expired countdown still waits for a flush",
                  outputTimes.isEmpty());
            long g=gateAt(tA+(settle+1)*1000, tA+(settle+3)*1000);
            check("the settle is spent after the transfer, in full",
                  g-tA>=settle*1000L);
            println("PASS the settle starts at phase A's transfer"
                    +" (countdown build)");
            return;
        }
        check("nothing is spent at the claim itself",
              r(0x60ee,1)==0 && r(0x60dc,4)==0);
        // The 1 ms task alone, for twice the settle.  This is the audit's
        // reproduction: it used to deplete the countdown here and gate with
        // a zero RC interval on the next flush.  Now there is nothing for
        // it to spend.
        for (long k=1;k<=10;k++) bank(t+k*1000);
        check("no wait can be spent before the pitch is transferred",
              r(0x625b,1)==2 && outputTimes.isEmpty());
        // One main-loop pass: phase A stages the pitch, transfers it, and
        // stores transfer + settle as the gate's target.  No dispatch.
        long tA=t+11000;
        service(tA);
        check("phase A ran from the main loop, no dispatch needed",
              r(0x625b,1)==3 && outputTimes.isEmpty());
        long target=r(0x60dc,4);
        long settleMs=(target-(tA*frequency/1000000L))/(frequency/1000);
        println("target is "+settleMs+" ms after the transfer");
        check("the stored target is the configured "+expectedInternalSettleMs
              +" ms past the transfer", settleMs==expectedInternalSettleMs,
              settleMs+" ms");
        // A pass before the target holds the gate...
        service(tA+1000);
        check("a pass before the target holds the gate", outputTimes.isEmpty());
        // ...and banks alone can never raise it, target expired or not.
        for (long k=2;k<=settleMs+3;k++) bank(tA+k*1000);
        check("an expired target still waits for a service point",
              outputTimes.isEmpty());
        long tB=tA+(settleMs+4)*1000;
        service(tB);
        check("the next main-loop pass gates it", outputTimes.size()==1);
        check("and the claim is released", r(0x625b,1)==0);
        long transferToGate=outputTimes.get(0)-tA;
        println("transfer to gate with dispatches withheld: "+transferToGate
                +" us against a "+settleMs+" ms settle");
        check("the RC settle is spent from the transfer, in full",
              transferToGate>=settleMs*1000L);
        println("PASS the settle starts at the DAC transfer; a main-loop"
                +" pass gates it");
    }

    // The bleed the instrument showed on the first deadline image, and the
    // hole this harness had: nothing here ever asked WHEN the pitch reaches
    // DAC slot 2 relative to the gate.  A deadline holds the GATE at
    // edge + D and the pitch escaped by two routes -- phase A staged it for
    // the next flush's transfer, and the 200 Hz scan wrote its own answer
    // into the same slot, which with a snap glide is the full new pitch on
    // the first scan after the step.  Either put the new note at the output
    // while the PREVIOUS note's gate was still up.
    //
    // So: what the DAC is showing must not move between the claim and the
    // gate, and must move on the gate's own pass.  The scan is run every
    // millisecond here, far harder than the 5 ms it really gets.
    void pitchWaitsForItsGate() throws Exception {
        fresh(1,25000000);
        if (!deadlineBuild()) {
            println("SKIP pitch hold: no deadline built");
            return;
        }
        // Which of the two contracts below applies is the configuration's
        // to say, not this image's: it used to follow whether phase A
        // happened to transfer, so an external settle that went missing
        // took the other branch and passed there.
        askExternalSettleMs();
        fresh(1,25000000);
        // The deadline needs an acquired period, so spend four whole beats
        // first and leave the output showing the last one's pitch.
        long t=10000;
        for (int i=0;i<4;i++) {
            irq(t,true); service(t); finishStep(t+9000);
            irq(t+25000,false); t+=50000;
        }
        scan(t-1000);
        int shown=(int)r(S+0x358,2);
        // Give the coming beat a pitch of its own.  Not every config's
        // fixture steps to a different note - a single held key repeats one -
        // so push the bend strip, which every writer adds before it clamps.
        // Both the scan and the gate's staging now WANT a different word than
        // the one at the output, which is what makes a leak visible; without
        // it this test could pass on a fixture that had nothing to leak.  No
        // scan runs between here and the claim, so the output still shows the
        // old word.
        w(S+0x216,2,0x100);
        int before=outputTimes.size(), sent=transfers;
        irq(t,true);
        service(t);                     // the dequeue pass: claim, then phase A
        check("the beat is claimed and targeted on the dequeue pass",
              r(0x625b,1)==3 && r(0x60dc,4)!=0);
        if (transfers>sent) {
            // A settle IS configured for the external source, so phase A
            // transferred the pitch on purpose: the wait exists for the CV to
            // travel before the trigger.  Assert that instead - the pitch out
            // first, the gate a real settle behind it - rather than skipping,
            // which would leave this config asserting nothing at all.
            check("only a configured external settle sends the pitch at phase A",
                  expectedExternalSettleMs>0, "external_settle_ms=0");
            check("a settle build puts the pitch out at phase A",
                  r(S+0x358,2)!=shown);
            long due=(r(0x60dc,4)-t*(frequency/1000000L))/(frequency/1000000L);
            long g=-1;
            for (long k=1;k<=due/1000+3;k++) {
                long u=t+k*1000;
                bank(u); pending(u);
                if (outputTimes.size()>before) { g=u; break; }
            }
            check("and its gate waits the settle out, "+expectedExternalSettleMs
                  +" ms at least", g>0 && g-t>=due
                  && g-t>=expectedExternalSettleMs*1000L,
                  "gate "+(g-t)+" us after the transfer, target "+due+" us");
            println("PASS a configured settle sends the pitch "+(g-t)
                    +" us ahead of its gate, which is what it is for");
            return;
        }
        check("a configured "+expectedExternalSettleMs+" ms external settle"
              +" sends the pitch at phase A", expectedExternalSettleMs==0,
              "phase A transferred nothing");
        check("phase A left the output where it was", r(S+0x358,2)==shown);
        long dueUs=(r(0x60dc,4)-t*(frequency/1000000L))/(frequency/1000000L);
        long gate=-1;
        for (long k=1;k<=dueUs/1000+3;k++) {
            long u=t+k*1000;
            bank(u);
            scan(u);                    // the other writer, at five times its rate
            if (outputTimes.size()==before)
                check("the pitch has not moved at ms "+k+" of a "+(dueUs/1000)
                      +" ms wait: "+r(S+0x358,2)+" vs "+shown,
                      r(S+0x358,2)==shown);
            pending(u);
            if (outputTimes.size()>before) { gate=u; break; }
        }
        check("the gate went out", gate>0);
        int after=(int)r(S+0x358,2);
        println("pitch held "+(gate-t)+" us, then moved "+shown+" -> "+after
                +" on the gate's own pass");
        check("the pitch and the gate left together, so the hold was real "
              +"and not a fixture with nothing to leak", after!=shown);
        w(S+0x216,2,0);
        println("PASS the pitch waits for its gate; the scan cannot leak it");
    }

    // Sweep real 200 Hz scan phases inside successive external claims. No
    // unclaimed scan may refresh the cache between those gates and claims.
    // Compare directly with the last gate's DAC word, including warm-up gates;
    // a separate counter once made this assertion permanently unreachable.
    void heldPitchIsNeverOlderThanTheLastGate() throws Exception {
        fresh(1,25000000);
        if (!deadlineBuild()) {
            println("SKIP held pitch age: no deadline built");
            return;
        }
        irq(10000,true); service(10000); finishStep(19000);
        // Whether phase A sent the pitch ahead is the configuration's to say:
        // read off the image alone, an external settle that went missing
        // turned this test on, and one that appeared unasked skipped it.
        check("phase A sends the pitch ahead exactly when an external settle"
              +" is configured ("+expectedExternalSettleMs+" ms)",
              (transfers>0)==(expectedExternalSettleMs>0), transfers+" transfer(s)");
        if (transfers>0) {
            // With external RC settling the pitch deliberately precedes its
            // gate. pitchWaitsForItsGate() asserts that separate contract.
            println("SKIP held pitch age: external RC settle sends pitch early");
            return;
        }
        for (int hz : new int[]{25000000,60000000})
        for (int phase : new int[]{1000,1250,1750}) {
            fresh(1,hz);
            int edges=0, claimedScans=0, changedGates=0;
            for (long t=1000;t<=120000;t+=250) {
                if (t>=10000 && t<110000 && (t-10000)%5000==0) {
                    // Arp fixtures repeat a held key; bend gives those beats
                    // distinct pitches too, without synthesizing a DAC value.
                    w(S+0x216,2,0x40*(edges%8));
                    irq(t,true); edges++;
                }
                if (t>=12500 && t<112500 && (t-12500)%5000==0) irq(t,false);
                if (t%1000==0) bank(t);
                int before=outputTimes.size();
                service(t);
                if (t%1000==500) dispatch(t);
                if (outputTimes.size()>before && dac.size()>1
                    && !dac.get(dac.size()-1).equals(dac.get(dac.size()-2)))
                    changedGates++;
                boolean claimed=r(0x625b,1)>1;
                if (t%5000==phase) {
                    scan(t);
                    if (claimed && !dac.isEmpty()) {
                        claimedScans++;
                        check("held scan preserves last gate at "+hz+" Hz, phase "
                              +phase+", t="+t+": "+r(S+0x358,2)+" vs "
                              +dac.get(dac.size()-1),
                              r(S+0x358,2)==dac.get(dac.size()-1));
                        check("held scan preserves pitch mirror",
                              r(0x3212,2)==r(S+0x358,2));
                    }
                }
                if (claimed && !dac.isEmpty())
                    check("pending output/flush retains the committed pitch",
                          r(S+0x358,2)==dac.get(dac.size()-1));
            }
            check("every 200 Hz edge gates exactly once", edges==20 && outputTimes.size()==20);
            check("pitch changes make the hold observable", changedGates>=15);
            check("scans exercise successive held claims", claimedScans>=16);
            check("the FIFO drains without overrun", r(0x6234,1)==r(0x6235,1)
                  && r(0x6258,2)==0 && r(0x625b,1)==0);
            println("PASS held pitch: "+hz+" Hz, scan phase "+phase
                    +" us, "+claimedScans+" claimed scans, 20 gates");
        }
    }

    // A configured settle is a wait for the OUTPUT to travel, so the transfer
    // that starts it has to carry the note the gate is about to sound.  The
    // held-pitch reorder is decided by the EXTERNAL settle setting, and the
    // internal beat shares the path: deciding first for it transferred
    // whatever was already in the buffer and spent the whole interval on the
    // OLD note, leaving the new one no settling at all.  Timestamps alone
    // could not see that, which is why this asserts the VALUE.
    void internalSettleTransfersTheNewPitch() throws Exception {
        int settleMs=askInternalSettleMs();
        fresh(1,25000000);
        if (expectedInternalSettleMs==0) {
            println("SKIP internal settle pitch: no internal settle configured,"
                    +" so no gate is held");
            return;
        }
        w(S+0x340,1,1); w(S+0x34a,2,26); w(S+0x38e,2,1);
        long t=10000;
        scan(t-1000);
        int shown=(int)r(S+0x358,2);
        w(S+0x216,2,0x100);             // give the beat a pitch of its own
        int sent=transfers;
        internal(t);
        check("the internal beat is claimed", r(0x625b,1)==2);
        long g=-1;
        for (long k=1;k<=settleMs+12;k++) {
            long u=t+k*1000;
            bank(u); service(u);
            if (!outputTimes.isEmpty()) { g=u; break; }
        }
        w(S+0x216,2,0);
        check("the beat gated", g>0);
        check("phase A transferred something", transfers>sent);
        int carried=transferPitches.get(transferPitches.size()-1);
        int gated=(int)r(S+0x358,2);
        println("phase A transferred "+carried+"; the gate sounded "+gated
                +"; the output had been showing "+shown);
        check("the settle was spent on the note about to sound, not the one "
              +"already out: transferred "+carried+" vs gated "+gated,
              carried==gated);
        check("and the fixture had a pitch change to get wrong",
              gated!=shown);
        println("PASS the internal settle transfers the new pitch");
    }

    // Keep the selected beat, its pitch, its RC interval and its diagnostic
    // source when GPIO presence changes. Exercise both sides of phase A;
    // merely checking the FIFO after phase A missed both source races.
    void pendingStepKeepsItsSource(boolean edgeBeforePhaseA, int hz, int settleMs)
            throws Exception {
        fresh(1,hz);
        boolean diagnostic=r(0x8001c6b0L,4)==0x8001bbc0L;
        w(S+0x340,1,1); w(S+0x34a,2,26); w(S+0x38e,2,1);
        scan(9000);
        long oldPitch=r(S+0x358,2);
        w(S+0x216,2,0x100);
        internal(10000);
        check("internal beat owns the claim", r(0x625b,1)==2 && r(0x6237,1)==0);
        long note=r(S+0x352,2), consumer=r(0x6235,1);
        long phaseAt=edgeBeforePhaseA ? 11000 : 10000;
        if (!edgeBeforePhaseA) pending(phaseAt);
        irq(edgeBeforePhaseA ? 10500 : 11000,true);
        service(11000);
        check("presence changes without changing the step's owner",
              r(0x6236,1)==1 && r(0x6237,1)==0);
        check("external arrival cannot gate before the internal settle",
              outputTimes.isEmpty() && r(0x625b,1)==3);
        check("phase A transfers the new pitch even after GPIO presence changes",
              transfers==1 && transferPitches.get(0)!=oldPitch);
        long staged=transferPitches.get(0);
        long due=phaseAt+settleMs*1000L;
        check("target retains the internal transfer-relative settle",
              r(0x60dc,4)==due*(frequency/1000000L));
        check("external edge stays queued behind the internal note",
              r(0x6235,1)==consumer && r(S+0x352,2)==note);
        scan(11500);
        check("takeover scan leaves the settling pitch and mirror intact",
              r(S+0x358,2)==staged && r(0x3212,2)==staged);
        boolean internalGated=false;
        for (long t=12000;t<=due+30000;t+=250) {
            if (t%1000==0) bank(t);
            service(t);
            if (t%1000==0) flush(t);
            if (t%5000==1500) scan(t);
            if (outputTimes.isEmpty()) {
                check("a pending internal step keeps its note and pitch",
                      r(S+0x352,2)==note && r(S+0x358,2)==staged);
                check("no dequeue before the internal gate", r(0x6235,1)==consumer);
            } else if (!internalGated) {
                internalGated=true;
                check("internal gate follows its complete RC interval",
                      outputTimes.get(0)==due && dac.get(0)==staged);
                if (diagnostic) {
                    check("internal gate is measured as internal despite input presence",
                          r(0x6038,1)==0 && r(0x603c,2)==1 && r(0x62f0,4)==0);
                    check("internal sample uses its own claim timestamp",
                          r(0x6032,2)==(((due-10000)*frequency/1000000L)>>5));
                }
            }
            if (outputTimes.size()==2 && r(0x6234,1)==r(0x6235,1)
                && r(0x625b,1)==0 && r(0x6237,1)==0) break;
        }
        check("the pending beat and queued external edge both gate once",
              internalGated && outputTimes.size()==2 && r(0x6234,1)==r(0x6235,1)
              && r(0x625b,1)==0 && r(0x6237,1)==0 && r(0x6258,2)==0);
        if (diagnostic) check("the external gate changes diagnostic population",
                              r(0x6038,1)==1);
        println("PASS pending source: "+hz+" Hz, edge "
                +(edgeBeforePhaseA ? "before phase A" : "during settling")
                +", internal gate "+due+" us, queued edge drained");
    }

    void anEdgeWaitsForAPendingStep() throws Exception {
        askInternalSettleMs();
        if (!deadlineBuild() || expectedInternalSettleMs==0) {
            println("SKIP pending takeover: no held internal step to take over");
            return;
        }
        for (int hz : new int[]{25000000,60000000})
            for (boolean before : new boolean[]{true,false})
                pendingStepKeepsItsSource(before,hz,expectedInternalSettleMs);
    }

    // A sequenced step is stored RELATIVE to the transpose its take was born
    // under, and playback sounds it at step + the pad's addend: the target
    // preparation's per-scan re-add IS the pad transposing the take.  So the
    // contract to hold is a cancellation: shift the STORE down by a pad's
    // addend and stand the pad AT that addend, and the audible take must be
    // identical to the same values played at neutral.  That exercises the
    // signed store (a take under a high pad runs negative), the preparation's
    // LD.SH reads, and its +-1 duplicate-row nudges, without needing the
    // calibration remap to be linear.
    //
    // The transpose is driven the way the instrument drives it: ADD TO PITCH
    // at octaves (state+0x342) and the active pad (state+0x2ef), the inputs
    // the preparation at 0x80003590 derives its addend from.  An earlier
    // fixture wrote the published 0x60a0 instead - an OUTPUT of that very
    // arithmetic, which the warmup scans promptly recomputed to zero - so it
    // measured an addend of nothing and passed on a build the instrument
    // showed broken.  The play loop must also run the preparation and the
    // pitch scan every 5 ms as hardware does: a wrong target reaches the
    // output through the ADC pass's own write, not only through the clock's
    // staging call.
    void sequencedStepTakesTheOctaveOnce() throws Exception {
        boolean mode=sequencer;
        try {
            java.util.List<java.util.List<Integer>> byPad=new java.util.ArrayList<>();
            // Pad 2 is the neutral octave; pads 1 and 4 stand -484 and +968
            // from it (state+0x2ef counts pads from zero).
            int[][] pads={{1,0},{0,-484},{3,968}};
            for (int[] p : pads) {
                sequencer=true; fresh(1,25000000);
                for (int k=0;k<16;k++) w(0x6160+2*k,2,(485+40*k-p[1])&0xffff);
                w(S+0x342,1,1); w(S+0x2ef,1,p[0]);
                internal(10000); finishStep(30000);
                for (long t=35000;t<=45000;t+=5000) { time(t); call(0x80003590L,0x100); scan(t); }
                int from=dac.size();
                for (long t=50000;t<=257000;t+=250) {
                    if (t<=246000 && (t-50000)%49000==0) { w(S+0x38e,2,1); internal(t); }
                    if (t%1000==0) bank(t);
                    if (t%5000==0) { time(t); call(0x80003590L,0x100); scan(t); }
                    service(t); flush(t);
                }
                java.util.List<Integer> sounded=new java.util.ArrayList<>();
                for (int i=from;i<dac.size();i++) sounded.add(dac.get(i));
                check("the take sounds at pad "+(p[0]+1), !sounded.isEmpty());
                byPad.add(sounded);
            }
            java.util.List<Integer> neutral=byPad.get(0);
            for (int i=1;i<byPad.size();i++) {
                java.util.List<Integer> moved=byPad.get(i);
                check("pad "+(pads[i][0]+1)+" plays the same number of notes as pad 2"
                      +" ("+neutral.size()+" vs "+moved.size()+")",
                      moved.size()==neutral.size());
                int n=Math.min(neutral.size(),moved.size()), worst=0;
                for (int k=0;k<n;k++)
                    worst=Math.max(worst,Math.abs(moved.get(k)-neutral.get(k)));
                check("the pad's addend lands on a relative take at pad "+(pads[i][0]+1)
                      +" (worst drift "+worst+" units)", worst<=3);
            }
            println("PASS a relative take cancels against the pad that plays it");
        } finally { sequencer=mode; }
    }

    // The sequencer's gate on the internal clock.  A Buchla trigger spikes
    // and falls to its 5 V sustain; a sequenced step that is not tied holds
    // that sustain for HALF its interval and rests at zero for the other
    // half - a 50% gate at any tempo.  Only a tie carries the sustain
    // across a step boundary, and the note it carries into keeps the
    // factory three-tick gap ahead of its retrigger.
    //
    // The take is two plain notes, then a tie carrying the second of them,
    // then the note that retriggers after it, looping.  Per 80-tick cycle
    // the pulse must read: high 10 / low 10 (a plain note), high 10 /
    // low 10 (the note ahead of nothing special), high 37 / low 3 (the
    // note the tie doubles, down to the retrigger's gap).  The transport
    // runs on the internal tick alone - the reported instrument behavior,
    // a sustain that never rests at all, was seen exactly there.
    void sequencedGateIsHalfTheStep() throws Exception {
        boolean mode=sequencer;
        try {
            sequencer=true; fresh(1,25000000);
            w(0x61e0,1,4);
            w(0x6160,2,485); w(0x6162,2,525);
            w(0x6164,2,0x7fff); w(0x6166,2,565);
            w(S+0x34a,2,20); w(S+0x38e,2,3);
            java.util.List<long[]> edges=new java.util.ArrayList<>();
            long last=0;
            for (long t=10000; t<=260000; t+=1000) {
                bank(t); service(t); internal(t); flush(t);
                if (t%5000==0) { time(t); call(0x80003590L,0x100); scan(t); }
                long lv=r(S+0x354,2)==0?0:1;
                if (lv!=last) { edges.add(new long[]{t/1000,lv}); last=lv; }
            }
            StringBuilder sb=new StringBuilder("  pulse edges (tick,level):");
            for (long[] e : edges) sb.append(" ").append(e[0]).append(e[1]==0?"v":"^");
            println(sb.toString());
            int rises=0, falls=0;
            for (long[] e : edges) if (e[0]>=100) { if (e[1]==1) rises++; else falls++; }
            check("the pulse both sounds and rests in the steady state",
                  rises>=6 && falls>=6);
            // The drop is countdown-timed from the step ADVANCE (the spike
            // follows the advance by the settle, so rise-to-fall is not the
            // firmware's own number).  Fall minus the last advance before it
            // must be interval-threshold: 10 with the untied half, 17 for
            // the tie's tail, and nothing else - the factory's fixed three
            // read 17 for every segment here, which is the failure shape.
            java.util.List<Integer> ds=new java.util.ArrayList<>();
            for (long[] e : edges) {
                if (e[1]!=0 || e[0]<100) continue;
                long beat=-1;
                for (long b : beatTimes) if (b/1000<=e[0]) beat=b/1000;
                if (beat>=0) ds.add((int)(e[0]-beat));
            }
            int halves=0, tails=0;
            for (int d : ds) {
                if (d>=9 && d<=11) halves++;
                else if (d>=16 && d<=18) tails++;
            }
            check("every drop is half the step or the retrigger gap ("+ds+")",
                  halves+tails==ds.size() && halves>=4 && tails>=2);
            println("PASS an untied step gates half its interval; a tie carries through");
        } finally { sequencer=mode; }
    }

    // A tie as the LAST step of a loop.  seq_next_step wraps the cursor to
    // zero the moment the last step is chosen, so a gate length read from
    // the cursor's predecessor landed under the step table during that
    // step, and the note carried into a final tie was cut at half the tie
    // instead of holding to the retrigger's gap.  Four steps, the fourth a
    // tie: the first two drop at half, the third carries, the tie's tail
    // drops at interval minus the factory three.
    void sequencedGateHoldsAFinalTie() throws Exception {
        boolean mode=sequencer;
        try {
            sequencer=true; fresh(1,25000000);
            w(0x61e0,1,4);
            w(0x6160,2,485); w(0x6162,2,525);
            w(0x6164,2,565); w(0x6166,2,0x7fff);
            w(S+0x34a,2,20); w(S+0x38e,2,3);
            java.util.List<long[]> edges=new java.util.ArrayList<>();
            long last=0;
            for (long t=10000; t<=260000; t+=1000) {
                bank(t); service(t); internal(t); flush(t);
                if (t%5000==0) { time(t); call(0x80003590L,0x100); scan(t); }
                long lv=r(S+0x354,2)==0?0:1;
                if (lv!=last) { edges.add(new long[]{t/1000,lv}); last=lv; }
            }
            // Each drop is credited to the beat before it, and the beat to
            // its step in the loop: the fixture starts at step zero.
            int[] perStep=new int[4]; java.util.List<String> got=new java.util.ArrayList<>();
            boolean shapes=true;
            for (long[] e : edges) {
                if (e[1]!=0 || e[0]<100) continue;
                int beat=-1;
                for (int i=0;i<beatTimes.size();i++) if (beatTimes.get(i)/1000<=e[0]) beat=i;
                if (beat<0) continue;
                int step=beat%4, d=(int)(e[0]-beatTimes.get(beat)/1000);
                perStep[step]++; got.add(step+":"+d);
                boolean half=d>=9&&d<=11, tail=d>=16&&d<=18;
                if (step<=1 && !half) shapes=false;
                if (step==3 && !tail) shapes=false;
            }
            println("  drops by step (step:ms after its beat): "+got);
            check("the two untied notes drop at half, the final tie at its tail ("+got+")",
                  shapes && perStep[0]>=2 && perStep[1]>=2 && perStep[3]>=2);
            check("the note before the final tie carries through it ("+got+")", perStep[2]==0);
            println("PASS a loop's final tie holds the note to the retrigger gap");
        } finally { sequencer=mode; }
    }

    // The same contract under an external clock, at every division.  The
    // pulse that fires a step starts the countdown and records where the
    // gate falls; the pulses between steps must leave both alone.  When
    // they restarted the countdown as well, the sustain never fell at /2
    // and above and fell at three quarters at /1 - the threshold was cut
    // from the pulse, the countdown from the step.  Four plain notes on a
    // 20 ms clock: once the divider has locked, every drop must land half
    // a divided step after the pulse that fired it, one drop per step.
    void sequencedGateIsHalfTheDividedStep() throws Exception {
        boolean mode=sequencer;
        try {
            for (int div : new int[]{1,2,4,8}) {
                sequencer=true; fresh(div,25000000);
                w(0x61e0,1,4);
                w(0x6160,2,485); w(0x6162,2,525); w(0x6164,2,565); w(0x6166,2,605);
                w(S+0x34a,2,20); w(S+0x38e,2,3);
                final long period=20000, locked=10000+8*period;
                long end=locked+4*div*period+2*period;
                java.util.List<long[]> edges=new java.util.ArrayList<>();
                long last=0;
                for (long t=10000; t<=end; t+=1000) {
                    long phase=(t-10000)%period;
                    if (phase==0) irq(t,true);
                    else if (phase==period/2) irq(t,false);
                    bank(t); service(t); internal(t); flush(t);
                    if (t%5000==0) { time(t); call(0x80003590L,0x100); scan(t); }
                    long lv=r(S+0x354,2)==0?0:1;
                    if (lv!=last) { edges.add(new long[]{t,lv}); last=lv; }
                }
                check("/"+div+": the divider locked", r(0x6233,1)==1);
                int fires=0;
                for (long f : fireTimes) if (f>=locked) fires++;
                java.util.List<Long> ds=new java.util.ArrayList<>();
                for (long[] e : edges) {
                    if (e[1]!=0 || e[0]<locked) continue;
                    long fire=-1;
                    for (long f : fireTimes) if (f<=e[0]) fire=f;
                    if (fire>=locked) ds.add((e[0]-fire)/1000);
                }
                StringBuilder sb=new StringBuilder("  /"+div+": fires after lock "+fires
                    +", drop after its firing pulse (ms):");
                for (long d : ds) sb.append(" ").append(d);
                println(sb.toString());
                long half=div*period/2000;
                int inside=0;
                for (long d : ds) if (d>=half-1 && d<=half+1) inside++;
                check("/"+div+": the sustain falls once per divided step ("+ds.size()
                      +" drops for "+fires+" steps)", fires>=3 && ds.size()>=fires-1 && ds.size()<=fires);
                check("/"+div+": every drop is half the divided step, "+half+" ms ("+ds+")",
                      !ds.isEmpty() && inside==ds.size());
            }
            println("PASS a divided step gates half its length at /1, /2, /4 and /8");
        } finally { sequencer=mode; }
    }

    // The arp selector writes a BARE note to state+0x352. The ADC event's
    // target preparation later adds transpose and latch stamps, before the
    // pitch scan consumes that target. Earlier clock fixtures only ran the
    // consumer, so a clock output of the bare note agreed with their scan.
    // A held, transposed note must stay put across EVERY service/flush, not
    // merely agree again once the next full pitch pass has repaired it.
    void heldTransposeSurvivesEveryBeat() throws Exception {
        boolean mode=sequencer;
        try {
            for (boolean external : new boolean[]{false,true})
            for (boolean latch : new boolean[]{true,false})
            for (int hz : new int[]{25000000,60000000}) {
                sequencer=false; fresh(1,hz);
                w(S+0x340,1,latch?1:0); w(S+0x341,1,latch?0:1);
                w(S+0x342,1,1); w(S+0x2ef,1,latch?1:2);
                w(0x60a2,2,latch?484:0);
                w(S+0x34a,2,26); w(S+0x38e,2,1);
                internal(10000); finishStep(30000);
                check("transpose fixture starts with a sounding arp note",
                      !outputTimes.isEmpty() && r(S+0x350,2)>0);
                // Settle using the complete producer/consumer pair, exactly
                // as an ADC pitch update does. No fixture-supplied DAC word.
                for (long t=35000;t<=45000;t+=5000) {
                    time(t); call(0x80003590L,0x100); scan(t);
                }
                long held=r(S+0x358,2);
                check("transpose fixture is not the untransposed control",
                      r(S+0x352,2)-r(S+0x350,2)>400);
                int gates=outputTimes.size(), sent=transfers;
                for(long t=50000;t<=257000;t+=250) {
                    if(t<=246000 && (t-50000)%49000==0) {
                        if(external) irq(t,true);
                        else { w(S+0x38e,2,1); internal(t); }
                    }
                    if(external && t>=70000 && (t-70000)%49000==0) irq(t,false);
                    if(t%1000==0) bank(t);
                    long phase=r(0x6024,2), depth=r(0x6026,2);
                    service(t); flush(t);
                    check("clock preparation leaves the vibrato engine alone",
                          r(0x6024,2)==phase && r(0x6026,2)==depth);
                    check("held transpose survives clock service: "
                          +(external?"external":"internal")+", latch="+latch
                          +", Hz="+hz+", pitch="+r(S+0x358,2)+", held="+held,
                          Math.abs(r(S+0x358,2)-held)<=1);
                    if(t%5000==4250) {
                        time(t); call(0x80003590L,0x100); scan(t);
                        check("the next complete scan preserves that same pitch",
                              Math.abs(r(S+0x358,2)-held)<=1);
                    }
                }
                check("all five repeated notes gate",outputTimes.size()==gates+5);
                for(int i=gates;i<dac.size();i++)
                    check("every gate carries the held transposed pitch",
                          Math.abs(dac.get(i)-held)<=1);
                for(int i=sent;i<transferPitches.size();i++)
                    check("every settle transfer carries the held transposed pitch",
                          Math.abs(transferPitches.get(i)-held)<=1);
                println("PASS held transpose across five "
                        +(external?"external":"internal")+" beats: latch="+latch+", Hz="+hz);
            }
        } finally { sequencer=mode; }
    }

    // The lever the audit asked for, proven end to end: a ready output no
    // longer waits for event 17.  The wrapper services pending output around
    // the dispatcher, so with every dispatch withheld -- no flush, no
    // event-17 pop, nothing -- a claimed external beat still gates at
    // edge + deadline, on the first bare pass after its target expires.
    void pendingGatesWithoutADispatch() throws Exception {
        fresh(1,25000000);
        if (!deadlineBuild()) {
            println("SKIP pending service: no deadline built");
            return;
        }
        // Acquire a period with completed beats first; the deadline does not
        // apply before one is acquired.
        long t=10000;
        for (int i=0;i<4;i++) {
            irq(t,true); service(t); finishStep(t+9000);
            irq(t+25000,false); t+=50000;
        }
        int before=outputTimes.size();
        irq(t,true);
        service(t);
        check("the beat is claimed and targeted on the dequeue pass",
              r(0x625b,1)==3 && r(0x60dc,4)!=0);
        check("no gate yet: the deadline is ahead",
              outputTimes.size()==before);
        // The stored target says when the gate is due -- the deadline plus
        // any configured settle, edge-relative in this fixture since the
        // edge, the dequeue and the transfer share one microsecond here.
        long dueUs=(r(0x60dc,4)-t*(frequency/1000000L))/(frequency/1000000L);
        long gate=-1;
        for (long k=1;k<=dueUs/1000+3;k++) {
            bank(t+k*1000); pending(t+k*1000);
            if (outputTimes.size()>before) { gate=t+k*1000; break; }
        }
        check("the pending service raised the gate with every dispatch"
              +" withheld", gate>0);
        println("gate at edge + "+(gate-t)+" us under a withheld dispatcher;"
                +" the target asked for "+dueUs);
        check("and it landed on the target, not before or a dispatch after",
              gate-t==dueUs && dueUs>=4000);
        check("the claim is released", r(0x625b,1)==0);
        println("PASS a ready output does not wait for event 17");
    }

    // The internal beat under the same ring model loopModel() runs for the
    // external one, and for the same reason: the instrument has no 1 kHz
    // loop, so a fixture that ticks flush() every millisecond cannot show
    // what dispatch queueing costs.  The internal beat is claimed in the
    // factory half of an event-17 dispatch (internal()) whose wrapper half
    // (flush()) has already run, so both halves are driven from one pop.
    //
    // Hardware for comparison -- image f0353987, arp at 8.15 Hz, n=731:
    // min 4.23 ms, max 8.54 ms, spread 4.31 ms claim to gate.
    //
    // {min, max, spread, mean, beats} in microseconds, or null if the ring
    // overflowed or a beat lost its trigger.
    long[] internalLoopModel(int loopHz, int competingHz) throws Exception {
        fresh(1,25000000);
        w(S+0x340,1,1);
        // 26 ms is a whole number of milliseconds and not a multiple of the
        // 5 ms scan, so successive beats land on every phase of the grid.
        w(S+0x34a,2,26); w(S+0x38e,2,1);
        final int warm=6;
        final long loopUs=1000000L/loopHz;
        final long competeUs=competingHz>0?1000000L/competingHz:0;
        final List<Integer> ring=new ArrayList<>();
        final long end=1210000;
        long tTimer=10000, tLoop=10000;
        long tCompete=competeUs>0?10000:Long.MAX_VALUE;
        boolean overflow=false;
        while (tTimer<=end || tLoop<=end) {
            long t=Math.min(Math.min(tTimer<=end?tTimer:Long.MAX_VALUE,
                                     tLoop<=end?tLoop:Long.MAX_VALUE),
                            tCompete<=end?tCompete:Long.MAX_VALUE);
            if (t==tTimer) {
                // The 1 ms task is on the timer and is punctual: it is what
                // spends the settle, and it is the one stage here that does
                // not queue.
                bank(t);
                if (ring.size()>=32) overflow=true; else ring.add(EV_FLUSH);
                if (t%5000==0) { if (ring.size()>=32) overflow=true; else ring.add(EV_SCAN); }
                tTimer+=1000;
            }
            if (t==tCompete) {
                if (ring.size()>=32) overflow=true; else ring.add(0);
                tCompete+=competeUs;
            }
            if (t==tLoop) {
                if (!ring.isEmpty()) {
                    int ev=ring.remove(0);
                    // One pop is one event 17: the wrapper's half, where the
                    // fast trigger runs, and then the factory's, where the
                    // arp advance claims the next beat.
                    if (ev==EV_FLUSH) { flush(t); internal(t); }
                    else if (ev==EV_SCAN) scan(t);
                }
                // The wrapper's pending-output service, on every pass, as on
                // the instrument: the claim made in the factory half of this
                // very pop gets its phase A here, without waiting for the
                // next event-17 pop.
                if (deadlineBuild()) pending(t);
                tLoop+=loopUs;
            }
        }
        // A beat claimed in the last dispatch of the run has no gate yet, so
        // the two lists are allowed to differ by the one still in flight --
        // but by no more, or a trigger really was lost and the pairing below
        // would be charging one beat's gate to another beat's claim.
        modelNote=" beats="+beatTimes.size()+" outputs="+outputTimes.size()
                  +(overflow?" ring OVERFLOWED":"");
        if (overflow) return null;
        if (outputTimes.size()!=beatTimes.size()
            && outputTimes.size()!=beatTimes.size()-1) return null;
        if (outputTimes.size()<warm+8) return null;
        long lo=Long.MAX_VALUE, hi=Long.MIN_VALUE, sum=0; int n=0;
        for (int i=warm;i<outputTimes.size();i++) {
            long d=outputTimes.get(i)-beatTimes.get(i);
            lo=Math.min(lo,d); hi=Math.max(hi,d); sum+=d; n++;
        }
        return new long[]{lo,hi,hi-lo,sum/n,n};
    }

    // Hardware, image f0353987, arp at 8.15 Hz, n=731, claim to gate.
    // BEFORE the deadline and before clock_ms_tick counted under claim 2.
    static final long HW_INT_MIN=4230, HW_INT_MAX=8540;
    String modelNote="";

    // Detected from the emitted image, not a build flag: clock_fast_trigger
    // grows a fourth pool word naming clock_deadline only when one is built.
    boolean deadlineBuild() { return r(0x8001c1fcL,4)==0x8001bd40L; }

    // The owner's target, and the whole point of the deadline: 1-2 ms peak to
    // peak on both clocks under every build option.
    static final long TARGET_SPREAD_US=2000;

    void internalDispatchModel() throws Exception {
        // What the configuration built, not only the shipped settle:
        // no-gate-settle claims 1 and holds no gate at all, and the
        // two-dispatch structure is not what that build does.  The claim and
        // the settle are both held to the configuration.
        fresh(1,25000000);
        w(0x6236,1,0); w(0x60ee,1,0); w(0x625b,1,0); w(S+0x340,1,1);
        call(0x8001c700L,0x100);
        final int claim=(int)r(0x625b,1);
        check("the internal beat takes claim "+(expectedInternalSettleMs>0?2:1)
              +" for a "+expectedInternalSettleMs+" ms settle",
              claim==(expectedInternalSettleMs>0?2:1), "claim "+claim);
        final long settleMs=askInternalSettleMs();
        println("internal beat under the ring model: hardware was min="
                +HW_INT_MIN+" max="+HW_INT_MAX+" spread="+(HW_INT_MAX-HW_INT_MIN)
                +" us; this build claims "+claim+" with a "+settleMs+" ms settle");
        long widest=0, nominal=Long.MAX_VALUE;
        int matches=0;
        for (int loopHz : new int[]{2500,2000,1600,1400}) {
            for (int competingHz : new int[]{0,400,800,1200}) {
                long[] m=internalLoopModel(loopHz,competingHz);
                if (m==null) {
                    println("  loop "+loopHz+" Hz + "+competingHz+" Hz other:"
                            +" no usable pairing --"+modelNote);
                    continue;
                }
                // Strict on purpose, and stricter than loopModelJitter's
                // percentage bands: the model has to REACH both hardware
                // bounds, not merely land within a quarter of each. A band
                // that wide called a 6.4 ms maximum a match for an 8.5 ms
                // one, which is the whole quantity in question.
                boolean near=m[0]<=HW_INT_MIN && m[1]>=HW_INT_MAX;
                if (near) matches++;
                println("  loop "+loopHz+" Hz + "+competingHz+" Hz other: min="+m[0]
                        +" max="+m[1]+" spread="+m[2]+" mean="+m[3]+" us over "+m[4]+" beats"
                        +(near?"   <== brackets the instrument":""));
                widest=Math.max(widest,m[2]);
                nominal=Math.min(nominal,m[3]);
            }
        }
        println("  models bracketing both hardware bounds: "+matches);
        // Two separate readings, and only the first of them is settled here.
        //
        // The MEAN is structural and the model pins it: about 6 ms for a
        // nominal 5 ms settle, because phase A costs a whole dispatch before
        // the countdown starts at all. That is the correction to the doc.
        //
        // The SPREAD is not explained. Queueing alone tops out around 1.4 ms
        // before the ring overflows, against 4.31 ms on the instrument, and
        // the instrument's 4.23 ms minimum is BELOW the floor this structure
        // can produce (one dispatch plus a 4 ms countdown). A term is
        // missing, and saying so is the result -- so this asserts only what
        // the model does establish and reports the shortfall rather than
        // dressing it up as agreement.
        // The wait starts at phase A's TRANSFER now -- anything earlier was
        // the settle-before-pitch defect -- and the wrapper's pending
        // service runs phase A on the pass right behind the claim, so the
        // mean is the settle plus main-loop service and nothing else.
        // Before the pending service this model returned 5961-6000 us for a
        // nominal 5000 (a whole event-17 dispatch sat before phase A); a
        // mean back above settle + 1.5 ms is that dispatch having returned,
        // and a mean BELOW the settle is the defect having returned.
        if (expectedInternalSettleMs>0 && deadlineBuild())
            check("the internal wait is the settle plus main-loop service",
                  nominal>=settleMs*1000L && nominal<=settleMs*1000L+1500,
                  "mean "+nominal+" us");
        check("the internal beat is inside the 1-2 ms target under the model",
              !deadlineBuild() || widest<=TARGET_SPREAD_US);
        println("PASS internal ring model: mean "+nominal+" us against a"
                +" nominal "+(settleMs*1000L)+" us settle; widest modeled spread "
                +widest+" us, against "+(HW_INT_MAX-HW_INT_MIN)
                +" us measured on the instrument before the deadline");
    }

    // The clock-latency diagnostic's accumulators sit OUTSIDE the
    // 0x6232..0x62df sweep the startup initialiser runs, and nothing else
    // clears them. On the instrument they came up holding old RAM, so the
    // running sum and count were seeded with garbage and the published mean
    // came out ABOVE the published max. Nothing here could have caught that:
    // fresh() zeroes RAM 0..0x8000 before every test, so these cells only
    // ever started clean. This seeds them deliberately and re-runs startup.
    //
    // Detected from the emitted image rather than a build flag: the scan
    // path's gate pool at 0x8001c6b0 names the shim only in a diagnostic
    // build, so an ordinary build skips this without pretending to pass.
    //
    // The scan profiler keeps its accumulators in these same cells and says
    // it needs no initialisation, which is the opposite requirement. Both
    // statements hold because the two are never in one build: tools/options.py
    // refuses that pair, since the profiler would also overwrite the numbers
    // this diagnostic publishes.
    void latencyCellsCleared() throws Exception {
        fresh(1,25000000);
        if (r(0x8001c6b0L,4)!=0x8001bbc0L) {
            println("SKIP clock-latency cells: not a diagnostic build");
            return;
        }
        long[] cells={0x6032,0x6034,0x6038,0x603a,0x603c,0x6040,0x6042,
                      0x6044,0x62f0,0x62f2};
        for (long a : cells) w(a,2,0xbeef);
        startup();   // the real startup hook
        for (long a : cells)
            check("clock-latency cell 0x"+Long.toHexString(a)
                  +" cleared at startup", r(a,2)==0);
        println("PASS clock-latency accumulators start from zero");
    }

    // Split diagnostic samples at clock_settle.  The fixture gives the FIFO
    // 750 us before service/note selection claims the step and another 1250 us
    // before the flush raises the gate, so both boundaries have independent,
    // exact expectations.
    //
    // Then three beats that a single sample cannot distinguish.  This shim
    // published MEANS until the mean split was taken on hardware; the cells,
    // the units, the ordering guard and the one-sample expectations above are
    // identical either way, so a test that feeds one beat passes unchanged
    // against either firmware.  A smaller beat is what separates them: it
    // drags a mean down and leaves a maximum alone.  A larger beat then has
    // to move both cells, or they are merely latched by the first sample.
    //
    // Finally, corrupt the per-step claim age so it lands after the gate:
    // that negative control must be discarded, proving the ordering guard is
    // exercised rather than merely asserted in the test.
    void latencySplitsAtClaim() throws Exception {
        fresh(1,25000000);
        if (r(0x8001c6b0L,4)!=0x8001bbc0L) {
            println("SKIP split clock latency: not a diagnostic build");
            return;
        }
        irq(10000,true);
        int g0=outputTimes.size();
        service(10750);
        long wantClaim=((750L*frequency)/1000000L)>>5;
        check("claim stamp measures edge through note selection",
              r(0x6044,2)==wantClaim);
        // The first beat of a session has no acquired period, so no deadline
        // applies -- and the wrapper's pending service then gates it on the
        // dequeue pass itself. Without a deadline it rides the next flush.
        long gate1=outputTimes.size()>g0 ? 10750 : gateAt(12000,26000);
        long wantTotal=(((gate1-10000)*frequency)/1000000L)>>5;
        check("both maxima share one completed sample", r(0x603c,2)==1);
        check("published edge-to-claim maximum reaches the claim boundary",
              r(0x6032,2)==wantClaim);
        check("published edge-to-gate maximum reaches the physical gate call",
              r(0x6034,2)==wantTotal);
        check("claim-to-gate is the remainder of the directly measured path",
              r(0x6034,2)-r(0x6032,2)==wantTotal-wantClaim);

        // Smaller at the CLAIM: a mean would fall, a maximum holds. The
        // whole-path figure is a different matter now -- a deadline gives
        // every beat that meets it the same edge-to-gate, which is the fix
        // itself and is asserted here on the firmware's own diagnostic.
        irq(50000,false); irq(60000,true); service(60400);
        long gate2=gateAt(61000,76000);
        check("a smaller beat is counted", r(0x603c,2)==2);
        check("a smaller beat does not move the claim maximum",
              r(0x6032,2)==wantClaim);
        // The FIRST edge of a session has no acquired period, and the
        // deadline does not apply until there is one -- so beat one gates
        // promptly and beat two is held to the deadline. That makes beat two
        // the longer whole path, not the shorter one, and the shorter case
        // moves to beat four below where both beats are under a deadline.
        long wantTotal2=(((gate2-60000)*frequency)/1000000L)>>5;
        check("the second beat's whole path is published",
              r(0x6034,2)==Math.max(wantTotal,wantTotal2));
        check("a deadline lengthens the whole path of a beat that meets it",
              !deadlineBuild() || wantTotal2>wantTotal);

        // Larger on both boundaries. A beat serviced well past its deadline
        // is the way to get one now: it gates at once rather than being held,
        // so its whole path is longer than an on-time beat's.
        irq(100000,false); irq(110000,true);
        int g2=outputTimes.size();
        service(115500);
        // Serviced past its deadline, the beat gates on that same pass.
        long gate3=outputTimes.size()>g2 ? 115500 : gateAt(116000,132000);
        long wantClaim3=((5500L*frequency)/1000000L)>>5;
        long wantTotal3=(((gate3-110000)*frequency)/1000000L)>>5;
        check("a larger beat is counted", r(0x603c,2)==3);
        check("a larger beat raises the claim maximum",
              r(0x6032,2)==wantClaim3);
        check("a larger beat raises the whole-path maximum",
              r(0x6034,2)==wantTotal3 && wantTotal3>wantTotal2);
        check("a beat already past its deadline gates on the service pass",
              !deadlineBuild() || gate3==115500);

        // And a fourth, on time and under the same deadline as beat two: a
        // mean would fall on both boundaries, a maximum holds both.
        irq(150000,false); irq(160000,true); service(160400);
        long gate4=gateAt(161000,177000);
        long wantTotal4=(((gate4-160000)*frequency)/1000000L)>>5;
        check("a fourth beat is counted", r(0x603c,2)==4);
        check("an on-time beat is shorter than the late one",
              wantTotal4<wantTotal3);
        check("a smaller beat does not move the claim maximum",
              r(0x6032,2)==wantClaim3);
        check("a smaller beat does not move the whole-path maximum",
              r(0x6034,2)==wantTotal3);
        check("the deadline gives two on-time beats the same edge-to-gate",
              !deadlineBuild() || gate4-160000==gate2-60000);

        long samples=r(0x603c,2), upstream=r(0x6032,2), total=r(0x6034,2);
        irq(200000,false); irq(210000,true); service(210750);
        w(0x6044,2,0x3fff);              // negative control: claim after gate
        int before=outputTimes.size();
        gateAt(212000,228000);
        check("negative control still raises the physical gate",
              outputTimes.size()==before+1);
        check("claim-after-gate negative control is rejected from both maxima",
              r(0x603c,2)==samples && r(0x6032,2)==upstream
              && r(0x6034,2)==total);
        println("PASS latency maxima track at the claim; "
                +"smaller beat held, larger beat followed, control discarded");
    }

    // The internal beat has no accepted edge -- 0x6240 belongs to the external
    // path and is stale here -- so the shim times it from the claim stamp
    // clock_settle leaves at 0x62f0, and publishes the MINIMUM and MAXIMUM of
    // claim-to-gate rather than a whole path it cannot see.  That pair is the
    // shared downstream half measured on a source carrying none of the FIFO,
    // clock_service or note selection the external path spends before its
    // claim, which is the half a deadline computed at the claim cannot fix.
    //
    // Then the reason those cells are cleared on a source change.  The bench
    // procedure holds a key BEFORE starting the external clock, so the arp
    // beats internally first and leaves its claim-to-gate samples in the very
    // cells the external capture then accumulates into.  A maximum never comes
    // back down, so without the reset the external figures would quietly carry
    // an internal population -- and with this build's 5 ms internal settle the
    // internal samples are the LARGER ones, so they would win outright.
    void latencyTimesTheInternalBeat() throws Exception {
        fresh(1,25000000);
        if (r(0x8001c6b0L,4)!=0x8001bbc0L) {
            println("SKIP internal-beat latency: not a diagnostic build");
            return;
        }
        w(S+0x34a,2,26); w(S+0x38e,2,1); w(S+0x340,1,1);
        for (long tick=10000; tick<=400000; tick+=1000) {
            bank(tick); service(tick); internal(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
        long samples=r(0x603c,2), lo=r(0x6032,2), hi=r(0x6034,2);
        check("no external presence during the internal capture",
              r(0x6236,1)==0);
        check("internal beats are timed at all", samples>0 && hi>0);
        check("the internal minimum is a real sample, not the cleared cell",
              lo>0);
        check("internal minimum does not exceed internal maximum", lo<=hi);
        check("internal claim-to-gate fits the published field", hi<0x3fff);
        println("  internal claim-to-gate: min="+lo+" max="+hi+" units over "
                +samples+" samples");

        // One settle repeated at a punctual fixture cannot separate a minimum
        // from a maximum -- both cells hold the same number above.  Drive one
        // more beat and doctor its claim stamp between the claim and the gate,
        // the way the external negative control doctors 0x6044, so this beat
        // is genuinely SHORTER than every real one before it.
        // The loop above can leave its last claim in flight at the boundary;
        // let it finish on its own target first, or the doctored beat below
        // never gets claimed and the doctored stamp is never consumed.
        for (long tick=401000; tick<=406000; tick+=1000) {
            bank(tick); service(tick); flush(tick);
        }
        // Force a fresh claim wherever the tempo phase happens to be.
        long tc=407000;
        while (r(0x625b,1)==0 && tc<440000) { internal(tc); tc+=1000; }
        check("the doctored beat was claimed", r(0x625b,1)!=0);
        if (deadlineBuild()) {
            // Phase A first, so the gate's COUNT target is known; then
            // doctor the claim stamp to two milliseconds before it, making
            // this beat genuinely shorter than every settle-length sample
            // before it.
            flush(tc);
            w(0x62f0,4,r(0x60dc,4)-2L*(frequency/1000));
        } else {
            w(0x62f0,4,((tc+3000L)*frequency)/1000000L);
        }
        for (long tick=tc+1000; tick<=tc+9000; tick+=1000) {
            bank(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
        check("a shorter internal sample lowers the published minimum",
              r(0x6032,2)<lo);
        check("a shorter internal sample leaves the published maximum",
              r(0x6034,2)==hi);
        println("  after the short beat: min="+r(0x6032,2)+" max="+r(0x6034,2));

        // The external clock arrives mid-session, exactly as the protocol has
        // it arrive.  Let the internal step in flight finish first -- without
        // that the edge below lands on a busy step and never reaches a gate.
        for (long tick=tc+10000; tick<=tc+50000; tick+=1000) {
            bank(tick); service(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
        long internalMax=r(0x6034,2);
        long tEdge=tc+60000;
        irq(tEdge,true);
        int gX=outputTimes.size();
        service(tEdge+750);
        // No period is acquired from a first edge, so a deadline build's
        // pending service gates it on the dequeue pass; an older build
        // rides the next flush.
        long gate=outputTimes.size()>gX ? tEdge+750
                                        : gateAt(tEdge+2000,tEdge+16000);
        long wantClaim=((750L*frequency)/1000000L)>>5;
        long wantTotal=(((gate-tEdge)*frequency)/1000000L)>>5;
        check("an external edge is now the source", r(0x6236,1)!=0);
        check("the source change restarts the count at its own first sample",
              r(0x603c,2)==1);
        check("the external claim maximum carries no internal sample",
              r(0x6032,2)==wantClaim);
        check("the external whole-path maximum carries no internal sample",
              r(0x6034,2)==wantTotal);
        check("the internal maximum really was the larger of the two, so the "
              +"reset is what removed it", internalMax>wantTotal);
        println("PASS internal beat timed from its claim; "
                +"source change clears the pair");
    }

    // A mis-attributed sample used to destroy the published maximum for a
    // whole session. The instrument published 16383 -- 0x3fff exactly --
    // because the first version timed a drained backlog against 0x623c, the
    // ISR's NEWEST accepted stamp, which belonged to another edge.
    //
    // Two changes, both checked here. The shim now times against 0x6240, the
    // stamp of the edge the dequeue is actually acting on, and a sample that
    // will not fit the field is DISCARDED rather than clamped into the max.
    // So a stall may cost its own measurement; it can no longer peg the
    // figure the owner reads for the rest of the power-up.
    void latencyIgnoresABacklog() throws Exception {
        fresh(1,25000000);
        if (r(0x8001c6b0L,4)!=0x8001bbc0L) {
            println("SKIP backlogged latency: not a diagnostic build");
            return;
        }
        long t=10000;
        for (int i=0;i<4;i++) {
            irq(t,true); service(t); finishStep(t+9000); irq(t+50000,false); t+=100000;
        }
        long settledClaim=r(0x6032,2), settledTotal=r(0x6034,2);
        long samples=r(0x603c,2);
        check("ordinary beats are timed at all",
              samples>0 && settledTotal>0);
        check("the claim boundary is inside the whole path",
              settledClaim<=settledTotal && settledTotal<0x3fff);
        // Queue more edges than the main loop takes, then drain them all at
        // once, the way a flash write or any other stall makes it drain.
        for (int i=0;i<40;i++) { irq(t+i*5000,true); irq(t+2500+i*5000,false); }
        check("the backlog really did overrun the FIFO", r(0x6258,2)>0);
        // Drain with the WHOLE completing machinery -- timer, flush and scan,
        // exactly what finishes a step on the instrument. An earlier version
        // drove service() and scan() alone, which a deadline build leaves as
        // claim 2 forever: it reported PASS with thirty entries still queued
        // and no backlogged gate ever reaching the diagnostic, so its
        // unchanged-maxima assertion was also satisfied by measuring nothing.
        long drain=t+400000;
        int outBefore=outputTimes.size();
        for (int i=0;i<31;i++) {
            long tD=drain+i*5000;
            service(tD); bank(tD); flush(tD);
            if (i%5==0) scan(tD);
        }
        println("  after the drain: claim/total maxima "+r(0x6032,2)+"/"
                +r(0x6034,2)+" units, were "+settledClaim+"/"+settledTotal
                +"; "+(outputTimes.size()-outBefore)+" backlogged gates");
        check("the backlogged gates actually happened",
              outputTimes.size()==outBefore+31);
        check("the drain emptied the FIFO and left nothing in flight",
              r(0x6234,1)==r(0x6235,1) && r(0x6237,1)==0 && r(0x625b,1)==0);
        check("a drained backlog moves neither published maximum",
              r(0x6032,2)==settledClaim && r(0x6034,2)==settledTotal);
        check("a drained backlog is not counted as samples",
              r(0x603c,2)==samples);
        println("PASS backlogged edges discarded; claim/total maxima "
                +r(0x6032,2)+"/"+r(0x6034,2)+" units over "
                +r(0x603c,2)+" samples");
    }

    // The shared sample counter is a halfword and the shim used to increment
    // it blind: ST.H stored bit 16 away, the next increment read 1, and the
    // internal half's first-sample branch reseeded BOTH extrema even though
    // the source never changed -- about 44 minutes in at 25 beats/second.
    // The count saturates at 0xffff now. Seed the reachable pre-wrap state
    // and prove the counter pins while the extrema stay monotonic.
    void latencyCountSaturates() throws Exception {
        fresh(1,25000000);
        if (r(0x8001c6b0L,4)!=0x8001bbc0L) {
            println("SKIP counter saturation: not a diagnostic build");
            return;
        }
        // Internal beats, so the pair is (min,max) and a reseed is visible
        // as a minimum that jumps UP to whatever sample reseeded it.
        w(S+0x34a,2,26); w(S+0x38e,2,1); w(S+0x340,1,1);
        for (long tick=10000; tick<=120000; tick+=1000) {
            bank(tick); service(tick); internal(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
        long lo=r(0x6032,2), hi=r(0x6034,2), n=r(0x603c,2);
        check("saturation fixture accumulated samples", n>1 && lo>0 && lo<=hi);
        w(0x603c,2,0xffff);
        for (long tick=121000; tick<=200000; tick+=1000) {
            bank(tick); service(tick); internal(tick); flush(tick);
            if (tick%5000==0) scan(tick);
        }
        println("  count "+r(0x603c,2)+", min "+r(0x6032,2)+" (was "+lo
                +"), max "+r(0x6034,2)+" (was "+hi+")");
        check("the sample counter saturates instead of wrapping",
              r(0x603c,2)==0xffff);
        check("saturated samples cannot reseed the published minimum",
              r(0x6032,2)<=lo && r(0x6032,2)>0);
        check("saturated samples keep the published maximum monotonic",
              r(0x6034,2)>=hi);
        println("PASS sample counter saturates at 0xffff; extrema monotonic");
    }

    public void run() throws Exception {
        sequencer=getScriptArgs().length==0 || !getScriptArgs()[0].equals("arp");
        // The configuration's settles and blend, as setting=value after the
        // positional arguments.  Required: a runner that does not say what it
        // built leaves nothing to hold the image to.
        for (String arg : getScriptArgs()) {
            String[] kv=arg.split("=",2);
            if (kv.length<2) continue;
            int v=Integer.parseInt(kv[1]);
            if (kv[0].equals("internal_settle_ms")) expectedInternalSettleMs=v;
            else if (kv[0].equals("external_settle_ms")) expectedExternalSettleMs=v;
            else if (kv[0].equals("pressure_portamento")) expectedBlend=v;
            else throw new Exception("unknown argument "+arg);
        }
        if (expectedInternalSettleMs<0 || expectedExternalSettleMs<0 || expectedBlend<0)
            throw new Exception("ClockRegression needs internal_settle_ms=,"
                +" external_settle_ms= and pressure_portamento= from its runner"
                +" (tools/test_clock.py works them out of the configuration)");
        try {
            settingsLanded(sequencer, true);
            // The settle variants exist to hold the TRIGGER to its bound at
            // settings the shipped build does not use. The rest of the suite
            // is fixture-timed for the shipped settle and says nothing extra
            // under them, so those builds run the jitter set alone.
            boolean jitterOnly = List.of(getScriptArgs()).contains("jitter");
            each(ClockRegression.class,"heldTransposeSurvivesEveryBeat");
            // Both of these play a TAKE, which only a sequencer build has
            // the caves for - under the arp image the fixture would sound
            // nothing at all and fail on the silence.
            if (sequencer) each(ClockRegression.class,"sequencedStepTakesTheOctaveOnce","sequencedGateIsHalfTheStep",
                "sequencedGateHoldsAFinalTie","sequencedGateIsHalfTheDividedStep");
            if (jitterOnly) {
                each(ClockRegression.class,"millisecondTimebase","refractoryRejectsACloseEdge","bitFieldInstructions",
                    "latencyCellsCleared","latencySplitsAtClaim","latencyTimesTheInternalBeat","latencyIgnoresABacklog",
                    "latencyCountSaturates","riseJitter","internalJitter","declinedGlideJitter","loopModelJitter",
                    "settleStartsAtTheTransfer","pitchWaitsForItsGate","heldPitchIsNeverOlderThanTheLastGate",
                    "internalSettleTransfersTheNewPitch","anEdgeWaitsForAPendingStep","pendingGatesWithoutADispatch",
                    "internalDispatchModel","keyboardKeepsTheScan");
            } else {
                each(ClockRegression.class,"millisecondTimebase","refractoryRejectsACloseEdge","bitFieldInstructions",
                    "latencyCellsCleared","latencySplitsAtClaim","latencyTimesTheInternalBeat","latencyIgnoresABacklog",
                    "latencyCountSaturates","abiAndNoise","dispatchJitter","riseJitter","internalJitter",
                    "declinedGlideJitter","loopModelJitter","settleStartsAtTheTransfer","pitchWaitsForItsGate",
                    "heldPitchIsNeverOlderThanTheLastGate","internalSettleTransfersTheNewPitch",
                    "anEdgeWaitsForAPendingStep","pendingGatesWithoutADispatch","internalDispatchModel",
                    "keyboardKeepsTheScan","bendAgreesWithTheScan","scanFlushOrder","divideAndSlow",
                    "thresholdsFollowTheCells","lockFollowsTheCell","overflowAndWrap","longLowAndTies","warmRestart");
            }
            if (!jitterOnly && (getScriptArgs().length<2 || !getScriptArgs()[1].equals("quick")))
                each(ClockRegression.class,"sweep");
            println("CLOCK REGRESSION PASS: "+checks+" assertions; max GPIO ISR steps="+maxIrqSteps
                    +"; mode="+(sequencer?"sequencer":"arp"));
        } finally { if(e!=null)e.dispose(); }
    }
}
