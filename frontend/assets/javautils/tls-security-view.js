import { tlsSecurityPresentation, tlsSecurityText, transportIssueText } from './tls-security-copy.js';

const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function tlsEvidenceButtons(refs, label, language = 'en') {
    const t = key => tlsSecurityText(language, key);
    const lines = [...new Map((refs || []).filter(ref => Number.isSafeInteger(ref?.startLine) && ref.startLine > 0)
        .map(ref => [ref.startLine, ref])).values()];
    if (!lines.length) return '';
    const button = ref => {
        const origin = ref.origin ? ` · ${t(ref.origin)}` : '';
        const detail = `${ref.message} · ${ref.direction}${origin}`;
        return `<button type="button" class="tls-evidence-link" data-negotiation-line="${ref.startLine}" aria-label="${escape(`${t('evidence')} · ${label} · L${ref.startLine}`)}" title="${escape(detail)}">L${ref.startLine}</button>`;
    };
    return `<span class="tls-security-evidence">${button(lines[0])}${lines.length > 1
        ? `<button class="tls-evidence-link" type="button" data-expand-evidence aria-expanded="false" aria-label="${escape(`${t('evidence')} · ${label} (+${lines.length - 1})`)}">+${lines.length - 1}</button><span class="tls-extra-evidence" hidden>${lines.slice(1).map(button).join('')}</span>` : ''}</span>`;
}

export function toggleTlsEvidence(button) {
    if (!button?.hasAttribute('data-expand-evidence')) return false;
    const body = button.nextElementSibling;
    body.hidden = !body.hidden;
    button.setAttribute('aria-expanded', String(!body.hidden));
    return true;
}

function renderRows(rows, language, { grid = false } = {}) {
    return `<dl class="${grid ? 'tls-security-grid' : 'tls-security-list'}">${rows.map(item =>
        `<div data-security-fact="${escape(item.key)}"><dt>${escape(item.label)}</dt><dd><span class="${item.tone ? `tls-security-status is-${escape(item.tone)}` : ''}"${item.detail ? ` title="${escape(item.detail)}"` : ''}>${escape(item.value)}</span>${item.origins.length ? `<small>${escape(item.origins.join(' · '))}</small>` : ''}${tlsEvidenceButtons(item.evidence, item.label, language)}</dd></div>`).join('')}</dl>`;
}

const disclosure = (key, label, content) => `<details class="tls-security-disclosure" data-security-disclosure="${key}"><summary>${escape(label)}</summary><div>${content}</div></details>`;

function renderRuntime(runtime, rows, language) {
    const t = key => tlsSecurityText(language, key);
    const reference = runtime?.references?.[0];
    return disclosure('runtime', t('runtime'),
        `${renderRows(rows, language)}
         <p>${escape(t('runtimeScope'))}</p>
         ${reference ? `<p><a href="${escape(reference.url)}" target="_blank" rel="noopener noreferrer">${escape(reference.scope)} · ${escape(reference.provider)} · ${escape(reference.issue)}</a> · ${escape(t('sourceChecked'))} ${escape(reference.checkedOn)}</p>` : ''}
         ${disclosure('commands', t('diagnosticCommands'), `<pre>java -version
jcmd &lt;pid&gt; VM.version
-Djavax.net.debug=ssl,handshake</pre><p>${escape(t('binaries'))}</p>
        <p>${escape(t('limitedTest'))}</p><pre>-Djdk.tls.namedGroups=X25519MLKEM768</pre>`)}`);
}

const languageSelect = language => `<select data-security-language aria-label="${escape(tlsSecurityText(language, 'language'))}"><option value="en"${language === 'en' ? ' selected' : ''}>English</option><option value="sv"${language === 'sv' ? ' selected' : ''}>Svenska</option></select>`;

// A language change replaces the markup. Keep what the reader had opened and
// return focus to the control. Evidence is matched by position: order is language independent.
export function replaceTlsSecurity(root, html) {
    const previous = root.querySelector('.tls-security');
    const open = new Set([...previous.querySelectorAll('[data-security-disclosure][open]')].map(item => item.dataset.securityDisclosure));
    const expanded = [...previous.querySelectorAll('[data-expand-evidence]')].map(button => button.getAttribute('aria-expanded') === 'true');
    const source = previous.querySelector('.tls-security-preview:not([hidden])')?.textContent;
    previous.outerHTML = html;
    root.querySelectorAll('[data-security-disclosure]').forEach(item => { item.open = open.has(item.dataset.securityDisclosure); });
    root.querySelectorAll('.tls-security [data-expand-evidence]').forEach((button, index) => { if (expanded[index]) toggleTlsEvidence(button); });
    const preview = root.querySelector('.tls-security-preview');
    if (source && preview) Object.assign(preview, { hidden: false, textContent: source });
    root.querySelector('[data-security-language]').focus({ preventScroll: true });
}

