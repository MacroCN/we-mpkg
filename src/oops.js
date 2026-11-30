'use strict';
/**
 * 进程级异常兜底 + 内部错误记录。
 *
 * 背景：安卓上 Node 是以 libnode 的形式跑在 App 进程里的，一次未捕获异常 / 未处理的
 * Promise 拒绝，就会把整个服务带下去，用户看到的是「用着用着 App 突然闪退」。桌面端
 * 下载中心是 spawn 出来的独立子进程，同样需要这套兜底（以前只有主服务装了）。
 *
 * 策略：记栈、记次数、进程继续跑。异常本身不代表状态一定坏了，但要让用户/开发者
 * 能知道「服务出过内部错误」，所以额外暴露 snapshot 给 /api/health。
 */
const MAX_RECENT = 5;

const state = {
  tag: null,
  count: 0,
  recent: [],
};

/** 只保留栈的前几行，够定位就行，避免日志被一次异常撑爆 */
function brief(e) {
  const text = String((e && (e.stack || e.message)) || e);
  return text.split('\n').slice(0, 8).join('\n');
}

function record(kind, e) {
  state.count += 1;
  const item = { kind, text: brief(e), at: Date.now() };
  state.recent.push(item);
  if (state.recent.length > MAX_RECENT) state.recent.shift();
  try { console.error(`[${kind}] ${item.text}`); } catch { /* 日志都写不出去也不能再抛 */ }
}

let installed = false;

/**
 * 安装兜底（幂等）。两个入口都在最前面调用：
 *   bin/wempkg.js（serve / 打包 / 命令行）
 *   bin/dlhub.js（桌面端独立下载中心子进程）
 * @param {{tag?: string}} opts
 */
function install(opts = {}) {
  if (installed) return state;
  installed = true;
  state.tag = opts.tag || 'wempkg';
  process.on('uncaughtException', (e) => record('uncaught', e));
  process.on('unhandledRejection', (e) => record('unhandled-rejection', e));
  return state;
}

/** 给 /api/health 用的只读快照 */
function snapshot() {
  const last = state.recent.length ? state.recent[state.recent.length - 1] : null;
  return { count: state.count, last, tag: state.tag };
}

module.exports = { install, snapshot, record };
