import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { parseGcLog, analyzeGc, analyzeSegments } from '../../assets/javautils/gc/parser.js';
const line=(time,body,tags='gc')=>`[${time}s][info][${tags}] ${body}`;
const pause=(time=1,duration=10,cause='Normal')=>line(time,`GC(0) Pause Young (${cause}) 20M->4M(32M) ${duration}ms`);
const parse=(...lines)=>parseGcLog(lines.join('\n'));

test('unified start/end records count once, retain GC identity and exact physical source span',()=>{
    const p=parse(line(.99,'GC(0) Pause Young (Normal)','gc,start'),line(.995,'GC(0) Eden regions: 8->0(10)','gc,heap'),pause());
    assert.equal(p.events.length,1);assert.equal(p.events[0].durationMs,10);assert.equal(p.events[0].gcId,0);
    assert.equal(p.events[0].line,1);assert.equal(p.events[0].endLine,3);assert.equal(p.events[0].startMs,990);
    assert.deepEqual(p.events[0].heap,{before:20*1048576,after:4*1048576,capacity:32*1048576});assert.deepEqual(p.warnings,[]);
});
test('concurrent cycles and allocation stalls are never summed into stop-the-world pause time',()=>{
    const p=parse(pause(),line(2,'GC(1) Concurrent Mark Cycle 900ms'),line(2.01,'Allocation Stall (worker) 700ms'));
    const a=analyzeGc(p);assert.equal(a.stats.totalPauseMs,10);assert.equal(a.stats.pauses,1);assert.deepEqual(p.events.map(e=>e.kind),['pause','cycle','stall']);
    assert.equal(a.findings.filter(f=>f.rule==='pause-budget').length,0);
});
test('Shenandoah aggregate statistics do not become duplicate pauses',()=>{
    const p=parse(pause(),line(1.2,'Pause Init Mark (G) 3958 us','gc,stats'),line(1.2,'Pause Init Mark (N) 37 us','gc,stats'));
    assert.equal(p.events.length,1);assert.equal(analyzeGc(p).stats.totalPauseMs,10);
});
test('generational ZGC phase prefixes, percentages and zero stall counters retain their meaning',()=>{
    const p=parse(line(.1,'Using The Z Garbage Collector'),line(1,'GC(1) Y: Pause Mark Start (Major) 0.020ms','gc,phases'),line(1.2,'GC(1) O: Pause Mark End 0.010ms','gc,phases'),line(1.3,'GC(1) Y: Allocation Stalls: 0 0 0 0','gc,alloc'),line(1.5,'GC(1) Major Collection (Warmup) 10M(31%)->4M(12%) 0.500s'));
    assert.equal(p.events.length,3);assert.equal(analyzeGc(p).stats.totalPauseMs,.03);assert.equal(p.signals.length,0);
    assert.equal(p.events[2].heap.after,4*1048576);assert.equal(p.events[2].heap.capacity,null);
});
test('older ZGC cycles derive duration only from a matching recorded start',()=>{
    const p=parse(line(1,'GC(4) Garbage Collection (Warmup)','gc,start'),line(1.005,'GC(4) Garbage Collection (Warmup) 20M(62%)->4M(12%)'));
    assert.ok(Math.abs(p.events[0].durationMs-5)<1e-9);assert.equal(p.events[0].durationDerived,true);assert.equal(p.events[0].kind,'cycle');assert.deepEqual(p.warnings,[]);
    const unknown=parse(line(1.005,'GC(4) Garbage Collection (Warmup) 20M(62%)->4M(12%)'));
    assert.equal(unknown.events[0].durationMs,null);
});
test('ordinary allocation failure triggers and System.gc full collections are not diagnosed as a leak',()=>{
    const a=analyzeGc(parse(pause(1,2,'Allocation Failure'),line(2,'GC(1) Pause Full (System.gc()) 20M->4M(32M) 4ms')));
    assert.equal(a.findings.length,1);assert.equal(a.findings[0].severity,'info');assert.equal(a.findings[0].rule,'full-collection');
});
test('pause budget is explicit, configurable and independent from collector defaults',()=>{
    const p=parse(pause(1,201));assert.equal(analyzeGc(p).findings[0].rule,'pause-budget');assert.equal(analyzeGc(p,{pauseBudgetMs:250}).findings.length,0);
    for(const budget of [0,-1,NaN,Infinity,60001])assert.throws(()=>analyzeGc(p,{pauseBudgetMs:budget}),/budget/);
});
test('documented marker boundaries and explicit-GC exceptions remain independent',()=>{
    const p=parse(line(1,'GC(1) Pause Full (System.gc()) 95M->90M(100M) 200ms'));
    const a=analyzeGc(p);
    assert.deepEqual(a.findings.map(f=>[f.rule,f.severity]),[['heap-occupancy','warning'],['full-collection','info']]);
    assert.ok(analyzeGc(p,{pauseBudgetMs:199}).findings.some(f=>f.rule==='pause-budget'));
    assert.equal(analyzeGc(parse(line(1,'GC(1) Pause Young (Normal) 95M->89M(100M) 200ms'))).findings.length,0);
});
test('evacuation failure appended to a completion matches its start and preserves a pressure signal',()=>{
    const p=parse(line(1,'GC(0) Pause Young (Normal) (G1 Evacuation Pause)','gc,start'),line(1.02,'GC(0) Pause Young (Normal) (G1 Evacuation Pause) (Evacuation Failure: Allocation) 30M->28M(32M) 20ms'));
    assert.equal(p.events[0].line,1);assert.deepEqual(p.warnings,[]);assert.equal(analyzeGc(p).findings[0].rule,'jvm-signal');
});
test('legacy Parallel uses the total heap and wall duration, not young/Metaspace or worker CPU',()=>{
    const p=parse('0.123: [Full GC (System.gc()) [PSYoungGen: 10K->0K(20K)] [ParOldGen: 20K->8K(40K)] 30K->8K(60K), [Metaspace: 99K->99K(100K)], 0.0123456 secs] [Times: user=0.40 sys=0.02, real=0.01 secs]');
    assert.equal(p.events.length,1);assert.equal(p.events[0].durationMs,12.3456);assert.equal(p.events[0].startMs,123);assert.equal(p.events[0].heap.before,30720);assert.equal(p.events[0].heap.capacity,61440);
});
test('legacy G1 multiline heap and decimal-comma durations are preserved',()=>{
    const p=parse('0.500: [GC pause (G1 Evacuation Pause) (young), 0,012 secs]', '   [Parallel Time: 4.0 ms, GC Workers: 2]', '   [Eden: 20.0M(20.0M)->0.0B(18.0M) Survivors: 1.0M->2.0M Heap: 25.0M(32.0M)->6.0M(32.0M)]',' [Times: user=0.03 sys=0.00, real=0.01 secs]');
    assert.equal(p.events[0].durationMs,12);assert.equal(p.events[0].heap.after,6*1048576);assert.equal(p.events[0].endLine,4);
});
const shenandoahFixtures = new URL('./fixtures/jdk28-shenandoah/', import.meta.url);

