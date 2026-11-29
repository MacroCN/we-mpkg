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
     * 取上次崩溃的日志并挪走（避免每次启动都重复提示）。
     * 没有崩溃过就返回空串。
     */
    public static String takeLast(Context ctx) {
        File f = new File(ctx.getFilesDir(), FILE);
        if (!f.isFile() || f.length() == 0) return "";
        String text = readText(f);
        //noinspection ResultOfMethodCallIgnored
        f.renameTo(new File(ctx.getFilesDir(), FILE + ".prev"));
        return text;
    }

    /** 读一个文本文件（最多保留末尾 64KB，日志大了也要能发出来） */
    public static String readText(File f) {
        if (f == null || !f.isFile()) return "";
        StringBuilder sb = new StringBuilder();
        try (FileInputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) sb.append(new String(buf, 0, n, "UTF-8"));
        } catch (Throwable ignore) { /* 读不到就算了 */ }
        String s = sb.toString();
        return s.length() > 65536 ? s.substring(s.length() - 65536) : s;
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
