jdk17-recovered-read-timeout.txt is a local loopback capture made on 2026-10-14
with OpenJDK 17.0.20+8-1-24.04-Ubuntu and javax.net.debug=ssl,handshake.
The fixture uses a disposable self-signed CN=localhost RSA certificate.
No production service or private key is included.

Reproduction: based on tools/tls-log-generator/TlsRegressionSample.java,
configure TLSv1.2, delay the server's startHandshake by 600 ms, and set the
client SO_TIMEOUT to 100 ms. Retry startHandshake after SocketTimeoutException
(up to 20 times), then set SO_TIMEOUT to 5000 ms and exchange byte 42 in both
directions. Print RESULT only after that echo succeeds. The original log has
six read timeouts, both Finished observations and the successful RESULT line.

This capture guards against treating a recoverable timeout as terminal failure.

JDK 27 and JDK 21 captures made on 2026-12-22
---------------------------------------------
Local loopback captures with javax.net.debug=ssl,handshake and a disposable
self-signed CN=localhost RSA certificate (SAN: DNS localhost, IP 127.0.0.1).
Runtimes: Corretto 27+35-FR and Corretto 21.0.8+9-LTS on Windows 11 with a
Swedish display language. The client and server run in one process, so each file
holds one outbound (thread main) and one inbound (thread probe-server)
interaction. No production service or private key is included.

jdk27-tlsv1.3-hello-retry.txt
  Server named groups limited to secp256r1. The default client shares other
  groups, so the server sends HelloRetryRequest. The client logs it under the
  message name ServerHello with a HelloRetryRequest body.
jdk27-tlsv1.3-reset-after-completion.txt
jdk27-tlsv1.2-reset-after-completion.txt
jdk27-tlsv1.3-reset-after-completion-expand.txt (ssl,handshake,expand)
  One application byte in each direction, then the server sets SO_LINGER to 0
  and closes the TCP socket. The client logs the reset as
  "Fatal (UNEXPECTED_MESSAGE): Connection reset" although the handshake and the
  data exchange succeeded.
jdk21-tlsv1.2-reset-after-completion.txt
  The same exchange on JDK 21, which logs nothing between Finished and the
  reset. The server's own log ends with its Finished. The certificate names are
  dns:localhost, oid:1.2.3.4, uri:https://x.example/ and dns:b.example.
jdk21-tlsv1.2-server-reset-after-completion.txt
  The client resets the connection while the server waits for more application
  data. The server's own Finished is the last handshake record; the stack of the
  reset shows that JSSE was reading application data.
jdk21-tlsv1.3-retry-abandoned.txt
  SSLEngine on both sides. The server (thread main) answers the first client with
  HelloRetryRequest, and that client disappears. The same thread then serves
  another client. The clients run in another thread. The second exchange was not
  driven to completion.
jdk27-tlsv1.3-finished-not-sent.txt
  The server requires a client certificate, gets none and closes the socket with
  SO_LINGER 0. The client logs "Produced client Finished", but the reset occurs
  while it sends that message. Its handshake did not complete.
jdk27-tlsv1.2-static-rsa.txt
  TLS_RSA_WITH_AES_128_GCM_SHA256, enabled with a test-only security
  properties file that sets jdk.tls.disabledAlgorithms=SSLv3, RC4.
jdk27-tlsv1.2-dhe.txt
  TLS_DHE_RSA_WITH_AES_128_GCM_SHA256. JSSE prints the parameters without a
  group name.
jdk21-chromium-153-server.txt
  JDK 21 server only. Headless Chromium 153 requests https://localhost. The
  first connection ends because the certificate is not trusted; the second
  succeeds. The ClientHello holds reserved GREASE values, and JDK 21 prints the
  unknown group X25519MLKEM768 as UNDEFINED-NAMED-GROUP(4588). The line that
  starts with "server:" was printed by the test program.