test('Shenandoah modes and runtime builds come from exact lines in real HotSpot logs', () => {
    const provenance = JSON.parse(readFileSync(new URL('provenance.json', shenandoahFixtures)));
    for (const entry of provenance.cases) {
        const bytes = readFileSync(new URL(entry.file, shenandoahFixtures));
        assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256);
        const text = bytes.toString();
        const lines = text.trimEnd().split('\n');
        const parsed = parseGcLog(text);
        const [session] = parsed.sessions;
        assert.equal(lines.length, entry.lines);
        assert.equal(parsed.sessions.length, 1);
        assert.equal(session.collector, 'Shenandoah');
        assert.equal(session.version, 28);
        assert.equal(session.runtimeVersion, '28-beta+26-ea');
        assert.match(lines[session.runtimeVersionLine - 1], /Version: 28-beta\+26-ea/);
        assert.equal(session.shenandoahMode, entry.mode);
        assert.ok(lines[session.shenandoahModeLine - 1].endsWith('Mode: ' + entry.mode));
        assert.ok(parsed.events.some(event => event.kind === 'concurrent'));
        assert.ok(analyzeGc(parsed).stats.pauses > 0);
    }
    const legacy = readFileSync(new URL('java17-shenandoah.log', fixtureDir), 'utf8');
    const [older] = parseGcLog(legacy).sessions;
    assert.equal(older.runtimeVersion, '17.0.20.1+1-LTS');
    assert.equal(older.runtimeVersionLine, 6);
    assert.equal(older.shenandoahMode, 'satb');
    assert.equal(older.shenandoahModeLine, 16);
});

test('Shenandoah mode is unknown without a recorded initialization mode', () => {
    const parsed = parse(line(.001, 'Using Shenandoah'), line(.002, 'Version: 28-beta+26-ea (release)', 'gc,init'),
        line(.003, 'Mode: generational', 'gc,stats'), line(.004, 'GC(0) Pause Init Mark (Young) 0.01ms'));
    const [session] = parsed.sessions;
    assert.equal(session.runtimeVersion, '28-beta+26-ea');
    assert.equal(session.shenandoahMode, null);
    assert.equal(session.shenandoahModeLine, null);
});

test('segment boundaries isolate builds and modes when an initialization header precedes the collector banner', () => {
    const satb = readFileSync(new URL('satb.txt', shenandoahFixtures), 'utf8').trimEnd();
    const second = [line(.01, 'Version: 27+35 (release)', 'gc,init'), line(.02, 'Using The Z Garbage Collector'),
        line(.025, 'Mode: generational', 'gc,init'), pause(.1, 2)];
    const partial = [line(.01, 'Using Shenandoah'), pause(.2, 1)];
    const p = parse(satb, ...second, ...partial);
    assert.deepEqual(p.sessions.map(s => [s.collector, s.runtimeVersion, s.shenandoahMode]), [
        ['Shenandoah', '28-beta+26-ea', 'satb'], ['ZGC', '27+35', null], ['Shenandoah', null, null],
    ]);
    const [first, next, last] = p.sessions;
    assert.equal(next.runtimeVersionLine, satb.split('\n').length + 1);
    assert.equal(next.shenandoahModeLine, null);
    assert.equal(last.runtimeVersionLine, null);
    assert.equal(last.shenandoahModeLine, null);
    assert.ok(first.shenandoahModeLine < next.runtimeVersionLine);
});

test('a repeated collector banner isolates an init-only JVM from the next JVM', () => {
    const p = parse(line(.001, 'Using Shenandoah'), line(.002, 'Version: 28-beta+26-ea (release)', 'gc,init'),
        line(.003, 'Mode: generational', 'gc,init'), line(.004, 'Using Shenandoah'), pause(.010));
    assert.equal(p.sessions.length, 1);
    const [session] = p.sessions;
    assert.equal(session.collector, 'Shenandoah');
    assert.equal(session.runtimeVersion, null);
    assert.equal(session.runtimeVersionLine, null);
    assert.equal(session.shenandoahMode, null);
    assert.equal(session.shenandoahModeLine, null);
    assert.ok(p.warnings.some(w => w.includes('no completed phases')));
});

test('a repeated version header starts a new segment before its collector banner', () => {
    const p = parse(line(.001, 'Version: 28-beta+26-ea (release)', 'gc,init'), line(.002, 'Using Shenandoah'),
        line(.003, 'Mode: generational', 'gc,init'), line(.001, 'Version: 27+35 (release)', 'gc,init'),
        line(.002, 'Using The Z Garbage Collector'), pause(.010));
    assert.equal(p.sessions.length, 1);
    const [session] = p.sessions;
    assert.equal(session.collector, 'ZGC');
    assert.equal(session.runtimeVersion, '27+35');
    assert.equal(session.runtimeVersionLine, 4);
    assert.equal(session.shenandoahMode, null);
});

