package com.wempkg.app;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Rational;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.ui.PlayerView;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 原生播放页（Media3 / ExoPlayer）。
 *
 * 为什么单独做一个 Activity：全屏、横竖屏、后台、系统画中画（PiP）都是「窗口级」的事，
 * 交给系统和一个独立 Activity 最省心 —— 这也是之前 WebView 播放器一直踩坑的地方：
 * 方向锁在 MainActivity 上、弹层里拆 iframe 没人解锁、悬浮窗还要自己申请 SYSTEM_ALERT_WINDOW。
 *
 * 取流仍然走本地/远端的 /api/play/video?id=…（边下边播 + Range 都还是服务端那套），
 * 这里只负责「播 + 控件 + 手势 + 全屏 + 画中画」。
 *
 * 解码策略（2.5.19）：
 *   1. 硬解优先：Media3 默认先拿 MediaCodec 硬件解码；
 *   2. 软解回退：setEnableDecoderFallback(true)，硬件解不了就换同平台的软解（c2/androidx 软件解码器）；
 *   3. ffmpeg 音频兜底：扩展渲染器模式常开（EXTENSION_RENDERER_MODE_ON），一旦带 FFmpeg 解码扩展
 *      就自动参与音频解码；扩展没带的情况下静默忽略。真解不了时，画面静音继续播，
 *      声音改走服务端 ffmpeg 抽出来的 AAC（/api/play/audio?id=…）。
 */
public class PlayerActivity extends Activity {

    private static final int SEEK_STEP_MS = 10 * 1000;      // 双击左右各 10 秒
    private static final long LONG_PRESS_SPEED = 3L;        // 长按 3×
    private static final int AUDIO_POLL_INTERVAL_MS = 2500;
    private static final int AUDIO_POLL_MAX_TIMES = 16;     // 约 40 秒还没抽好就放弃（只留画面）

    private ExoPlayer player;
    private PlayerView view;
    private FrameLayout root;
    private TextView pipBtn;
    private TextView hud;

    private DefaultTrackSelector trackSelector;
    private GestureDetector gestures;

