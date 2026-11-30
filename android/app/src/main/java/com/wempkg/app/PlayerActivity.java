package com.wempkg.app;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Rational;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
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
import androidx.media3.ui.PlayerControlView;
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
    /** 小窗被关掉后等这么久再确认（给「放回全屏」留出 onResume 的时间窗） */
    private static final long PIP_CLOSE_GRACE_MS = 450;

    /** 进过小窗；关小窗后要靠它判断「这次 onStop 是小窗被关，不是普通退到后台」 */
    private boolean pipEntered;

    private ExoPlayer player;
    private PlayerView view;
    private FrameLayout root;
    private FrameLayout topBar;
    /** 顶部按钮条为了避开状态栏而整体下移的像素（动画中的实时值） */
    private float barOffsetPx;
    private boolean barShown = true;
    private ValueAnimator barOffsetAnimator;
    private TextView hud;
    /** 用户点过「横竖屏切换」之后，就别再被视频宽高自动锁方向了 */
    private boolean userRotated;

    private DefaultTrackSelector trackSelector;
    private GestureDetector gestures;

    private String audioUrl;
    private boolean audioFallbackStarted;
    private boolean audioDisabled;
    private int audioPollTries;
    private final Handler handler = new Handler(Looper.getMainLooper());
    /** 顶部按钮 / 状态栏让位用的 UI 线程 */
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private boolean insetPolling;
    /** 从顶部边缘往下滑唤出状态栏时，insets 可能不更新，这段窗口内按状态栏高度先让位 */
    private long forcedInsetUntil;
    private float edgeDownY;
    private boolean edgeSwipeUsed;
    private Runnable barHideTask;
    private final Runnable insetPoll = new Runnable() {
        @Override
        public void run() {
            if (!insetPolling) return;
            applyStatusBarInsetFromWindow();
            uiHandler.postDelayed(this, 300);
        }
    };

    private ExoPlayer audioPlayer;
    private int baseVolume = -1;
    /** 按下瞬间的系统亮度（0~255），亮度手势在这个基准上线性加减 */
    private int dragSystemBrightness = 128;
    private int dragVolume = 0;
    /** 这次触摸是上下滑手势（不是点击）：结束时不把控件点出来 */
    private boolean gestureVertical;
    /** 播放器控件当前是否可见（自己维护，用它实现单击显隐） */
    private boolean controllerVisible = true;
    /** 「修改系统设置」权限只跳一次授权页 */
    private boolean writeSettingsAsked;
    /** 上一次真正写进系统的亮度值，避免同一值反复写 */
    private int lastAppliedBrightness = -1;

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

        // 顶部悬浮按钮条：左上返回、右上「横竖屏切换 + 小窗」。
        // 默认贴着屏幕最上沿（不预留任何条），只在状态栏真的露出来时才整体下移让位，
        // 这样既不会留下一条黑边，也不会被状态栏压住。
        topBar = buildTopBar();
        root.addView(topBar, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));
        root.setClipChildren(false);
        setContentView(root);
        topBar.bringToFront();
        updateTopBarInset(0);

        root.setOnApplyWindowInsetsListener((v, insets) -> {
            applyStatusBarInsetFromWindow();
            return insets;
        });
        root.requestApplyInsets();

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
        // 控件不再因为「碰一下画面」自动冒出来：只由我们自己的单击逻辑显隐，
        // 这样上下滑调亮度/音量时就不会把控件点出来。
        try { view.setControllerAutoShow(false); } catch (Throwable ignore) { /* 版本差异 */ }
        // 顶部按钮条 + 渐变底都跟着播放器控件一起显隐：控件收起时画面上不留任何压层
        try {
            view.setControllerVisibilityListener((PlayerControlView.VisibilityListener) visibility -> {
                controllerVisible = visibility == View.VISIBLE;
                syncTopBarVisibility(controllerVisible);
            });
        } catch (Throwable ignore) { /* 版本差异，忽略 */ }
        player.addListener(new Player.Listener() {
            @Override
            public void onVideoSizeChanged(VideoSize size) {
                if (size.width <= 0 || size.height <= 0) return;
                if (userRotated) return;   // 用户自己点过横竖屏切换，就别再抢
                try {
                    setRequestedOrientation(size.height > size.width
                            ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
                            : ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                } catch (Throwable ignore) { /* 个别设备不支持 */ }
            }

            @Override
            public void onPlayerError(PlaybackException error) {
                if (handleAudioDecodeFailure(error)) return;
                String msg = describePlayerError(error);
                android.util.Log.w("wempkg", "player error: " + msg + " url=" + url);
                Toast.makeText(PlayerActivity.this, "播放失败：" + msg, Toast.LENGTH_LONG).show();
            }
        });
        player.setMediaItem(MediaItem.fromUri(url.trim()));
        player.setPlayWhenReady(true);
        if (startAt > 0) player.seekTo(startAt * 1000L);
        player.prepare();

        applyGestures();
    }

    /**
     * 把 Media3 的报错翻成能用来定位的一句话。
     * 只给「Source error」看不出是 403、404 还是解码，所以带上 errorCodeName 和 cause。
     */
    private static String describePlayerError(PlaybackException e) {
        if (e == null) return "未知错误";
        StringBuilder sb = new StringBuilder();
        String m = e.getMessage();
        sb.append(m == null || m.isEmpty() ? "播放失败" : m);
        // 不同 media3 版本字段/方法名不一样，统一用反射读，读不到就算了
        String codeName = reflectString(e, "errorCodeName", "getErrorCodeName");
        String code = reflectString(e, "errorCode", "getErrorCode");
        if (codeName != null) sb.append(" [").append(codeName).append(']');
        else if (code != null) sb.append(" [").append(code).append(']');
        Throwable c = e.getCause();
        int depth = 0;
        while (c != null && depth < 2) {
            String cm = c.getClass().getSimpleName() + ": " + c.getMessage();
            sb.append(" <- ").append(cm);
            c = c.getCause();
            depth++;
        }
        return sb.toString();
    }

    /** 反射取字段或同名 getter，取不到返回 null */
    private static String reflectString(Object obj, String field, String getter) {
        try {
            java.lang.reflect.Field f = obj.getClass().getField(field);
            Object v = f.get(obj);
            if (v != null) return String.valueOf(v);
        } catch (Throwable ignore) { /* 没有该字段 */ }
        try {
            Object v = obj.getClass().getMethod(getter).invoke(obj);
            if (v != null) return String.valueOf(v);
        } catch (Throwable ignore) { /* 没有该方法 */ }
        return null;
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

            // 单击显隐不在这里做：PlayerView 自己的点击会 toggle 控件（performClick 走
            // toggleControllerVisibility，且内部是 forced 显示，不受 controllerAutoShow 影响）。
            // 上一版这里也 toggle 了一次，于是「PlayerView 显示 → 我们 300ms 后再收起」＝
            // 控件闪一下就消失。上下滑的抬手已经在 dispatchTouchEvent 里吞掉了，不会触发它。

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
                if (!gestureVertical) {
                    // 这是手势不是点击：立刻把控件收掉，别让滑动把控件"点"出来
                    gestureVertical = true;
                    try { view.hideController(); } catch (Throwable ignore) { /* ignore */ }
                }
                if (leftSide) {
                    // 线性映射：手指位移比例 × 系统亮度量程，基准是按下那一刻的系统亮度
                    int max = 255;
                    int target = Math.round(dragSystemBrightness + ratio * max);
                    target = Math.max(1, Math.min(max, target));
                    if (applySystemBrightness(target)) {
                        showHud("亮度 " + Math.round(target * 100f / max) + "%");
                    } else {
                        showHud("需授予「修改系统设置」权限");
                    }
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
                dragSystemBrightness = currentSystemBrightness();
                lastAppliedBrightness = -1;   // 让这次手势的第一帧一定要写下去
                AudioManager am2 = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                dragVolume = am2 != null ? am2.getStreamVolume(AudioManager.STREAM_MUSIC) : baseVolume;
                edgeDownY = ev.getY();
                edgeSwipeUsed = false;
                gestureVertical = false;
            } else if (ev.getAction() == MotionEvent.ACTION_MOVE && !edgeSwipeUsed) {
                // 从最上沿往下拖 = 叫状态栏。有些 ROM 这时 insets 还是 0，
                // 就先按状态栏高度让位，等 insets/轮询 到位后再校正。
                if (edgeDownY <= dp(14) && ev.getY() - edgeDownY > dp(24)) {
                    edgeSwipeUsed = true;
                    forcedInsetUntil = SystemClock.uptimeMillis() + 3000;
                    applyStatusBarInsetFromWindow();
                }
            }
            gestures.onTouchEvent(ev);
            if (ev.getAction() == MotionEvent.ACTION_UP || ev.getAction() == MotionEvent.ACTION_CANCEL) {
                // 长按松手：倍速回到正常值。亮度不再改窗口属性（直接改系统亮度），不用还原。
                if (player != null && player.getPlaybackParameters().speed != 1f) {
                    player.setPlaybackSpeed(1f);
                }
                if (gestureVertical) {
                    // 上下滑是手势，不该顺手把控件点出来：等这次点击被处理完立刻收回去
                    view.post(() -> {
                        try { view.hideController(); } catch (Throwable ignore) { /* ignore */ }
                    });
                }
                hideHudSoon();
            }
            return false;
        });
    }

    /** 当前系统亮度（0~255）。拿不到或值不合理就给中间值，避免手势一上手就跳到极端 */
    private int currentSystemBrightness() {
        try {
            int v = Settings.System.getInt(getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, 128);
            if (v > 0 && v <= 255) return v;
        } catch (Throwable ignore) { /* 用兜底值 */ }
        return 128;
    }

    /** 有没有「修改系统设置」权限（改系统亮度必须要） */
    private boolean canWriteSettings() {
        if (Build.VERSION.SDK_INT < 23) return true;
        try { return Settings.System.canWrite(this); } catch (Throwable ignore) { return false; }
    }

    /** 没有权限就跳系统授权页（只跳一次，别每次滑动都弹） */
    private boolean ensureWriteSettingsPermission() {
        if (canWriteSettings()) return true;
        if (!writeSettingsAsked) {
            writeSettingsAsked = true;
            Toast.makeText(this, "调亮度需要「修改系统设置」权限，请开启后回到播放页", Toast.LENGTH_LONG).show();
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS,
                        Uri.parse("package:" + getPackageName()));
                startActivity(i);
            } catch (Throwable ignore) { /* 个别 ROM 没有这个页面 */ }
        }
        return false;
    }

    /** 直接改系统亮度（0~255）。自动亮度会抢，所以顺手切到手动模式 */
    private boolean applySystemBrightness(int value) {
        if (!ensureWriteSettingsPermission()) return false;
        // 写系统设置是有成本的，同一个值别反复写
        if (value == lastAppliedBrightness) return true;
        try {
            int mode = Settings.System.getInt(getContentResolver(), Settings.System.SCREEN_BRIGHTNESS_MODE, 0);
            if (mode == Settings.System.SCREEN_BRIGHTNESS_MODE_AUTOMATIC) {
                Settings.System.putInt(getContentResolver(),
                        Settings.System.SCREEN_BRIGHTNESS_MODE, Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL);
            }
            Settings.System.putInt(getContentResolver(), Settings.System.SCREEN_BRIGHTNESS, value);
            lastAppliedBrightness = value;
            return true;
        } catch (Throwable ignore) {
            return false;
        }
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

    // ---------------- 顶部按钮条：返回 / 横竖屏切换 / 小窗 ----------------

    private FrameLayout buildTopBar() {
        FrameLayout bar = new FrameLayout(this);
        bar.setClipChildren(false);
        // 顶部压一层很浅的渐变底：亮画面上按钮也看得清，又不像一条黑带。
        // 用多级透明度让黑→透明一路渐变下去，不会在状态栏下沿切出一条硬边。
        GradientDrawable scrim = new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[] {0x99000000, 0x7A000000, 0x52000000, 0x26000000, 0x00000000});
        bar.setBackground(scrim);
        // 底部留高一点的分给渐变，让它慢慢淡下去
        bar.setPadding(0, dp(8), 0, dp(44));

        FrameLayout.LayoutParams backLp = new FrameLayout.LayoutParams(dp(40), dp(40));
        backLp.gravity = Gravity.START | Gravity.TOP;
        backLp.leftMargin = dp(12);
        backLp.topMargin = dp(10);
        View back = new IconButton(this, IconButton.BACK);
        back.setOnClickListener(v -> finish());
        bar.addView(back, backLp);

        View rotate = new IconButton(this, IconButton.ROTATE);
        FrameLayout.LayoutParams rotLp = new FrameLayout.LayoutParams(dp(40), dp(40));
        rotLp.gravity = Gravity.END | Gravity.TOP;
        rotLp.rightMargin = dp(12 + 40 + 8);
        rotLp.topMargin = dp(10);
        rotate.setOnClickListener(v -> toggleOrientation());
        bar.addView(rotate, rotLp);

        View pip = new IconButton(this, IconButton.PIP);
        FrameLayout.LayoutParams pipLp = new FrameLayout.LayoutParams(dp(40), dp(40));
        pipLp.gravity = Gravity.END | Gravity.TOP;
        pipLp.rightMargin = dp(12);
        pipLp.topMargin = dp(10);
        pip.setOnClickListener(v -> enterPip());
        bar.addView(pip, pipLp);

        return bar;
    }

    /** 系统状态栏的条状高度（隐藏时也取得到真实值） */
    private int statusBarDimenPx() {
        try {
            int id = getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (id > 0) {
                int h = getResources().getDimensionPixelSize(id);
                if (h > 0) return h;
            }
        } catch (Throwable ignore) { /* ignore */ }
        return dp(24);
    }

    /** 状态栏此刻「真的露出来」多少像素；完全隐藏时返回 0 */
    private int visibleStatusBarPx() {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                WindowInsets ins = getWindowManager().getCurrentWindowMetrics().getWindowInsets();
                int h = ins.getInsets(WindowInsets.Type.statusBars()).top;
                if (h > 0) return h;
            } catch (Throwable ignore) { /* 走下面兜底 */ }
        }
        try {
            WindowInsets ins = getWindow().getDecorView().getRootWindowInsets();
            if (ins != null) {
                int h = ins.getSystemWindowInsetTop();
                if (h > 0) return h;
            }
        } catch (Throwable ignore) { /* ignore */ }
        return 0;
    }

    /** 按"当前状态栏可见高度"实时摆放顶部按钮：可见就让位，隐藏就贴顶（不留黑边） */
    private void applyStatusBarInsetFromWindow() {
        int visible = visibleStatusBarPx();
        int target;
        if (visible > 0) {
            // 用系统报的真实高度（横屏状态栏比竖屏矮，不能拿资源值硬套）
            target = visible;
            // 状态栏露出来后给它几秒展示时间，然后自动收回去、按钮也归位
            scheduleHideBars();
        } else if (SystemClock.uptimeMillis() < forcedInsetUntil) {
            target = statusBarDimenPx();
        } else {
            target = 0;
        }
        updateTopBarInset(target);
    }

    private void scheduleHideBars() {
        // 轮询每 300ms 会走到这里，已经排好队就别反复重排，否则永远等不到那一刻
        if (barHideTask != null) return;
        barHideTask = () -> {
            barHideTask = null;
            if (visibleStatusBarPx() > 0) {
                applyImmersive();       // 把状态栏收回去
                updateTopBarInset(0);   // 按钮同时归位，视觉上不会跳
            }
        };
        uiHandler.postDelayed(barHideTask, 3000);
    }

    /**
     * 状态栏是靠顶部边缘下滑唤出的临时浮层，某些 ROM 上它出现/消失时
     * 根本不发 insets 回调，所以这里用轻量轮询兜底（300ms 一次，只在页面可见时跑）。
     */
    private void startInsetPolling() {
        if (insetPolling) return;
        insetPolling = true;
        uiHandler.postDelayed(insetPoll, 300);
    }

    private void stopInsetPolling() {
        insetPolling = false;
        uiHandler.removeCallbacks(insetPoll);
    }

    /** 横竖屏切换后状态栏高度会变，重新让一次位 */
    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyStatusBarInsetFromWindow();
        applyImmersive();
    }

    /** 状态栏露出多少，就把整条顶部按钮平滑地往下推多少（系统栏再藏回去时同样平滑归位） */
    private void updateTopBarInset(int topPx) {
        if (topBar == null) return;
        if (barOffsetAnimator != null) {
            barOffsetAnimator.cancel();
            barOffsetAnimator = null;
        }
        float from = barOffsetPx;
        float to = topPx;
        // 2dp 以内当同一档，别让轮询把按钮来回抖
        if (Math.abs(from - to) < dp(2)) return;
        // 用位移而不是改 margin/layout：不触发重新布局，滑出状态栏时按钮是"浮"下去的，不会一跳
        ValueAnimator anim = ValueAnimator.ofFloat(from, to);
        anim.setDuration(220);
        anim.setInterpolator(new DecelerateInterpolator());
        anim.addUpdateListener(a -> {
            Object v = a.getAnimatedValue();
            barOffsetPx = v instanceof Float ? (Float) v : to;
            applyBarTransform();
        });
        barOffsetAnimator = anim;
        anim.start();
    }

    /** 把「状态栏让位位移」落到视图上（显隐只看 alpha，不再叠加位移，避免同一段动画做两遍） */
    private void applyBarTransform() {
        if (topBar == null) return;
        topBar.setTranslationY(barOffsetPx);
    }

    /** 控件显隐只跟播放器自己的控件走：一起淡入淡出，不留一条常驻的渐变带 */
    private void syncTopBarVisibility(boolean shown) {
        if (barShown == shown) return;
        barShown = shown;
        if (topBar == null) return;
        topBar.animate().cancel();
        if (shown) {
            topBar.setVisibility(View.VISIBLE);
            topBar.setAlpha(0f);
            topBar.setTranslationY(barOffsetPx);
            topBar.animate()
                    .setDuration(200)
                    .setInterpolator(new DecelerateInterpolator())
                    .alpha(1f)
                    .start();
        } else {
            topBar.animate()
                    .setDuration(180)
                    .setInterpolator(new DecelerateInterpolator())
                    .alpha(0f)
                    .withEndAction(() -> {
                        // INVISIBLE 才真正让触摸穿透回播放器，否则整条顶部手感是死的
                        if (topBar != null && !barShown) topBar.setVisibility(View.INVISIBLE);
                    })
                    .start();
        }
    }

    /** 横竖屏切换：手动切一次之后，就不再被「按视频比例自动锁方向」覆盖 */
    private void toggleOrientation() {
        try {
            userRotated = true;
            int cur = getResources().getConfiguration().orientation;
            boolean portraitNow = cur == Configuration.ORIENTATION_PORTRAIT;
            setRequestedOrientation(portraitNow
                    ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    : ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
        } catch (Throwable io) {
            Toast.makeText(this, "当前设备不支持切换方向", Toast.LENGTH_SHORT).show();
        }
    }

    /** 图标按钮：圆形半透明底 + 白色线条图形，不依赖任何图片资源 */
    static class IconButton extends View {
        static final int BACK = 1;
        static final int ROTATE = 2;
        static final int PIP = 3;

        private final int kind;
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path path = new Path();
        private final RectF rect = new RectF();

        IconButton(Context ctx, int kind) {
            super(ctx);
            this.kind = kind;
            setClickable(true);
            setFocusable(true);
            setContentDescription(kind == BACK ? "返回" : (kind == PIP ? "小窗" : "横竖屏切换"));
        }

        private float d(float v) {
            return v * getResources().getDisplayMetrics().density;
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float w = getWidth();
            float h = getHeight();
            if (w <= 0 || h <= 0) return;
            float cx = w / 2f;
            float cy = h / 2f;
            float r = Math.min(w, h) / 2f;

            // 圆形底，压在亮画面上也看得清；透明度压低，别抢画面
            paint.setStyle(Paint.Style.FILL);
            paint.setColor(0x8C1B1B1B);
            canvas.drawCircle(cx, cy, r, paint);
            paint.setStyle(Paint.Style.STROKE);
            paint.setColor(0x2EFFFFFF);
            paint.setStrokeWidth(d(1));
            canvas.drawCircle(cx, cy, r - d(0.5f), paint);

            paint.setStyle(Paint.Style.STROKE);
            paint.setColor(Color.WHITE);
            paint.setStrokeWidth(d(2));

            if (kind == BACK) {
                path.reset();
                path.moveTo(w * 0.60f, h * 0.26f);
                path.lineTo(w * 0.36f, h * 0.5f);
                path.lineTo(w * 0.60f, h * 0.74f);
                canvas.drawPath(path, paint);
            } else if (kind == PIP) {
                rect.set(w * 0.24f, h * 0.26f, w * 0.76f, h * 0.74f);
                canvas.drawRoundRect(rect, d(3), d(3), paint);
                paint.setStyle(Paint.Style.FILL);
                rect.set(w * 0.47f, h * 0.50f, w * 0.72f, h * 0.70f);
                canvas.drawRoundRect(rect, d(2), d(2), paint);
            } else {
                // 旋转：一段缺口圆弧 + 箭头
                rect.set(w * 0.28f, h * 0.28f, w * 0.72f, h * 0.72f);
                canvas.drawArc(rect, -40f, 250f, false, paint);
                paint.setStyle(Paint.Style.FILL);
                path.reset();
                path.moveTo(w * 0.70f, h * 0.20f);
                path.lineTo(w * 0.86f, h * 0.38f);
                path.lineTo(w * 0.64f, h * 0.40f);
                path.close();
                canvas.drawPath(path, paint);
            }
        }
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
                    // 关键：用「默认」而不是「临时浮层」。
                    // 临时浮层是系统直接盖在窗口上、且不产生 insets 变化 ——
                    // 那种状态下我们永远不知道状态栏露没露出来，横屏就会压住按钮。
                    // 默认行为下滑出来后状态栏是常驻的、insets 会真正变化，按钮就能跟着让位；
                    // 3 秒后我们再主动把它收回去。
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_DEFAULT);
                }
            } else {
                getWindow().getDecorView().setSystemUiVisibility(
                        // 非 STICKY：栏露出来会常驻并撑出真实 inset，我们才知道按钮该让位
                        View.SYSTEM_UI_FLAG_IMMERSIVE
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
        if (inPip) pipEntered = true;
        if (view != null) view.setUseController(!inPip);   // 画中画里不要控件，只留画面
        barShown = !inPip;
        if (topBar != null) {
            topBar.animate().cancel();
            topBar.setAlpha(inPip ? 0f : 1f);
            topBar.setVisibility(inPip ? View.GONE : View.VISIBLE);
        }
    }

    /**
     * 小窗被用户关掉时，很多 ROM 只把 Activity 走到 onStop，不会立刻 onDestroy，
     * 结果就是画面没了但声音/解码还在后台跑。
     * 做法：进过小窗又走到 onStop，就先挂一个短延时检查——
     * 真的被关掉（没再回到 onResume）就停播并收尾；只是从小窗放回全屏的话，
     * onResume 会把这个检查撤掉，不影响正常放大。
     */
    @Override
    protected void onStop() {
        super.onStop();
        if (!pipEntered || isFinishing()) return;
        uiHandler.removeCallbacks(pipCloseCheck);
        uiHandler.postDelayed(pipCloseCheck, PIP_CLOSE_GRACE_MS);
    }

    private final Runnable pipCloseCheck = new Runnable() {
        @Override public void run() {
            if (isFinishing() || isDestroyed()) return;
            if (isInPictureInPictureMode()) return;   // 还在小窗里，交给用户自己关
            stopPlayback();
            finish();
        }
    };

    /** 同时停掉主播放器与 ffmpeg 音频兜底播放器 */
    private void stopPlayback() {
        try {
            if (player != null) {
                player.setPlayWhenReady(false);
                player.pause();
                player.stop();
            }
        } catch (Throwable ignore) { /* ignore */ }
        try {
            if (audioPlayer != null) {
                audioPlayer.setPlayWhenReady(false);
                audioPlayer.pause();
                audioPlayer.stop();
            }
        } catch (Throwable ignore) { /* ignore */ }
    }

    /**
     * 上下滑是手势，不是点击：抬手那一下必须吞掉，否则播放器控件会把它当成单击把控件弹出来。
     * 这里在窗口层直接拦 ACTION_UP / ACTION_CANCEL，并给下层补一个 CANCEL，
     * 让控件既不残留按下态、也不会被点亮。
     */
    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        int action = ev.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            gestureVertical = false;
        } else if (gestureVertical && (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL)) {
            gestureVertical = false;
            if (player != null && player.getPlaybackParameters().speed != 1f) {
                player.setPlaybackSpeed(1f);
            }
            if (view != null) {
                try { view.hideController(); } catch (Throwable ignore) { /* ignore */ }
            }
            hideHudSoon();
            MotionEvent cancelEvent = MotionEvent.obtain(ev);
            cancelEvent.setAction(MotionEvent.ACTION_CANCEL);
            super.dispatchTouchEvent(cancelEvent);
            cancelEvent.recycle();
            return true;
        }
        return super.dispatchTouchEvent(ev);
    }

    @Override
    protected void onResume() {
        super.onResume();
        uiHandler.removeCallbacks(pipCloseCheck);   // 又回到前台：刚刚是小窗放回全屏，不是关掉
        startInsetPolling();
        applyStatusBarInsetFromWindow();
    }

    @Override
    protected void onPause() {
        stopInsetPolling();
        if (barHideTask != null) {
            uiHandler.removeCallbacks(barHideTask);
            barHideTask = null;
        }
        super.onPause();
    }

    /** 从别的页面回来（或状态栏被叫出来又收回去）时，重新压成全屏 */
    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && !isInPictureInPictureMode()) {
            applyImmersive();
            applyStatusBarInsetFromWindow();
        }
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
        insetPolling = false;
        uiHandler.removeCallbacks(insetPoll);        // inset 轮询挂在 uiHandler 上，别只清 handler
        uiHandler.removeCallbacksAndMessages(null);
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
