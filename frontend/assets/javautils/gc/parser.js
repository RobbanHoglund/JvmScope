import { extentOf, isGcOperation, listStops, operationName, readSafepointLine, summarizeStops } from './safepoint.js';

const number = value => Number(String(value).replace(',', '.'));
const durationPattern = /([\d.,]+)\s*(ns|us|µs|ms|secs?|s)\s*\]?\s*$/;
const scale = { ns:1e-6, us:1e-3, 'µs':1e-3, ms:1, s:1000, sec:1000, secs:1000 };
const bytes = (value, unit='') => number(value) * (1024 ** ('KMGT'.indexOf(unit.toUpperCase()) + 1));
const numeric = value => Number.isFinite(value) && value >= 0;
export const MAX_GC_BYTES = 64 * 1024 * 1024;
export const MAX_GC_EVENTS = 200_000;
// Container and Compose logs put their own name and stamp before the JVM's line.
// That stamp is collection time, not JVM time, so it never becomes an event clock.
const COLLECTOR_PREFIX = /^(?:[\w.-]+ *\| )?(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d) (?:(?:stdout|stderr) [FP] )?)?/;
const EXCLUDED_SEGMENT = 'A JVM segment contained no completed phases. Its startup metadata and signals are excluded from other segments.';
const OUT_OF_MEMORY = /\bOutOfMemoryError\b|\bOut Of Memory \(/;
// From JDK 26, Parallel and G1 log this when they give up an allocation. The
// OutOfMemoryError that follows goes to the application, not to the GC log.
// Debug lines with the current GC time also start with 'GC Overhead Limit'.
const OVERHEAD_LIMIT = /\bGC Overhead Limit exceeded too often \(\d+\)/;
// ZGC names the thread and its waiting time. The same words also occur as a
// collection cause and in statistics, which are not stalls of their own.
const THREAD_STALL = /\b(Allocation|Relocation) Stall \(/;
const bracketDepth = text => { let depth=0; for (const c of text) depth+=c==='['?1:c===']'?-1:0; return depth; };

function heapOf(text) {
    // Metaspace and generation subtotals are not total Java heap occupancy.
    const withoutMeta = text.split(/\[Metaspace:| Metaspace:/)[0];
    const g1 = withoutMeta.match(/Heap:\s*([\d.,]+)([KMGT])\([^)]*\)->([\d.,]+)([KMGT])\(([\d.,]+)([KMGT])\)/i);
    if (g1) return {before:bytes(g1[1],g1[2]),after:bytes(g1[3],g1[4]),capacity:bytes(g1[5],g1[6])};
    const matches = [...withoutMeta.matchAll(/([\d.,]+)([KMGT]?)\s*(?:\(\d+(?:[.,]\d+)?%\))?\s*->\s*([\d.,]+)([KMGT]?)\s*\(([\d.,]+)([KMGT]?)\)/gi)];
    const m = matches.at(-1);
    if(m) return {before:bytes(m[1],m[2]),after:bytes(m[3],m[4]),capacity:bytes(m[5],m[6])};
    const z=withoutMeta.match(/([\d.,]+)([KMGT])\(\d+%\)->([\d.,]+)([KMGT])\((\d+)%\)/);
    return z?{before:bytes(z[1],z[2]),after:bytes(z[3],z[4]),capacity:null,afterPercent:Number(z[5])}:null;
}

function clockOf(prefix, legacy=false) {
    const tokens = legacy ? [prefix] : [...prefix.matchAll(/\[([^\]]+)\]/g)].map(m=>m[1].trim());
    for (const token of tokens) {
        const m = token.match(legacy ? /(?:^|\s)(\d+(?:[.,]\d+)?):\s*$/ : /^(\d+(?:[.,]\d+)?)(s|ms|us|ns)$/);
        if (m) return {time:number(m[1]) * (legacy?1000:scale[m[2]]),clock:'uptime'};
    }
    const date = prefix.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)/)?.[0];
    const time=date?Date.parse(date.replace(',','.')):NaN;
    return Number.isFinite(time)?{time,clock:'wall'}:{time:null,clock:'unknown'};
}