test('a startup following an incomplete phase and pressure signal isolates both from the next JVM', () => {
    const p = parse(line(.001, 'GC(0) Pause Young (Normal)', 'gc,start'),
        line(.002, 'OutOfMemoryError: Java heap space'), line(.003, 'Using G1'), pause(.010));
    const event = p.events[0];
    assert.equal(event.line, 4);
    assert.notEqual(event.session, p.signals[0].session);
    assert.deepEqual(analyzeGc(p).findings, []);
});

test('a clock reset on a version record retains that version in the new JVM', () => {
    const p = parse(line(40, 'Startup ranges for a previous JVM'), line(.001, 'Version: 27+35 (release)', 'gc,init'),
        line(.002, 'Using The Z Garbage Collector'), pause(.010));
    assert.equal(p.sessions.length, 1);
    assert.equal(p.sessions[0].runtimeVersion, '27+35');
    assert.equal(p.sessions[0].runtimeVersionLine, 2);
});

test('HotSpot VM 25 in a Java 8 banner is not Java 25',()=>{
    const p=parse('OpenJDK 64-Bit Server VM (25.504-b01) for linux JRE (Zulu) (1.8.0_504-b01)','0.100: [GC (Allocation Failure) [PSYoungGen: 10K->2K(20K)] 10K->2K(40K), 0.001 secs]');
    assert.equal(p.sessions[0].version,8);
    assert.equal(p.sessions[0].runtimeVersion, '1.8.0_504-b01');
    assert.equal(p.sessions[0].runtimeVersionLine, 1);
});
test('separate JVM starts retain independent identities and metrics',()=>{
    const p=parse(line(.001,'Using G1'),pause(50,100),line(.001,'Using Serial'),pause(1,2));
    assert.equal(p.sessions.length,2);assert.equal(analyzeGc(p,{session:0}).stats.totalPauseMs,100);assert.equal(analyzeGc(p,{session:1}).stats.totalPauseMs,2);
});
test('missing timestamps are visible coverage gaps, never invented timeline positions',()=>{
    const p=parse('[info][gc] GC(0) Pause Young (Normal) 20M->4M(32M) 2ms');assert.equal(p.events[0].startMs,null);assert.equal(analyzeGc(p).stats.pauseShare,null);assert.ok(p.warnings.length);
});
test('wall-clock-only decorators are supported without interpreting dates as JVM uptime',()=>{
    const p=parse('[2026-10-18T10:00:00.100+0200][info][gc] GC(0) Pause Young (Normal) 20M->4M(32M) 2ms');assert.equal(p.sessions[0].clock,'wall');assert.equal(p.events[0].startMs,Date.parse('2026-10-18T08:00:00.098Z'));
});
test('partial last pause does not contribute an invented duration',()=>{
    const p=parse(pause(),line(2,'GC(1) Pause Full (G1 Compaction Pause)','gc,start'));assert.equal(p.events.length,1);assert.ok(p.warnings.some(w=>w.includes('completion')));
});
test('pause share merges overlaps instead of double counting nested observations',()=>{
    const p=parse(pause(1,100),line(1,'GC(1) Pause Remark 50ms'),pause(2,100));const a=analyzeGc(p);
    assert.ok(Math.abs(a.stats.pauseShare-200/1100*100)<1e-9);
});
test('unrecognized, binary, empty, thread and TLS input fail explicitly',()=>{
    for(const text of ['', 'hello', '\0binary', 'Full thread dump OpenJDK', 'javax.net.ssl|DEBUG|ClientHello'])assert.throws(()=>parseGcLog(text),/GC|binary/);
});