    private String audioUrl;
    private boolean audioFallbackStarted;
    private boolean audioDisabled;
    private int audioPollTries;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private ExoPlayer audioPlayer;
    private float baseBrightness = -1f;
    private int baseVolume = -1;
    private float dragBrightness = 1f;
    private int dragVolume = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.BLACK));

        Intent it = getIntent();
        String url = it != null ? it.getStringExtra("url") : null;
        long startAt = it != null ? Math.max(0, it.getLongExtra("t", 0)) : 0;
        audioUrl = it != null ? it.getStringExtra("audio") : null;
        if (url == null || url.trim().isEmpty()) {
            Toast.makeText(this, "没有播放地址", Toast.LENGTH_SHORT).show();
            finish();
            return;
        }
        if (audioUrl != null && audioUrl.trim().isEmpty()) audioUrl = null;

        applyImmersive();

        view = new PlayerView(this);
        view.setBackgroundColor(Color.BLACK);
        view.setUseController(true);
        view.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING);
        view.setControllerShowTimeoutMs(2500);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        root.addView(view, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        pipBtn = buildPipButton();
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.TOP | Gravity.END;
        lp.topMargin = dp(14);
        lp.rightMargin = dp(14);
        root.addView(pipBtn, lp);
        root.setClipChildren(false);
        setContentView(root);
        pipBtn.bringToFront();

        // 先交给系统，拿到视频宽高后再按比例锁（跟网页版播放器同一套规则：竖视频锁竖、横视频锁横）
        try { setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR); } catch (Throwable ignore) { }

        DefaultRenderersFactory renderers = new DefaultRenderersFactory(this)
                // 有 FFmpeg 解码扩展就让它参与（音频兜底），没有就静默忽略
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON)
                // 硬解失败自动回退软解，不用用户干预
                .setEnableDecoderFallback(true);
        trackSelector = new DefaultTrackSelector(this);
        player = new ExoPlayer.Builder(this, renderers)
                .setTrackSelector(trackSelector)
                .build();
        view.setPlayer(player);
        player.addListener(new Player.Listener() {
            @Override
            public void onVideoSizeChanged(VideoSize size) {
                if (size.width <= 0 || size.height <= 0) return;
                try {
                    setRequestedOrientation(size.height > size.width
                            ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
                            : ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                } catch (Throwable ignore) { /* 个别设备不支持 */ }
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                if (handleAudioDecodeFailure(error)) return;
                String msg = error == null ? "播放失败" : error.getMessage();
                Toast.makeText(PlayerActivity.this, "播放失败：" + msg, Toast.LENGTH_LONG).show();
            }
        });
        player.setMediaItem(MediaItem.fromUri(url.trim()));
        player.setPlayWhenReady(true);
        if (startAt > 0) player.seekTo(startAt * 1000L);
        player.prepare();

        applyGestures();
    }

    // ---------------- 手势（经典播放器那一套） ----------------
    // 单击：唤出 / 隐藏控件（PlayerView 官方控件自带这个行为，这里不抢事件）；
    // 双击左/右半屏：后退 / 快进 10 秒；
    // 上下滑动：左半屏调亮度、右半屏调音量，上滑变大、下滑变小；
    // 长按：3× 倍速，松手恢复。
    //
    // 方向跟随视频：所有判定都用「当前 view 的宽高 + 触摸点在该 view 内的坐标」，
    // Activity 会按视频比例转横/竖，view 跟着窗口一起转，
    // 所以横屏时左右半屏、上下滑动仍然是眼睛看到的左右和上下，不会错位。

    private void applyGestures() {
        AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (am != null) baseVolume = am.getStreamVolume(AudioManager.STREAM_MUSIC);
        baseBrightness = getWindow().getAttributes().screenBrightness;

        gestures = new GestureDetector(this, new GestureDetector.SimpleOnGestureListener() {
            @Override
            public boolean onDown(MotionEvent e) { return true; }

            @Override
            public boolean onDoubleTap(MotionEvent e) {
                if (player == null) return false;
                long pos = player.getCurrentPosition();
                long dur = player.getDuration();
                // 半屏判定看当前 view 宽度：横屏时 view 宽 = 屏幕长边，切的是「左一半 / 右一半」
                long delta = e.getX() < view.getWidth() / 2f ? -SEEK_STEP_MS : SEEK_STEP_MS;
                long target = Math.max(0, pos + delta);
                if (dur > 0) target = Math.min(target, dur);
                player.seekTo(target);
                showHud(delta > 0 ? "快进 10 秒" : "后退 10 秒");
                return false;
            }

            @Override
            public void onLongPress(MotionEvent e) {
                if (player == null) return;
                player.setPlaybackSpeed(LONG_PRESS_SPEED);
                showHud("3× 倍速");
            }

            @Override
            public boolean onScroll(MotionEvent down, MotionEvent cur, float dx, float dy) {
                if (down == null || cur == null) return false;
                float dxTotal = cur.getX() - down.getX();
                float dyTotal = cur.getY() - down.getY();
                // 只认纵向滑动：横向留给进度条，且要够长才生效
                if (Math.abs(dyTotal) < dp(24)) return false;
                if (Math.abs(dyTotal) < Math.abs(dxTotal)) return false;
                // 半屏按当前 view 宽度算（竖屏窄、横屏宽，跟着视频方向走）
                boolean leftSide = down.getX() < view.getWidth() / 2f;
                float ratio = -dyTotal / Math.max(1f, view.getHeight());   // 上滑为正
                if (leftSide) {
                    float v = Math.max(0.05f, Math.min(1f, dragBrightness + ratio));
                    applyBrightness(v);
                    showHud("亮度 " + Math.round(v * 100) + "%");
                } else {
                    AudioManager audio = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                    if (audio != null) {
                        int max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
                        int v = Math.max(0, Math.min(max, Math.round(dragVolume + ratio * max)));
                        audio.setStreamVolume(AudioManager.STREAM_MUSIC, v, 0);
                        showHud("音量 " + Math.round(v * 100f / Math.max(1, max)) + "%");
                    }
                }
                return false;
            }
        });

        // 关键：这里只「旁听」，永远 return false —— 手势不能把事件吞掉，
        // 否则 PlayerView 自己的控件（播放键、进度条、倍速）一个都点不动。
        view.setOnTouchListener((v, ev) -> {
            if (ev.getAction() == MotionEvent.ACTION_DOWN) {
                // 记录按下瞬间的亮度和音量，滑动时在这个基准上按位移比例加减，
                // 不能用每帧的累计值反复叠加，否则手指一动直接冲到最大/最小。
                try { dragBrightness = getWindow().getAttributes().screenBrightness; } catch (Throwable ignore) { }
                if (dragBrightness < 0f) dragBrightness = 1f;
                AudioManager am2 = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                dragVolume = am2 != null ? am2.getStreamVolume(AudioManager.STREAM_MUSIC) : baseVolume;
            }
            gestures.onTouchEvent(ev);
            if (ev.getAction() == MotionEvent.ACTION_UP || ev.getAction() == MotionEvent.ACTION_CANCEL) {
                // 长按松手 / 滑动结束：倍速和亮度都回到正常值
                if (player != null && player.getPlaybackParameters().speed != 1f) {
                    player.setPlaybackSpeed(1f);
                }
                try {
                    WindowManager.LayoutParams attrs = getWindow().getAttributes();
                    if (attrs.screenBrightness >= 0f) {
                        attrs.screenBrightness = baseBrightness;   // -1 表示「跟系统走」
                        getWindow().setAttributes(attrs);
                    }
                } catch (Throwable ignore) { /* ignore */ }
                hideHudSoon();
            }
            return false;
        });
    }

    private void applyBrightness(float v) {
        try {
            WindowManager.LayoutParams attrs = getWindow().getAttributes();
            attrs.screenBrightness = Math.max(0.05f, Math.min(1f, v));
            getWindow().setAttributes(attrs);
        } catch (Throwable ignore) { /* ignore */ }
    }

    /** 手势反馈：屏幕中间一个小胶囊，显示「亮度 60%」「音量 40%」「快进 10 秒」 */
    private void showHud(String text) {
        if (root == null) return;
        if (hud == null) {
            hud = new TextView(this);
            hud.setTextColor(Color.WHITE);
            hud.setTextSize(14);
            hud.setGravity(Gravity.CENTER);
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(0xCC1B1B1B);
            bg.setCornerRadius(dp(12));
            hud.setBackground(bg);
            hud.setPadding(dp(16), dp(9), dp(16), dp(9));
            // 不参与点击，避免挡住画面上的触摸
            hud.setClickable(false);
            hud.setFocusable(false);
            hud.setEnabled(false);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
            lp.gravity = Gravity.CENTER;
            root.addView(hud, lp);
        }
        hud.setText(text);
        hud.setVisibility(View.VISIBLE);
        hud.bringToFront();
        handler.removeCallbacks(hudHide);
        handler.postDelayed(hudHide, 700);
    }

    private final Runnable hudHide = () -> {
        if (hud != null) hud.setVisibility(View.GONE);
    };

    private void hideHudSoon() {
        handler.removeCallbacks(hudHide);
        handler.postDelayed(hudHide, 700);
    }

    // ---------------- 画中画 ----------------

    private TextView buildPipButton() {
        TextView b = new TextView(this);
        b.setText("小窗");
        b.setTextColor(Color.WHITE);
        b.setTextSize(13);
        b.setGravity(Gravity.CENTER);
        b.setPadding(dp(14), dp(9), dp(14), dp(9));
        b.setMinWidth(dp(60));
        b.setMinHeight(dp(36));
        // 圆角 + 半透明底：压在画面上也要看得清
        android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(0xCC1B1B1B);
        bg.setCornerRadius(dp(18));
        bg.setStroke(dp(1), 0x66FFFFFF);
        b.setBackground(bg);
        b.setElevation(dp(8));
        b.setOnClickListener(v -> enterPip());
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    /** 显式「切小窗」：不用等按 Home，直接进系统画中画 */
    private void enterPip() {
        if (Build.VERSION.SDK_INT < 26) {
            Toast.makeText(this, "当前系统不支持小窗", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            int w = player != null ? player.getVideoSize().width : 0;
            int h = player != null ? player.getVideoSize().height : 0;
            if (w <= 0 || h <= 0) { w = 16; h = 9; }
            PictureInPictureParams params = new PictureInPictureParams.Builder()
                    .setAspectRatio(new Rational(w, h))
                    .build();
            enterPictureInPictureMode(params);
        } catch (Throwable e) {
            Toast.makeText(this, "进小窗失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    /** 全屏播放：藏掉状态栏和导航栏，跟网页版「全屏」的观感对齐 */
    private void applyImmersive() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                getWindow().setDecorFitsSystemWindows(false);
                WindowInsetsController c = getWindow().getInsetsController();
                if (c != null) {
                    c.hide(WindowInsets.Type.systemBars());
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                }
            } else {
                getWindow().getDecorView().setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
            }
        } catch (Throwable ignore) { /* 老设备兜底 */ }
    }

    /** 用户按 Home / 切到别的应用：自动进系统画中画，替代自绘悬浮窗（不需要悬浮窗权限） */
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (Build.VERSION.SDK_INT < 26) return;
        if (isInPictureInPictureMode()) return;
        try {
            int w = player != null ? player.getVideoSize().width : 0;
            int h = player != null ? player.getVideoSize().height : 0;
            if (w <= 0 || h <= 0) { w = 16; h = 9; }
            PictureInPictureParams params = new PictureInPictureParams.Builder()
                    .setAspectRatio(new Rational(w, h))
                    .build();
            enterPictureInPictureMode(params);
        } catch (Throwable ignore) { /* 机型不支持就算了 */ }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPip, Configuration config) {
        super.onPictureInPictureModeChanged(inPip, config);
        if (view != null) view.setUseController(!inPip);   // 画中画里不要控件，只留画面
        if (pipBtn != null) pipBtn.setVisibility(inPip ? View.GONE : View.VISIBLE);
    }

    // ---------------- ffmpeg 音频兜底 ----------------
    // 平台解不了这条音轨时：把音轨关掉让画面继续（静音），同时轮询服务端抽好的 AAC，
    // 就绪后挂第二个「只有音频」的播放器，位置对齐画面。

    private boolean isAudioError(PlaybackException error) {
        if (error == null) return false;
        int code = error.errorCode;
        return code == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
                || code == PlaybackException.ERROR_CODE_DECODING_FAILED
                || code == PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED
                || code == PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED;
    }

    private boolean handleAudioDecodeFailure(PlaybackException error) {
        if (audioUrl == null || audioFallbackStarted || audioDisabled) return false;
        if (!isAudioError(error)) return false;
        audioFallbackStarted = true;
        long pos = player != null ? player.getCurrentPosition() : 0;
        // 关掉音轨重新准备：画面接着播，只是没声音
        try {
            audioDisabled = true;
            if (trackSelector != null) {
                trackSelector.setParameters(trackSelector.buildUponParameters()
                        .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, true));
            }
            player.setVolume(0f);
            player.prepare();
            player.seekTo(pos);
            player.setPlayWhenReady(true);
        } catch (Throwable ignore) { /* ignore */ }
        Toast.makeText(this, "音轨平台解不了，画面静音播放中，正在准备 ffmpeg 音轨…", Toast.LENGTH_LONG).show();
        audioPollTries = 0;
        pollAudioFallback();
        return true;
    }

    private void pollAudioFallback() {
        if (audioFallbackStarted && audioPlayer != null) return;
        if (audioPollTries >= AUDIO_POLL_MAX_TIMES) {
            Toast.makeText(this, "音轨没准备好，先静音看画面", Toast.LENGTH_SHORT).show();
            return;
        }
        audioPollTries++;
        new Thread(() -> {
            boolean ok = probeReady(audioUrl);
            handler.post(() -> {
                if (ok) startAudioFallbackPlayer();
                else handler.postDelayed(this::pollAudioFallback, AUDIO_POLL_INTERVAL_MS);
            });
        }, "wem-audio-probe").start();
    }

    /** 用 0-1 字节的 Range 探一下：200/206 说明 m4a 已经抽好了，202 说明还在准备 */
    private boolean probeReady(String url) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Range", "bytes=0-1");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            int code = conn.getResponseCode();
            InputStream in = code == 200 || code == 206 ? conn.getInputStream() : conn.getErrorStream();
            if (in != null) { try { in.close(); } catch (Throwable ignore) { } }
            return code == 200 || code == 206;
        } catch (Throwable e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void startAudioFallbackPlayer() {
        if (player == null) return;
        try {
            long pos = player.getCurrentPosition();
            audioPlayer = new ExoPlayer.Builder(this).build();
            audioPlayer.setMediaItem(MediaItem.fromUri(audioUrl));
            audioPlayer.setPlayWhenReady(player.getPlayWhenReady());
            audioPlayer.seekTo(pos);
            audioPlayer.prepare();
            // 画面在拖进度时会跟音频错位：画面每次 seek 之后对齐一次
            Toast.makeText(this, "ffmpeg 音轨已接上", Toast.LENGTH_SHORT).show();
        } catch (Throwable e) {
            Toast.makeText(this, "音轨接通失败：" + e.getMessage(), Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (audioPlayer != null) {
            try { audioPlayer.release(); } catch (Throwable ignore) { }
            audioPlayer = null;
        }
        if (player != null) {
            try { player.release(); } catch (Throwable ignore) { }
            player = null;
        }
        if (view != null) view.setPlayer(null);
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        finish();   // 独立 Activity：退出即回到主页，方向跟着主页自己管，不会再卡横屏
    }
}
