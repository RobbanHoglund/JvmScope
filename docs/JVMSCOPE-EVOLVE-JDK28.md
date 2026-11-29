# JvmScope Evolve · brief och verifierbara exempel

Den som utreder en incident ska kunna se hur mycket CPU en plattformstråd använde mellan två fildumpar, vilka nyckelutbytesmeddelanden SunJSSE faktiskt loggade och vilket Shenandoah-läge som gällde för det valda JVM-segmentet. Ändringarna ligger i de analysmotorer som webbappen, VS Code och Codex använder.

## Uppdrag och acceptans

| Del | Indata | Förväntat beteende |
| --- | --- | --- |
| Trådar | HotSpot-fildumpar i äldre och nya textformatet, JSON v1 och v2 | Behåll trådar, namn, tillstånd, observationstid, stack, råkälla och rapporterad objektidentitet. Läs CPU i nanosekunder som tal eller decimalsträng. |
| CPU | En observation, sedan två observationer av samma tråd i samma JVM | Visa ackumulerad CPU vid första observationen. Visa delta och procent när räknare, identitet och tidsintervall tillåter det. Bevara skillnaden mellan 0 och saknat mätvärde. |
| TLS | SunJSSE TLS 1.2, klient- och serverlogg | Visa loggade nyckelutbytessteg i filordning med riktning och fysisk källrad. En preciserad diagnos om saknat servercertifikat kräver ett uttryckligt JSSE-besked. |
| GC | Hel eller beskuren HotSpot-logg, även flera JVM-starter i samma fil | Visa rapporterad build och Shenandoah-läge med källrad per segment. En senare JVM får egna värden. Ett utdrag utan metadata får värdet okänt. |

## Exempel 1 · en kärna under ungefär 1,5 sekunder

Öppna **Thread Dump Analyzer → Browse examples → Java 28 EA · CPU between two file dumps**. Välj andra snapshoten och sök efter `example-cpu-worker`. Samma fil kan öppnas från disk i VS Code. Underlaget består av två kompletta textdumpar från samma körning av Temurin `28-beta+26-ea` på Linux x64. [Öppna exempelfilen](../testdata/thread-dumps/jdk28-file-cpu-sequence.txt).

| Observation för tråd 20 | Första dumpen | Andra dumpen |
| --- | ---: | ---: |
| Trådens egen tid, UTC | 10:32:22.466276445 | 10:32:23.975893247 |
| JVM-räknare, ns | 21 998 532 | 1 530 293 750 |
| CPU-delta, ms | Saknas | 1 508,295218 |
| Förfluten tid, ms | Saknas | 1 509,616802 |
| Andel av en logisk kärna | Saknas | 99,912456 % före presentationsavrundning |

Den virtuella tråden i samma fil visas som `example-"quoted"-virtual`. Källan innehåller `cpuTime=-1`. Därför saknar tråden CPU-total och CPU-procent i båda observationerna. Tabellen i appen och råkällan fyller olika syften. Det avkodade namnet ska gå att söka, medan råvyn ska bevara JVM:ens omvänt snedstreck före citattecknen.

Ladda också en av JSON-filerna ensam. Alla tio trådar ska läsas in. CPU-värdet för plattformstråden visas som en ackumulerad mätning. JDK skriver värdet som tal i den här v2-filen och som decimalsträng i v1-filen. Den virtuella trådens JSON-post saknar `cpuTime`. V1 samlades in från en separat start av provprogrammet och ska bedömas som en egen session. [JSON v2](../frontend/test/tda/fixtures/runtime/jdk28-dump-to-file.json) · [JSON v1](../frontend/test/tda/fixtures/runtime/jdk28-dump-to-file-v1.json).

