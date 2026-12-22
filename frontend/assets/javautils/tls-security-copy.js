// The TLS page is English by default. The security panel also provides Swedish
// copy. The same analysis statuses drive both languages and the text export.
const COPY = {
    title: ['Negotiated security', 'Förhandlad säkerhet'],
    language: ['Security overview language', 'Språk för säkerhetsöversikten'],
    missing: ['Not captured', 'Saknas i underlaget'],
    unknown: ['Cannot be determined', 'Kan inte avgöras'],
    inconsistent: ['Conflicting observations', 'Motstridiga observationer'],
    'not-applicable': ['Not applicable', 'Ej tillämpligt'],
    version: ['Negotiated TLS version', 'Förhandlad TLS-version'],
    legacy: ['ServerHello legacy version', 'ServerHellos kompatibilitetsversion'],
    suite: ['Cipher suite', 'Cipher suite'],
    encryption: ['Traffic encryption', 'Trafikkryptering'],
    hash: ['TLS 1.3 key schedule and transcript hash', 'TLS 1.3-nyckelhärledning och transkripthash'],
    group: ['Selected key exchange group', 'Vald nyckelutbytesgrupp'],
    groupClass: ['Key exchange', 'Nyckelutbyte'],
    hybrid: ['Hybrid key exchange observed', 'Hybridnyckelutbyte observerat'],
    classical: ['Classical key exchange', 'Klassiskt nyckelutbyte'],
    pqComponent: ['Post-quantum component', 'Postkvantkomponent'],
    noneClassical: ['None in this classical group', 'Ingen i den här klassiska gruppen'],
    noneClassicalExchange: ['None in this classical key exchange', 'Ingen i det här klassiska nyckelutbytet'],
    noGroupRsa: ['None. RSA key transport', 'Ingen. RSA-nyckeltransport'],
    noGroupResumed: ['None. Session resumed', 'Ingen. Sessionen återupptogs'],
    dheGroup: ['DHE. Group name not reported by JSSE', 'DHE. JSSE rapporterar inget gruppnamn'],
    exchangeRsa: ['Classical RSA key transport, no forward secrecy', 'Klassisk RSA-nyckeltransport utan framåtsekretess'],
    exchangeDhe: ['Classical key exchange (DHE)', 'Klassiskt nyckelutbyte (DHE)'],
    exchangeEcdhe: ['Classical key exchange (ECDHE)', 'Klassiskt nyckelutbyte (ECDHE)'],
    exchangeResumed: ['No new key exchange. Session resumed', 'Inget nytt nyckelutbyte. Sessionen återupptogs'],
    noSignatureRsa: ['None with RSA key transport', 'Ingen vid RSA-nyckeltransport'],
    noSignatureResumed: ['None. Session resumed', 'Ingen. Sessionen återupptogs'],
    unclassifiedGroup: ['This group could not be classified.', 'Gruppen har inte kunnat klassificeras.'],
    serverSig: ['Server handshake signature', 'Serverns handskakningssignatur'],
    clientSig: ['Client handshake signature', 'Klientens handskakningssignatur'],
    classicalSignature: ['Classical signature', 'Klassisk signatur'],
    pqSignature: ['Post-quantum signature observed', 'Postkvantsignatur observerad'],
    unknownSignature: ['Signature type unclassified', 'Signaturtypen kunde inte klassificeras'],
    handshake: ['Handshake outcome', 'Handskakningens resultat'],
    completed: ['Completed locally', 'Slutförd lokalt'],
    failed: ['Handshake failed', 'Handskakningen misslyckades'],
    incomplete: ['Completion not captured', 'Slutförande saknas i underlaget'],
    ambiguous: ['Ambiguous connection', 'Oklar korrelation'],
    remote: ['Observed remote address', 'Observerad fjärradress'],
    connectionId: ['Reported connection ID', 'Rapporterat anslutnings-ID'],
    peer: ['Reported peer host', 'Rapporterad motpart'],
    sni: ['Requested server name (SNI)', 'Begärt servernamn (SNI)'],
    perspective: ['Log perspective', 'Loggperspektiv'],
    client: ['Client (local JVM)', 'Klient (lokal JVM)'],
    server: ['Server (local JVM)', 'Server (lokal JVM)'],
    hello: ['ClientHello', 'ClientHello'],
    offers: ['Offered and selected', 'Erbjudet och valt'],
    versions: ['Offered versions', 'Erbjudna versioner'],
    legacyOffer: ['ClientHello version field', 'ClientHellos versionsfält'],
    groups: ['Offered groups', 'Erbjudna grupper'],
    groupExtensionAbsent: ['No supported_groups extension in this complete ClientHello',
        'supported_groups saknas i det fullständiga ClientHello-meddelandet'],
    shares: ['Client key shares', 'Klientens key shares'],
    retry: ['Requested retry group', 'Begärd retry-grupp'],
    serverGroups: ['Groups advertised by the server', 'Grupper annonserade av servern'],
    partialHello: ['Incomplete message', 'Ofullständigt meddelande'],
    emptyList: ['Empty list observed', 'Tom lista observerad'],
    noClientHello: ['ClientHello was not captured.', 'ClientHello saknas i loggen.'],
    auth: ['Authentication and validation', 'Autentisering och validering'],
    serverCert: ['Server certificate chain', 'Serverns certifikatkedja'],
    clientCert: ['Client certificate chain', 'Klientens certifikatkedja'],
    authPath: ['The log does not establish a fully verified authentication path. A trust anchor’s own signature is separate from the handshake signature.',
        'Loggen styrker ingen fullständig verifieringsväg. Tillitsankarets egen signatur och handskakningssignaturen är olika uppgifter.'],
    chainEntry: ['Certificate', 'Certifikat'],
    publicKey: ['Public key', 'Publik nyckel'],
    certSig: ['Certificate signature', 'Certifikatsignatur'],
    subject: ['Subject', 'Subjekt'],
    issuer: ['Issuer', 'Utfärdare'],
    validFrom: ['Valid from (as logged)', 'Giltigt från (enligt loggen)'],
    validUntil: ['Valid until (as logged)', 'Giltigt till (enligt loggen)'],
    names: ['Subject alternative names', 'Alternativa namn (SAN)'],
    noNames: ['None in this certificate', 'Saknas i certifikatet'],
    selfIssued: ['Same issuer and subject reported. Self-signature was not verified.', 'Samma utfärdare och subjekt rapporterades. Självsignaturen verifierades inte.'],
    partialChain: ['Partial message', 'Ofullständigt certifikatmeddelande'],
    trust: ['Certificate trust', 'Certifikattillit'],
    trustAnchor: ['Trust anchor in the log', 'Tillitsankare i loggen'],
    'anchor-observed': ['Local trust manager reported an anchor', 'Lokal tillitshanterare rapporterade ett tillitsankare'],
    rejected: ['Rejected in the log', 'Avvisades enligt loggen'],
    hostname: ['Hostname check', 'Hostnamekontroll'],
    accepted: ['Accepted in the log', 'Godkänd enligt loggen'],
    flow: ['Handshake, PSK and early data', 'Handskakning, PSK och early data'],
    mode: ['Handshake mode', 'Handskakningstyp'],
    'certificate-handshake': ['Certificate handshake observed', 'Certifikathandskakning observerad'],
    resumption: ['Session resumption observed', 'Återupptagning observerad'],
    psk: ['PSK selected', 'PSK valt'],
    pskModes: ['Offered PSK modes', 'Erbjudna PSK-lägen'],
    pskOrigin: ['PSK origin', 'PSK-ursprung'],
    pskUnknown: ['PSK selected. Origin undetermined.', 'PSK valt. Ursprunget kan inte fastställas.'],
    pskOnly: ['PSK without a new key share', 'PSK utan nytt key share'],
    early: ['Early data (0-RTT)', 'Early data (0-RTT)'],
    earlyOffer: ['Early-data offer', 'Erbjudande om early data'],
    earlyAcceptance: ['Early-data acceptance', 'Godkännande av early data'],
    earlyPayload: ['Early-data payload', 'Early data-trafik'],
    earlyEnd: ['EndOfEarlyData', 'EndOfEarlyData'],
    offered: ['Offered', 'Erbjöds'],
    'not-accepted': ['Acceptance absent from complete EncryptedExtensions', 'Godkännande saknas i fullständigt EncryptedExtensions'],
    observed: ['Observed', 'Observerat'],
    'end-of-early-data': ['Boundary message observed', 'Gränsmeddelande observerat'],
    earlyScope: ['Early data uses separate keys. A later hybrid selection gives no evidence about the protection of 0-RTT traffic.',
        'Early data använder separata nycklar. Ett senare hybridval säger inget om skyddet för 0-RTT-trafiken.'],
    transport: ['Later transport or closure diagnostics', 'Senare transport- eller stängningsdiagnostik'],
    suppressed: ['Suppressed exception', 'Undertryckt undantag'],
    cause: ['Nested cause', 'Underliggande orsak'],
    diagnostics: ['Extension processing diagnostics', 'Diagnostik för TLS-tillägg'],
    diagnosticsNote: ['JSSE reported ignoring extension processing at the recorded stage. Use the actual handshake messages and fatal diagnostics to establish the result.',
        'JSSE rapporterade ignorerad behandling av tillägget i den angivna fasen. Handskakningsmeddelandena och eventuella fatala fel visar resultatet.'],
    runtime: ['Java and TLS configuration', 'Java och TLS-konfiguration'],
    exactMissing: ['Exact runtime version was not captured.', 'Exakt runtime-version saknas i underlaget.'],
    runtimeVersion: ['Reported runtime version', 'Rapporterad runtime-version'],
    build: ['Build', 'Build'],
    vendor: ['Vendor', 'Leverantör'],
    distribution: ['Distribution', 'Distribution'],
    runtimeName: ['Runtime', 'Runtime'],
    vmName: ['VM', 'VM'],
    provider: ['TLS provider', 'TLS-provider'],
    primitives: ['Reported available cryptographic primitives', 'Rapporterade tillgängliga kryptografiska primitiver'],
    namedGroups: ['Reported SSLParameters.getNamedGroups()', 'Rapporterat värde från SSLParameters.getNamedGroups()'],
    defaultGroups: ['null · provider defaults', 'null · providerns standardvärden'],
    'system-property': ['JVM system property', 'JVM-systemegenskap'],
    'security-property': ['Java security property', 'Java-säkerhetsegenskap'],
    unspecified: ['Property scope unspecified', 'Egenskapens typ anges inte'],
    'diagnostic-report': ['Diagnostic report', 'Diagnostikrapport'],
    'user-input': ['User input', 'Användarinmatning'],
    log: ['Log', 'Logg'],
    runtimeScope: ['Reported properties and available primitives describe the source process. Use the handshake evidence to see what the connection offered and selected.',
        'Rapporterade egenskaper och tillgängliga primitiver beskriver källprocessen. Handskakningen visar vad anslutningen erbjöd och valde.'],
    providerOnly: ['The source provides Java metadata. No negotiated TLS parameters can be established.',
        'Källan innehåller Java-metadata. Förhandlade TLS-parametrar kan inte fastställas.'],
    sourceChecked: ['Source checked', 'Källan kontrollerad'],
    diagnosticCommands: ['Collect more evidence', 'Samla in mer underlag'],
    binaries: ['java -version describes the binary you run. Use jcmd with the process that produced the log to check its runtime.',
        'java -version visar den binär du kör. Kontrollera källprocessens runtime med jcmd och dess PID.'],
    limitedTest: ['For an isolated compatibility test on SunJSSE with hybrid support, a hybrid-only group can break connections to incompatible peers. Application TLS settings can change the effective behavior.',
        'Begränsa ett test med endast hybridgruppen till en SunJSSE-version som stöder den. Inställningen kan bryta anslutningar till inkompatibla motparter. Applikationens TLS-inställningar kan påverka beteendet.'],
    evidence: ['Show evidence', 'Visa bevis'],
    evidenceSnippet: ['Source excerpt', 'Källutdrag'],
    legacyNote: ['TLSv1.2 in ServerHello is a compatibility field. The selected version is TLSv1.3.',
        'TLSv1.2 i ServerHello är ett kompatibilitetsfält. Den valda versionen är TLSv1.3.'],
    scope: ['Applies to this observed TLS connection, including when it terminates at a proxy or load balancer.',
        'Gäller den observerade TLS-anslutningen, även när den terminerar i en proxy eller lastbalanserare.'],
    resumedTicket: ['PSK origination is established only by evidence of an actual resumed session.',
        'PSK-ursprunget kräver belägg för att en session verkligen återupptogs.'],
    needed: ['Additional evidence needed', 'Underlag som behövs'],
    'client-hello': ['ClientHello', 'ClientHello'],
    'retry-client-hello': ['ClientHello after the retry request', 'ClientHello efter retry-begäran'],
    'final-server-hello': ['Final ServerHello', 'Slutligt ServerHello'],
    completion: ['Positive local completion evidence', 'Positivt belägg för lokalt slutförande'],
    'connection-correlation': ['Separate captures by endpoint or connection', 'Separata loggar per endpoint eller anslutning'],
    guidance: ['What the log supports', 'Vad loggen styrker'],
    next: ['Next check', 'Nästa kontroll'],
    'hybrid-failed': ['Hybrid selection is observed. A later handshake error prevented completion.',
        'Hybridvalet är observerat. Ett senare handskakningsfel hindrade slutförandet.'],
    'hybrid-incomplete': ['A hybrid group was selected. The log does not show handshake completion.',
        'En hybridgrupp valdes. Loggen visar inte att handskakningen slutfördes.'],
    'classical-alternatives-offered': ['Classical alternatives were offered.', 'Klassiska alternativ erbjöds.'],
    'classical-selected-after-hybrid-offer': ['The client offered a hybrid group. The server selected classical key exchange; the reason is not established.',
        'Klienten erbjöd en hybridgrupp. Servern valde klassiskt nyckelutbyte. Loggen visar inte varför.'],
    'older-version-selected-after-hybrid-offer': ['The client offered a hybrid group. The negotiated TLS version predates TLS 1.3 and cannot use it.',
        'Klienten erbjöd en hybridgrupp. Den förhandlade TLS-versionen är äldre än TLS 1.3 och kan inte använda den.'],
    'hybrid-offered-no-selection': ['A hybrid group was offered. The server’s selection was not captured.',
        'En hybridgrupp erbjöds. Serverns val saknas i loggen.'],
    'no-known-hybrid-offered': ['No known hybrid group was offered in the captured ClientHello.',
        'Ingen känd hybridgrupp erbjöds i det fångade ClientHello-meddelandet.'],
    'final-server-hello-needed': ['The final ServerHello was not captured.', 'Slutligt ServerHello saknas i loggen.'],
    checkPeer: ['Check peer support, enabled groups and group preference.', 'Kontrollera motpartens stöd, aktiva grupper och gruppprioritering.'],
    checkVersion: ['Check TLS 1.3 support and the enabled protocol versions on both endpoints.', 'Kontrollera stöd för TLS 1.3 och aktiva protokollversioner hos båda parter.'],
    checkRuntime: ['Check the source JVM build, TLS provider and effective named groups.', 'Kontrollera käll-JVM:ens build, TLS-provider och effektiva gruppinställningar.'],
    checkServerHello: ['Capture the final ServerHello and the following handshake or failure.', 'Fånga slutligt ServerHello och efterföljande handskakning eller fel.'],
    checkError: ['Inspect the recorded diagnostic and its phase.', 'Granska den observerade diagnostiken och vilken fas den gäller.'],
    checkCompletion: ['Capture the remaining handshake and its completion evidence.', 'Fånga återstående handskakning och belägg för slutförandet.'],
    hybridIntent: ['Hybrid key exchange is designed to protect recorded traffic against future decryption by combining a classical group with ML-KEM.',
        'Hybridnyckelutbyte kombinerar en klassisk grupp med ML-KEM för att motverka framtida dekryptering av inspelad trafik.'],
    hybridIntentIncomplete: ['If the handshake establishes traffic keys, the hybrid group is designed to protect recorded traffic against future decryption.',
        'Om handskakningen etablerar trafiknycklar är hybridgruppen avsedd att motverka framtida dekryptering av inspelad trafik.'],
    proof: ['Completion evidence', 'Belägg för slutförande'],
    'explicit-completion': ['Explicit completion signal', 'Explicit signal om slutförande'],
    'tls13-application-keys': ['Finished exchange and JSSE application-key transition', 'Finished-utbyte och JSSE:s övergång till trafiknycklar'],
    'tls13-post-handshake-ticket': ['Finished exchange followed by the TLS 1.3 ticket message', 'Finished-utbyte följt av TLS 1.3-biljettmeddelande'],
    'tls13-post-handshake-key-update': ['Finished exchange followed by a TLS 1.3 key update', 'Finished-utbyte följt av uppdatering av TLS 1.3-nycklar'],
    'legacy-cached-session': ['Finished exchange followed by a cached legacy session', 'Finished-utbyte följt av en cachad session'],
    'legacy-protected-application-record': ['Finished exchange followed by a protected pre-TLS 1.3 application record',
        'Finished-utbyte följt av en skyddad applikationspost före TLS 1.3'],
    'legacy-peer-finished-verified': ['Protected Finished exchange with the peer\'s Finished verified',
        'Skyddat Finished-utbyte där motpartens Finished har verifierats'],
    'jsse-application-read': ['Finished exchange followed by a JSSE application read',
        'Finished-utbyte följt av att JSSE läste applikationsdata'],
    'legacy-jsse-verified-flight': ['Protected Finished exchange and subsequent JSSE activity',
        'Skyddat Finished-utbyte och efterföljande JSSE-aktivitet'],
};

