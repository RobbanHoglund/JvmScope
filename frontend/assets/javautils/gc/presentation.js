// Presentation decisions stay independent of DOM rendering and parser rules.
export function eventWindow(events, event, start, end) {
    if (!Number.isFinite(event.startMs) || !Number.isFinite(start) || !Number.isFinite(end)) return null;
    const timed = events.filter(e => Number.isFinite(e.startMs)).sort((a, b) => a.startMs - b.startMs);
    const index = timed.findIndex(e => e.id === event.id);
    const nearby = timed.slice(Math.max(0, index - 2), index + 3);
    const gaps = nearby.map(e => Math.abs(e.startMs - event.startMs)).filter(gap => gap > 0);
    const radius = Math.max(event.durationMs * 8, gaps.length ? Math.min(...gaps) * 4 : 0, .01);
    const neighbors = nearby.filter(e => Math.abs(e.startMs - event.startMs) <= radius);
    const from = Math.min(event.startMs, ...neighbors.map(e => e.startMs));
    const to = Math.max(event.endMs, ...neighbors.map(e => e.endMs));
    const padding = Math.max((to - from) * .12, event.durationMs * .5, .01);
    return [Math.max(start, from - padding), Math.min(end, to + padding)];
}

const OUT_OF_MEMORY_TITLE = 'Out of memory reported';

/** Name critical signals next to the pause result, which would otherwise read as an all-clear. */
export function criticalAlert(model, { others = [], excluded = [] } = {}) {
    const counts = new Map();
    for (const finding of model.findings) {
        if (finding.severity !== 'critical') continue;
        const { title } = describeFinding(finding);
        counts.set(title, (counts.get(title) || 0) + 1);
    }
    const own = [...counts].sort(([a], [b]) => (b === OUT_OF_MEMORY_TITLE) - (a === OUT_OF_MEMORY_TITLE))
        .map(([title, count]) => count > 1 ? `${title} × ${count}` : title);
    const elsewhere = others.filter(segment => segment.critical).map(segment => segment.number);
    const alerts = own.length ? [own.join(' · ')] : [];
    if (elsewhere.length) alerts.push(`Critical signals also in segment ${elsewhere.slice(0, 5).join(', ')}${elsewhere.length > 5 ? ` and ${elsewhere.length - 5} more` : ''}`);
    if (excluded.some(finding => finding.severity === 'critical')) alerts.push('Critical signal in a JVM segment without completed phases');
    return alerts.join('. ');
}

/** Signals from a JVM that never completed a phase belong to no selectable segment. */
export function excludedSignals(parsed) {
    const analyzed = new Set(parsed.sessions.map(session => session.id));
    return parsed.signals.filter(signal => !analyzed.has(signal.session)).map(signal => ({
        id: null, eventId: null, line: signal.line, startMs: null, endMs: null, rule: 'jvm-signal',
        severity: signal.critical ? 'critical' : 'warning', title: 'Collector pressure signal', detail: signal.text,
    }));
}

/** Count review markers per segment without changing what each segment reports. */
export function segmentReviews(sessions, models) {
    return sessions.map((session, index) => {
        const findings = models.get(session.id).findings;
        return { id: session.id, number: index + 1, collector: session.collector,
            critical: findings.filter(f => f.severity === 'critical').length,
            reviews: findings.filter(f => f.severity !== 'info').length };
    });
}

/**
 * Bound chart nodes per pixel column, but keep both extremes. One event per
 * column would drop the highest heap point as soon as a neighbour ends lower.
 */
export function sampleHeap(events, columnOf) {
    const columns = new Map(), top = e => Math.max(e.heap.before, e.heap.after), low = e => Math.min(e.heap.before, e.heap.after);
    for (const event of events) {
        const key = columnOf(event.endMs), column = columns.get(key);
        if (!column) columns.set(key, { peak: event, floor: event });
        else {
            if (top(event) > top(column.peak)) column.peak = event;
            if (low(event) < low(column.floor)) column.floor = event;
        }
    }
    return [...new Set([...columns.values()].flatMap(({ peak, floor }) => [peak, floor]))].sort((a, b) => a.startMs - b.startMs);
}