export function renderTlsRuntimeOnly(runtime, language) {
    const t = key => tlsSecurityText(language, key);
    const { runtimeRows } = tlsSecurityPresentation(null, runtime, language);
    return `<div class="tls-security" lang="${language}"><header class="tls-security-header"><p>${escape(t('providerOnly'))}</p>${languageSelect(language)}</header>
        ${renderRuntime(runtime, runtimeRows, language)}
        <p class="tls-security-preview" tabindex="-1" hidden></p></div>`;
}

export function renderTlsSecurityOverview(negotiation, runtime, language) {
    const t = key => tlsSecurityText(language, key);
    const p = tlsSecurityPresentation(negotiation, runtime, language);
    const n = negotiation;
    const immediate = p.guidance.filter(item => item.rule === 'hybrid-incomplete' || item.rule === 'hybrid-failed'
        || item.rule === 'hybrid-offered-no-selection' || item.rule === 'classical-alternatives-offered'
        || item.rule === 'classical-selected-after-hybrid-offer' || item.rule === 'older-version-selected-after-hybrid-offer');
    const guidance = p.guidance.length ? disclosure('guidance', t('guidance'), `<ul>${p.guidance.map(item =>
        `<li>${escape(item.text)} ${tlsEvidenceButtons(item.evidence, t('guidance'), language)}${item.check
            ? `<span class="tls-security-check"><strong>${escape(t('next'))}</strong> ${escape(item.check)}</span>` : ''}</li>`).join('')}</ul>`) : '';
    const transport = n?.handshake.postHandshakeIssues || [];
    const ignored = n?.ignoredExtensions || [];
    const certificateDetails = p.certs.map(cert => `<div class="tls-security-chain"><strong>${escape(cert.label)}</strong>
        <p>${escape(cert.value)} ${tlsEvidenceButtons(cert.evidence, cert.label, language)}</p>
        ${cert.entries.map((entry, index) => disclosure(`cert-${cert.key}-${index}`, `${t('chainEntry')} ${index + 1}`,
            renderRows(entry.rows, language) + (entry.note ? `<p>${escape(entry.note)}</p>` : ''))).join('')}</div>`).join('');
    return `<section class="tls-security" aria-labelledby="tlsSecurityTitle" lang="${language}">
        <header class="tls-security-header"><h3 id="tlsSecurityTitle">${escape(t('title'))}</h3>
        ${languageSelect(language)}</header>
        ${renderRows(p.overview, language, { grid: true })}
        <div class="tls-security-conclusion">
        ${p.headline ? `<p><strong>${escape(p.headline)}</strong> ${tlsEvidenceButtons(p.headlineEvidence, t('title'), language)}</p>` : ''}
        ${immediate.map(item => `<p>${escape(item.text)} ${tlsEvidenceButtons(item.evidence, t('guidance'), language)}</p>`).join('')}
        ${n?.protocol?.legacyCompatibility ? `<p>${escape(t('legacyNote'))} ${tlsEvidenceButtons(n.protocol.legacy.evidence, t('legacy'), language)}</p>` : ''}
        ${p.hybridIntent ? `<p>${escape(p.hybridIntent)} ${escape(t('scope'))}</p>` : ''}
        ${p.missing.length ? `<p><strong>${escape(t('needed'))}</strong> · ${escape(p.missing.join(' · '))}</p>` : ''}
        </div>
        ${p.endpoint.length ? renderRows(p.endpoint, language, { grid: true }) : ''}
        <div class="tls-security-disclosures">
        ${disclosure('offers', t('offers'), `${!n?.clientHellos?.length ? `<p>${escape(t('noClientHello'))}</p>` : ''}
        ${p.offers.map(part => `${part.label ? `<h4>${escape(part.label)} ${tlsEvidenceButtons(part.evidence, part.label, language)}</h4>` : ''}${renderRows(part.rows, language)}`).join('')}`)}
        ${disclosure('auth', t('auth'), `${renderRows(p.auth, language)}${certificateDetails}<p>${escape(t('authPath'))}</p>`)}
        ${disclosure('flow', t('flow'), `${renderRows(p.flow, language)}<p>${escape(t('earlyScope'))}</p>
            ${transport.length ? `<h4>${escape(t('transport'))}</h4><ul>${transport.map(item =>
                `<li>${escape(transportIssueText(item, language))} ${tlsEvidenceButtons([item.evidence], t('transport'), language)}</li>`).join('')}</ul>` : ''}`)}
        ${guidance}
        ${ignored.length ? disclosure('extensions', t('diagnostics'), `<p>${escape(t('diagnosticsNote'))}</p><ul>${ignored.map(item =>
            `<li>${escape(item.extension)} · ${escape(item.phase)} ${tlsEvidenceButtons([item.evidence], item.extension, language)}</li>`).join('')}</ul>`) : ''}
        ${renderRuntime(runtime, p.runtimeRows, language)}</div></section>`;
}
