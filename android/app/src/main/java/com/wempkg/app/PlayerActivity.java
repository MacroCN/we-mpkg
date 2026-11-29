package com.wempkg.app;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.Toast;

import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.PlayerView;

/**
 * 原生播放页（Media3 / ExoPlayer）。
 *
 * 为什么单独做一个 Activity：全屏、横竖屏、后台、系统画中画（PiP）都是「窗口级」的事，
 * 交给系统和一个独立 Activity 最省心 —— 这也是之前 WebView 播放器一直踩坑的地方：
 * 方向锁在 MainActivity 上、弹层里拆 iframe 没人解锁、悬浮窗还要自己申请 SYSTEM_ALERT_WINDOW。
 *
 * 取流仍然走本地/远端的 /api/play/video?id=…（边下边播 + Range 都还是服务端那套），
 * 这里只负责「播 + 控件 + 全屏 + 画中画」。
 */
public class PlayerActivity extends Activity {

    private ExoPlayer player;
    private PlayerView view;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.BLACK));

        String url = getIntent() != null ? getIntent().getStringExtra("url") : null;
        long startAt = getIntent() != null ? Math.max(0, getIntent().getLongExtra("t", 0)) : 0;
        if (url == null || url.trim().isEmpty()) {
            Toast.makeText(this, "没有播放地址", Toast.LENGTH_SHORT).show();
            finish();
            return;
        }

        applyImmersive();

        view = new PlayerView(this);
        view.setBackgroundColor(Color.BLACK);
        view.setUseController(true);
        view.setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING);
        setContentView(view);

        // 先交给系统，拿到视频宽高后再按比例锁（跟网页版播放器同一套规则：竖视频锁竖、横视频锁横）
        try { setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR); } catch (Throwable ignore) { }

        player = new ExoPlayer.Builder(this).build();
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
                String msg = error == null ? "播放失败" : error.getMessage();
                Toast.makeText(PlayerActivity.this, "播放失败：" + msg, Toast.LENGTH_LONG).show();
            }
        });
        player.setMediaItem(MediaItem.fromUri(url.trim()));
        player.setPlayWhenReady(true);
        if (startAt > 0) player.seekTo(startAt * 1000L);
        player.prepare();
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
    }

    @Override
    protected void onDestroy() {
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
