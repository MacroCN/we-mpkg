'use strict';
/**
 * 视频壁纸独立播放页。
 *
 * 数据流：/api/play/meta 先拿到 manifest 里的视频信息（大小、标题、已缓存字节），
 * 再把 <video> 指向 /api/play/video —— 后端按 HTTP Range 需求逐块从 Steam CDN 拉数据，
 * 前端只管播，看到一个字节就是一个字节。
 */
(function () {
  const ZH = (navigator.language || 'zh').toLowerCase().startsWith('zh');
  const T = ZH ? {
    connecting: '正在连接 Steam 取内容…',
    ready: '准备边下边播…',
    buffering: '缓冲中…',
    downloading: (a, b, p) => `边下边播 · 已获取 ${a} / ${b}（${p}%）`,
    cached: (b) => `已缓存到本地 · ${b}`,
    failed: '播放失败',
    retry: '重试',
    goSettings: '去设置登录',
    noId: '缺少壁纸 id，无法播放',
    notVideo: '这个条目里没有视频文件，不是视频壁纸',
    network: '连不上 Steam：请确认已登录并开着加速器/VPN',
    decode: '视频数据异常：分块下载可能失败，点重试会补上缺的部分',
  } : {
    connecting: 'Contacting Steam…',
    ready: 'Preparing stream…',
    buffering: 'Buffering…',
    downloading: (a, b, p) => `Streaming · ${a} / ${b} (${p}%)`,
    cached: (b) => `Cached locally · ${b}`,
    failed: 'Playback failed',
    retry: 'Retry',
    goSettings: 'Sign in',
    noId: 'Missing wallpaper id',
    notVideo: 'This item has no video file',
    network: 'Cannot reach Steam: check sign-in and VPN/proxy',
    decode: 'Bad video data: chunks may have failed, retry to fill the gaps',
  };

  const $ = (id) => document.getElementById(id);
  const qs = new URLSearchParams(location.search);
  const itemId = String(qs.get('id') || '').replace(/\D/g, '');
  const video = $('p-video');
  let meta = null;
  let pollTimer = null;
  let started = false;

  function fmt(n) {
    const b = Number(n) || 0;
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
    if (b >= 1024) return Math.round(b / 1024) + ' KB';
    return b + ' B';
  }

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
    video.classList.add('dim');
    $('p-error').classList.remove('hidden');
    $('p-error-text').textContent = text || T.failed;
    $('p-settings').classList.toggle('hidden', !needLogin);
  }

  function setStatus(text) {
    $('p-status').textContent = text;
  }

  function updateMeter() {
    if (!meta) return;
    const total = Number(meta.size) || 0;
    const got = Math.min(Number(meta.bytes) || 0, total);
    const pct = total ? Math.round((got / total) * 100) : 0;
    $('p-bar').style.width = pct + '%';
    $('p-sub').textContent = `${fmt(total)}${meta.complete
      ? ' · ' + (ZH ? '已缓存' : 'cached')
      : (meta.caching ? ' · ' + (ZH ? '后台缓存中' : 'caching') : '')}`;
    if (meta.complete) setStatus(T.cached(fmt(total)));
    else setStatus(T.downloading(fmt(got), fmt(total), pct));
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
    $('p-title').textContent = data.title || (ZH ? '壁纸 ' + itemId : 'Wallpaper ' + itemId);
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

  async function start() {
    if (!itemId) { showError(T.noId); return; }
    showLoading(T.connecting);
    try {
      await loadMeta();
    } catch (e) {
      showError(e.needLogin ? (ZH ? '需要先登录 Steam' : 'Sign in to Steam first') : e.message, e.needLogin);
      return;
    }
    hideLoading();
    setStatus(T.ready);
    video.src = '/api/play/video?id=' + encodeURIComponent(itemId);
    video.load();
    started = true;
    startPolling();
  }

  function goBack() {
    clearInterval(pollTimer);
    try { video.pause(); video.removeAttribute('src'); video.load(); } catch { /* ignore */ }
    if (history.length > 1) history.back();
    else location.href = '/';
  }

  video.addEventListener('loadedmetadata', () => { hideLoading(); updateMeter(); });
  video.addEventListener('playing', () => { hideLoading(); });
  video.addEventListener('waiting', () => {
    if (!video.paused) setStatus(T.buffering);
  });
  video.addEventListener('error', () => {
    if (!started) return;
    const err = video.error;
    // 已经放出来过一段就只提示，不把画面盖死
    if (video.currentTime > 0 && err && err.code !== 4) {
      setStatus(T.decode);
      return;
    }
    showError(err && err.code === 4 ? T.decode : T.network, false);
  });

  $('back').addEventListener('click', goBack);
  $('p-retry').addEventListener('click', () => {
    started = false;
    video.removeAttribute('src');
    video.load();
    start();
  });
  $('p-settings').addEventListener('click', () => { location.href = '/'; });

  // 安卓壳的返回键：这一页自己消费
  window.__androidBack = function () { goBack(); return true; };

  start();
})();