const fixtureDir=new URL('../../../testdata/gc-logs/',import.meta.url);
const reports=readdirSync(fixtureDir).filter(f=>f.endsWith('-provenance.json')).map(f=>JSON.parse(readFileSync(new URL(f,fixtureDir))));
test('real runtime coverage includes every Java major from 8 through 27',()=>{
    assert.deepEqual(reports.map(r=>r.major).sort((a,b)=>a-b),Array.from({length:20},(_,i)=>i+8));
});
for(const report of reports)for(const c of report.cases.filter(c=>c.status==='captured'))test(`real Java ${report.major} ${c.collector}: captured bytes, event semantics and independent workload oracle`,()=>{
    const stored=readFileSync(new URL(c.file,fixtureDir)),data=c.file.endsWith('.gz')?gunzipSync(stored):stored;assert.equal(createHash('sha256').update(data).digest('hex'),c.sha256);
    assert.match(c.oracle,/pressureReached=true/);assert.match(c.oracle,/OpenJDK/);
    assert.equal(report.workloadSha256,createHash('sha256').update(readFileSync(new URL('../../../tools/gc-samples/GcWorkload.java',import.meta.url))).digest('hex'));
    const p=parseGcLog(data.toString()),a=analyzeGc(p);
    assert.equal(p.sessions.length,1);assert.ok(p.events.length>5);assert.ok(a.stats.pauses>0);assert.ok(p.events.every(e=>e.durationMs===null||Number.isFinite(e.durationMs)&&e.durationMs>=0));
    assert.ok(p.events.every(e=>e.line>=1&&e.endLine>=e.line&&e.endLine<=p.lineCount));
    if(['serial','parallel'].includes(c.collector)){
        const counts=[...c.oracle.matchAll(/\|count=(\d+)/g)].reduce((sum,m)=>sum+Number(m[1]),0);
        // Serial 8 may attempt DefNew then Tenured within ONE enclosing pause.
        // Both collector beans increment; the timeline must not double-count it.
        const combined=report.major===8&&c.collector==='serial' ? data.toString().split('\n').filter(l=>/\[GC /.test(l)&&/\[DefNew:/.test(l)&&/\[Tenured:/.test(l)).length : 0;
        assert.equal(a.stats.pauses+combined,counts,'Pause records plus combined-generation attempts must match independent MXBean counts');
        assert.ok(a.events.filter(e=>e.kind==='pause').every(e=>e.heap));
    }
    if(c.collector==='zgc'){
        assert.ok(p.events.some(e=>e.kind==='cycle'));assert.ok(p.events.some(e=>e.kind==='concurrent'));
        assert.ok(a.stats.totalPauseMs<p.events.filter(e=>e.kind==='concurrent').reduce((sum,e)=>sum+e.durationMs,0));
    }
    const pauseBeans=[...c.oracle.matchAll(/collector=([^|]*Pauses)\|count=(\d+)/g)];
    if(pauseBeans.length)assert.equal(a.stats.pauses,pauseBeans.reduce((sum,m)=>sum+Number(m[2]),0),'Completed phases match independent pause-specific MXBeans');
    if(c.collector==='g1'){
        const collections=[...c.oracle.matchAll(/collector=G1 (Young|Old) Generation\|count=(\d+)/g)];
        assert.equal(a.stats.pauses,collections.reduce((sum,m)=>sum+Number(m[2]),0),'G1 pause count matches young plus old generation beans, excluding concurrent cycles');
    }
});

test('cropped Shenandoah captures recover exact mode evidence without a banner or extra GC events', () => {
    for (const [filename, expected] of [['default.txt', 'generational'], ['generational.txt', 'generational'], ['satb.txt', 'satb']]) {
        const full = readFileSync(new URL(filename, shenandoahFixtures), 'utf8');
        const lines = full.split(/\r?\n/);
        const afterBanner = lines.slice(lines.findIndex(l => /Using Shenandoah/.test(l)) + 1);
        const cropped = afterBanner.join('\n');
        const p = parseGcLog(cropped);
        const [s] = p.sessions;
        assert.equal(s.collector, 'Shenandoah');
        assert.equal(s.runtimeVersion, '28-beta+26-ea');
        assert.equal(s.shenandoahMode, expected);
        assert.equal(s.shenandoahModeLine, afterBanner.findIndex(l => /Mode: /.test(l)) + 1);
        assert.equal(p.events.length, parseGcLog(full).events.length);
        assert.equal(analyzeGc(p, {session:s.id}).stats.pauses, analyzeGc(parseGcLog(full)).stats.pauses);
        const [missing] = parseGcLog(afterBanner.filter(l => !/Mode: /.test(l)).join('\n')).sessions;
        assert.equal(missing.shenandoahMode, null);
        assert.equal(missing.shenandoahModeLine, null);
    }
});

test('mode-only startup metadata cannot leak into another startup; other collector evidence overrides mode inference', () => {
    const initialMode = line(.003, 'Mode: generational', 'gc,init');
    const laterPause = line(.010, 'GC(0) Pause Init Mark 0.008ms');
    for (const next of [
        [line(.004, 'Using Shenandoah'), laterPause],
        [line(.004, 'Version: 28-beta+27-ea (release)', 'gc,init'), laterPause],
    ]) {
        const p = parse(initialMode, ...next);
        assert.equal(p.sessions.length, 1);
        assert.equal(p.sessions[0].id, 1);
        assert.equal(p.sessions[0].shenandoahMode, null);
        assert.equal(p.sessions[0].shenandoahModeLine, null);
        assert.equal(p.events.length, 1);
    }
    const [g1] = parse(initialMode, line(.010, 'GC(0) Pause Young (Normal) (G1 Evacuation Pause) 20M->4M(32M) 1ms')).sessions;
    assert.equal(g1.collector, 'G1');
    assert.equal(g1.shenandoahMode, null);
    assert.equal(g1.shenandoahModeLine, null);
    const [zgc] = parse(line(.001, 'Using The Z Garbage Collector'), initialMode, laterPause).sessions;
    assert.equal(zgc.collector, 'ZGC');
    assert.equal(zgc.shenandoahMode, null);
});

test('concatenated cropped Shenandoah initialization records split modes and physical GC source lines', () => {
    const crop = filename => {
        const lines = readFileSync(new URL(filename, shenandoahFixtures), 'utf8').trimEnd().split(/\r?\n/);
        return lines.slice(lines.findIndex(l => /\bMode: /.test(l)));
    };
    const generational = crop('default.txt'), satb = crop('satb.txt');
    const raw = [...generational, ...satb].join('\n');
    const p = parseGcLog(raw);
    assert.deepEqual(p.sessions.map(s => [s.collector, s.shenandoahMode, s.shenandoahModeLine]), [
        ['Shenandoah', 'generational', 1], ['Shenandoah', 'satb', 10],
    ]);
    assert.deepEqual(p.sessions.map(s => analyzeGc(p, {session:s.id}).events.length), [4, 4]);
    assert.deepEqual(p.sessions.map(s => analyzeGc(p, {session:s.id}).stats.pauses), [3, 3]);
    assert.ok(p.events.filter(e => e.session === p.sessions[0].id).every(e => e.endLine < 10));
    assert.ok(p.events.filter(e => e.session === p.sessions[1].id).every(e => e.line > 10));
    assert.equal(p.events.length, 8);
    assert.ok(p.warnings.some(w => w.includes('Multiple JVM segments')));
    // Even identical modes denote separate initialization records.
    const repeated = parseGcLog([...generational, ...generational].join('\n'));
    assert.deepEqual(repeated.sessions.map(s => [s.shenandoahMode, s.shenandoahModeLine]), [['generational', 1], ['generational', 10]]);
    assert.deepEqual(repeated.sessions.map(s => analyzeGc(repeated, {session:s.id}).stats.pauses), [3, 3]);
});

test('a mode header also separates init-only and previously active segments without carrying metadata forward', () => {
    const mode = value => line(.005, 'Mode: ' + value, 'gc,init');
    const gcPause = line(.010, 'GC(0) Pause Init Mark 0.008ms');
    const p = parse(line(.004, 'Version: 28-beta+26-ea (release)', 'gc,init'), mode('generational'), mode('satb'), gcPause);
    assert.equal(p.sessions.length, 1);
    assert.equal(p.sessions[0].id, 1);
    assert.equal(p.sessions[0].runtimeVersion, null);
    assert.equal(p.sessions[0].shenandoahMode, 'satb');
    assert.equal(p.sessions[0].shenandoahModeLine, 3);
    const q = parse(gcPause, mode('generational'), gcPause);
    assert.deepEqual(q.sessions.map(s => s.shenandoahMode), [null, 'generational']);
    assert.deepEqual(q.sessions.map(s => analyzeGc(q, {session:s.id}).stats.pauses), [1, 1]);
    const z = parse(line(.001, 'Using The Z Garbage Collector'), mode('generational'), gcPause);
    assert.equal(z.sessions.length, 1);
    assert.equal(z.sessions[0].collector, 'ZGC');
    assert.equal(z.sessions[0].shenandoahMode, null);
});

test('exact adjacent duplicate Shenandoah mode records retain the original initialization and physical source lines', () => {
    const raw = readFileSync(new URL('default.txt', shenandoahFixtures), 'utf8');
    const lines = raw.split(/\r?\n/);
    assert.match(lines[22], /Mode: generational$/);
    for (const duplicates of [1, 2]) {
        const input = lines.slice();
        input.splice(23, 0, ...Array(duplicates).fill(lines[22]));
        const p = parseGcLog(input.join('\n'));
        assert.equal(p.sessions.length, 1);
        const [session] = p.sessions;
        assert.equal(session.id, 0);
        assert.equal(session.runtimeVersion, '28-beta+26-ea');
        assert.equal(session.runtimeVersionLine, 7);
        assert.equal(session.shenandoahMode, 'generational');
        assert.equal(session.shenandoahModeLine, 23);
        assert.equal(p.events.length, 4);
        assert.equal(analyzeGc(p, {session:session.id}).stats.pauses, 3);
        assert.ok(!p.warnings.some(w => /Multiple JVM segments|no completed phases/.test(w)));
        assert.ok(p.events.every(e => e.line >= 28 + duplicates && e.endLine <= input.length));
    }
    // Identical records after actual activity still mark a new startup.
    const cropped = raw.trimEnd().split(/\r?\n/).slice(22).join('\n');
    const repeated = parseGcLog(cropped + '\n' + cropped);
    assert.deepEqual(repeated.sessions.map(s => [s.shenandoahMode, s.shenandoahModeLine]), [['generational',1],['generational',10]]);
    assert.deepEqual(repeated.sessions.map(s => analyzeGc(repeated, {session:s.id}).stats.pauses), [3,3]);
});

// Log reading and conclusions that earlier versions got wrong.
const gcLog=name=>{const data=readFileSync(new URL(name,fixtureDir));return (name.endsWith('.gz')?gunzipSync(data):data).toString();};
const titles=text=>analyzeGc(parseGcLog(text)).findings.map(f=>f.title);
const criticals=text=>analyzeGc(parseGcLog(text)).findings.filter(f=>f.severity==='critical');

test('naming OutOfMemoryError in flags, class loading or histograms is not an out-of-memory report',()=>{
    const legacy=gcLog('java8-parallel.log').replace('CommandLine flags: ','CommandLine flags: -XX:+HeapDumpOnOutOfMemoryError -XX:+ExitOnOutOfMemoryError ');
    assert.match(legacy,/^CommandLine flags: -XX:\+HeapDumpOnOutOfMemoryError/m);
    assert.deepEqual(criticals(legacy),[]);
    const quiet=['Picked up JAVA_TOOL_OPTIONS: -XX:+HeapDumpOnOutOfMemoryError','[0.007s][info][arguments] jvm_args: -XX:+HeapDumpOnOutOfMemoryError -XX:OnOutOfMemoryError=stop.sh','[0.009s][info][class,load] java.lang.OutOfMemoryError source: shared objects file','[0.009s][debug][class,resolve] java.lang.Runtime java.lang.OutOfMemoryError Runtime.java (explicit)',
        line(.01,'Using G1'),pause(),'[1.2s][trace][gc,classhisto] GC(0)   71:            18            576  java.lang.OutOfMemoryError (java.base@27)',
        '  71:            18            576  java.lang.OutOfMemoryError','[Loaded java.lang.OutOfMemoryError from /jdk/rt.jar]','\tat java.lang.OutOfMemoryError.<init>(OutOfMemoryError.java:48)'];
    const parsed=parse(...quiet);
    assert.deepEqual(parsed.signals,[]);
    // The flags used to count as activity, which split one JVM into two segments.
    assert.equal(parsed.sessions.length,1);assert.deepEqual(parsed.warnings,[]);
    for(const real of ['java.lang.OutOfMemoryError: Java heap space','Exception in thread "main" java.lang.OutOfMemoryError: Metaspace','Terminating due to java.lang.OutOfMemoryError: Java heap space'])
        assert.equal(criticals([...quiet,real].join('\n')).length,1,real);
});
test('ZGC reports out of memory in its own words, in every bundled ZGC log',()=>{
    const logs=reports.flatMap(r=>r.cases).filter(c=>c.status==='captured'&&c.collector==='zgc');
    assert.ok(logs.length>=14);
    for(const c of logs){
        const text=gcLog(c.file),expected=text.split('\n').findIndex(l=>/\] Out Of Memory \(main\)/.test(l))+1;
        assert.ok(expected>0,c.file);
        const found=criticals(text).filter(f=>f.title==='Out of memory reported');
        assert.deepEqual(found.map(f=>f.line),[expected],c.file);
        assert.equal(found[0].eventId,null,'The failing thread is not a collection');
    }
    assert.deepEqual(titles([line(1,'GC(0) Pause Mark Start 0.01ms','gc,phases'),line(2,'Memory: Out Of Memory 0 / 0','gc,stats')].join('\n')),[]);
});
test('regions pinned by native code are not an evacuation failure for lack of space',()=>{
    // Unchanged lines from a JDK 27 G1 run with java.util.zip.Deflater on other threads.
    const pinned='[0.079s][info][gc          ] GC(9) Pause Young (Normal) (G1 Evacuation Pause) (Evacuation Failure: Pinned) 32M->6M(48M) 0.795ms';
    assert.deepEqual(titles(pinned),[]);
    for(const cause of ['Evacuation Failure: Allocation','Evacuation Failure: Allocation / Pinned','Evacuation Failure'])
        assert.deepEqual(titles(pinned.replace('Evacuation Failure: Pinned',cause)),['Collector pressure signal'],cause);
});
test('a completed legacy pause survives heap printouts and unrelated output on the following lines',()=>{
    const original=gcLog('java8-parallel.log'),all=original.split('\n'),heap=all.findIndex(l=>/^Heap\s*$/.test(l));
    const block=all.slice(heap+1).filter(Boolean).join('\n');assert.match(block,/\[0x[0-9a-f]+, 0x[0-9a-f]+, 0x[0-9a-f]+\)/);
    const expected=analyzeGc(parseGcLog(original)).stats;let n=0;
    const printed=all.slice(0,heap).map(l=>/\[(?:Full )?GC/.test(l)?`{Heap before GC invocations=${++n} (full 0):\n${block}\n${l}\nHeap after GC invocations=${n} (full 0):\n${block}\n}`:l).join('\n');
    const p=parseGcLog(printed);assert.deepEqual(p.warnings,[]);assert.deepEqual(analyzeGc(p).stats,expected);
    const slow='1.123: [GC (Allocation Failure)  8192K->468K(31680K), 0.9000000 secs]';
    const mixed=parse(slow,'WARN pool [size=10, active=10','items: 1K->2K(3K), 0.001 secs]','cache resized 1K->2K(3K)','2.123: [GC (Allocation Failure)  8192K->468K(31680K), 0.0010000 secs]');
    assert.deepEqual(mixed.events.map(e=>[e.durationMs,e.line,e.endLine]),[[900,1,1],[1,5,5]]);assert.deepEqual(mixed.warnings,[]);
    assert.equal(mixed.events[0].heap.after,468*1024);
});
test('legacy detail lines stay with their pause and a cut-off pause is reported, not dropped',()=>{
    const p=parse('0.500: [GC pause (G1 Evacuation Pause) (young)','Desired survivor size 1048576 bytes, new threshold 15 (max 15)','- age   1:     479768 bytes,     479768 total',
        ' 0.500: [G1Ergonomics (CSet Construction) finish choosing CSet, eden: 14 regions]',', 0.0120000 secs]','application output','[Eden: 20.0M(20.0M)->0.0B(18.0M) Survivors: 1.0M->2.0M Heap: 25.0M(32.0M)->6.0M(32.0M)]',' [Times: user=0.03 sys=0.00, real=0.01 secs]');
    assert.equal(p.events.length,1);assert.equal(p.events[0].durationMs,12);assert.equal(p.events[0].heap.after,6*1048576);assert.equal(p.events[0].endLine,8);
    const cut=parse('0.100: [GC (Allocation Failure)  10K->2K(40K), 0.001 secs]','0.200: [GC (Allocation Failure) ]');
    assert.equal(cut.events.length,1);assert.ok(cut.warnings.some(w=>/incomplete or interleaved/.test(w)));
});
test('legacy concurrent phases end at their timestamp, while legacy pauses start there',()=>{
    const p=parse('10.000: [GC (CMS Initial Mark) [1 CMS-initial-mark: 13142K(21888K)] 22786K(31680K), 0.0100000 secs]','10.010: [CMS-concurrent-mark-start]',
        '13.010: [CMS-concurrent-mark: 2.900/3.000 secs] [Times: user=3.00 sys=0.00, real=3.00 secs]','13.050: [GC (CMS Final Remark) [YG occupancy: 1 K (9792 K)]13.050: [Rescan (parallel) , 0.0100000 secs][1 CMS-remark: 13142K(21888K)] 22786K(31680K), 0.0200000 secs]');
    assert.deepEqual(p.events.map(e=>[e.kind,e.startMs,e.endMs,e.full]),[['pause',10000,10010,false],['concurrent',10010,13010,false],['pause',13050,13070,false]]);
    assert.equal(analyzeGc(p).end,13070,'A phase must not extend the timeline past the last record');
    assert.deepEqual(parse('1.191: [GC concurrent-mark-start]','4.191: [GC concurrent-mark-end, 3.0000000 secs]').events.map(e=>[e.startMs,e.endMs]),[[1191,4191]]);
});
test('ZGC occupancy uses the recorded percentage without inventing a capacity',()=>{
    const cycle=(before,after)=>line(1,`GC(1) Garbage Collection (Allocation Rate) 1000M(98%)->${before}M(${after}%)`);
    assert.deepEqual(titles(cycle(910,89)),[]);
    const a=analyzeGc(parse(cycle(920,90)));assert.deepEqual(a.findings.map(f=>[f.rule,f.severity]),[['heap-occupancy','warning']]);
    assert.match(a.findings[0].detail,/90% of the heap capacity/);assert.equal(a.events[0].heap.capacity,null);
    // This JDK 17 run ends with a collection that frees nothing: 32M(100%)->32M(100%).
    assert.ok(analyzeGc(parseGcLog(gcLog('java17-zgc.log.gz'))).findings.some(f=>f.rule==='heap-occupancy'&&/100%/.test(f.detail)));
});
test('signals from a JVM that never completed a phase are reported',()=>{
    const p=parse(line(.005,'Using G1'),pause(),line(.005,'Using G1'),line(.5,'GC(0) To-space exhausted'),'java.lang.OutOfMemoryError: Java heap space');
    assert.equal(p.sessions.length,1);assert.deepEqual(analyzeGc(p).findings,[]);
    assert.ok(p.warnings.some(w=>/2 JVM signals, including out of memory/.test(w)&&/line 5/.test(w)));
    assert.ok(p.warnings.some(w=>/contained no completed phases/.test(w)));
});
test('every segment is analyzed exactly as when it is selected alone',()=>{
    const p=parse(line(.005,'Using G1'),pause(1,2),line(.005,'Using G1'),line(6,'GC(0) Pause Full (G1 Compaction Pause) 250M->250M(256M) 5000ms'),'java.lang.OutOfMemoryError: Java heap space');
    const models=analyzeSegments(p,{pauseBudgetMs:200});
    assert.deepEqual([...models.keys()],p.sessions.map(s=>s.id));
    for(const s of p.sessions)assert.deepEqual(models.get(s.id),analyzeGc(p,{session:s.id,pauseBudgetMs:200}));
    assert.equal(models.get(0).findings.length,0);assert.equal(models.get(1).findings[0].severity,'critical');
});
test('valid GC logs without timestamps, tags or a clean line start are read',()=>{
    const verbose=parse('[GC (Allocation Failure)  65536K->10720K(251392K), 0.0123456 secs]','[Full GC (Ergonomics)  90720K->60720K(251392K), 1.2345678 secs]');
    assert.deepEqual(verbose.events.map(e=>[e.durationMs,e.full,e.startMs]),[[12.3456,false,null],[1234.5678,true,null]]);
    assert.ok(verbose.warnings.some(w=>/no usable timestamp/.test(w)));
    const body='GC(0) Pause Young (Normal) (G1 Evacuation Pause) 24M->4M(256M) 3.456ms';
    for(const [prefix,start] of [['[0.123s][info] ',119.544],['[0.123s] ',119.544],['',null],['2026-12-01T10:00:00.123456789Z stdout F [0.123s][info][gc] ',119.544],['2026-12-01T10:00:00.123456789Z [0.123s][info][gc] ',119.544],['app-1  | [0.123s][info][gc] ',119.544]]){
        const p=parse(prefix+body),[event]=p.events;
        assert.equal(p.events.length,1,prefix);assert.equal(event.durationMs,3.456);assert.equal(event.heap.after,4*1048576);
        if(start===null)assert.equal(event.startMs,null);else assert.ok(Math.abs(event.startMs-start)<1e-9,prefix);
        assert.equal(p.sessions[0].clock,start===null?'unknown':'uptime','Collection time must not become JVM time');
    }
    const restarted=parse('[0.005s] Using G1','[1.0s] '+body,'[0.005s] Using Serial','[1.0s] GC(0) Pause Young (Allocation Failure) 24M->4M(256M) 3ms');
    assert.deepEqual(restarted.sessions.map(s=>s.collector),['G1','Serial']);
    // Application text in brackets has no JVM clock, so it cannot start a segment.
    assert.equal(parse('[1.0s] '+body,'[main] Using G1','[2.0s] '+body).sessions.length,1);
    for(const text of ['INFO Using G1 for the demo','[main] Using G1','[worker] Out Of Memory (batch 7)'])assert.throws(()=>parseGcLog(text),/No supported/);
});
test('optional -Xlog decorations never change pauses, full collections or findings',()=>{
    // Start records are only recognizable by their tag, so compare where each event completes.
    const outcome=text=>{const p=parseGcLog(text),a=analyzeGc(p),events=new Map(a.events.map(e=>[e.id,e])),end=f=>events.get(f.eventId)?.endLine??null,signal=f=>f.rule==='jvm-signal';
        return {links:new Map(a.findings.filter(signal).map(f=>[f.line,end(f)])),result:{collectors:p.sessions.map(s=>s.collector),stalls:a.events.filter(e=>e.kind==='stall').length,pauses:a.stats.pauses,total:a.stats.totalPauseMs.toFixed(3),full:a.events.filter(e=>e.full).length,
            findings:a.findings.map(f=>`${signal(f)?f.line:end(f)} ${f.severity} ${f.title}`).sort()}};};
    let checked=0;
    for(const c of reports.filter(r=>r.major>8).flatMap(r=>r.cases).filter(c=>c.status==='captured')){
        const text=gcLog(c.file),rows=text.trimEnd().split('\n'),expected=outcome(text);
        // Statistics rows then have no [gc,stats] tag and must still not become signals.
        for(const [name,strip] of [['tags',l=>l.replace(/^((?:\[[^\]]+\])*)\[[^\]]+\]/,'$1')],['decorations',l=>l.replace(/^(?:\[[^\]]+\])+ ?/,'')]]){
            const actual=outcome(rows.map(strip).join('\n'));
            assert.deepEqual(actual.result,expected.result,`${c.file} without ${name}`);
            // Less evidence may leave a signal unlinked, but must never link it to another collection.
            for(const [line,link] of actual.links) assert.ok(link===null||link===expected.links.get(line),`${c.file} without ${name}, line ${line}`);
        }
        checked++;
    }
    assert.ok(checked>80);
    // An application line in the same words is not evidence from the JVM.
    assert.deepEqual(titles([line(1,'Using G1'),pause(),'[worker] Out Of Memory (batch 7)','Out Of Memory (batch 7)','[0.009s][info] java.lang.OutOfMemoryError source: jrt:/java.base'].join('\n')),[]);
});
test('unusual line separators in application output never reject a capture',()=>{
    for(const separator of ['\u2028','\u2029','\u0085','\v','\f']){
        const p=parseGcLog([line(1,'Using G1'),pause(),`first${separator}second`,`java.lang.OutOfMemoryError: Java heap space${separator}more`,pause()].join('\n')),a=analyzeGc(p);
        assert.equal(a.stats.pauses,2);assert.deepEqual(a.findings.map(f=>[f.title,f.line]),[['Out of memory reported',4]]);
        assert.equal(parseGcLog(`1.0: [GC (Allocation Failure) 10K->5K(20K), 0.0010000 secs]\nfirst${separator}second\n2.0: [GC (Allocation Failure) 10K->5K(20K), 0.0010000 secs]`).events.length,2);
    }
});
test('a ZGC memory failure is reported when the log does not name the collector',()=>{
    const rows=['GC(0) Garbage Collection (Allocation Stall) 32M(100%)->20M(62%)','Allocation Stall (main) 1.2ms','Out Of Memory (main)'];
    for(const prefix of ['','[info] '])assert.deepEqual(titles(rows.map(r=>prefix+r).join('\n')).sort(),['Allocation stall','Out of memory reported']);
});
test('a ZGC relocation stall is a critical thread stall, not a pause',()=>{
    const start=line(.1,'Using The Z Garbage Collector'),cycle=line(1,'GC(0) Garbage Collection (Allocation Rate) 24M(37%)->8M(12%)'),stall='Relocation Stall (main) 85.200ms';
    for(const text of [[start,cycle,line(1.1,stall)],['Using The Z Garbage Collector','GC(0) Garbage Collection (Allocation Rate) 24M(37%)->8M(12%)',stall]]){
        const a=analyzeGc(parse(...text)),event=a.events.find(e=>e.kind==='stall');
        assert.equal(event.durationMs,85.2);assert.equal(a.stats.pauses,0);assert.equal(a.stats.totalPauseMs,0);
        assert.deepEqual(a.findings.map(f=>[f.severity,f.title,f.line,f.eventId]),[['critical','Relocation stall',3,event.id]]);
    }
    // Statistics rows and phases use similar words, but no thread waited.
    const quiet=['         Critical: Relocation Stall     0 / 0     0 / 0   ops/s','GC(1) y: Concurrent Relocate 1.2ms','GC(1) y: Relocation Stalls: 0 0 0 0'];
    assert.deepEqual(titles([start,cycle,...quiet.map(q=>line(2,q))].join('\n')),[]);
    // Every recorded thread stall in the real captures has its own event and finding.
    let relocations=0;
    for(const c of reports.flatMap(r=>r.cases).filter(c=>c.status==='captured'&&c.collector==='zgc')){
        const text=gcLog(c.file),a=analyzeGc(parseGcLog(text)),expected={};
        text.split('\n').forEach((l,i)=>{const m=l.match(/\] (Allocation|Relocation) Stall \(.+\) [\d.]+ms$/);if(m)expected[i+1]=m[1]+' stall';});
        assert.deepEqual(Object.fromEntries(a.findings.filter(f=>/ stall$/.test(f.title)).map(f=>[f.line,f.title])),expected,c.file);
        relocations+=Object.values(expected).filter(t=>t==='Relocation stall').length;
    }
    assert.ok(relocations>0);
});
test('a signal belongs to the collection named on its line, also with only -Xlog:gc',()=>{
    let checked=0;
    for(const major of [9,10,11,12,13,14,15,16,17]){
        // -Xlog:gc prints exactly the lines tagged [gc], without start records.
        const rows=gcLog(`java${major}-g1.log.gz`).split('\n').filter(l=>/\[gc\s*\]/.test(l)),a=analyzeGc(parseGcLog(rows.join('\n')));
        for(const f of a.findings.filter(f=>f.rule==='jvm-signal')){
            assert.equal(a.events.find(e=>e.id===f.eventId)?.gcId,Number(rows[f.line-1].match(/GC\((\d+)\)/)[1]),`java${major} line ${f.line}`);checked++;
        }
    }
    assert.ok(checked>30);
    assert.equal(analyzeGc(parse(pause(),line(1,'GC(7) To-space exhausted'))).findings[0].eventId,null,'No completed GC(7) is recorded');
});
test('legacy young records that also collect the old generation are full collections',()=>{
    for(const [name,bean] of [['java8-serial.log.gz','MarkSweepCompact'],['java8-cms.log','ConcurrentMarkSweep']]){
        const oracle=reports.find(r=>r.major===8).cases.find(c=>c.file.startsWith(name.replace('.gz',''))).oracle;
        const expected=Number(oracle.match(new RegExp(`${bean}\\|count=(\\d+)`))[1]);
        assert.equal(parseGcLog(gcLog(name)).events.filter(e=>e.full).length,expected,name);
    }
});
test('a signal without a GC id belongs to the collection whose records surround it',()=>{
    // The previous pause ended closer in time, but this line lies between the records of GC(1).
    const a=analyzeGc(parse(line(.9,'GC(0) Pause Young (Allocation Failure)','gc,start'),line(.9999,'GC(0) Pause Young (Allocation Failure) 20M->4M(32M) 99.9ms'),
        line(1,'GC(1) Pause Young (Allocation Failure)','gc,start'),line(1.0002,'Promotion failed','gc,promotion'),line(1.5,'GC(1) Pause Young (Allocation Failure) 30M->30M(32M) 500ms')));
    const signal=a.findings.find(f=>f.rule==='jvm-signal');
    assert.equal(a.events.find(e=>e.id===signal.eventId).gcId,1);
});
test('statistics rows summarize earlier events and are never signals',()=>{
    assert.deepEqual(parse(line(1,'Using G1'),pause(),line(2,'Evacuation failure: 0','gc,stats'),line(2,'Pause Degenerated GC (G) = 0.017 s','gc,stats')).signals,[]);
});
test('a start record does not repeat the signal of its completed degenerated collection',()=>{
    const a=analyzeGc(parse(line(1,'GC(3) Pause Degenerated GC (Mark)','gc,start'),line(1.01,'GC(3) Pause Degenerated GC (Mark) 30M->20M(32M) 9ms')));
    assert.deepEqual(a.findings.map(f=>f.rule).sort(),['full-collection','jvm-signal']);
});
test('tens of thousands of signals are matched without scanning the capture for each one',()=>{
    const count=40000,rows=[];
    for(let i=0;i<count;i++)rows.push(line(i,`GC(${i}) To-space exhausted`),line(i+.5,`GC(${i}) Pause Young (Normal) 24M->4M(256M) 3ms`));
    const begin=performance.now(),a=analyzeGc(parseGcLog(rows.join('\n')));
    assert.equal(a.findings.length,count);assert.ok(a.findings.every((f,i)=>f.eventId===i));
    // Quadratic matching took about 27 s here; the margin covers slow test hosts.
    assert.ok(performance.now()-begin<10000);
});
