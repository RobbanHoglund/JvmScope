// HotSpot stops all application threads at a safepoint, for GC and for other work.
// It writes one line when the threads run again. Names and layouts below come from
// safepoint.cpp, runtimeService.cpp and vmOperation.hpp in OpenJDK 8–28.
const CANDIDATE = /(?:Safepoint "|Total time for which application threads were stopped: |Entering safepoint region: )/;
const LINE = /^((?:\[[^\]]+\]\s*)*)((?:(?:\d{4}-\d\d-\d\dT\S+|\d+[.,]\d+):\s+){0,2})(\S.*)$/s;
// Java 13 and later. Cleanup and Leaving exist only in some releases, so read the parts by name.
const NAMED = /^Safepoint "([^"]{1,120})", (.+)$/s;
const NAMED_PART = /(?:^|, )([A-Z][a-z]+(?: [a-z]+)*): (\d+) ns(?=,|$)/g;
// Java 8–12. "Stopping threads took" was added during Java 8.
const UNNAMED = /^Total time for which application threads were stopped: (\d+[.,]\d+) seconds(?:, Stopping threads took: (\d+[.,]\d+) seconds)?$/;
// Java 11 and 12 name the operation on a line of its own, before the work begins.
const ENTERING = /^Entering safepoint region: (.{1,120})$/;

const milliseconds = nanoseconds => nanoseconds === undefined ? null : Number(nanoseconds) / 1e6;
const fromSeconds = seconds => Number(seconds.replace(',', '.')) * 1000;

/** Read one safepoint line. Return null for every other line, including safepoint statistics. */
export function readSafepointLine(raw) {
    if (!CANDIDATE.test(raw)) return null;
    const line = raw.match(LINE);
    if (!line) return null;
    const [, decorations, stamps] = line, body = line[3].trimEnd();
    if (decorations && stamps) return null;
    const source = { decorations, stamps };
    const entering = body.match(ENTERING);
    if (entering) return { ...source, entering: entering[1] };
    const named = body.match(NAMED);
    if (named) {
        const part = Object.fromEntries([...named[2].matchAll(NAMED_PART)].map(match => [match[1], match[2]]));
        if (part.Total === undefined || part['Reaching safepoint'] === undefined) return null;
        const threads = named[2].match(/, Threads: (\d+) runnable, (\d+) total$/);
        return { ...source, operation: named[1], totalMs: milliseconds(part.Total),
            reachingMs: milliseconds(part['Reaching safepoint']), cleanupMs: milliseconds(part.Cleanup),
            atMs: milliseconds(part['At safepoint']), leavingMs: milliseconds(part['Leaving safepoint']),
            threads: threads && { running: Number(threads[1]), total: Number(threads[2]) } };
    }
    const unnamed = body.match(UNNAMED);
    if (!unnamed) return null;
    return { ...source, operation: null, totalMs: fromSeconds(unnamed[1]),
        reachingMs: unnamed[2] === undefined ? null : fromSeconds(unnamed[2]),
        cleanupMs: null, atMs: null, leavingMs: null, threads: null };
}

const GC_OPERATION = /^(?:CollectFor|GenCollect|Serial(?:Collect|GC)|Parallel(?:Collect|GC)|G1|CMS_|CGC_|Shenandoah|[XZ](?:Mark|Relocate|Rendezvous|Verify)|RendezvousGC)/;
export const isGcOperation = operation => GC_OPERATION.test(operation);

const AGENT_STACKS = 'An agent, such as a profiler or debugger, read thread stacks.';
const FLIGHT_RECORDER = 'JDK Flight Recorder saved or cleared its recorded data.';
const BIASED_LOCKING = 'Managed biased locking, a lock optimization that is off by default from Java 15.';
const CLASS_COMMAND = 'Answered a diagnostic command about loaded classes or metaspace.';
const SHUTDOWN = 'The JVM was shutting down.';
const OPERATIONS = {
    PrintThreads: 'Wrote a thread dump, for example for jstack or jcmd Thread.print.',
    FindDeadlocks: 'Searched for deadlocked threads. Thread dumps and monitoring tools ask for this.',
    ThreadDump: 'Collected thread information for Java code, such as ThreadMXBean or a monitoring agent.',
    GetStackTrace: AGENT_STACKS, GetMultipleStackTraces: AGENT_STACKS, GetAllStackTraces: AGENT_STACKS, GetThreadListStackTraces: AGENT_STACKS,
    HeapDumper: 'Wrote a heap dump.',
    GC_HeapInspection: 'Counted objects per class, for example for jmap -histo or jcmd GC.class_histogram.',
    HeapWalkOperation: 'An agent, such as a profiler, walked the heap.',
    HeapIterateOperation: 'An agent, such as a profiler, walked the heap.',
    RedefineClasses: 'An agent or debugger replaced loaded classes.',
    ChangeBreakpoints: 'A debugger changed breakpoints.',
    JFRCheckpoint: FLIGHT_RECORDER, JFRSafepointClear: FLIGHT_RECORDER, JFRSafepointWrite: FLIGHT_RECORDER,
    JFROldObject: 'JDK Flight Recorder looked for objects that may be leaking.',
    EnableBiasedLocking: BIASED_LOCKING, RevokeBias: BIASED_LOCKING, BulkRevokeBias: BIASED_LOCKING,
    Deoptimize: 'Discarded compiled code that was no longer valid.',
    ICBufferFull: 'Updated calls in compiled code because the buffer for such updates was full.',
    Cleanup: 'Regular JVM housekeeping.',
    CleanClassLoaderDataMetaspaces: 'Cleaned up after unloaded classes.',
    ClassLoaderStatsOperation: CLASS_COMMAND, ClassLoaderHierarchyOperation: CLASS_COMMAND,
    PrintClassHierarchy: CLASS_COMMAND, PrintClasses: CLASS_COMMAND, PrintMetadata: CLASS_COMMAND,
    ReportJavaOutOfMemory: 'Ran the command given with -XX:OnOutOfMemoryError.',
    Exit: SHUTDOWN, Halt: SHUTDOWN,
};