**Kontroll mot utgångsläget.** På `main` vid `6ef9687` gav den första riktiga textdumpen 0 trådar. Båda JSON-filerna gav 10 trådar men arbetstrådens CPU-värde försvann i analysen. På denna branch ger varje snapshot 10 trådar med de värden HotSpot skrev. Dessutom provades själva HotSpot-kommandot `Thread.dump_to_file` via den lokala DiagnosticCommand-MBeanen. Både text och JSON gav sex trådar med läsbar CPU-tid för huvudtråden i den separata körningen.

### Ett litet räkneexempel att klistra in

Följande två **konstruerade** snapshots ger exakt **500 ms CPU och 5 % av en kärna** i det andra intervallet. Ett mått på processens totala CPU kräver fler mätningar. Klicka på **Paste** och klistra in hela blocket som en textkälla.

```text
4242
2026-11-29T10:00:00.000000000Z
28-beta+26-ea

#20 "worker" <java.lang.Thread@cafe> RUNNABLE cpuTime=250000000 2026-11-29T10:00:00.010000000Z
    at demo.Work.run(Work.java:12)

4242
2026-11-29T10:00:10.000000000Z
28-beta+26-ea

#20 "worker" <java.lang.Thread@cafe> RUNNABLE cpuTime=750000000 2026-11-29T10:00:10.010000000Z
    at demo.Work.run(Work.java:12)
```