export function tlsSecurityText(language, key) {
    return COPY[key]?.[language === 'sv' ? 1 : 0] ?? key;
}

const groupNames = groups => groups.map(group => group.name).join(' → ');
const formatVersion = value => value === 'TLSv1' ? 'TLS 1.0' : value.replace(/^TLSv/, 'TLS ');
const NAME_LIMIT = 20;
const subjectNames = names => names.slice(0, NAME_LIMIT).join(', ') + (names.length > NAME_LIMIT ? ` +${names.length - NAME_LIMIT}` : '');

// Copy keys for facts that have a known reason for lacking a group or signature.
const BASIS_TEXT = {
    group: { 'psk-only': 'pskOnly', 'static-rsa': 'noGroupRsa', 'resumed-session': 'noGroupResumed', dhe: 'dheGroup' },
    exchange: { 'psk-only': 'pskOnly', 'static-rsa': 'exchangeRsa', 'resumed-session': 'exchangeResumed', dhe: 'exchangeDhe', ecdhe: 'exchangeEcdhe' },
    signature: { 'static-rsa': 'noSignatureRsa', 'resumed-session': 'noSignatureResumed' },
};

// One line for the interaction list. Empty when nothing about the group is known.
export function tlsGroupSummary(negotiation) {
    const group = negotiation?.selectedGroup, exchange = negotiation?.keyExchange;
    if (group?.status === 'inconsistent') return 'Conflicting group evidence';
    if (exchange?.status === 'inconsistent') return 'Conflicting key exchange evidence';
    if (group?.value) return `${group.value.name} · ${exchange?.value || 'unclassified'}`;
    return { 'psk-only': 'PSK without key share', 'static-rsa': 'RSA key transport · classical',
        'resumed-session': 'Session resumed', dhe: 'DHE · classical', ecdhe: 'ECDHE · classical' }[group?.basis || exchange?.basis] || '';
}