/** Keep the longest event per kind and column, and separately the longest one that needs review. */
export function sampleMarks(events, columnOf, { reviewed, selected }) {
    const columns = new Map();
    for (const event of events) {
        const key = event.id === selected ? 'selected' : `${event.kind}:${columnOf(event.startMs)}:${reviewed.has(event.id)}`;
        const kept = columns.get(key);
        if (!kept || (event.durationMs ?? 0) > (kept.durationMs ?? 0)) columns.set(key, event);
    }
    return [...columns.values()];
}

export function captureSummary(model, warnings = [], others = []) {
    const exceeded = model.events.filter(e => e.kind === 'pause' && e.durationMs > model.pauseBudgetMs).length;
    const critical = model.findings.filter(f => f.severity === 'critical').length;
    const pressure = model.findings.some(f => ['heap-occupancy', 'jvm-signal'].includes(f.rule));
    const reviews = model.findings.filter(f => f.severity !== 'info').length;
    const headline = !model.stats.pauses ? 'No completed stop-the-world pauses recorded.'
        : exceeded ? `${exceeded} recorded pause${exceeded === 1 ? '' : 's'} exceed${exceeded === 1 ? 's' : ''} your ${model.pauseBudgetMs} ms budget.`
        : `All ${model.stats.pauses} recorded pauses are within your ${model.pauseBudgetMs} ms budget.`;
    const detail = critical ? `${critical} critical JVM signal${critical === 1 ? '' : 's'} recorded. Inspect the evidence below.`
        : pressure ? 'Memory pressure indicators also need review; short pauses alone do not establish healthy memory behavior.'
        : reviews ? 'Other collection markers need review; inspect the recorded causes below.'
        : 'No warning or critical markers found in the analyzed records. This is not an application health assessment.';
    const elsewhere = others.filter(segment => segment.reviews).map(segment => segment.number);
    const other = elsewhere.length ? ` This covers only the selected JVM segment; segment ${elsewhere.slice(0, 5).join(', ')}${elsewhere.length > 5 ? ` and ${elsewhere.length - 5} more` : ''} also need${elsewhere.length === 1 ? 's' : ''} review.` : '';
    return { headline, detail: detail + other + (warnings.length ? ' Capture coverage notes apply.' : ''), severity: critical ? 'critical' : reviews ? 'warning' : 'info' };
}

export function panWindow(range, delta) {
    const width = range[1] - range[0];
    const start = Math.max(0, Math.min(1000 - width, range[0] + delta));
    return [start, start + width];
}

// Explain recorded signals without adding new parser rules or diagnoses.
export function describeFinding(finding) {
    if (finding.rule !== 'jvm-signal') return { title: finding.title, detail: finding.detail };
    const text = finding.detail;
    const signals = [
        [/\bOut Of Memory \(/, OUT_OF_MEMORY_TITLE, 'ZGC reported that a thread could not allocate memory. Review the surrounding allocation stalls, heap occupancy and the application log.'],
        [/OutOfMemoryError/i, OUT_OF_MEMORY_TITLE, 'The JVM reported OutOfMemoryError. Check the original message for the affected resource and review surrounding collections.'],
        [/concurrent mode failure/i, 'CMS concurrent mode failure', 'The log records a concurrent mode failure. Review the associated pause, heap occupancy and nearby collections.'],
        [/promotion failed/i, 'Promotion failed', 'The JVM reported a failed promotion. Review surrounding collections and available heap space; this alone does not establish a memory leak.'],
        [/to-space exhausted|Evacuation Failure/i, 'Evacuation failure reported', 'The log reports an evacuation failure. Review the recorded cause, heap occupancy and subsequent collections.'],
        [/Allocation Stall/i, 'Allocation stall', 'An allocating thread stalled. This signal is kept separate from stop-the-world pause time.'],
        [/GC overhead limit/i, 'GC overhead limit reported', 'The JVM reported a GC overhead limit. Inspect the original message and surrounding collections.'],
    ];
    const match = signals.find(([pattern]) => pattern.test(text));
    return match ? { title: match[1], detail: match[2] } : { title: finding.title, detail: 'The JVM emitted a collector pressure signal. Inspect the original message and surrounding collections.' };
}
