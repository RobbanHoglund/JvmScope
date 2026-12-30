// Presentation decisions stay independent of DOM rendering and parser rules.
import { extentOf, stopMs } from './safepoint.js';

export function eventWindow(events, event, start, end) {
    if (!Number.isFinite(event.startMs) || !Number.isFinite(start) || !Number.isFinite(end)) return null;
    const timed = events.filter(e => Number.isFinite(e.startMs)).sort((a, b) => a.startMs - b.startMs);
    const index = timed.findIndex(e => e.id === event.id);
    const nearby = timed.slice(Math.max(0, index - 2), index + 3);
    const gaps = nearby.map(e => Math.abs(e.startMs - event.startMs)).filter(gap => gap > 0);
    const [begin, finish] = extentOf(event), duration = Math.max(event.durationMs, finish - begin);
    const radius = Math.max(duration * 8, gaps.length ? Math.min(...gaps) * 4 : 0, .01);
    const neighbors = nearby.filter(e => Math.abs(e.startMs - event.startMs) <= radius);
    const from = Math.min(begin, ...neighbors.map(e => e.startMs));
    const to = Math.max(finish, ...neighbors.map(e => e.endMs));
    const padding = Math.max((to - from) * .12, duration * .5, .01);
    return [Math.max(start, from - padding), Math.min(end, to + padding)];
}

// Findings are placed one by one, and a capture can hold tens of thousands.
const placeIndexes = new WeakMap();
function placeIndex(model) {
    let index = placeIndexes.get(model);
    if (!index) placeIndexes.set(model, index = { byId: new Map(model.events.map(e => [e.id, e])), timed: model.events.filter(e => e.startMs !== null) });
    return index;
}

/**
 * Place a finding on the timeline without inventing a time. A line without a
 * timestamp was written after the record above it and before the one below it.
 */
export function placeFinding(model, finding) {
    if (model.start === null || finding.id === null) return null;
    if (finding.eventId !== null) {
        const event = placeIndex(model).byId.get(finding.eventId);
        if (!event || event.startMs === null) return null;
        const [from, to] = extentOf(event);
        return { position: 'exact', from, to, time: from };
    }
    const time = finding.startMs;
    if (time !== null) {
        const from = Math.max(model.start, Math.min(model.end, time));
        return { position: time > model.end ? 'after' : time < model.start ? 'before' : 'exact', from, to: from, time };
    }
    // Events are in completion order, so their end lines never decrease.
    const { timed } = placeIndex(model);
    let low = 0, high = timed.length;
    while (low < high) { const middle = (low + high) >> 1; if (timed[middle].endLine < finding.line) low = middle + 1; else high = middle; }
    const previous = timed[low - 1], next = timed[low];
    if (previous && next) return { position: 'between', from: Math.min(previous.endMs, next.endMs), to: Math.max(previous.endMs, next.endMs), time };
    if (previous) return { position: 'after', from: previous.endMs, to: previous.endMs, time };
    return { position: 'before', from: next.endMs, to: next.endMs, time };
}

export function placementText(place, format) {
    if (place.position === 'between') return place.from === place.to ? `about ${format(place.from)}` : `between ${format(place.from)} and ${format(place.to)}`;
    if (place.position === 'exact') return format(place.time);
    const edge = place.position === 'after' ? 'after the last recorded event' : 'before the first recorded event';
    return place.time === null ? `${edge}, ${format(place.from)}` : `${format(place.time)}, ${edge}`;
}

/** Frame a finding together with the collections around it. */
export function findingWindow(model, finding, place) {
    const { timed } = placeIndex(model);
    const distance = e => Math.max(0, e.startMs - place.from, place.from - e.endMs);
    const anchor = timed.find(e => e.id === finding.eventId) ?? timed.reduce((best, e) => distance(e) < distance(best) ? e : best);
    const [from, to] = eventWindow(timed, anchor, model.start, model.end);
    if (place.from >= from && place.to <= to) return [from, to];
    const low = Math.min(from, place.from), high = Math.max(to, place.to), padding = (high - low) * .06;
    return [Math.max(model.start, low - padding), Math.min(model.end, high + padding)];
}

const NEARBY_STEPS = [60_000, 30_000, 10_000, 5_000, 1_000, 500, 100, 50, 10];

/**
 * Find other findings close in time, counted from the end of one to the start of
 * the next, so a long collection just before a failure is close to it. The limit
 * is shown to the reader: closeness is not evidence of a shared cause. An untimed line is only known to lie somewhere in its interval, so its
 * distance is a minimum, and inside the interval only the log order is known.
 */
export function nearbyFindings(model, place, own) {
    const radius = NEARBY_STEPS.find(step => step <= (model.end - model.start) * .05) ?? NEARBY_STEPS.at(-1);
    const { byId } = placeIndex(model), lineOf = (id, finding) => byId.get(id)?.endLine ?? finding.line;
    const span = at => at.time === null || at.position === 'exact' ? [at.from, at.to] : [at.time, at.time];
    const possible = at => at.time !== null ? span(at) : [at.position === 'before' ? -Infinity : at.from, at.position === 'after' ? Infinity : at.to];
    const gap = ([a, b], [c, d]) => c > b ? c - b : d < a ? d - a : 0;
    const items = [], events = new Set([own.eventId]);
    for (const finding of model.findings) {
        if (finding === own.finding || finding.severity === 'info' || finding.eventId !== null && events.has(finding.eventId)) continue;
        const at = placeFinding(model, finding);
        if (!at || Math.abs(gap(span(place), span(at))) > radius) continue;
        if (finding.eventId !== null) events.add(finding.eventId);
        items.push({ finding, place: at, offset: gap(possible(place), possible(at)), order: lineOf(finding.eventId, finding) - lineOf(own.eventId, own.finding), untimed: at.time === null || place.time === null });
    }
    items.sort((a, b) => a.offset - b.offset || a.order - b.order);
    const from = items.reduce((v, i) => Math.min(v, i.place.from), place.from), to = items.reduce((v, i) => Math.max(v, i.place.to), place.to);
    const padding = Math.max((to - from) * .08, 1);
    return { radius, items, window: [Math.max(model.start, from - padding), Math.min(model.end, to + padding)] };
}

