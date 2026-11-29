'use strict';
/**
 * 视频壁纸独立播放页。
 *
 * 数据流：/api/play/meta 先拿到 manifest 里的视频信息（大小、标题、已缓存字节），
 * 再把 <video> 指向 /api/play/video —— 后端按 HTTP Range 需求逐块从 Steam CDN 拉数据。
 *
 * 播放器自带一套控件，不用浏览器原生 controls：
 *   - 单击切换控件显示/隐藏（不打断播放）
 *   - 双击左半屏后退 10s、右半屏前进 10s
 *   - 长按右侧 3× 倍速，松手恢复
 *   - 左侧上下滑调亮度（黑幕近似，网页改不了系统亮度），右侧上下滑调音量
 *   - 全屏时按视频本身比例锁定横竖屏，并让安卓壳进入沉浸式
 *   - 小窗 / 画中画单独一套精简控件（只有播放、放大、关闭）
 */
(function () {
  const ZH = (navigator.language || 'zh').toLowerCase().startsWith('zh');
  const T = ZH ? {
    connecting: '正在连接 Steam 取内容…',
    ready: '准备边下边播…',
    buffering: '缓冲中…',
    downloading: (a, b, p) => `边下边播 · 已获取 ${a} / ${b}（${p}%）`,
    cached: (b) => `已缓存到本地 · ${b}`,
    caching: '后台缓存中',
    failed: '播放失败',
    retry: '重试',
    goSettings: '去设置登录',
    needLogin: '需要先登录 Steam',
    noId: '缺少壁纸 id，无法播放',
    volume: '音量',
    bright: '亮度',
    network: '连不上 Steam：请确认已登录并开着加速器/VPN',
    decode: '视频数据异常：分块下载可能失败，点重试会补上缺的部分',
    overlayPerm: '请在系统设置里允许「显示在其他应用上层」，授权后自动开小窗',
    slow: '连接 Steam 比较慢，仍在重试…',
  } : {
    connecting: 'Contacting Steam…',
    ready: 'Preparing stream…',
    buffering: 'Buffering…',
    downloading: (a, b, p) => `Streaming · ${a} / ${b} (${p}%)`,
    cached: (b) => `Cached locally · ${b}`,
    caching: 'caching in background',
    failed: 'Playback failed',
    retry: 'Retry',
    goSettings: 'Sign in',
    needLogin: 'Sign in to Steam first',
    noId: 'Missing wallpaper id',
    volume: 'Volume',
    bright: 'Brightness',
    network: 'Cannot reach Steam: check sign-in and VPN/proxy',
    decode: 'Bad video data: chunks may have failed, retry to fill the gaps',
    overlayPerm: 'Allow "Display over other apps" in Settings; the mini window opens automatically after that',
    slow: 'Steam is slow to answer, still retrying…',
  };

  const $ = (id) => document.getElementById(id);
  const qs = new URLSearchParams(location.search);
  const itemId = String(qs.get('id') || '').replace(/\D/g, '');
  const video = $('p-video');
  const stage = $('stage');
  const touch = $('p-touch');
  // 原生桥：独立页面挂在 window.Android；作为主页 iframe 弹层时，走同源父页的 window.Android
  const bridge = (function () {
    if (window.Android) return window.Android;
    try {
      if (window.parent && window.parent !== window && window.parent.Android) return window.parent.Android;
    } catch (e) { /* 跨域访问父窗口会被拦，忽略 */ }
    return null;
  })();
  // 全局小窗（原生悬浮窗）里的精简桥；普通页面 / iframe 里是 null
  const miniBridge = window.Mini || null;
  // 本次以「全局小窗」身份打开（原生悬浮窗加载 /player.html?mini=1）；
  // 再拿 Mini 桥兜底：原生悬浮窗一定会注入 Mini，双重判断避免 mini 参数被吞导致控件不显示
  const isOverlayMini = qs.get('mini') === '1' || !!window.Mini;
  // 从大屏切小窗 / 从小窗回大屏时带的播放位置（秒），0 表示从头播
  const resumeAt = Math.max(0, Math.floor(Number(qs.get('t')) || 0));
  // 拉 meta 的最长等待：超过就按「连不上 Steam」处理，别让加载圈无限转
  const META_TIMEOUT_MS = 110000;

  /** 给任意 promise 套一个超时，超时抛带 timeout 标记的错误 */
  function withTimeout(p, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new Error(T.network || 'timeout');
        err.timeout = true;
        reject(err);
      }, ms);
      p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
    });
  }

  let meta = null;
  let pollTimer = null;
  let started = false;

  // ---------- 播放器状态 ----------
  const SPEEDS = [1, 1.5, 2, 3];
  const LS_VOL = 'playerVolume';
  const LS_BRIGHT = 'playerBright';
  let speed = 1;
  let controlsOn = false;
  let fullscreen = false;
  let mini = false;
  let boosting = false;
  let seekDragging = false;
  let hideTimer = null;
  let hudTimer = null;

  function loadNum(key, def) {
    try {
      const v = parseFloat(localStorage.getItem(key));
      return isFinite(v) ? v : def;
    } catch { return def; }
  }
  function saveNum(key, v) { try { localStorage.setItem(key, String(v)); } catch { /* ignore */ } }

  let volume = Math.min(1, Math.max(0, loadNum(LS_VOL, 1)));
  let bright = Math.min(1, Math.max(0.15, loadNum(LS_BRIGHT, 1)));

  function fmt(n) {
    const b = Number(n) || 0;
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
    if (b >= 1024) return Math.round(b / 1024) + ' KB';
    return b + ' B';
  }

  function fmtTime(s) {
    const t = Math.max(0, Math.floor(Number(s) || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = String(t % 60).padStart(2, '0');
    if (h) return h + ':' + String(m).padStart(2, '0') + ':' + sec;
    return m + ':' + sec;
  }

  // ---------- 下载进度 / 错误态（沿用 2.5.x 的逻辑） ----------
  function showLoading(text) {
    $('p-error').classList.add('hidden');
    $('p-loading').classList.remove('hidden');
    $('p-loading-text').textContent = text;
    video.classList.add('dim');
  }

  function hideLoading() {
    $('p-loading').classList.add('hidden');
    video.classList.remove('dim');
  }

  function showError(text, needLogin) {
    hideLoading();
    hideControls(false);
    video.classList.add('dim');
    $('p-error').classList.remove('hidden');
    $('p-error-text').textContent = text || T.failed;
    $('p-settings').classList.toggle('hidden', !needLogin);
  }

  function setStatus(text) {
    // 纯播放器不再显示状态文字，缓存进度由底部细线进度条表达
  }

  function updateMeter() {
    if (!meta) return;
    const total = Number(meta.size) || 0;
    const got = Math.min(Number(meta.bytes) || 0, total);
    const pct = total ? Math.round((got / total) * 100) : 0;
    const bar = $('p-bar');
    if (bar) bar.style.width = pct + '%';
  }

  async function loadMeta() {
    const res = await fetch('/api/play/meta?id=' + encodeURIComponent(itemId), { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || ('HTTP ' + res.status));
      err.needLogin = !!data.needLogin;
      throw err;
    }
    meta = data;
    const title = data.title || (ZH ? '壁纸 ' + itemId : 'Wallpaper ' + itemId);
    const pt = $('pc-title');
    if (pt) pt.textContent = title;
    updateMeter();
    return data;
  }

  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (meta && meta.complete) { clearInterval(pollTimer); return; }
      try {
        const res = await fetch('/api/play/meta?id=' + encodeURIComponent(itemId), { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) { meta = data; updateMeter(); }
      } catch { /* 轮询失败忽略，视频本身还在跑 */ }
    }, 2000);
  }

  // ---------- 控件 ----------
  function setPlayIcon() {
    const playing = !video.paused && !video.ended;
    $('pc-play').textContent = playing ? '❚❚' : '▶';
    // 小窗按钮是 SVG：播放/暂停两个图标常驻，靠 is-playing 切显隐，尺寸永远一致
    $('pm-play').classList.toggle('is-playing', playing);
    $('pc-play').setAttribute('aria-label', playing ? '暂停' : '播放');
    $('pm-play').setAttribute('aria-label', playing ? '暂停' : '播放');
  }

  function syncTime() {
    const dur = video.duration || 0;
    $('pc-dur').textContent = fmtTime(dur);
    $('pc-cur').textContent = fmtTime(video.currentTime || 0);
    if (!seekDragging) {
      $('pc-seek').value = dur ? String(Math.round(((video.currentTime || 0) / dur) * 1000)) : '0';
    }
    setPlayIcon();
  }

  function showControls() {
    controlsOn = true;
    $('p-ctrl').classList.remove('hidden');
    stage.classList.add('is-ctrl');
    // 控件出现不打断播放；暂停与否只由用户点播放键决定
    syncTime();
    if (!video.paused) scheduleAutoHide();   // 播放中显示控件，过一会儿自动收起
  }

  function hideControls(resume) {
    controlsOn = false;
    $('p-ctrl').classList.add('hidden');
    stage.classList.remove('is-ctrl');
    clearTimeout(hideTimer);
    // 控件隐藏也不改变播放状态：播放/暂停只由播放键和手势决定
  }

  function toggleControls() {
    if (controlsOn) hideControls(true); else showControls();
  }

  function scheduleAutoHide() {
    clearTimeout(hideTimer);
    if (!controlsOn) return;
    hideTimer = setTimeout(() => { if (!video.paused) hideControls(false); }, 3200);
  }

  function togglePlay() {
    if (video.paused) video.play().catch(() => { /* ignore */ });
    else video.pause();
    setTimeout(setPlayIcon, 0);
    scheduleAutoHide();
  }

  function toggleMiniPlay() {
    if (video.paused) video.play().catch(() => { /* ignore */ }); else video.pause();
    setTimeout(setPlayIcon, 0);
  }

  function seekBy(delta) {
    const dur = video.duration || 0;
    if (!dur) return;
    video.currentTime = Math.min(Math.max(0, dur - 0.15), Math.max(0, video.currentTime + delta));
    syncTime();
    flashJump(delta);
  }

  function flashJump(delta) {
    const el = $('pg-seek');
    el.textContent = (delta > 0 ? '+' : '−') + Math.abs(delta) + 's';
    el.classList.remove('hidden');
    clearTimeout(el.__timer);
    el.__timer = setTimeout(() => el.classList.add('hidden'), 620);
  }

  function applySpeed(rate) {
    video.playbackRate = rate;
    $('pc-speed').textContent = rate.toFixed(1) + '×';
  }

  function cycleSpeed() {
    const i = SPEEDS.indexOf(speed);
    speed = SPEEDS[(i + 1) % SPEEDS.length];
    if (!boosting) applySpeed(speed);
    saveNum('playerSpeed', speed);
  }

  function startBoost() {
    if (boosting) return;
    boosting = true;
    $('pg-badge').classList.remove('hidden');
    video.playbackRate = 3;
    if (video.paused && started) video.play().catch(() => { /* ignore */ });
  }

  function endBoost() {
    if (!boosting) return;
    boosting = false;
    $('pg-badge').classList.add('hidden');
    video.playbackRate = speed;
  }

  // ---------- 音量 / 亮度 ----------
  function applyVolume() {
    video.volume = volume;
    video.muted = volume <= 0.001;
  }

  function applyBright() {
    // 用黑色遮罩近似系统亮度：1 → 不遮，0.15 → 遮掉约 75%
    const dim = $('p-dim');
    if (dim) dim.style.opacity = Math.min(0.78, (1 - bright) * 0.9).toFixed(3);
  }

  function showHud(label, ratio) {
    const pct = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
    $('pg-hud-text').textContent = label + ' ' + pct + '%';
    $('pg-hud-fill').style.width = pct + '%';
    $('pg-hud').classList.remove('hidden');
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => $('pg-hud').classList.add('hidden'), 700);
  }

  // ---------- 全屏 / 横竖屏 ----------
  function isPortraitVideo() {
    return video.videoWidth > 0 && video.videoHeight > video.videoWidth;
  }

  function lockOrientation() {
    const want = isPortraitVideo() ? 'portrait' : 'landscape';
    if (bridge && typeof bridge.setOrientation === 'function') {
      try { bridge.setOrientation(want); return; } catch { /* 落到标准 API */ }
    }
    if (screen.orientation && typeof screen.orientation.lock === 'function') {
      try { screen.orientation.lock(want).catch(() => { /* 桌面浏览器常不支持 */ }); } catch { /* ignore */ }
    }
  }

  function unlockOrientation() {
    if (bridge && typeof bridge.setOrientation === 'function') {
      try { bridge.setOrientation('default'); return; } catch { /* ignore */ }
    }
    if (screen.orientation && typeof screen.orientation.unlock === 'function') {
      try { screen.orientation.unlock(); } catch { /* ignore */ }
    }
  }

  function enterFullscreen() {
    if (fullscreen) return;
    exitMini();
    fullscreen = true;
    document.documentElement.classList.add('is-fs');
    stage.classList.add('is-fs');
    if (bridge && typeof bridge.setImmersive === 'function') {
      try { bridge.setImmersive(true); } catch { /* ignore */ }
    }
    if (bridge && typeof bridge.keepScreenOn === 'function') {
      try { bridge.keepScreenOn(true); } catch { /* ignore */ }
    }
    // 安卓壳里 WebView 不实现 Fullscreen API，靠沉浸式 + CSS 撑满；桌面浏览器走原生全屏
    if (!bridge && typeof stage.requestFullscreen === 'function') {
      try { stage.requestFullscreen().catch(() => { /* ignore */ }); } catch { /* ignore */ }
    }
    lockOrientation();
    showControls();
  }

  function exitFullscreen() {
    if (!fullscreen) return;
    fullscreen = false;
    document.documentElement.classList.remove('is-fs');
    stage.classList.remove('is-fs');
    if (bridge && typeof bridge.setImmersive === 'function') {
      try { bridge.setImmersive(false); } catch { /* ignore */ }
    }
    if (bridge && typeof bridge.keepScreenOn === 'function') {
      try { bridge.keepScreenOn(false); } catch { /* ignore */ }
    }
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      try { document.exitFullscreen().catch(() => { /* ignore */ }); } catch { /* ignore */ }
    }
    unlockOrientation();
    hideControls(false);
  }

  function toggleFullscreen() {
    if (fullscreen) exitFullscreen(); else enterFullscreen();
  }

  // ---------- 小窗 / 画中画 ----------
  function nativePipAvailable() {
    return !!(document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function' && !bridge);
  }

  function overlayMiniUrl() {
    // 带上当前播放位置，悬浮窗接管后从同一进度接着播（进度继承）
    const at = Math.max(0, Math.floor(video.currentTime || 0));
    // 必须是绝对地址：原生侧要按同源校验，相对路径拿不到 host 会被拒
    return location.origin + '/player.html?mini=1&t=' + at + '&id=' + encodeURIComponent(itemId);
  }

  // 等用户从系统设置授权回来：轮询权限，一授权就自动开小窗
  let permTimer = null;
  function waitOverlayPermission() {
    clearInterval(permTimer);
    let tries = 0;
    permTimer = setInterval(() => {
      tries += 1;
      let ok = false;
      try { ok = !!(bridge && bridge.hasOverlayPermission && bridge.hasOverlayPermission()); } catch { ok = false; }
      if (ok) {
        clearInterval(permTimer);
        permTimer = null;
        openOverlayNow();
      } else if (tries > 120) {          // 约 2 分钟没授权就放弃轮询
        clearInterval(permTimer);
        permTimer = null;
      }
    }, 1000);
  }

  function openOverlayNow() {
    if (!bridge || typeof bridge.openOverlayMini !== 'function') return false;
    let state = '';
    try { state = String(bridge.openOverlayMini(overlayMiniUrl()) || ''); } catch { state = ''; }
    if (state === 'ok') { goBack(); return true; }   // 小窗真的开出来了，才收掉大屏弹层
    if (state === 'needpermission') {
      // 没授权：保留弹层继续播，跳系统设置，授权回来后自动开小窗
      try { bridge.requestOverlayPermission(); } catch { /* ignore */ }
      showLoading(T.overlayPerm || '请允许「显示在其他应用上层」，授权后自动开小窗');
      setTimeout(() => { if (!mini) hideLoading(); }, 6000);
      waitOverlayPermission();
      return false;
    }
    return false;   // fail 等：什么都不做，留在原地，不把弹层弄消失
  }

  async function enterMini() {
    // 安卓：交给原生开全局悬浮窗（需悬浮窗权限），成功后才收掉主弹层
    if (bridge && typeof bridge.openOverlayMini === 'function') {
      openOverlayNow();
      return;
    }
    // 桌面浏览器：优先原生画中画，退而求其次页面内小窗
    if (nativePipAvailable()) {
      try { await video.requestPictureInPicture(); return; } catch { /* 退回页面内小窗 */ }
    }
    if (mini) return;
    exitFullscreen();
    mini = true;
    const ghost = $('stage-ghost');
    ghost.style.height = Math.round(stage.getBoundingClientRect().height) + 'px';
    ghost.classList.remove('hidden');
    document.documentElement.classList.add('is-mini');
    stage.classList.add('is-mini');
    $('pm-bar').classList.remove('hidden');
    hideControls(false);
    video.play().catch(() => { /* ignore */ });
  }

  function exitMini() {
    if (!mini) return;
    mini = false;
    document.documentElement.classList.remove('is-mini');
    stage.classList.remove('is-mini');
    $('stage-ghost').classList.add('hidden');
    $('pm-bar').classList.add('hidden');
  }

  // ---------- 手势 ----------
  const TAP_SLOP = 12;
  const DOUBLE_MS = 300;
  const LONG_MS = 420;
  const g = {
    on: false, id: null, x0: 0, y0: 0, t0: 0, side: 'R', mode: '',
    moved: 0, v0: 1, b0: 1, long: null, lastTap: 0, tapTimer: null,
  };

  function findTouch(e) {
    const list = e.changedTouches || e.touches || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i].identifier === g.id) return list[i];
    }
    return list[0] || null;
  }

  function resetGesture() {
    clearTimeout(g.long);
    g.on = false;
    g.mode = '';
    g.moved = 0;
    g.id = null;
  }

  // 全局小窗里禁用手势：小窗靠顶部拖拽条移动，双击/长按/左右滑/单击切控件全部不要，
  // 只留底部三个按钮（暂停 / 恢复全屏 / 关闭），避免手势和拖拽抢触控。
  if (!isOverlayMini) {
  touch.addEventListener('touchstart', (e) => {
    if (e.touches.length > 1) { endBoost(); resetGesture(); return; }
    const t = e.changedTouches[0];
    const r = stage.getBoundingClientRect();
    g.on = true;
    g.id = t.identifier;
    g.x0 = t.clientX;
    g.y0 = t.clientY;
    g.t0 = Date.now();
    g.mode = '';
    g.moved = 0;
    g.side = (t.clientX - r.left) < r.width / 2 ? 'L' : 'R';
    g.v0 = volume;
    g.b0 = bright;
    clearTimeout(g.long);
    // 长按右侧 = 3× 倍速；左侧长按不接管（留给亮度手势）
    g.long = setTimeout(() => {
      if (!g.on || g.moved > TAP_SLOP || g.side !== 'R') return;
      clearTimeout(g.tapTimer);
      g.tapTimer = null;
      g.lastTap = 0;
      g.mode = 'boost';
      startBoost();
    }, LONG_MS);
  }, { passive: true });

  touch.addEventListener('touchmove', (e) => {
    if (!g.on) return;
    const t = findTouch(e);
    if (!t) return;
    const dx = t.clientX - g.x0;
    const dy = t.clientY - g.y0;
    g.moved = Math.max(g.moved, Math.sqrt(dx * dx + dy * dy));
    if (g.mode === 'boost') return;
    if (!g.mode && Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
      clearTimeout(g.long);
      g.long = null;
      g.mode = g.side === 'L' ? 'bright' : 'vol';
    }
    if (g.mode !== 'vol' && g.mode !== 'bright') return;
    e.preventDefault();
    const h = stage.getBoundingClientRect().height || 320;
    const delta = -dy / (h * 0.55);   // 半屏多一点走完量程
    if (g.mode === 'vol') {
      volume = Math.min(1, Math.max(0, g.v0 + delta));
      applyVolume();
      showHud(T.volume, volume);
      saveNum(LS_VOL, volume);
    } else {
      bright = Math.min(1, Math.max(0.15, g.b0 + delta));
      applyBright();
      showHud(T.bright, (bright - 0.15) / 0.85);
      saveNum(LS_BRIGHT, bright);
    }
  }, { passive: false });

  touch.addEventListener('touchend', (e) => {
    if (!g.on) return;
    clearTimeout(g.long);
    g.long = null;
    const mode = g.mode;
    const dur = Date.now() - g.t0;
    if (mode === 'boost') { endBoost(); resetGesture(); return; }
    if (mode === 'vol' || mode === 'bright') { resetGesture(); return; }
    if (g.moved > TAP_SLOP || dur > 700) { resetGesture(); return; }

    const now = Date.now();
    if (g.lastTap && now - g.lastTap < DOUBLE_MS) {
      // 双击：左退右进 10 秒
      g.lastTap = 0;
      clearTimeout(g.tapTimer);
      g.tapTimer = null;
      if (!mini) seekBy(g.side === 'L' ? -10 : 10);
    } else {
      g.lastTap = now;
      clearTimeout(g.tapTimer);
      g.tapTimer = setTimeout(() => {
        g.tapTimer = null;
        g.lastTap = 0;
        // 单击：小窗里只切播放，其它模式切控件
        if (mini) toggleMiniPlay(); else toggleControls();
      }, DOUBLE_MS - 60);
    }
    resetGesture();
  }, { passive: true });

  touch.addEventListener('touchcancel', () => { endBoost(); resetGesture(); }, { passive: true });
  } // end if (!isOverlayMini) 手势

  // ---------- 按钮 ----------
  const seek = $('pc-seek');
  $('pc-play').addEventListener('click', togglePlay);
  $('pm-play').addEventListener('click', toggleMiniPlay);
  $('pc-full').addEventListener('click', toggleFullscreen);
  $('pc-back').addEventListener('click', () => { exitFullscreen(); goBack(); });
  $('pc-pip').addEventListener('click', () => { enterMini(); });
  $('pm-expand').addEventListener('click', () => {
    if (isOverlayMini) {
      // 回大屏时把「壁纸 id + 当前进度」一起交回原生：原生据此把 App 拉到前台、按 id 重开播放页，
      // 不再依赖主页此刻是否还停在同一个详情页（之前只传进度，主页状态一变就只会关掉小窗、什么都不出现）
      if (miniBridge && miniBridge.restoreOverlayMini) {
        try {
          miniBridge.restoreOverlayMini(String(itemId), String(Math.max(0, Math.floor(video.currentTime || 0))));
        } catch { /* ignore */ }
      }
      return;
    }
    exitMini();
  });
  $('pm-close').addEventListener('click', () => {
    if (isOverlayMini) { if (miniBridge && miniBridge.closeOverlayMini) miniBridge.closeOverlayMini(); return; }
    exitMini();
  });
  $('pc-speed').addEventListener('click', cycleSpeed);
  seek.addEventListener('pointerdown', () => { seekDragging = true; });
  seek.addEventListener('input', () => {
    const dur = video.duration || 0;
    if (dur) $('pc-cur').textContent = fmtTime((Number(seek.value) / 1000) * dur);
  });
  seek.addEventListener('change', () => {
    const dur = video.duration || 0;
    if (dur) video.currentTime = (Number(seek.value) / 1000) * dur;
    seekDragging = false;
    syncTime();
    scheduleAutoHide();
  });
  seek.addEventListener('pointerup', () => { seekDragging = false; });

  $('p-retry').addEventListener('click', () => {
    started = false;
    video.removeAttribute('src');
    video.load();
    start();
  });
  $('p-settings').addEventListener('click', () => { location.href = '/'; });

  // 桌面键盘：空格播放/暂停，F 全屏，左右箭头快退快进
  document.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'f') toggleFullscreen();
    else if (e.key === 'ArrowLeft') seekBy(-10);
    else if (e.key === 'ArrowRight') seekBy(10);
  });

  video.addEventListener('timeupdate', syncTime);
  video.addEventListener('durationchange', syncTime);
  video.addEventListener('loadedmetadata', () => {
    hideLoading();
    updateMeter();
    syncTime();
    stage.classList.toggle('is-portrait', isPortraitVideo());  // 竖屏视频给更高的舞台
    if (fullscreen) lockOrientation();   // 拿到真实宽高后再定横竖屏
  });
  video.addEventListener('play', () => { setPlayIcon(); scheduleAutoHide(); });
  video.addEventListener('pause', () => { setPlayIcon(); clearTimeout(hideTimer); });
  video.addEventListener('playing', () => { hideLoading(); setPlayIcon(); scheduleAutoHide(); });
  video.addEventListener('waiting', () => { if (!video.paused) setStatus(T.buffering); });
  video.addEventListener('error', () => {
    if (!started) return;
    const err = video.error;
    if (video.currentTime > 0 && err && err.code !== 4) { setStatus(T.decode); return; }
    showError(err && err.code === 4 ? T.decode : T.network, false);
  });

  // 系统返回键：先退全屏、再退小窗，最后才是离开页面
  window.__androidBack = function () {
    if (fullscreen) { exitFullscreen(); return true; }
    if (mini) { exitMini(); return true; }
    goBack();
    return true;
  };

  function goBack() {
    clearInterval(pollTimer);
    exitFullscreen();
    exitMini();
    try { video.pause(); video.removeAttribute('src'); video.load(); } catch { /* ignore */ }
    // 弹层模式：通知父页关掉弹层；独立打开时退回上一页
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'player:close' }, '*');
        return;
      }
    } catch { /* ignore */ }
    if (history.length > 1) history.back();
    else location.href = '/';
  }

  async function start() {
    if (!itemId) { showError(T.noId); return; }
    showLoading(T.connecting);
    // 真连不上 Steam 时不要让加载圈转到天荒地老：给个进度提示 + 到时超时收尾
    const slowTimer = setTimeout(() => {
      try { $('p-loading-text').textContent = T.slow; } catch { /* ignore */ }
    }, 6000);
    try {
      await withTimeout(loadMeta(), META_TIMEOUT_MS);
    } catch (e) {
      clearTimeout(slowTimer);
      const msg = e && e.timeout
        ? (T.network || e.message)
        : (e.needLogin ? T.needLogin : e.message);
      showError(msg, e && e.needLogin);
      return;
    }
    clearTimeout(slowTimer);
    hideLoading();
    setStatus(T.ready);
    applyVolume();
    applyBright();
    speed = Math.min(3, Math.max(1, loadNum('playerSpeed', 1)));
    applySpeed(speed);
    video.src = '/api/play/video?id=' + encodeURIComponent(itemId);
    video.load();
    started = true;
    startPolling();
    syncTime();
    // 全局小窗 / 恢复大屏：带着起始位置继续播（进度继承）
    if (resumeAt > 0) {
      const seek = () => {
        try {
          const dur = video.duration || 0;
          video.currentTime = dur ? Math.min(resumeAt, Math.max(0, dur - 0.4)) : resumeAt;
        } catch { /* ignore */ }
      };
      if (video.readyState >= 1) seek();
      else video.addEventListener('loadedmetadata', seek, { once: true });
    }
    // 全局小窗：打开就自动播，不用再点一下
    if (isOverlayMini || resumeAt > 0) video.play().catch(() => { /* ignore */ });
  }

  // 全局小窗（原生悬浮窗）：只留精简控制，视频占满小窗
  if (isOverlayMini) {
    mini = true;
    document.body.classList.add('is-overlay-mini');
    // 直接写内联样式兜底：极小的悬浮窗里绝不能再出现大屏控件
    const big = $('p-ctrl');
    if (big) big.style.display = 'none';
    $('pm-bar').classList.remove('hidden');
    // 整个小窗都能拖：在视频区（touch 层）滑动 -> 原生 Mini.moveBy 移动悬浮窗。
    // 底部三个按钮在 touch 层之上（z 更高），点击不会被拖拽吃掉，也不会误触发移动。
    // 抖动/t 卡顿的两个来源都已处理：
    //   ① touchmove 一次事件就调一次原生，改窗口位置的 IPC + 重排会排队积压 —— 这里用 rAF 合并成一帧一次；
    //   ② 原生按每次的整数像素 round，小位移（<0.5px）会被丢掉，手指慢移时一顿一顿 —— 原生侧保留小数余量累加。
    if (miniBridge && typeof miniBridge.moveBy === 'function') {
      let dragging = false, lastX = 0, lastY = 0;
      let pendX = 0, pendY = 0, rafId = 0;
      const flush = () => {
        rafId = 0;
        if (!pendX && !pendY) return;
        const dx = pendX, dy = pendY;
        pendX = 0; pendY = 0;
        try { miniBridge.moveBy(dx, dy); } catch (err) { /* ignore */ }
      };
      const dragLayer = touch;
      if (dragLayer) {
        dragLayer.addEventListener('touchstart', (e) => {
          if (e.touches.length !== 1) return;
          dragging = true;
          lastX = e.touches[0].clientX;
          lastY = e.touches[0].clientY;
        }, { passive: true });
        dragLayer.addEventListener('touchmove', (e) => {
          if (!dragging || e.touches.length !== 1) return;
          // 吃掉浏览器的默认滚动/回弹，否则窗口移动时页面本身也在动，看起来更抖
          if (e.cancelable) e.preventDefault();
          // 传「相对视口的位移比例」，原生按窗口物理宽高换算，避开 viewport 缩放的 px 换算误差
          pendX += (e.touches[0].clientX - lastX) / (window.innerWidth || 1);
          pendY += (e.touches[0].clientY - lastY) / (window.innerHeight || 1);
          lastX = e.touches[0].clientX;
          lastY = e.touches[0].clientY;
          if (!rafId) rafId = requestAnimationFrame(flush);
        }, { passive: false });
        const endDrag = () => {
          if (!dragging) return;
          dragging = false;
          // 收尾把这一帧还没发出去的位移补上，松手不会「差一截」
          if (rafId) cancelAnimationFrame(rafId);
          flush();
          try { if (typeof miniBridge.commitDrag === 'function') miniBridge.commitDrag(); } catch (err) { /* ignore */ }
        };
        dragLayer.addEventListener('touchend', endDrag);
        dragLayer.addEventListener('touchcancel', endDrag);
      }
    }
  }

  start();
})();