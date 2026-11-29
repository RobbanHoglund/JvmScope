import com.sun.management.HotSpotDiagnosticMXBean;
import com.sun.management.HotSpotDiagnosticMXBean.ThreadDumpFormat;
import java.lang.management.ManagementFactory;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.CountDownLatch;

/** Capture only this process. Supply a fresh output directory to preserve previous recordings. */
class CaptureFileDumpCpu {
    private static volatile long progress;

    public static void main(String[] args) throws Exception {
        if (args.length != 1) throw new IllegalArgumentException("Supply a new output directory");
        Path directory = Files.createDirectory(Path.of(args[0]).toAbsolutePath());
        HotSpotDiagnosticMXBean vm = ManagementFactory.getPlatformMXBean(HotSpotDiagnosticMXBean.class);
        var ready = new CountDownLatch(2);
        var release = new CountDownLatch(1);
        Thread worker = Thread.ofPlatform().name("example-cpu-worker").start(() -> {
            ready.countDown();
            while (!Thread.currentThread().isInterrupted()) progress++;
        });
        Thread waiting = Thread.ofVirtual().name("example-\"quoted\"-virtual").start(() -> {
            ready.countDown();
            try {
                release.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        try {
            ready.await();
            vm.dumpThreads(directory.resolve("first.txt").toString(), ThreadDumpFormat.TEXT_PLAIN);
            Thread.sleep(1500);
            vm.dumpThreads(directory.resolve("second.txt").toString(), ThreadDumpFormat.TEXT_PLAIN);
            vm.dumpThreads(directory.resolve("dump.json").toString(), ThreadDumpFormat.JSON);
        } finally {
            worker.interrupt();
            release.countDown();
            worker.join();
            waiting.join();
        }
    }
}
