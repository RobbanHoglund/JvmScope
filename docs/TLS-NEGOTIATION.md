# TLS negotiation and post-quantum evidence

Open the TLS analyzer in the browser or VS Code, load one SunJSSE log and
select an interaction in **Investigate**. **Negotiated security** shows the
selected protocol, cipher suite, key-exchange group, server handshake
signature and local outcome. Use the language control in that panel for
Swedish or English. Each line button opens the corresponding source line
in VS Code or highlights it in the browser's **Raw log**.

## Reproduce the review cases

| Case | Example in the picker | Expected result |
| --- | --- | --- |
| Classical | **Java 25 · TLS 1.3 success** | TLS 1.3, `TLS_AES_256_GCM_SHA384`, classical X25519, RSA-PSS |
| Hybrid | **Java 27 · TLS 1.3 success** | The same version and cipher suite, X25519MLKEM768 with ML-KEM-768, and classical RSA-PSS |
| Failed hybrid | **Java 27 · Untrusted server certificate** | X25519MLKEM768 remains visible. Trust validation and the handshake failed. |

These are real controlled loopback captures. The input files are
`frontend/test/tls/fixtures/runtime/jdk25-tlsv1.3-success-client.txt`,
`jdk27-tlsv1.3-success-client.txt` and `jdk27-tlsv1.3-untrusted-client.txt` in
the same directory. To reproduce an incomplete handshake with an observed
hybrid selection, copy the Java 27 success capture through the closing
parenthesis of its final ServerHello and analyze the excerpt. The group is
known and completion is missing. Synthetic edge cases are marked in
`frontend/test/tls/negotiation.test.js`.

## How to read the results

- **Offered and selected** keeps each ClientHello separate across a retry.
  The selected TLS 1.3 group comes from the final ServerHello's
  `key_share.server_share`. The client order, retry request and server's
  EncryptedExtensions list each describe a different observation.
- In TLS 1.3, the ServerHello's legacy version is TLSv1.2. The selected
  version is in `supported_versions`. A standalone TLS 1.2 compatibility
  record header cannot override it. Conflicting explicit observations stay
  visible as conflicting.
- TLS 1.3 cipher suite names describe traffic protection and the key
  schedule/transcript hash. The group and the authentication signature
  come from other handshake messages. For TLS 1.2, a captured ECDHE
  ServerKeyExchange can show the selected group and its signature.
- The hybrid groups combine classical ECDHE with ML-KEM to protect the
  resulting traffic keys against future decryption of recorded traffic.
  This assessment covers the observed TLS segment. Authentication,
  endpoint validation and 0-RTT have independent evidence.
- The certificate chain sent by the peer may omit the local trust anchor.
  A local trust-manager diagnostic can show that an anchor was selected.
  Hostname verification requires separate evidence. An equal subject and
  issuer shows a self-issued name; verifying the self-signature would
  require additional evidence. The tool does not verify certification paths
  or certify an authentication scheme.
- A selected PSK index shows actual PSK selection. The new group may be
  present or, in a complete PSK-only ServerHello, absent. An explicit JSSE
  resumption diagnostic can establish the origin. A PSK mode, ticket or
  TLS 1.3 legacy session-ID echo is insufficient. For TLS 1.2 a matching
  nonempty echoed session ID and an abbreviated completed exchange can
  establish resumption within that attempt.
- The requested name (SNI) and an explicit remote address are distinct.
  Each interaction is grouped from a single input file. Thread IDs support
  local correlation and can be reused. Combined process or endpoint logs
  and asynchronous thread migration can require separate captures.

### Local completion and subsequent errors

Explicit successful completion is evidence. For TLS 1.3, the parser can
also use an attributable Finished exchange after EncryptedExtensions
followed by a direction-appropriate JSSE application-key transition or a
TLS 1.3 post-handshake message. For earlier TLS, it uses a compatible
exchange with a subsequent protected application record, a legacy session
cache entry, or observed protected Finished messages with ChangeCipherSpec
and subsequent JSSE activity. The SunJSSE pre-1.3 consumer logs the parsed
Finished message after its verify-data check. A generic pair of Finished
headers cannot establish completion.

A TLS 1.3 outer `application_data` record may carry encrypted handshake
messages. A TLS error alert or captured verification failure can still
establish failure after the apparent local exchange. A later socket or
close diagnostic remains separate when local completion was established.
The recorded alert describes the failure; diagnosing the cause requires
the associated evidence. This applies to the log perspective and does not
establish peer acceptance or application health.

## Java metadata and diagnostic scope

The **Java and TLS configuration** section reads explicit metadata in
the source prologue before the first JSSE record. For a diagnostic report
or user-supplied values, prepend a block like this to a copy of the log
from the **same JVM process**:

```text
# JvmScope TLS metadata: diagnostic report
java.runtime.version=25.0.5+9
java.vendor=Oracle Corporation
java.vendor.version=Oracle JDK
tls.provider=SunJSSE
crypto.primitives=ML-KEM, ML-DSA
system jdk.tls.namedGroups=x25519,secp256r1
security jdk.tls.disabledAlgorithms=SSLv3, RC4
system jdk.tls.client.protocols=TLSv1.3,TLSv1.2
SSLParameters.getNamedGroups()=null
```

The origin can be `log`, `diagnostic report` or `user input`. Unqualified
configuration is shown with unspecified property scope. Reported `null`
for `getNamedGroups()` means provider defaults. Runtime, primitives and
configuration describe the reporting process. A filename, log date,
source-code line or Java major version cannot establish the exact build
or the use of an algorithm in a connection. Metadata-only input shows
the Java observations without an established TLS selection.

The following primary sources were checked on **2026-12-09**.

- TLS 1.3 negotiation, the legacy fields, PSK, retry and early data.
  [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446.html)
- The three standard hybrid groups and the distinction from obsoleted
  Kyber draft groups. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html)
- SunJSSE hybrid TLS implementation delivered in OpenJDK 27.
  [JEP 527](https://openjdk.org/jeps/527) · [JDK-8314323 and backport records](https://bugs.openjdk.org/browse/JDK-8314323)
- Oracle JDK **25.0.5+9**, vendor-specific release notes, including
  JDK-8314323. For other vendors and builds, consult their release notes
  and compare the actual ClientHello and ServerHello.
  [Oracle JDK 25.0.5 release notes](https://www.oracle.com/java/technologies/javase/25-0-5-relnotes.html)
- SunJSSE system and security properties and provider-default groups.
  [JSSE Reference Guide](https://docs.oracle.com/en/java/javase/25/security/java-secure-socket-extension-jsse-reference-guide.html) ·
  [SSLParameters.getNamedGroups](https://docs.oracle.com/en/java/javase/25/docs/api/java.base/javax/net/ssl/SSLParameters.html#getNamedGroups())
- SunJSSE completion stages and peer Finished verification.
  [OpenJDK 27+35 Finished.java](https://github.com/openjdk/jdk/blob/jdk-27%2B35/src/java.base/share/classes/sun/security/ssl/Finished.java) ·
  [OpenJDK 8u504-b01 Finished.java](https://github.com/openjdk/jdk8u/blob/jdk8u504-b01/jdk/src/share/classes/sun/security/ssl/Finished.java)

The clipboard summary includes the same selections, statuses and physical
line references. The Codex tool `analyze_tls_log` exposes the parser's
structured `negotiation` per interaction and source-level `runtime`,
with pagination as before. Use the reported source hash and
`read_capture_lines` to re-open the exact evidence. Older results that
lack negotiation facts require a fresh parse for those fields.