function family(text) {
    if (/Using G1|G1 Evacuation|G1 Compaction|G1 Humongous|garbage-first/i.test(text)) return 'G1';
    if (/Using The Z Garbage Collector|Using ZGC|ZGeneration|ZHeap|ZGC/i.test(text)) return 'ZGC';
    if (/Using Shenandoah|Shenandoah/i.test(text)) return 'Shenandoah';
    if (/Using Concurrent Mark Sweep|CMS|ParNew/.test(text)) return 'CMS';
    if (/Using Parallel|PSYoungGen|ParOldGen/.test(text)) return 'Parallel';
    if (/Using Serial|DefNew|Tenured/.test(text)) return 'Serial';
    return null;
}

function typeOf(label, legacy) {
    label=label.replace(/^[YyOo]:\s*/,'');
    if (/^(?:Allocation|Relocation) Stall\b/.test(label)) return 'stall';
    if (/^Pause |^GC pause|^Full GC|^GC \(|CMS-initial-mark|CMS Final Remark/.test(label)) return 'pause';
    if (legacy && /^GC\b/.test(label) && !/concurrent/i.test(label)) return 'pause';
    if (/Concurrent (?:Mark Cycle|Cycle)|^(?:Garbage Collection|Major Collection|Minor Collection)/.test(label)) return 'cycle';
    if (/^Concurrent |CMS-concurrent-|GC concurrent-/.test(label)) return 'concurrent';
    return null;
}

const hasGcTag = prefix => /\[\s*gc(?:,|\s*\])/.test(prefix);

/** Tags and all other decorations are optional in -Xlog. Without a tag, accept only lines no other source writes. */
function isUnifiedGc([, prefix, gcId, body]) {
    if (hasGcTag(prefix) || gcId !== undefined) return true;
    // Brackets without a JVM clock belong to another logger.
    return /^(?:Using (?:G1|Serial|Parallel|Shenandoah|The Z Garbage Collector|Concurrent Mark Sweep)|(?:Allocation|Relocation) Stall \(.*\) [\d.]+ms)\s*$/.test(body)
        && (prefix === '' || clockOf(prefix).time !== null);
}

/** Report only lines where the JVM states that something happened, not lines naming the same words. */
function isPressureSignal(raw, [, prefix, gcId, body], collector) {
    if (/\[\s*(?:class|cds|arguments)\b/.test(prefix)) return false;
    // Launch flags, class loading, stack frames and class histogram rows.
    if (/^(?:CommandLine flags:|\[Loaded |\s+at )|OutOfMemoryError source: /.test(raw) || /^\s*\d+:\s+\d+\s+\d+\s/.test(body)) return false;
    // Statistics rows use the same names, but have no thread or GC id. The tag
    // that marks them is optional, so the row itself must decide.
    if (/^(?:Allocation|Relocation) Stall \(/.test(body)) return true;
    // Its start record has no duration yet and would report the same collection twice.
    if (/^Pause Degenerated GC\b/.test(body)) return gcId !== undefined && durationPattern.test(body);
    if (/^GC Overhead Limit exceeded too often \(\d+\)\.?\s*$/.test(body)) return true;
    if (/^Out Of Memory \(.*\)\s*$/.test(body)) return hasGcTag(prefix) || ['ZGC','Unknown'].includes(collector) || clockOf(prefix).time !== null;
    // From Java 22, a region pinned by native code is kept in place. It is not a failed allocation.
    return /to-space exhausted|evacuation failure(?!: Pinned\))|promotion failed|concurrent mode failure|\bOutOfMemoryError\b/i.test(raw);
}

/** Parse HotSpot records. Never infer a Java release from a collector name. */
export function parseGcLog(input) {
    if (typeof input !== 'string' || new TextEncoder().encode(input).length > MAX_GC_BYTES) throw new Error('Choose a UTF-8 GC log no larger than 64 MiB.');
    if (input.includes('\0')) throw new Error('This looks like a binary file. Choose a text GC log.');
    const lines=input.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').split('\n');
    const events=[], signals=[], warnings=[], sessions=[];
    let session, lastTime=null, legacyBlock=null, format='unknown', gcLike=0;
    let collectorFromMode = false;
    let stopEvents = 0, sincePreviousStop = 0, enteredOperation = null;
    const pending = new Map();
    function newSession() {
        session = {
            id: sessions.length, collector: 'Unknown', clock: 'unknown', version: null,
            runtimeVersion: null, runtimeVersionLine: null, shenandoahMode: null, shenandoahModeLine: null,
        };
        sessions.push(session);
        collectorFromMode = false;
        lastTime = null;
        pending.clear();
        sincePreviousStop = events.length;
        enteredOperation = null;
    }
    newSession();
    const note=text=>{if(!warnings.includes(text)) warnings.push(text);};
    function hasSegmentActivity() {
        return events.at(-1)?.session === session.id
            || signals.at(-1)?.session === session.id || pending.size > 0;
    }
    function startSegment(repeatedHeader) {
        if (repeatedHeader || hasSegmentActivity()) {
            if (events.at(-1)?.session !== session.id) {
                note(EXCLUDED_SEGMENT);
            }
            newSession();
            note('Multiple JVM segments found. Select a segment to avoid combining unrelated timelines.');
        }
    }
    function recordVersion(runtimeVersion, line) {
        session.version = runtimeVersion.startsWith('1.8.') ? 8 : parseInt(runtimeVersion, 10);
        session.runtimeVersion = runtimeVersion;
        session.runtimeVersionLine = line;
    }
    function observeClock(clock) {
        if (numeric(clock.time) && numeric(lastTime) && clock.time < lastTime-1000) {
            newSession();note('A clock reset was found. JVM segments are shown separately; no cross-restart rates are calculated.');
        }
        if (numeric(clock.time)) {lastTime=Math.max(lastTime??0,clock.time);session.clock=clock.clock;}
        return clock;
    }
    function emit(text, clock, line, endLine=line, legacy=false, recordId=null) {
        const trimmed=text.replace(/\[Times:[^\]]*\]/g,'').trim();
        let duration=trimmed.match(durationPattern);
        const kind=typeOf(trimmed,legacy);
        if ((session.collector === 'Unknown' || collectorFromMode) && (legacy || recordId !== null)) {
            const observedFamily = family(text);
            if (observedFamily) {
                if (collectorFromMode && observedFamily !== 'Shenandoah') {
                    // The mode alone is weaker collector evidence than an
                    // incompatible collector-specific GC record.
                    session.shenandoahMode = null;
                    session.shenandoahModeLine = null;
                    note('Initialization mode conflicts with collector-specific GC evidence. Shenandoah mode is unavailable for this segment.');
                }
                session.collector = observedFamily;
                collectorFromMode = false;
            }
        }
        const idMatch=text.match(/^GC\((\d+)\)\s*/);
        const label=trimmed.replace(/^GC\(\d+\)\s*/,'');
        if (!kind) return;
        const gcId=recordId??(idMatch?Number(idMatch[1]):null);
        const startKey=`${session.id}:${gcId}:${label.replace(durationPattern,'').replace(/\s+[\d.,]+[KMGT].*$/,'').trim()}`;
        const matched=[...pending.keys()].find(key=>key.startsWith(`${session.id}:${gcId}:`) && label.startsWith(key.slice(`${session.id}:${gcId}:`.length)));
        const start=pending.get(matched||startKey);
        if(!duration && !(kind==='cycle'&&heapOf(text))) return;
        pending.delete(matched||startKey);
        const durationMs=duration?number(duration[1])*scale[duration[2]]:start&&numeric(start.time)&&numeric(clock.time)?Math.max(0,clock.time-start.time):null;
        if(duration && !numeric(durationMs))return;
        // Legacy pauses are stamped when they start; legacy concurrent phases when they end.
        const startMs=numeric(clock.time)?(legacy&&kind==='pause'?clock.time:Math.max(0,clock.time-durationMs)):null;
        events.push({id:events.length,session:session.id,gcId,kind,label:label.split('\n')[0].replace(durationPattern,'').replace(/[,\s]+$/,'').slice(0,260),
            durationMs,durationDerived:!duration&&durationMs!==null,startMs,endMs:startMs===null?null:startMs+(durationMs??0),clock:clock.clock,
            line:start?.line||line,endLine,heap:heapOf(text),full:/(?:Pause Full|Full GC|Pause Degenerated)/.test(label)||legacy&&kind==='pause'&&/\[(?:Tenured|CMS)(?=[:\s\d])/.test(text),explicit:/System\.gc\(\)|Diagnostic Command|Heap Inspection|Heap Dump/.test(label)});
    }
    /**
     * HotSpot writes this line right after a stop, so every GC pause recorded since
     * the previous one happened inside it. Such a stop gets no second event.
     */
    function recordStop(stop, line) {
        if (stop.entering) { enteredOperation = stop.entering; return; }
        const {decorations,stamps,...parts}=stop, clock=observeClock(clockOf(decorations||stamps,!decorations));
        if (decorations) format=format==='legacy'?'mixed':'unified';
        else if (stamps) format=format==='unified'?'mixed':'legacy';
        const operation=stop.operation??enteredOperation, timed=numeric(clock.time);
        const startMs=timed?Math.max(0,clock.time-stop.totalMs):null, endMs=timed?clock.time:null;
        // A pause cannot be longer than the stop around it, or end far from it. Clocks
        // on separate lines differ slightly, and the JVM can be delayed between them.
        const inside=events.slice(sincePreviousStop).filter(e=>e.session===session.id&&e.kind==='pause'&&e.durationMs<=stop.totalMs+.01
            &&(!timed||e.endMs===null||e.endMs>=startMs-1000&&e.endMs<=endMs+1000));
        const gc=operation!==null?isGcOperation(operation):inside.length?true:null;
        const safepoint={...parts,line,operation,gc,startMs,endMs};
        for (const pause of inside) pause.safepoint=safepoint;
        enteredOperation=null;
        // A heap dump can contain a GC pause, but the pause does not represent the dump.
        if (!inside.length || gc===false) {
            if (stopEvents>=MAX_GC_EVENTS) note('Safepoint limit reached (200,000). Later JVM stops without a GC pause are not included.');
            else {
                stopEvents++;
                events.push({id:events.length,session:session.id,gcId:null,kind:'safepoint',label:operationName(safepoint),durationMs:stop.totalMs,durationDerived:false,
                    startMs,endMs,clock:clock.clock,line,endLine:line,heap:null,full:false,explicit:false,safepoint});
            }
        }
        sincePreviousStop=events.length;
    }
    function extendLegacy(raw, line) {
        if(legacyBlock.text.length>=100000)return;
        legacyBlock.text+='\n'+raw;legacyBlock.endLine=line;legacyBlock.depth+=bracketDepth(raw);
    }
    function flushLegacy() {
        if(!legacyBlock)return;
        const {text,prefix,line,endLine,depth}=legacyBlock;
        // G1 prints its pause duration on the opening line, heap on later lines.
        const clean=text.replace(/\[Times:[^\]]*\]/g,'');
        const duration=[...clean.matchAll(/(?:,\s*|:\s*[\d.,]+\/)([\d.,]+)\s+(secs?)\]/g)].at(-1);
        if(depth>0||!duration&&typeOf(clean,true)==='pause') {note('An incomplete or interleaved legacy GC record could not be assigned a reliable duration. Inspect the original log.');legacyBlock=null;return;}
        const body=duration?clean+' '+duration[1]+' '+duration[2]:clean;
        emit(body,observeClock(clockOf(prefix,true)),line,endLine,true);legacyBlock=null;
    }
    for(let i=0;i<lines.length;i++) {
        const raw=lines[i].replace(COLLECTOR_PREFIX,''), line=i+1;
        // Shutdown heap summaries contain address ranges with unmatched '[';
        // they are not part of the preceding completed collection.
        if (/^Heap\s*$/.test(raw)) { flushLegacy(); continue; }
        if(events.length-stopEvents>=MAX_GC_EVENTS) {note('Event limit reached (200,000). Analysis is partial; split the log to inspect the remainder.');break;}
        const stop=readSafepointLine(raw);
        // The JVM writes it after the GC record, so an open record is complete here.
        if(stop) { flushLegacy(); recordStop(stop,line); continue; }
        // Every part is optional, so this matches any line; "s" covers U+2028 and U+2029 in application output.
        const unified=raw.match(/^((?:\[[^\]]+\]\s*)*)(?:GC\((\d+)\)\s*)?(.*)$/s);
        const looksUnified=isUnifiedGc(unified);
        const legacy=raw.match(/^(.*?)\[(GC pause|Full GC|GC(?:\s|\[)|CMS-(?:initial-mark|concurrent-)|GC concurrent-)(.*)$/);
        if(looksUnified) {
            flushLegacy();format=format==='legacy'?'mixed':'unified';
            const [,prefix,gcId,body]=unified;
            if(gcId!==undefined) gcLike++;
            if(/\[\s*gc,stats\s*\]/.test(prefix)) continue;
            const isInit = gcId === undefined && /\[\s*gc,init\s*\]/.test(prefix);
            const version = isInit && body.match(/^Version:\s*(\d[0-9A-Za-z.+_-]*)(?=\s|$)/);
            const collectorStart = gcId === undefined && /^Using (?:G1|Serial|Parallel|Shenandoah|The Z Garbage Collector|ZGC|Concurrent Mark Sweep)\b/.test(body);
            const mode = isInit && body.match(/^Mode:\s*(?:Snapshot-At-The-Beginning \(SATB\)|(satb|generational|passive))\s*$/i);
            // Both header orders occur. A second header of the same kind is a
            // new start even when the earlier JVM recorded no completed phases.
            // A recognized mode is also startup evidence: a later Version
            // header cannot inherit an earlier init-only segment's mode.
            if (version) startSegment(session.runtimeVersion !== null || session.shenandoahMode !== null);
            if (collectorStart) startSegment(session.collector !== 'Unknown');
            // An initialization Mode is immutable for a JVM run. Treat a
            // repeated mode or a mode after recorded activity as a startup
            // boundary even when the next cropped log has neither a banner
            // nor a version and the uptime reset is smaller than 1 second.
            // A conflicting mode during another collector's initialization
            // is still ignored, not promoted to a Shenandoah segment.
            // A byte-identical adjacent initialization line may have been
            // duplicated by log collection. Retain the original source line
            // and build; only deduplicate before any activity in this segment.
            if (mode && session.shenandoahModeLine !== null && !hasSegmentActivity() && lines[i] === lines[i - 1]) continue;
            if (mode && (session.collector === 'Shenandoah' || session.collector === 'Unknown' || hasSegmentActivity())) {
                startSegment(session.shenandoahMode !== null);
            }
            const clock = observeClock(clockOf(prefix));
            if (version) recordVersion(version[1], line);
            if (collectorStart) session.collector = family(body) || 'Unknown';
            if (mode && (session.collector === 'Shenandoah' || session.collector === 'Unknown')) {
                // HotSpot's Shenandoah initialization emits these exact modes.
                // A cropped log may omit Using Shenandoah but retain Mode.
                if (session.collector === 'Unknown') {
                    session.collector = 'Shenandoah';
                    collectorFromMode = true;
                }
                session.shenandoahMode = mode[1]?.toLowerCase() || 'satb';
                session.shenandoahModeLine = line;
            }
            // Start records have no duration and must never count as another pause.
            if(/\[\s*gc,start\s*\]/.test(prefix) && typeOf(body,false)) {
                pending.set(`${session.id}:${gcId}:${body.trim()}`,{line,time:clock.time});
            }
            // The GC id is stored separately so classification sees the event name.
            emit(body,clock,line,line,false,gcId===undefined?null:Number(gcId));
        } else if (/\bVM\b/.test(raw) && /\(1\.8\./.test(raw)) {
            const runtime = raw.match(/\((1\.8\.\d+_[\w.+-]+)\)/);
            if (runtime) {
                flushLegacy();
                startSegment(session.runtimeVersion !== null);
                recordVersion(runtime[1], line);
            }
        } else if(legacy && (legacy[1]===''?!/^\[GC Worker/.test(raw):!/^\s*\[/.test(raw))) {
            // Without -XX:+PrintGCTimeStamps, a record starts at the bracket itself.
            if(legacyBlock && legacyBlock.depth>0 && /concurrent-/.test(legacy[2]+legacy[3])) {
                extendLegacy(raw,line);continue;
            }
            flushLegacy();format=format==='unified'?'mixed':'legacy';gcLike++;
            const text=legacy[2]+legacy[3];
            legacyBlock={prefix:legacy[1],text,line,endLine:line,depth:1+bracketDepth(text)};
        } else if(legacyBlock && (legacyBlock.depth>0 || /^(?:\s+\[|\[(?:Eden|Times):)/.test(raw) && bracketDepth(raw)===0)) {
            // A closed record only takes its own indented detail lines. Heap
            // printouts and application output must not reopen or replace it.
            extendLegacy(raw,line);
        }
        if(isPressureSignal(raw,unified,session.collector)) {
            const c=clockOf(unified[1]||legacy?.[1]||'',!unified[1]);
            signals.push({line,session:session.id,gcId:looksUnified&&unified[2]!==undefined?Number(unified[2]):null,time:c.time,text:lines[i].trim().slice(0,500),critical:OUT_OF_MEMORY.test(raw)||OVERHEAD_LIMIT.test(raw)||THREAD_STALL.test(raw)});
        }
    }
    flushLegacy();
    if(!events.length) throw new Error(gcLike?'GC records were found, but no supported completed GC phases. Include timestamps and completed pause records.':'No supported HotSpot GC events found. Choose a GC log, not a thread dump or JSSE TLS log.');
    if(events.some(e=>e.startMs===null)) note('Some completed phases have no usable timestamp. They appear in the event list, but cannot be placed on the timeline.');
    if(pending.size) note('Some GC start records have no matching completion. The capture may end mid-collection; incomplete durations are not estimated.');
    if(format==='mixed') note('Legacy and unified logging formats were found together. Check the source and JVM segment boundaries.');
    const analyzed=new Set(events.map(e=>e.session));
    if(sessions.some(s=>!analyzed.has(s.id)&&(s.collector!=='Unknown'||s.runtimeVersion!==null))) note(EXCLUDED_SEGMENT);
    // A JVM can fail before its first completed phase. Its segment cannot be
    // selected, so its signals must be named here or they would disappear.
    const lost=signals.filter(s=>!analyzed.has(s.session));
    if(lost.length) {
        const memory=lost.find(s=>OUT_OF_MEMORY.test(s.text)),first=memory||lost[0];
        note(`${lost.length} JVM signal${lost.length===1?'':'s'}${memory?', including out of memory,':''} belong${lost.length===1?'s':''} to a JVM segment without completed phases. See line ${first.line}; no segment's results include ${lost.length===1?'it':'them'}.`);
    }
    return {format,events,signals,warnings,sessions:sessions.filter(s=>analyzed.has(s.id)),lineCount:lines.length};
}

const firstIndex = (list, matches) => { let low=0,high=list.length; while (low<high) { const middle=(low+high)>>1; if (matches(list[middle])) high=middle; else low=middle+1; } return low; };

/** Find the first event, in completion order, whose records surround a line. */
function createRangeLookup(events) {
    // A one-line event can only be found by its own line.
    const ranged=events.filter(e=>e.line<e.endLine),earliestStart=new Array(ranged.length+1).fill(Infinity);
    for(let i=ranged.length-1;i>=0;i--) earliestStart[i]=Math.min(earliestStart[i+1],ranged[i].line);
    return line=>{
        for(let i=firstIndex(ranged,e=>e.endLine>=line);earliestStart[i]<=line;i++) if(ranged[i].line<=line) return ranged[i];
        return null;
    };
}

/**
 * Find the recorded event that a signal line describes. Events are in completion
 * order, so end lines never decrease and lookups do not have to scan the capture.
 */
function createEventLocator(events) {
    const byEndLine=new Map(events.map(e=>[e.endLine,e])),byGcId=new Map(),surrounding=createRangeLookup(events);
    for(const e of events) if(e.gcId!==null) {const same=byGcId.get(e.gcId);same?same.events.push(e):byGcId.set(e.gcId,{events:[e]});}
    const byEndTime=events.filter(e=>e.startMs!==null).sort((a,b)=>a.endMs-b.endMs||a.id-b.id);
    return signal=>{
        const exact=byEndLine.get(signal.line);
        if(exact) return exact;
        // An allocating thread runs out of memory. The collection around it is not the event.
        if(OUT_OF_MEMORY.test(signal.text)||OVERHEAD_LIMIT.test(signal.text)) return null;
        // The collection named on the line is stronger evidence than line or time proximity.
        if(signal.gcId!==null) {
            const same=byGcId.get(signal.gcId);
            if(!same) return null;
            same.surrounding??=createRangeLookup(same.events);
            return same.surrounding(signal.line)||same.events[firstIndex(same.events,e=>e.endLine>signal.line)]||same.events.at(-1);
        }
        const around=surrounding(signal.line);
        if(around) return around;
        if(signal.time===null) return null;
        let nearest=null;
        for(let i=firstIndex(byEndTime,e=>e.endMs>signal.time-1);i<byEndTime.length&&byEndTime[i].endMs<signal.time+1;i++) if(!nearest||byEndTime[i].id<nearest.id) nearest=byEndTime[i];
        return nearest;
    };
}

/** Analyze every selectable segment once, so one segment can point to problems in another. */
export function analyzeSegments(parsed, {pauseBudgetMs}={}) {
    const groups=new Map(parsed.sessions.map(s=>[s.id,{events:[],signals:[]}]));
    for(const event of parsed.events) groups.get(event.session)?.events.push(event);
    for(const signal of parsed.signals) groups.get(signal.session)?.signals.push(signal);
    return new Map([...groups].map(([session,group])=>[session,analyzeGc({...group,sessions:parsed.sessions},{session,pauseBudgetMs})]));
}

export function analyzeGc(parsed, {session=parsed.sessions[0]?.id, pauseBudgetMs=200}={}) {
    if(!Number.isFinite(pauseBudgetMs)||pauseBudgetMs<=0||pauseBudgetMs>60000) throw new Error('Pause budget must be greater than 0 and at most 60,000 ms.');
    const events=parsed.events.filter(e=>e.session===session), pauses=events.filter(e=>e.kind==='pause');
    const timed=events.filter(e=>numeric(e.startMs)), start=timed.length?timed.reduce((v,e)=>Math.min(v,extentOf(e)[0]),Infinity):null,end=timed.length?timed.reduce((v,e)=>Math.max(v,extentOf(e)[1]),-Infinity):null;
    const durations=pauses.map(e=>e.durationMs).sort((a,b)=>a-b);
    // Union pause intervals; phases may overlap or appear twice at differing detail.
    let stopped=0,lastEnd=-Infinity;
    for(const p of pauses.filter(e=>numeric(e.startMs)).sort((a,b)=>a.startMs-b.startMs)) {stopped+=Math.max(0,p.endMs-Math.max(p.startMs,lastEnd));lastEnd=Math.max(lastEnd,p.endMs);}
    const findings=[];
    const add=(e,severity,title,detail,rule)=>findings.push({id:findings.length,eventId:e?.id??null,line:e?.line??null,startMs:e?.startMs??null,endMs:e?.endMs??null,severity,title,detail,rule});
    for(const e of events) {
        if(e.kind==='pause'&&e.durationMs>pauseBudgetMs) add(e,'warning','Pause exceeds your budget',`${e.durationMs.toFixed(3)} ms exceeds the selected ${pauseBudgetMs} ms budget. This is a user-defined threshold, not a JVM error or a universal latency limit.`,'pause-budget');
        if(e.full) add(e,e.explicit?'info':'warning',e.explicit?'Explicit full collection':'Full / degenerated collection',e.explicit?'The log records an explicit request. Inspect the caller or diagnostic tool; this alone does not prove memory pressure.':'Inspect the recorded cause and surrounding heap data. Full collection is a pause, but is not proof of a memory leak.','full-collection');
        if(e.heap && e.heap.capacity>0 && e.heap.after/e.heap.capacity>=.9) add(e,'warning','High occupancy after collection',`${(100*e.heap.after/e.heap.capacity).toFixed(1)}% of the reported heap capacity remains used. This capacity is not necessarily -Xmx; a young collection does not establish the live set.`,'heap-occupancy');
        // ZGC records the percentage itself. Use it without inventing a capacity in bytes.
        else if(e.heap?.afterPercent>=90) add(e,'warning','High occupancy after collection',`The log reports ${e.heap.afterPercent}% of the heap capacity still used. A young (minor) collection does not establish the live set.`,'heap-occupancy');
    }
    const stops=listStops(events), over=ms=>`${ms.toFixed(3)} ms exceeds the selected ${pauseBudgetMs} ms budget.`;
    for(const {safepoint,event,longestPauseMs} of stops) {
        const {reachingMs,totalMs}=safepoint;
        if(reachingMs>pauseBudgetMs) add(event,'warning','Slow to reach a safepoint',`Application threads needed ${reachingMs.toFixed(3)} ms to stop before the JVM could begin its work. ${over(reachingMs)} Long loops, large memory copies or a machine short of CPU or memory can cause this. The log does not name the slow thread. -XX:+SafepointTimeout with -XX:SafepointTimeoutDelay=<ms> makes the JVM print it.`,'time-to-safepoint');
        // A pause inside the stop that is over the budget has its own finding.
        else if(totalMs>pauseBudgetMs&&(event.kind==='safepoint'||longestPauseMs<=pauseBudgetMs)) add(event,'warning','JVM stop exceeds your budget',`All application threads were stopped for this long: ${over(totalMs)}${longestPauseMs?` The longest GC pause recorded inside it was ${longestPauseMs.toFixed(3)} ms.`:''} This is a user-defined threshold, not a JVM error.`,'safepoint-budget');
        else continue;
        Object.assign(findings.at(-1),{line:safepoint.line,startMs:safepoint.startMs??event.startMs,endMs:safepoint.endMs??event.endMs});
    }
    // A signal describes a collection, never a stop for other work.
    const signals=parsed.signals.filter(s=>s.session===session),locate=signals.length?createEventLocator(events.filter(e=>e.kind!=='safepoint')):null;
    for(const signal of signals) {
        const e=locate(signal);
        add(e,signal.critical?'critical':'warning',THREAD_STALL.test(signal.text)?`${signal.text.match(THREAD_STALL)[1]} stall`:OUT_OF_MEMORY.test(signal.text)?'Out of memory reported':OVERHEAD_LIMIT.test(signal.text)?'GC overhead limit reported':'Collector pressure signal',signal.text,'jvm-signal');
        Object.assign(findings.at(-1),{line:signal.line,startMs:e?.startMs??signal.time,endMs:e?.endMs??signal.time});
    }
    const ordered=findings.sort((a,b)=>({critical:0,warning:1,info:2}[a.severity]-{critical:0,warning:1,info:2}[b.severity])||(a.startMs??Infinity)-(b.startMs??Infinity));
    return {session,events,findings:ordered,pauseBudgetMs,start,end,stops:summarizeStops(stops,start===null?0:end-start),stats:{pauses:pauses.length,totalPauseMs:durations.reduce((a,b)=>a+b,0),maxPauseMs:durations.at(-1)??null,p95PauseMs:durations.length?durations[Math.ceil(durations.length*.95)-1]:null,
        observedMs:start!==null?end-start:null,pauseShare:start!==null&&end>start?Math.min(100,stopped/(end-start)*100):null,heapSamples:events.filter(e=>e.heap).length}};
}
