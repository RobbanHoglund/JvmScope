/** Compare only explicitly recorded runtime builds, not Java major or VM versions.
 * Missing metadata cannot establish sameness or a contradiction.
 */
export function reportedRuntimeBuild(dump) {
    return typeof dump?.runtime?.runtimeVersion === 'string' ? dump.runtime.runtimeVersion.trim() || null : null;
}

export function runtimeBuildsConflict(previous, current) {
    const before = reportedRuntimeBuild(previous), after = reportedRuntimeBuild(current);
    return before !== null && after !== null && before !== after;
}

/** Absence-based conclusions require comparable, sufficiently parsed collections. */
export function canCompareThreadCollections(previous, current) {
    return [previous, current].every(dump => dump && (!dump.parsingStatus || dump.parsingStatus === 'success')
        // Classic dumps observe only mounted virtual threads. Disappearance
        // from their carriers does not establish that a virtual thread ended.
        && !(dump.threads || dump.parsedThreads || []).some(thread => thread.embeddedVirtualThread))
        && !(previous.collectionScope && current.collectionScope && previous.collectionScope !== current.collectionScope)
        && !(previous.correlationProcessSegment != null && current.correlationProcessSegment != null
            && previous.correlationProcessSegment !== current.correlationProcessSegment)
        && !runtimeBuildsConflict(previous, current)
        && !(previous.processId && current.processId && previous.processId !== current.processId);
}