export function tlsSecurityPresentation(negotiation, runtime, language = 'en') {
    const t = key => tlsSecurityText(language, key);
    const n = negotiation;
    const status = n?.handshake?.status || 'incomplete';
    const row = (key, fact, format = value => value, override = {}) => ({ key, label: t(key),
        value: fact?.value == null ? t(fact?.status || 'missing') : format(fact.value), evidence: fact?.evidence || [],
        origins: [...new Set((fact?.evidence || []).flatMap(ref => ref.origin ? [t(ref.origin)] : []))], ...override });
    const value = (key, text, evidence = []) => row(key, { value: text, evidence });
    const list = (key, fact, format = items => items.join(', ')) => row(key, fact, items => items.length ? format(items) : t('emptyList'));
    const basisText = (kind, fact) => {
        const text = BASIS_TEXT[kind][fact?.basis];
        return text ? { value: t(text) } : {};
    };
    const signature = (key, fact) => row(key, fact, item => `${item.family ? item.family + ' / ' : ''}${item.scheme} · ${t(
        ({ classical: 'classicalSignature', 'post-quantum': 'pqSignature' })[item.classification] || 'unknownSignature')}`, basisText('signature', fact));
    const scope = n?.scope;
    const suite = n?.cipherSuite;
    const group = n?.selectedGroup;
    const inconsistentGroup = n?.keyExchange?.status === 'inconsistent';
    const overview = n ? [
        row('version', n.protocol?.selected, formatVersion),
        row('handshake', { value: status, evidence: status === 'completed' ? [...(n.handshake.evidence || [])].reverse()
            : n.handshake?.evidence }, t, { tone: status }),
        row('suite', suite, item => item.name),
        row('group', group, item => item.name, basisText('group', group)),
        ...(suite?.value?.encryption ? [value('encryption', suite.value.encryption, suite.evidence)] : []),
        row('groupClass', n.keyExchange, t, { tone: n.keyExchange?.value,
            ...(group?.value?.classification === 'unknown' ? { value: t('unclassifiedGroup') }
                : basisText('exchange', n.keyExchange)) }),
        signature('serverSig', n.authentication?.server.signature),
        row('pqComponent', inconsistentGroup ? n.keyExchange : group,
            item => item.postQuantum || t(item.classification === 'classical' ? 'noneClassical' : 'unknown'),
            !group?.value && n.keyExchange?.value === 'classical' ? { value: t('noneClassicalExchange') } : {}),
    ] : [row('version'), value('handshake', t('incomplete')), row('suite'), row('group')];

    const endpoint = n ? [row('perspective', scope.perspective, t), row('sni', scope.sni),
        ...(scope.connectionId?.value ? [row('connectionId', scope.connectionId)] : []),
        row('remote', scope.remoteAddress), ...(scope.peerHost?.status !== 'missing' && scope.peerHost?.value ? [row('peer', scope.peerHost)] : [])] : [];
    const offers = [
        ...(n?.clientHellos || []).map(hello => ({
            label: `${t('hello')} ${hello.flight}${hello.complete ? '' : ` · ${t('partialHello')}`}`,
            evidence: hello.evidence,
            rows: [list('versions', hello.versions, items => items.map(formatVersion).join(', ')),
                ...(hello.legacyVersion.value ? [row('legacyOffer', hello.legacyVersion, formatVersion)] : []),
                hello.groups.basis === 'extension-absent' ? value('groups', t('groupExtensionAbsent'), hello.groups.evidence)
                    : list('groups', hello.groups, groupNames),
                list('shares', hello.shares, groupNames), list('pskModes', hello.pskModes)],
        })),
        {
            rows: [row('retry', n?.retryGroup, item => item.name), row('group', group, item => item.name, basisText('group', group)),
                list('serverGroups', n?.serverGroups, groupNames), row('legacy', n?.protocol?.legacy, formatVersion),
                ...(suite?.value?.keyScheduleHash ? [value('hash', suite.value.keyScheduleHash, suite.evidence)] : [])],
        },
    ];
    const certs = [['serverCert', n?.authentication?.server.certificate], ['clientCert', n?.authentication?.client.certificate]]
        .map(([key, fact]) => ({
            ...row(key, fact, item => `${item.certificates.length || t('emptyList')}${item.coverage === 'partial-message' ? ` · ${t('partialChain')}` : ''}`),
            entries: (fact?.value?.certificates || []).map(entry => ({
                rows: [row('subject', entry.subject), row('issuer', entry.issuer), row('validFrom', entry.validFrom), row('validUntil', entry.validUntil),
                    row('names', entry.names, names => names.length ? subjectNames(names) : t('noNames')),
                    row('publicKey', entry.publicKey), row('certSig', entry.signature)],
                note: entry.subject.value && entry.subject.value === entry.issuer.value ? t('selfIssued') : null,
            })),
        }));
    const anchor = n?.validation?.anchor;
    const auth = [signature('serverSig', n?.authentication?.server.signature), signature('clientSig', n?.authentication?.client.signature),
        row('trust', n?.validation?.trust, t), row('hostname', n?.validation?.hostname, t),
        ...(anchor && n.validation.trust.value !== 'anchor-observed'
            ? [value('trustAnchor', t('anchor-observed'), [anchor.evidence])] : [])];
    const flow = [
        ...(n?.handshake.basis ? [value('proof', t(n.handshake.basis), n.handshake.completionEvidence)] : []),
        row('mode', n?.handshake.mode, t),
        row('psk', n?.psk?.selection, identity => `${t('psk')} #${identity}`),
        row('pskOrigin', n?.psk?.origin, t,
            n?.psk?.selection.status === 'observed' && n.psk.origin.status === 'unknown' ? { value: t('pskUnknown') } : {}),
        row('earlyOffer', n?.earlyData?.offer, t), row('earlyAcceptance', n?.earlyData?.acceptance, t),
        row('earlyPayload', n?.earlyData?.payload, t), row('earlyEnd', n?.earlyData?.end, t),
    ];
    const runtimeRows = [
        row('runtimeVersion', runtime?.version, item => item, !runtime?.version?.value && runtime?.version?.status !== 'inconsistent'
            ? { value: t('exactMissing') } : {}),
        ...['build', 'vendor', 'distribution', 'runtimeName', 'vmName', 'provider'].filter(key => runtime?.[key]?.status !== 'missing' && runtime?.[key]).map(key => row(key, runtime[key])),
        ...(runtime?.primitives.status === 'observed' ? [list('primitives', runtime.primitives)] : []),
        ...(runtime?.namedGroups.status !== 'missing' && runtime?.namedGroups ? [row('namedGroups', runtime.namedGroups, item =>
            item.source === 'provider-default' ? t('defaultGroups') : item.groups.length ? item.groups.join(', ') : t('emptyList'))] : []),
        ...(runtime?.configuration || []).map(({ property, propertyType, reported }) => row(property, reported, item => item || '""',
            { label: `${property} · ${t(propertyType)}` })),
    ];
    const guideChecks = { 'hybrid-failed': 'checkError', 'hybrid-incomplete': 'checkCompletion',
        'classical-selected-after-hybrid-offer': 'checkPeer', 'older-version-selected-after-hybrid-offer': 'checkVersion', 'no-known-hybrid-offered': 'checkRuntime',
        'hybrid-offered-no-selection': 'checkServerHello', 'final-server-hello-needed': 'checkServerHello' };
    const guidance = (n?.guidance || []).map(({ rule, evidence }) => ({
        rule, text: t(rule), check: guideChecks[rule] ? t(guideChecks[rule]) : null, evidence,
    }));
    const established = n?.keyExchange?.value;
    const groupValue = group?.value;
    const sig = n?.authentication?.server.signature.value;
    const version = n?.protocol?.selected.value ? formatVersion(n.protocol.selected.value) : 'TLS';
    const headline = established === 'hybrid' ? (language === 'sv'
        ? `${version} med hybridnyckelutbyte. ${groupValue.name} kombinerar ${groupValue.classical} och ${groupValue.postQuantum}.`
        : `${version} with hybrid key exchange. ${groupValue.name} combines ${groupValue.classical} and ${groupValue.postQuantum}.`)
        : n?.keyExchange?.basis === 'static-rsa' ? (language === 'sv' ? `${version} med klassisk RSA-nyckeltransport, utan framåtsekretess.`
            : `${version} with classical RSA key transport, without forward secrecy.`)
        : n?.keyExchange?.basis === 'resumed-session' ? (language === 'sv' ? `${version} med återupptagen session, utan nytt nyckelutbyte.`
            : `${version} with a resumed session and no new key exchange.`)
        : established === 'classical' ? (language === 'sv' ? `${version} med klassiskt nyckelutbyte (${groupValue?.name ?? n.keyExchange.basis.toUpperCase()}).`
            : `${version} with classical key exchange (${groupValue?.name ?? n.keyExchange.basis.toUpperCase()}).`) : null;
    const authHeadline = sig?.classification === 'classical' ? (language === 'sv'
        ? `Servern använder en klassisk handskakningssignatur (${sig.family}).`
        : `The server uses a classical handshake signature (${sig.family}).`) : null;
    const hybridIntent = established === 'hybrid' ? t(status === 'completed' ? 'hybridIntent' : 'hybridIntentIncomplete') : null;
    return {
        overview, endpoint, offers, auth, certs, flow, runtimeRows, guidance,
        headline: [headline, authHeadline].filter(Boolean).join(' '),
        headlineEvidence: [...(group?.evidence || []), ...(n?.keyExchange?.evidence || []), ...(n?.authentication?.server.signature.evidence || [])],
        hybridIntent, missing: (n?.handshake?.missing || []).map(t),
    };
}