/** Explain why the JVM stopped, without claiming more than the log says. */
export function describeOperation({ operation, gc }) {
    if (operation === null) return gc ? 'Garbage collection. A GC pause was recorded during this stop.' : 'This log does not say why the JVM stopped.';
    if (Object.hasOwn(OPERATIONS, operation)) return OPERATIONS[operation];
    return gc ? 'Garbage collection work.' : 'Internal JVM work. The log gives only this name.';
}

/** The heading for a group of stops. Java 8–10 log no name. */
export const operationName = ({ operation, gc }) => operation ?? (gc ? 'Garbage collection' : 'Reason not logged');

// A stop for other work, such as a heap dump, is an event of its own. A GC pause inside it must not repeat it.
const wholeStop = event => event.kind === 'pause' && event.safepoint?.gc ? event.safepoint : null;

/** How long the application was stopped. Null for work that runs beside it. */
export const stopMs = event => event.kind === 'pause' || event.kind === 'safepoint' ? Math.max(event.durationMs, wholeStop(event)?.totalMs ?? 0) : null;

/**
 * The time an event covers, including a stop that was clearly longer than its GC
 * pause. Log clocks have millisecond steps, so smaller differences are not visible.
 */
export function extentOf(event) {
    const safepoint = wholeStop(event);
    if (!safepoint || safepoint.startMs === null || event.startMs === null || safepoint.totalMs - event.durationMs <= 1) return [event.startMs, event.endMs];
    return [Math.min(event.startMs, safepoint.startMs), Math.max(event.endMs, safepoint.endMs)];
}

/** List each stop once. A GC pause and its safepoint line describe the same stop. */
export function listStops(events) {
    const stops = new Map();
    for (const event of events) {
        if (!event.safepoint) continue;
        const stop = stops.get(event.safepoint.line);
        if (!stop) stops.set(event.safepoint.line, { safepoint: event.safepoint, event, longestPauseMs: event.kind === 'pause' ? event.durationMs : 0 });
        else {
            // The stop's own event represents it best and comes last. Otherwise use the longest pause inside it.
            if (event.kind === 'safepoint' || event.durationMs > stop.event.durationMs) stop.event = event;
            if (event.kind === 'pause') stop.longestPauseMs = Math.max(stop.longestPauseMs, event.durationMs);
        }
    }
    return [...stops.values()];
}

/** Summarize stops for one JVM segment. Return null when the log has no safepoint lines. */
export function summarizeStops(stops, windowMs) {
    if (!stops.length) return null;
    const groups = new Map(), summary = { count: stops.length, gc: 0, other: 0, unknown: 0, totalMs: 0, longestMs: 0, longestReachingMs: null, share: null };
    for (const { safepoint, event } of stops) {
        const { gc, totalMs, reachingMs } = safepoint, operation = operationName(safepoint);
        summary[gc === null ? 'unknown' : gc ? 'gc' : 'other']++;
        summary.totalMs += totalMs;
        summary.longestMs = Math.max(summary.longestMs, totalMs);
        if (reachingMs !== null) summary.longestReachingMs = Math.max(summary.longestReachingMs ?? 0, reachingMs);
        let group = groups.get(operation);
        if (!group) groups.set(operation, group = { operation, gc, description: describeOperation(safepoint), count: 0, totalMs: 0, longestMs: -1, longestReachingMs: null, eventId: null });
        group.count++;
        group.totalMs += totalMs;
        if (reachingMs !== null) group.longestReachingMs = Math.max(group.longestReachingMs ?? 0, reachingMs);
        if (totalMs > group.longestMs) Object.assign(group, { longestMs: totalMs, eventId: event.id });
    }
    if (windowMs > 0) summary.share = Math.min(100, summary.totalMs / windowMs * 100);
    return { ...summary, operations: [...groups.values()].sort((a, b) => b.totalMs - a.totalMs) };
}
