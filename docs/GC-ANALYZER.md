# Garbage Collection Log Analyzer

Open **Garbage collection** from JvmScope's tool navigation, or run **JvmScope:
Open Java Garbage Collection Log Analyzer** in VS Code. The VS Code sidebar,
editor title and file context menu also expose GC analysis.

Drop one UTF-8 or UTF-16 `.log`/`.txt` file, choose **Open GC log**, or **Load sample**.
Select a different real collector example next to Load sample. Parsing runs in a
cancelable local worker; no log is uploaded. GC analysis does not invoke AI.

## Reading the view

- **Summary:** describes all analyzed records in the selected JVM segment, even
  when the chart is zoomed. Pause-budget results and memory-pressure indicators
  remain separate; a short pause is not proof of healthy memory behavior. Expand
  the summary for interpretation notes. Metrics always cover the whole segment;
  the timeline heading identifies the currently visible interval and event count.
- **Heap:** dots mark recorded total-heap bytes before/after collections. Dashed
  links between collections are visual guides, not continuous measurements. Reported capacity is not
  necessarily `-Xmx`; ZGC percentages are not converted to an invented capacity.
- **Pauses:** completed stop-the-world phases. Max and nearest-rank p95 use these
  durations only. The graph auto-scales independently of the pause budget.
  Pause bars retain their own color; separate diamonds show review severity.
- **Why the JVM stopped:** shown when the log has safepoint lines. The JVM stops all
  application threads for GC and for other work, such as thread dumps and heap
  dumps. The table groups the stops by reason, with their number, total time,
  longest stop and longest time to reach a safepoint. Choose a reason to zoom to
  its longest stop. A GC pause and the stop around it are one stop and count once.
  The pause metrics still cover GC pauses only.
- **Time to reach a safepoint:** how long the threads needed to stop, before the
  JVM could begin its work. A lighter bar around a GC pause shows that the whole
  stop was longer. The details list each part that the Java version logs.
- **Concurrent work / cycles and stalls:** separate from stop-the-world pauses.
  A ZGC allocation or relocation stall affects the waiting thread; it is not a
  global pause.
- **Tooltips:** hover or focus an event for time, duration, heap values and
  review reasons. Escape dismisses the tooltip; click or Enter opens the
  event inspector. Log evidence is expandable and remains copyable.
- **Annotations:** numbered source-backed review points. Nearby annotations
  share a labelled findings badge. Click or Enter opens details immediately;
  for a cluster, switch between its findings inside the detail panel. Click a
  numbered chart marker, a review diamond, a list entry or an event
  to see its duration, heap values, rule explanation and exact physical log lines.
  In VS Code, imported sources can be opened at those lines, with existing stale
  source protection. Samples and dropped browser files have copyable evidence.
- **Opening a finding:** a click in any findings list, numbered marker or event
  row zooms to it and marks its place with a labelled band. A JVM line without a
  timestamp is placed by line order, between the GC events around it; no exact
  time is invented. A failure after the last recorded event is marked at the edge.
  Full range shows the same mark in the whole capture. Clicking an ordinary
  chart mark never changes the visible interval.
- **Around a finding:** the row above the chart gives its time and how far into
  the JVM segment it is. Other findings close in time are listed with their
  distance, from the end of one to the start of the next. The limit is stated and
  is shorter for short captures. For a line without a timestamp the distance is a
  minimum, or only its order in the log. **Show other findings** frames them all,
  and − / + changes the interval in steps around the marked finding. Close in
  time does not prove a shared cause.
- **Time overview / Zoom to event / Full range:** inspect a region without discarding
  the capture. Event zoom frames nearby events using their actual spacing;
  large gaps are not compressed on the time axis. The searchable, paginated
  event table retains all parsed events.
  The chart uses bounded representative marks for dense logs. The small pause
  overview always covers the entire segment. Drag its handles to resize the
  interval or drag the selected window to move it; the controls also support
  keyboard navigation. Left/right arrows move the focused window, Home/End move
  it to a boundary. Hide details expands the timeline; selecting a chart event
  reopens the inspector.
- **View all findings:** opens a paginated list of every finding in the selected
  segment, including standalone JVM signals. The three chart annotations are
  a compact selection, not the complete list. Signal descriptions explain the
  recorded cause; expand Original JVM message to inspect the unchanged evidence.

The initial pause budget is **200 ms**, a user-changeable review threshold, not a
JVM correctness rule. High occupancy (at least 90% of recorded capacity), full or
degenerated collections and explicit collector-pressure signals are explained
separately. For ZGC, the rule uses the percentage that the log records. An
evacuation failure caused only by regions pinned by native code (`Pinned`,
Java 22+) is normal and gets no marker. `GC Overhead Limit exceeded too often`
(Parallel and G1, JDK 26+) is critical: by default, GC took more than 98% of the
time and less than 2% of the heap was free, five collections in a row. The JVM
gives up an allocation. The `OutOfMemoryError` that follows is not written to the
GC log. Debug lines with the current GC time are not a reached limit. Explicit
`System.gc()` full collections are informational. The same budget applies to whole
JVM stops: a time to reach a safepoint above it, or a stop above it without such a
GC pause inside, gets a marker. Ordinary `Allocation Failure`
triggers do not imply OOM or a memory leak.