// An exception inside another one is not the reported error itself.
export const transportIssueText = ({ text, relation }, language) => relation ? `${tlsSecurityText(language, relation)}: ${text}` : text;

export function copyTlsSecuritySummary(negotiation, runtime, language) {
    const t = key => tlsSecurityText(language, key);
    const p = tlsSecurityPresentation(negotiation, runtime, language);
    const location = refs => [...new Set(refs.map(ref => `L${ref.startLine}`))].join(', ');
    const line = ({ label, value, evidence, detail, origins }) => `${label}: ${detail || value}${origins.length
        ? ` · ${origins.join(', ')}` : ''}${evidence.length ? ` [${location(evidence)}]` : ''}`;
    const name = negotiation?.scope.sourceName ?? runtime?.scope.sourceName;
    return [
        `=== ${t('title')} ===`, ...(name ? [name] : []),
        ...p.overview.map(line), ...p.endpoint.map(line),
        ...(p.headline ? [p.headline] : []),
        ...(p.hybridIntent ? [p.hybridIntent] : []),
        ...(negotiation?.protocol?.legacyCompatibility ? [t('legacyNote')] : []),
        ...(p.missing.length ? [`${t('needed')}: ${p.missing.join(', ')}`] : []),
        `--- ${t('offers')} ---`, ...p.offers.flatMap(part => [...(part.label ? [part.label] : []), ...part.rows.map(line)]),
        `--- ${t('auth')} ---`, ...p.auth.map(line),
        ...p.certs.flatMap(cert => [line(cert), ...cert.entries.flatMap(entry => [...entry.rows.map(line), ...(entry.note ? [entry.note] : [])])]),
        t('authPath'),
        `--- ${t('flow')} ---`, ...p.flow.map(line),
        ...(Object.values(negotiation?.earlyData || {}).some(fact => fact.status === 'observed') ? [t('earlyScope')] : []),
        ...(negotiation?.handshake.postHandshakeIssues || []).map(item => `${t('transport')}: ${transportIssueText(item, language)} [L${item.evidence.startLine}]`),
        ...(negotiation?.ignoredExtensions || []).map(item => `${t('diagnostics')}: ${item.extension} · ${item.phase} [L${item.evidence.startLine}]`),
        ...p.guidance.map(item => `${item.text}${item.check ? ` ${t('next')}: ${item.check}` : ''}${item.evidence.length ? ` [${location(item.evidence)}]` : ''}`),
        `--- ${t('runtime')} ---`, ...p.runtimeRows.map(line),
        t('scope'),
    ].join('\n');
}
