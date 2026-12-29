/** Do not interpret missing ownership fields as a complete zero-lock census. */
export function describeLockCoverage(thread) {
    const coverage = thread?.lockCoverage;
    if (!coverage) return 'Coverage not reported. Counts are observations, not total ownership.';
    const unresolved = thread.unresolvedReleasedMonitors || [];
    return [
        ...(thread.blockerMissing ? ['BLOCKED on a monitor that the dump does not name, so its owner is unknown.'] : []),
        ...(unresolved.length === 1 ? [`Object.wait() may have released ${unresolved[0].lockId}, so it is not counted as held.`] : []),
        ...(unresolved.length > 1 ? [`Object.wait() ${thread.releasedMonitorMayBeUnlisted ? 'may have released' : 'released'} one of ${unresolved.map(lock => lock.lockId).join(', ')}, but the dump does not say which, so none is counted as held.`] : []),
        !coverage.monitors ? 'Monitor details not reported.' : thread.blockerMissing ? 'Monitor details incomplete.' : 'Monitor details available.',
        coverage.ownableSynchronizers ? 'Ownable synchronizers reported.' : 'Ownable synchronizers not reported.',
        'Counts are observations, not total ownership.',
    ].join(' ');
}