export function spanText(value) {
    const [number, unit] = value >= 60_000 ? [(value / 60_000).toFixed(1), 'min'] : value >= 1_000 ? [(value / 1_000).toFixed(1), 's'] : [value.toFixed(value < 1 ? 1 : 0), 'ms'];
    return `${number.replace(/\.0$/, '')} ${unit}`;
}

export function offsetText({ offset, order, untimed }) {
    if (offset === 0) return !untimed ? 'same time' : order < 0 ? 'earlier in the log' : 'later in the log';
    return `${untimed ? 'at least ' : ''}${spanText(Math.abs(offset))} ${offset < 0 ? 'before' : 'after'}`;
}

/** Resize the visible interval around a point, which stays centred until a boundary is reached. */
export function scaleWindow([from, to], factor, center, start, end) {
    const span = Math.max(1, (to - from) * factor);
    // Return the exact boundaries: adding a span to a fractional start can miss the end.
    if (span >= end - start) return [start, end];
    const low = Math.max(start, Math.min(end - span, center - span / 2));
    return [low, Math.min(end, low + span)];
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

/** Keep the longest event or stop per kind and column, and separately the longest one that needs review. */
export function sampleMarks(events, columnOf, { reviewed, selected }) {
    const columns = new Map();
    for (const event of events) {
        const key = event.id === selected ? 'selected' : `${event.kind}:${columnOf(event.startMs)}:${reviewed.has(event.id)}`;
        const kept = columns.get(key);
        if (!kept || lengthOf(event) > lengthOf(kept)) columns.set(key, event);
    }
    return [...columns.values()];
}

const lengthOf = event => stopMs(event) ?? event.durationMs ?? 0;

/** Compare every recorded stop with the budget, not only the GC pauses. */
function budgetHeadline(model) {
    const budget = `your ${model.pauseBudgetMs} ms budget`, { pauses } = model.stats, stops = model.stops?.count ?? 0;
    const long = new Set(model.events.filter(e => e.kind === 'pause' && e.durationMs > model.pauseBudgetMs).map(e => e.id));
    const others = new Set(model.findings.filter(f => ['time-to-safepoint', 'safepoint-budget'].includes(f.rule) && !long.has(f.eventId)).map(f => f.eventId)).size;
    const exceed = count => count === 1 ? 'exceeds' : 'exceed', plural = count => count === 1 ? '' : 's';
    if (!pauses && !stops) return 'No completed stop-the-world pauses recorded.';
    if (!pauses) return `No GC pauses recorded. ${others ? `${others} of ${stops} JVM stop${plural(stops)} ${exceed(others)} ${budget}.` : stops === 1 ? `The recorded JVM stop is within ${budget}.` : `All ${stops} JVM stops are within ${budget}.`}`;
    if (long.size) return `${long.size} recorded pause${plural(long.size)} ${exceed(long.size)} ${budget}.${others ? ` ${others} more JVM stop${plural(others)} ${exceed(others)} it too.` : ''}`;
    return `All ${pauses} recorded pauses are within ${budget}${others ? `, but ${others} JVM stop${plural(others)} ${exceed(others)} it` : ''}.`;
}

export function captureSummary(model, warnings = [], others = []) {
    const critical = model.findings.filter(f => f.severity === 'critical').length;
    const pressure = model.findings.some(f => ['heap-occupancy', 'jvm-signal'].includes(f.rule));
    const reviews = model.findings.filter(f => f.severity !== 'info').length;
    const headline = budgetHeadline(model);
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

/** One line about every stop in the segment, readable while the details are closed. */
export function stopsSummary(stops, format) {
    const parts = [`${stops.count.toLocaleString()} JVM stop${stops.count === 1 ? '' : 's'}`];
    if (stops.other) parts.push(`${stops.other.toLocaleString()} for other work than GC`);
    if (stops.unknown) parts.push(`${stops.unknown.toLocaleString()} without a logged reason`);
    if (!stops.other && !stops.unknown) parts.push('all for GC');
    parts.push(`${format(stops.totalMs)} stopped in total${stops.share === null ? '' : ` (${stops.share.toFixed(2)}%)`}`);
    if (stops.longestReachingMs !== null) parts.push(`longest time to reach a safepoint ${format(stops.longestReachingMs)}`);
    return parts.join(' · ');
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
        [/Relocation Stall/i, 'Relocation stall', 'A thread waited while ZGC relocated memory. Review heap occupancy and nearby allocation stalls. This signal is kept separate from stop-the-world pause time.'],
        [/GC overhead limit/i, 'GC overhead limit reported', 'Repeated collections took most of the time and left little free heap, so the JVM gave up an allocation. The application normally receives an OutOfMemoryError. Review heap occupancy and the preceding collections.'],
    ];
    const match = signals.find(([pattern]) => pattern.test(text));
    return match ? { title: match[1], detail: match[2] } : { title: finding.title, detail: 'The JVM emitted a collector pressure signal. Inspect the original message and surrounding collections.' };
}