Kontrollera även ett rapporterat värde på `0`, ett saknat JSON-fält, ett sjunkande räknarvärde, omvända observationstider och återanvända tråd-ID:n. Decimalsträngar som överstiger JavaScripts säkra heltalsområde måste behålla sin precision när differensen beräknas. `threadObj` är ytterligare evidens om objektet inom körningen. Den kan inte ensam knyta samman två processer. [OpenJDK:s formatterare och JSON-skrivare](https://github.com/openjdk/jdk/commit/5608271b38459abdd0c691230fb0896faa131f64).

### Samla in nya filer på Windows

Kör från repots rot med PowerShell och peka på ett JDK som innehåller formatändringen. Provprogrammet skriver med `HotSpotDiagnosticMXBean.dumpThreads`, som använder HotSpots filformatterare. Det startar en plattformstråd som arbetar och en virtuell tråd som väntar. Välj nya eller ännu obefintliga utdatakataloger vid varje omkörning. De fångade siffrorna varierar mellan körningar.

```powershell
$jdkDir = 'C:\Java\jdk-28+26'
$sampleDir = Join-Path ([System.IO.Path]::GetTempPath()) ("jvmscope-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $sampleDir | Out-Null
& "$jdkDir\bin\java.exe" -version
& "$jdkDir\bin\javac.exe" -d $sampleDir tools/thread-dump-generator/CaptureFileDumpCpu.java
& "$jdkDir\bin\java.exe" -Xms16m -Xmx64m -XX:ActiveProcessorCount=2 -cp $sampleDir CaptureFileDumpCpu "$sampleDir\v2"
& "$jdkDir\bin\java.exe" '-Dcom.sun.management.HotSpotDiagnosticMXBean.dumpThreads.format=1' -Xms16m -Xmx64m -XX:ActiveProcessorCount=2 -cp $sampleDir CaptureFileDumpCpu "$sampleDir\v1"
Get-ChildItem "$sampleDir\v2", "$sampleDir\v1"
```

Ladda `v2/first.txt` och `v2/second.txt` i samma session i tidsordning. Publiceringsexemplet sammanfogar originalfilerna i den ordningen och tar bort den avslutande tomraden. Alla trådrubriker och stackrader är bevarade. För en JVM som redan körs kan du i stället använda dess `jcmd <pid> Thread.dump_to_file -format=plain <ny-sökväg>` och upprepa efter önskat intervall. Välj `-format=json` för JSON. Utgå från en separat sökväg för varje dump. [Provprogram](../tools/thread-dump-generator/CaptureFileDumpCpu.java) · [Exakt Temurin-utgåva](https://github.com/adoptium/temurin28-binaries/releases/tag/jdk-28%2B26-ea-beta).

## Exempel 2 · samma TLS 1.2-utbyte från båda sidor

Öppna klient- och serverfilerna var för sig i **TLS Log Analyzer** med **Exact**. Välj den lyckade handskakningen. Följ nyckelutbytesstegen till originalraderna. Filraderna nedan är räknade från 1.

| Fysisk källrad | SunJSSE:s meddelande | Förväntad tolkning |
| --- | --- | --- |
| Klient 135 | `Consuming ECDH ServerKeyExchange` | Klienten tog emot serverns nyckelutbyte |
| Klient 171 | `Produced ECDHE ClientKeyExchange` | Klienten skickade sitt nyckelutbyte |
| Server 162 | `Produced ECDH ServerKeyExchange` | Servern skickade sitt nyckelutbyte |
| Server 198 | `Consuming ECDHE ClientKeyExchange` | Servern tog emot klientens nyckelutbyte |

Båda infilerna ska fortfarande visa en lyckad handskakning. [Klientlogg](../frontend/test/tls/fixtures/runtime/jdk27-tlsv1.2-success-client.txt#L135) · [Serverlogg](../frontend/test/tls/fixtures/runtime/jdk27-tlsv1.2-success-server.txt#L162).

För felklassificeringen finns separata konstruerade loggexempel i regressionstestet. Texten `No X.509 credentials negotiated for ECDH ServerKeyExchange: missing Certificate` pekar ut just det saknade meddelandet. En ensam `unexpected_message` ger en allmän felorsak. Ett utdrag som enbart innehåller ett nyckelutbyte får okänt slutresultat. Ingen av dessa observationer räcker för att identifiera en CVE. [Körbara exempel](../frontend/test/tls/sequence-model.test.js) · [SunJSSE:s feltexter](https://github.com/openjdk/jdk/commit/529f06647da7efe4335e0e1db2650fc02ca62190).

Ett kort **konstruerat loggutdrag** för att prova felvyn lokalt:

```text
javax.net.ssl|DEBUG|A|worker|2026-11-29 10:00:00.000 UTC|Handshake.java:1|Produced ClientHello handshake message
javax.net.ssl|ERROR|A|worker|2026-11-29 10:00:00.001 UTC|TransportContext.java:1|Fatal (UNEXPECTED_MESSAGE): No X.509 credentials negotiated for ECDH ServerKeyExchange: missing Certificate
```

Förväntat resultat är en misslyckad handskakning med raden 2 som evidens för saknat servercertifikat. Ändra texten efter `Fatal (UNEXPECTED_MESSAGE):` till `Unexpected ServerKeyExchange handshake message.` för att jämföra med den allmänna diagnosen.

## Exempel 3 · vilket Shenandoah-läge kördes?

Öppna filerna i **Garbage Collection Log Analyzer** och läs sammanfattningen för valt JVM-segment.

| Fil | Förväntad build | Förväntat läge |
| --- | --- | --- |
| [Java 17, äldre stavning](../testdata/gc-logs/java17-shenandoah.log) | `17.0.20.1+1-LTS`, rad 6 | `satb`, rad 16 |
| [JDK 28, enbart Shenandoah valt](../frontend/test/gc/fixtures/jdk28-shenandoah/default.txt) | `28-beta+26-ea` | `generational` |
| [JDK 28, generationsläge valt uttryckligen](../frontend/test/gc/fixtures/jdk28-shenandoah/generational.txt) | `28-beta+26-ea` | `generational` |
| [JDK 28, SATB valt uttryckligen](../frontend/test/gc/fixtures/jdk28-shenandoah/satb.txt) | `28-beta+26-ea` | `satb` |

Om en logg börjar efter initieringen kan den fortfarande innehålla fullt läsbara GC-händelser. Saknas den relevanta metadata-raden får läge eller build förbli okänt. [Kommandon och kontrollsummor för de tre EA-körningarna](../frontend/test/gc/fixtures/jdk28-shenandoah/provenance.json) · [JEP 535](https://openjdk.org/jeps/535).

Ett ytterligare acceptansfall är en sammanfogad fil där första JVM-starten hinner skriva `Mode: generational` men saknar GC-pauser. Om nästa start bara skriver `Using Shenandoah` och en paus ska den pausen visa okänt läge och okänd build. Det gäller även när Codex väljer det första segmentet med analyserbara händelser.

## Java-spaningen den 29 november 2026

Oracles säkerhetskalender anger **15 december 2026** för nästa CSPU och **19 januari 2027** för nästa kvartalsvisa CPU. Dessa är datum för bevakning. Kontrollera den publicerade bulletinens Java-rader och leverantörens fullständiga build inför en driftåtgärd. Oracle publicerade JDK `25.0.5.1+4` den 17 november och monitorändringen i BPR `25.0.5.1.1` den 24 november. En tråd i vänteläge i en enstaka dump visar det observerade tillståndet. Utredning av ett möjligt JVM-fel kräver även build och fler observationer. [Oracles säkerhetsbulletin](https://www.oracle.com/security-alerts/cspunov2026.html) · [Oracles JDK 25-releaseanteckningar](https://www.oracle.com/java/technologies/javase/25-0-5-1-relnotes.html).

För kommande Java-spaningar dokumenteras varje relevant formatändring med **upstream-källa, exakt build, insamlingskommando, indata, förväntat resultat och aktuellt resultat på en namngiven commit**. Ange om indata kommer från en körning eller är konstruerade. Övriga JEP:ar och JFR-ändringar kan följas tills det finns ett konkret fall för någon av analysmotorerna.

| Fält i nästa brief | Exempel från denna ändring |
| --- | --- |
| Källa och build | OpenJDK JDK-8394915, Temurin `28-beta+26-ea` |
| Bas och ingång | `6ef9687`, öppna exemplet som text i Thread Dump Analyzer |
| Observation före | 0 av 10 trådar i första snapshoten |
| Önskat resultat | 10 av 10 trådar i båda snapshots. Arbetstråden har 99,9 % i andra intervallet |
| Regression att skydda | Virtuell tråd med `cpuTime=-1` får okänd CPU. Äldre filformat och klassiska dumpar kan fortfarande läsas |
| Körbar kontroll | `npm --prefix frontend run test:tda` och `node --test frontend/test/tls/example-catalog.test.js` |

## Exempel 4 · Thread.join och objektidentitet

Välj **Java 28 EA · Thread.join dependency chain** i Browse examples. Exemplet är **syntetiskt** och använder samma fält som OpenJDK:s test av Thread.join i [JDK-8394915](https://github.com/openjdk/jdk/commit/5608271b38459abdd0c691230fb0896faa131f64). Det är inte ett nytt runtime-capture.

| Tråd | Förväntat resultat |
| --- | --- |
| main #1 | WAITING, Thread.join() → payment-worker #23, java.lang.Thread@222b |
| payment-worker #23 | WAITING, Thread.join() → database-worker #25, java.lang.VirtualThread@333c |
| payment-worker #24 | RUNNABLE; samma namn räcker inte för matchning |
| database-worker #25 | Virtuell tråd, CPU otillgänglig; slutpunkt i den observerade kedjan |
| ordinary-object-wait #26 | Object.wait på Thread-objektet; ingen Thread.join-länk |

Öppna **Thread Dependency Graph**. Två direkta THREAD.JOIN-länkar ska visas i resursvyn och i dependency-vyn. Slå på edge labels om de är dolda. Tråddetaljer visar målets JVM-ID och objektidentitet; källan är oförändrad. Välj Connected/Complete vid behov. Compact och Balanced begränsar antalet visade join-länkar och redovisar dolda länkar i grafens mått.

En länks riktning är väntare → tråden vars avslut väntas på. Krav: WAITING/TIMED_WAITING, ett faktiskt Object.wait/Thread.join-stackmönster, ett entydigt waitingOn och en matchande threadObj inom samma snapshot. Saknad väntidentitet, dubletter eller hashkollision lämnar målet olöst. Vi använder inte trådnamn, minnesadresser eller objektidentitet mellan olika processer för att konstruera en sådan länk. Timed join kan löpa ut, och en cykel är observerad, aldrig automatiskt JVM-bekräftad deadlock. En file dump är inte atomär. Strukturerad samtidighets scope.join är en annan relation och får inte härledas från Thread.join.

CPU-härdning: virtuella trådar med felaktigt angiven CPU och ogiltiga värden i text/JSON behålls med okänd CPU och partiell parsning, inte med ett påhittat mätvärde.

[Körbart exempel](../testdata/thread-dumps/jdk28-thread-join.txt) · [Regressionstester](../frontend/test/tda/jdk28-thread-join.test.js).

Ytterligare regressioner för grafen finns i [dependency-graph-view.test.js](../frontend/test/tda/dependency-graph-view.test.js) och för Codex-evidensen i [thread-metrics.test.mjs](../extensions/codex/test/thread-metrics.test.mjs). Kontrollera att Compact visar 30 av 40 direkta join-länkar och att Complete visar alla 40. En observerad join-cykel färgas i båda grafprojektionerna utan att markeras som JVM-bekräftad deadlock.

## Omgranskning av 2ad60ea · fyra blockerande regressioner

- **CPU och trådhistorik:** olika uttryckligt rapporterade runtime-buildar bryter processsegmentet och trådserien, även med matchande PID, JVM-ID och objekthash. Ändra andra buildraden i det verkliga CPU-exemplet till `28-beta+27-ea`: CPU-totalen är kvar, delta/procent och baseline saknas, intervallet är conflicting. Originalet ger fortfarande 99,912456 %. Saknad build är inte en konflikt i sig; saknade metadata får inte överbrygga två motstridiga kända buildar. Lika buildar bevisar inte processidentitet.
- **TLS:** en ensam `Produced ECDHE ClientKeyExchange handshake message` med samma JVM-tråd-ID före den riktiga JDK 27-klientloggen behålls med unknown. Den fullständiga efterföljande handskakningen är success och dess två KeyExchange-rader ligger på 136 och 172. En tidigare olöst ClientHello behåller det konservativa korrelationsskyddet.
- **GC:** ta bort raderna t.o.m. Using Shenandoah i default.txt. Raden Mode: generational är nu rad 17 och ska fortfarande ge generational, fyra händelser. Ett känt annat collector-namn får inte Shenandoah-metadata; en ny startup får inte ärva mode.
- **Tråddump:** byt main-trådens cpuTime=12000000 i jdk28-thread-join.txt till NaN, 1.5, tomt värde eller utanför signed long. Partial, fem trådar och två join-länkar; ackumulerad CPU okänd. 0 och -1 bevarar sina dokumenterade betydelser.

Kör de riktade testerna för TDA (inklusive identity och temporal), TLS sequence-model, GC parser samt Codex thread-metrics och plugin. Verifiera också byggd frontend och paketerad VS Code/Codex innan merge. Regressionerna ska köras mot samma commit; detta avsnitt är ett acceptanskontrakt, inte ett påstående om genomförd fullständig testmatris.

## Omgranskning av 5366415 · datum och två analysgränser

- Knowledge Base: behåll artikelns verifieringsdatum 2026-11-29. Browser-testet använder metadata för virtual-threads och kontrollerar även det globala reservdatumet för artiklar utan override.
- TLS: en tidigare grupp med både ServerKeyExchange och ClientKeyExchange utan avslut kan äga Finished som kommer efter nästa ClientHello. Båda grupperna ska vara unknown/ambiguous-thread; bevara källraderna 1–2 respektive 3–6. Codex visar även osäkra Finished-observationer på originalraderna 5–6. Undantaget för en ensam ClientKeyExchange gäller bara ett isolerat fragment och kräver en ny ordnad, riktningskompatibel hello/key-exchange-sekvens innan Finished kan stödja success. Detta är fortfarande trådbaserad korrelation, inte ett säkert anslutnings-ID.
- GC: sammanfoga default.txt och satb.txt, vardera beskuren från Mode-raden. Två separata segment, generational på rad 1 och satb på rad 10, fyra händelser och tre pauser per segment. En ny init-mode efter aktivitet eller en upprepad mode skiljer segmenten, även när uptime-reset är mindre än en sekund. Återanvänd aldrig föregående segments metadata. Ett känt inkompatibelt collector-namn vid initiering ska fortfarande inte få Shenandoah-läge.

Regressionstester: knowledge.spec.js (Pages, standalone, container), sequence-model.test.js, gc/parser.test.js och paketerade Codex plugin.test.mjs. Kör även de fyra tidigare reproduktionerna. Denna sektion beskriver acceptanskriterier, inte ett påstående att hela CI-matrisen har körts.

## Omgranskning av 10806ca · protokollspecifik TLS-korrelation och init-dubbletter

- **TLS:** En ensam ClientKeyExchange följs inte alltid av en full TLS 1.2-handskakning. För TLS 1.3 krävs en ny riktningskompatibel Hello-sekvens, rapporterad förhandlad/vald TLS 1.3 och EncryptedExtensions före första Finished eller terminalfel. För TLS 1.2 kan en rapporterad förhandlad/vald version tillsammans med ett matchande icke-tomt session-ID i ClientHello och ServerHello stödja en förkortad handskakning utan ClientKeyExchange; ett ticket-erbjudande eller TLS 1.3:s kompatibilitets-ID räcker inte. En full äldre handskakning behåller kontrollen av ClientKeyExchange. Vid osäkerhet bevaras unknown/ambiguous-thread. De två tidigare nyckelutbytesposterna får fortfarande inte tillskrivas nästa anslutning. Codex inkluderar orphanBoundaryEvidence med typ och fysiska källrader i de fall där det isolerade fragmentet kan skiljas från efterföljande handskakning. Se RFC 8446 §2 och RFC 5246 §7.3.
- **GC:** En byte-identisk direkt intilliggande Mode-rad under initiering utan GC-aktivitet är en dublett. Behåll första lägesraden och runtime-buildens källrad. Separata Mode-rader efter GC-aktivitet är fortfarande nya segment, även vid identiskt läge och kort uptime-skillnad. Originalets default.txt med duplicerad rad 23 ska ge ett segment, build 28-beta+26-ea på rad 7, generational på rad 23, fyra händelser och tre pauser. Sammanfogade Mode-utdrag från default och satb har fortfarande lägesrader 1/10.

Regressionsfall finns i sequence-model.test.js, gc/parser.test.js och paketerade Codex plugin.test.mjs. Prova samtliga klient/server-fixturer för Java 27 full TLS 1.2, återupptagen TLS 1.2, TLS 1.3 och certifikatfel, både med och utan isolerad rad. Dessa är acceptanskriterier och inte ett påstående om genomförd fullständig CI.

Utökad TLS-regressionstäckning: Java 11, 17, 21, 25 och 26 (kompakt klient/server) samt Java 27 expanderat klient/server-format, med en föregående isolerad ClientKeyExchange. Kontrollera både oförändrat utfall och fysiska källrader. En avklippt logg utan tillräcklig förhandlings- och fasinformation förblir avsiktligt osäker; de nya reglerna påstår inte att tråd-ID är ett anslutnings-ID.

Efter en ensam `ClientKeyExchange` gör en `EncryptedExtensions`-post före första `Finished` eller terminalfel den efterföljande korrelationen tvetydig om den förhandlade versionen är TLS 1.2. Utfallet förblir `unknown` med `ambiguous-thread` även vid matchande sessions-ID. En fullständig eller återupptagen TLS 1.2-handskakning med sammanhängande evidens kan fortfarande visa `success`. [Regressionstest](../frontend/test/tls/sequence-model.test.js#L315).
