import com.sun.management.HotSpotDiagnosticMXBean;
import java.io.File;
import java.lang.management.ManagementFactory;
import java.lang.management.ThreadMXBean;
import java.util.ArrayList;
import java.util.List;

/**
 * Stops the JVM for GC and for other work, and delays some stops on purpose.
 * Run it with one argument, a new heap dump file (about 60 MB):
 * java -Xms256m -Xmx256m -XX:+UseG1GC -XX:LoopStripMiningIter=0 -XX:-UseCountedLoopSafepoints
 *      -Xlog:gc,safepoint:file=out.log:uptime,level,tags SafepointSample.java heap.hprof
 */
public class SafepointSample {
    static volatile long sink;
    static final List<Object> live = new ArrayList<>();

    /** Without safepoint checks, a thread in this loop cannot stop until the loop ends. */
    static long loopWithoutChecks(int rounds) {
        long sum = 1;
        for (int i = 1; i < rounds; i++) sum = sum * 31 + (sum ^ i) / i;
        return sum;
    }

    public static void main(String[] args) throws Exception {
        ThreadMXBean threads = ManagementFactory.getThreadMXBean();
        for (int i = 0; i < 1_500_000; i++) live.add(new int[] { i });
        for (int i = 0; i < 20; i++) sink = loopWithoutChecks(100_000);

        threads.dumpAllThreads(true, true);
        threads.findDeadlockedThreads();

        for (int round = 0; round < 2; round++) {
            Thread slow = new Thread(() -> sink = loopWithoutChecks(120_000_000), "slow-to-stop");
            slow.start();
            Thread.sleep(100);
            if (round == 0) threads.dumpAllThreads(true, true); else System.gc();
            slow.join();
        }

        ManagementFactory.getPlatformMXBean(HotSpotDiagnosticMXBean.class).dumpHeap(new File(args[0]).getPath(), true);
    }
}
