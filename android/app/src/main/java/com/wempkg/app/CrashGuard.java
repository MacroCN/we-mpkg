package com.wempkg.app;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 崩溃兜底：把 Java 侧的未捕获异常写到 files/crash.log，
 * 下次启动时把它（连同 node.log 的尾巴）复制到下载目录，方便用户直接把文件发出来。
 *
 * 为什么要这个：安卓上 Node 是以 libnode 的形式跑在 App 进程里的，
 * 任何一处小异常都可能让「整个 App 突然闪退」，而用户端又拿不到 logcat。
 */
public final class CrashGuard {

    private static final String TAG = "wempkg";
    private static final String FILE = "crash.log";
    private static volatile boolean installed = false;

    private CrashGuard() {}

    public static void install(final Context ctx) {
        if (installed) return;
        installed = true;
        final Context app = ctx.getApplicationContext();
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override public void uncaughtException(Thread t, Throwable e) {
                append(app, t, e);
                if (prev != null) prev.uncaughtException(t, e);
            }
        });
    }

    static void append(Context ctx, Thread t, Throwable e) {
        try {
            StringWriter sw = new StringWriter();
            e.printStackTrace(new PrintWriter(sw));
            String stamp = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(new Date());
            String text = "=== " + stamp + "  thread=" + (t == null ? "?" : t.getName()) + " ===\n" + sw + "\n";
            try (FileOutputStream out = new FileOutputStream(new File(ctx.getFilesDir(), FILE), true)) {
                out.write(text.getBytes("UTF-8"));
            }
        } catch (Throwable ignore) { /* 兜底逻辑自己不能再抛 */ }
    }

    /**
     * 取上次崩溃的日志并清掉（避免每次启动都重复提示同一份旧崩溃）。
     * 没有崩溃过就返回空串。
     *
     * 注意：这里用 delete 而不是 rename。renameTo 在目标已存在时直接返回 false
     * （它不覆盖），以前那种写法会让 crash.log 永远留在原地，之后每次启动都把
     * 同一份历史崩溃当成"新崩溃"再导出一次。
     */
    public static String takeLast(Context ctx) {
        File f = new File(ctx.getFilesDir(), FILE);
        if (!f.isFile() || f.length() == 0) return "";
        String text = readText(f);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
        if (f.exists()) {
            // 删不掉（极少见）至少改名留一份，别让同一份日志被反复读
            File prev = new File(ctx.getFilesDir(), FILE + ".prev");
            //noinspection ResultOfMethodCallIgnored
            prev.delete();
            //noinspection ResultOfMethodCallIgnored
            f.renameTo(prev);
        }
        return text;
    }

    /**
     * 读文本文件，只保留末尾 maxBytes（默认 64KB）。
     *
     * 以前是整份 readFile 进 StringBuilder 再截断；node.log 是原生层以 append 打开的、
     * 不会轮转，用久了可能几十 MB，在全量读的情况下会在主线程上把启动拖慢。
     * 这里改成随机访问、直接从尾部读固定字节。
     */
    public static String readText(File f) {
        return readText(f, 65536);
    }

    public static String readText(File f, int maxBytes) {
        if (f == null || !f.isFile()) return "";
        if (maxBytes <= 0) maxBytes = 4096;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
            long len = raf.length();
            long from = Math.max(0, len - maxBytes);
            raf.seek(from);
            byte[] buf = new byte[(int) (len - from)];
            raf.readFully(buf);
            String s = new String(buf, "UTF-8");
            if (from > 0) {
                // 从中间截断可能切在半个多字节字符上，丢掉第一行的残片
                int nl = s.indexOf('\n');
                if (nl >= 0) s = s.substring(nl + 1);
            }
            return s;
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * 把内容写到用户能拿到的地方：优先公共下载目录，
     * 没给「所有文件访问」时退回应用专属外部目录（文件管理器里也能看到）。
     */
    public static String export(Context ctx, String name, String content) {
        try {
            File dir = android.os.Environment
                    .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS);
            File target = new File(dir, name);
            try (FileOutputStream out = new FileOutputStream(target)) {
                out.write(content.getBytes("UTF-8"));
            }
            Log.i(TAG, "crash report written: " + target.getAbsolutePath());
            return target.getAbsolutePath();
        } catch (Throwable t) {
            Log.w(TAG, "write public downloads failed: " + t.getMessage());
        }
        try {
            File ext = ctx.getExternalFilesDir(null);
            if (ext != null) {
                File target = new File(ext, name);
                try (FileOutputStream out = new FileOutputStream(target)) {
                    out.write(content.getBytes("UTF-8"));
                }
                return target.getAbsolutePath();
            }
        } catch (Throwable ignore) { /* 放弃 */ }
        return null;
    }
}