Observed pause share is the union of timed GC pause intervals divided by the
first-to-last observed event window. It is **not** GC CPU, whole-JVM uptime,
application throughput, all safepoints, or request latency. The share for all JVM
stops is in **Why the JVM stopped**. A short capture may
give an unrepresentative p95/share. Missing values remain unknown.

The summary names critical signals and points to other JVM segments that also
need review. Signals from a JVM that never completed a GC phase belong to no
selectable segment; they are listed under capture coverage.

The selected JVM segment shows its full build and Shenandoah mode when its
initialization records supply them. Use the cited lines to verify `generational`
or `satb`. A cropped file may start after JVM initialization. In that case the
mode can remain unknown. [JDK 17 and 28 EA evidence](JVMSCOPE-EVOLVE-JDK28.md).

## Compatibility and limits

Sun/OpenJDK **HotSpot**: legacy Java 8 and unified Java 9–27 logging. Tested
collector families: Serial, Parallel, G1, historical CMS, ZGC and Shenandoah.
Availability varies by release/build. OpenJ9/IBM formats are not supported.
GC log text is implementation output, not a format defined by the Java language
specification. Consult the in-app **GC guide** for capture recipes and sources.

One file up to 64 MiB and 200,000 parsed events. Reaching the event limit produces
a partial-analysis warning. Incomplete/interleaved legacy records without a
reliable duration are skipped with a coverage warning. Missing timestamps keep
events in the table but not on the timeline. Unified records are also read
without tags or other decorations, and after a Kubernetes, Docker or Compose
line prefix. That prefix is collection time and is never used as JVM time. Java version is shown only when
present in recorded metadata. Restart/startup evidence separates JVM segments;
arbitrary concatenated files without such evidence cannot reliably be separated.
Rotation gaps and missing log lines cannot be reconstructed.

### Safepoint lines

| Java | Logged for each stop | Reason |
| --- | --- | --- |
| 8 (`-XX:+PrintGCApplicationStoppedTime`) | whole stop, time to stop | not logged |
| 9–10 | whole stop, time to stop | not logged |
| 11–12 | whole stop, time to stop | on a separate line |
| 13 and later | whole stop, reaching, at safepoint; some releases also cleanup, leaving and thread counts | on the same line |

HotSpot writes the line right after the stop, so the GC pauses recorded since the
previous one happened inside it. They are matched by line order. Time only rules out
a pause that is longer than the stop or more than a second away from it. Tests check
this against every real Java 9–27 capture in `testdata/gc-logs/`. The Java 8
format is taken from the OpenJDK 8 source and tested with constructed lines, not
with a real capture. `safepoint+stats` tables are not read.

## Multi-day captures

Elapsed time is not limited to one day. Uptime labels include days and wall-clock
evidence retains the UTC calendar date. The existing 64 MiB / 200,000-event
limits still apply; exceeding the event count produces partial results.
Rotated files must be ordered and combined externally, within the input limit.
A synthetic three-day, 100,000-event regression tests scale and late findings;
it is not a production benchmark or a real multi-day JVM capture.

## Reproducible verification

`testdata/gc-logs/` contains actual isolated JVM workload captures for every major
release 8–27, with exact builds, launch arguments, hashes and independent MXBean
observations. Eight examples remain plain `.log`; other regression fixtures are
losslessly gzip-compressed. Tests verify hashes of decompressed original bytes.

```sh
npm ci --prefix frontend
npm run test:gc --prefix frontend
npm run build --prefix extensions/vscode
frontend/node_modules/.bin/playwright test --config extensions/vscode/test/playwright.config.mjs --grep 'GC '
```

Regenerate with `node scripts/capture-gc.mjs 8,11,17,21,25,26,27`, or provide all
majors 8–27. Linux x64, Node 24, curl and tar are required; the script downloads
Zulu HotSpot runtimes from the Foojay catalog, checks provided archive checksums,
and caches them under `.run/gc-runtimes`. Run Java 8 first on a new cache so a JDK
compiler is available. The workload compiles for Java 8 and runs in isolated
32 MiB child JVMs with a 45-second limit per collector. It deliberately reaches
allocation pressure and catches its own OOME; never run it inside an application.

Failed/unsupported collector runs are recorded, not counted as successful tests.
Replay does not need downloads or Java installed. Tests cover real output,
independent Serial/Parallel MXBean counts, start/end pairing, source coordinates,
concurrent-vs-pause semantics, restarts, truncated input, malformed files, filters,
source navigation, drag/drop, keyboard access and four live VS Code themes.

These stress captures test correctness and compatibility, not production GC
performance or tuning recommendations.
