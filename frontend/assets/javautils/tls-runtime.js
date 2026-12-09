import { agreeTlsObservations, tlsFact } from './tls-negotiation.js';

const RUNTIME_FIELDS = new Map([
    ['java.runtime.version', 'version'],
    ['java.vendor', 'vendor'],
    ['java.vendor.version', 'distribution'],
    ['java.runtime.name', 'runtimeName'],
    ['java.vm.name', 'vmName'],
    ['tls.provider', 'provider'],
    ['tls provider', 'provider'],
    ['crypto.primitives', 'primitives'],
    ['sslparameters.getnamedgroups()', 'namedGroups'],
]);
const PROPERTIES = new Map([
    ['jdk.tls.namedgroups', 'jdk.tls.namedGroups'],
    ['jdk.tls.disabledalgorithms', 'jdk.tls.disabledAlgorithms'],
    ['jdk.tls.client.protocols', 'jdk.tls.client.protocols'],
    ['jdk.tls.server.protocols', 'jdk.tls.server.protocols'],
]);
const ORIGINS = { log: 'log', 'diagnostic report': 'diagnostic-report', 'user input': 'user-input' };

// These fields describe the process reported by the accompanying source.
// Neither the local Java installation nor example filenames supply metadata.
export function readTlsRuntime(lines, source) {
    let origin = 'log';
    const values = new Map();
    const configuration = new Map();
    for (const [index, raw] of lines.entries()) {
        const line = raw.trim().replace(/^\uFEFF/, '');
        const marker = line.match(/^#\s*JvmScope TLS metadata\s*:\s*(log|diagnostic report|user input)\s*$/i);
        if (marker) { origin = ORIGINS[marker[1].toLowerCase()]; continue; }
        const match = line.match(/^(-D|system\s+|security\s+)?([a-z][a-z.() ]*?)\s*[:=]\s*(.*)$/i);
        if (!match) continue;
        const [, qualifier, key, value] = match;
        const name = key.toLowerCase();
        const field = RUNTIME_FIELDS.get(name);
        const property = PROPERTIES.get(name);
        const evidence = { startLine: index + 1, endLine: index + 1, message: 'Runtime metadata', direction: 'local-observation',
            origin, rawValue: value };
        const observation = { value, evidence };
        if (field && !qualifier) {
            if (!values.has(field)) values.set(field, []);
            values.get(field).push(observation);
        }
        if (property) {
            const propertyType = /^(?:-D|system\s+)$/i.test(qualifier || '') ? 'system-property'
                : /^security\s+$/i.test(qualifier || '') ? 'security-property' : 'unspecified';
            const id = `${propertyType}:${property}`;
            if (!configuration.has(id)) configuration.set(id, { property, propertyType, observations: [] });
            configuration.get(id).observations.push(observation);
        }
    }
    const read = (field, normalize = value => value.trim() || null) => agreeTlsObservations(values.get(field), normalize);
    const version = read('version', value => /^[0-9][0-9._]*(?:[+-][a-z0-9.+_-]+)*$/i.test(value) ? value : null);
    const build = version.value?.match(/(?:\+|-b)(\d+)/i)?.[1];
    const vendor = read('vendor');
    const provider = read('provider');
    const namedGroups = read('namedGroups', value => /^null$/i.test(value) ? { source: 'provider-default' }
        : value === '[]' ? { source: 'explicit-empty', groups: [] }
            : value ? { source: 'reported', groups: value.replace(/^\[|\]$/g, '').split(/\s*,\s*/) } : null);
    const primitives = read('primitives', value => value.trim() ? value.split(/\s*,\s*/) : null);
    return {
        scope: { ...source, association: 'source-prologue' },
        hasMetadata: values.size > 0 || configuration.size > 0,
        version,
        build: build ? tlsFact('observed', build, version.evidence) : tlsFact('missing'),
        vendor, distribution: read('distribution'), runtimeName: read('runtimeName'), vmName: read('vmName'),
        provider, primitives, namedGroups,
        configuration: [...configuration.values()].map(({ property, propertyType, observations }) => ({
            property, propertyType, reported: agreeTlsObservations(observations),
        })),
        // A reference scoped to the documented release, never a support
        // assertion based only on a major version or an unspecified vendor.
        references: [{
            id: 'oracle-jdk-25.0.5-sunjsse', vendor: 'Oracle', provider: 'SunJSSE', version: '25.0.5', build: '9',
            scope: 'Oracle JDK 25.0.5+9', checkedOn: '2026-12-09',
            url: 'https://www.oracle.com/java/technologies/javase/25-0-5-relnotes.html',
            issue: 'JDK-8314323',
        }],
    };
}
