'use strict';
/**
 * 离线自检：不依赖 Steam 网络，用合成数据验证
 *   - PKG/MPKG 容器读写
 *   - 解包 / 打包 / 参考文件替换
 *   - 创意工坊页面 HTML 解析
 *   - 完整流水线（模拟的工坊目录 -> mpkg）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const zlib = require('zlib');

const pkgformat = require('../src/pkgformat');
const packer = require('../src/pack');
const workshop = require('../src/workshop');
const tex = require('../src/tex');
const videoUtil = require('../src/video');
const { redactProxy } = require('../src/server');

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

/** 测试用：NUL 结尾字符串 */
function sstr(s) {
  const b = Buffer.from(s, 'latin1');
  return Buffer.concat([b, Buffer.from([0])]);
}
/** 测试用：int32 小端 */
function i32Buf(n) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(Math.trunc(n), 0);
  return b;
}

function test(name, fn) {
  if (fn && fn.constructor && fn.constructor.name === 'AsyncFunction') {
    failed++;
    const error = new Error('async 用例必须用 await testAsync(...)，否则失败不会被统计');
    failures.push({ name, error });
    console.log(`  ✘ ${name}\n      ${error.message}`);
    return;
  }
  try {
    fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`  ✘ ${name}\n      ${e.message}`);
  }
}

function tmp(name) {
  const dir = path.join(os.tmpdir(), `wempkg-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeScenePkg() {
  return pkgformat.buildPkg(pkgformat.MAGIC_PC, [
    { path: 'scene.json', data: Buffer.from('{"camera":{"fov":50},"objects":[]}') },
    { path: 'materials/particle.json', data: Buffer.from('{"passes":[]}') },
    { path: 'textures/背景.tex', data: Buffer.from('\u0000TEXV0005TEXI0001fake-tex-bytes') },
    { path: 'shaders/common.frag', data: Buffer.from('// pc shader') },
    { path: 'models/plane.json', data: Buffer.from('{"sprites":[]}') },
  ]);
}

function makeItemDir() {
  const dir = tmp('item');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    type: 'scene',
    file: 'scene.pkg',
    title: 'Test Scene Wallpaper',
    workshopid: '123456789',
    general: { properties: {} },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'scene.pkg'), makeScenePkg());
  fs.writeFileSync(path.join(dir, 'preview.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
  return dir;
}

console.log('\n[1] 容器读写');

test('公开代理地址时移除用户名和密码', () => {
  const display = redactProxy('http://user:secret@127.0.0.1:8080;https=user2:secret2@proxy.example:8443');
  assert.strictEqual(display, '127.0.0.1:8080;https=proxy.example:8443');
  assert.ok(!display.includes('secret'));
});

test('build -> parse 往返一致（含中文路径）', () => {
  const entries = [
    { path: 'project.json', data: Buffer.from('{"type":"video"}') },
    { path: 'materials/材质.json', data: Buffer.alloc(1024, 7) },
    { path: 'textures/a.tex', data: Buffer.alloc(333, 9) },
  ];
  const buf = pkgformat.buildPkg(pkgformat.MAGIC_MOBILE, entries);
  const parsed = pkgformat.parsePkg(buf);
  assert.strictEqual(parsed.magic, pkgformat.MAGIC_MOBILE);
  assert.strictEqual(parsed.entryCount, 3);
  assert.deepStrictEqual(parsed.entries.map((e) => e.path), entries.map((e) => e.path));
  for (let i = 0; i < entries.length; i++) {
    assert.strictEqual(parsed.entries[i].length, entries[i].data.length);
    assert.deepStrictEqual(parsed.entries[i].data, entries[i].data);
  }
});

test('offset/length 指向正确数据', () => {
  const buf = pkgformat.buildPkg(pkgformat.MAGIC_PC, [
    { path: 'a', data: Buffer.from('AAA') },
    { path: 'b', data: Buffer.from('BB') },
  ]);
  const parsed = pkgformat.parsePkg(buf);
  assert.strictEqual(parsed.entries[0].offset, 0);
  assert.strictEqual(parsed.entries[1].offset, 3);
  assert.strictEqual(parsed.entries[0].data.toString(), 'AAA');
});

test('非法 magic 会被拒绝', () => {
  const head = Buffer.alloc(4);
  head.writeInt32LE(5, 0);
  const bad = Buffer.concat([head, Buffer.from('HELLO')]);
  assert.throws(() => pkgformat.parsePkg(bad), /magic/);
});

console.log('\n[2] 解包与路径安全');

test('extractPkg 写出全部条目', () => {
  const dir = tmp('extract');
  const pkgPath = path.join(dir, 'scene.pkg');
  fs.writeFileSync(pkgPath, makeScenePkg());
  const out = path.join(dir, 'out');
  const res = pkgformat.extractPkg(pkgPath, out);
  assert.strictEqual(res.files.length, 5);
  assert.ok(fs.existsSync(path.join(out, 'scene.json')));
  assert.ok(fs.existsSync(path.join(out, 'textures', '背景.tex')));
});

test('路径穿越被拒绝', () => {
  const pkg = { entries: [{ path: '../evil.txt', data: Buffer.from('x') }] };
  const dir = tmp('safe');
  assert.throws(() => pkgformat.safeJoin(dir, '../evil.txt'), /不安全|逃逸/);
  assert.throws(() => pkgformat.safeJoin(dir, 'a/../../evil.txt'), /不安全|逃逸/);
  void pkg;
});

console.log('\n[3] 打包');

test('packDirToBuffer 把 project.json 放在最前', () => {
  const dir = tmp('pdir');
  fs.writeFileSync(path.join(dir, 'z.json'), '{}');
  fs.writeFileSync(path.join(dir, 'project.json'), '{}');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'a.txt'), 'a');
  const res = pkgformat.packDirToBuffer(dir, pkgformat.MAGIC_MOBILE);
  assert.strictEqual(res.entries[0].path, 'project.json');
  assert.strictEqual(res.entries.length, 3);
});

console.log('\n[4] 参考 mpkg 替换');

test('参考 mpkg 的 tex/着色器被替换，preview.gif 被补入', () => {
  const itemDir = makeItemDir();
  const workDir = tmp('work');
  const prepared = packer.prepareProjectDir(itemDir, { workDir, onLog: () => {} });
  const refPath = path.join(workDir, 'ref.mpkg');
  const ref = pkgformat.buildPkg(pkgformat.MAGIC_MOBILE, [
    { path: 'project.json', data: Buffer.from('{"type":"scene","title":"mobile"}') },
    { path: 'preview.gif', data: Buffer.from('GIF89a-fake-preview') },
    { path: 'textures/背景.tex', data: Buffer.from('\u0000TEXV0005TEXI0001mobile-etc2-tex-with-different-length') },
    { path: 'shaders/common.frag', data: Buffer.from('// mobile shader v2') },
  ]);
  fs.writeFileSync(refPath, ref);
  const stats = packer.applyReference(prepared.projectDir, refPath, () => {});
  assert.strictEqual(stats.stats.tex, 1);
  assert.strictEqual(stats.stats.frag, 1);
  assert.ok(fs.existsSync(path.join(prepared.projectDir, 'preview.gif')));
  const tex = fs.readFileSync(path.join(prepared.projectDir, 'textures', '背景.tex')).toString();
  assert.ok(tex.includes('mobile-etc2'), 'tex 未被替换');
});

test('参考 mpkg 的路径穿越条目被跳过，不写到目录外', () => {
  const itemDir = makeItemDir();
  const workDir = tmp('work-escape');
  const prepared = packer.prepareProjectDir(itemDir, { workDir, onLog: () => {} });
  const outside = path.join(workDir, 'outside.txt');
  fs.writeFileSync(outside, 'ORIGINAL');
  const refPath = path.join(workDir, 'evil.mpkg');
  fs.writeFileSync(refPath, pkgformat.buildPkg(pkgformat.MAGIC_MOBILE, [
    { path: '../outside.txt', data: Buffer.from('PWNED') },
    { path: '..\\outside.txt', data: Buffer.from('PWNED2') },
  ]));
  const stats = packer.applyReference(prepared.projectDir, refPath, () => {});
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'ORIGINAL');
  assert.ok(stats.warnings.some((w) => /不安全/.test(w)), '应给出跳过告警');
});

console.log('\n[5] 创意工坊页面解析');

const FIXTURE = `
<div class="workshopBrowsePagingInfo">Showing 1-2 of 12,345 entries</div>
<div class="workshopItem" data-publishedfileid="111111111">
  <a class="workshopItemAuthorName"><a href="https://steamcommunity.com/profiles/7656119">作者甲</a></a>
  <img class="workshopItemPreviewImage" src="https://images.steamusercontent.com/a.jpg">
  <div class="workshopItemTitle">星空夜景</div>
</div>
<div class="workshopItem" data-publishedfileid="222222222">
  <img class="workshopItemPreviewImage" src="https://images.steamusercontent.com/b.jpg">
  <div class="workshopItemTitle">Cyber City</div>
</div>`;

test('parseBrowseHtml 提取 id/标题/预览/总数', () => {
  const res = workshop.parseBrowseHtml(FIXTURE);
  assert.strictEqual(res.items.length, 2);
  assert.strictEqual(res.items[0].id, '111111111');
  assert.strictEqual(res.items[0].title, '星空夜景');
  assert.strictEqual(res.items[1].title, 'Cyber City');
  assert.ok(res.items[1].preview.includes('b.jpg'));
  assert.strictEqual(res.total, 12345);
});

test('buildBrowseUrl 参数正确（标签过多时放弃过滤）', () => {
  const url = workshop.buildBrowseUrl({ search: 'city night', sort: 'recent', tags: ['Scene', 'Video'], page: 2 });
  assert.ok(url.startsWith('https://steamcommunity.com/workshop/browse/?appid=431960'));
  assert.ok(url.includes('browsesort=mostrecent'));
  assert.ok(url.includes('p=2'));
  assert.ok(url.includes('searchtext=city%20night'));
  assert.ok(url.includes('requiredtags%5B%5D=Scene'));
  const many = workshop.buildBrowseUrl({ tags: Array.from({ length: 9 }, (_, i) => 't' + i) });
  assert.ok(!many.includes('requiredtags'), '超过 8 个标签应放弃过滤');
});

console.log('\n[6] 新版 SSR 页面');

test('SSR 页面（loaderData 嵌套 JSON 字符串）解析', () => {
  const data = {
    eresult: 1,
    current_page: 1,
    total_count: 12345,
    results: [{
      publishedfileid: '3841811070',
      title: 'SSR 壁纸',
      preview_url: 'https://images.steamusercontent.com/a.jpg',
      file_size: '1980000',
      time_created: 1794700000,
      time_updated: 1794800000,
      tags: [{ tag: 'Video', display_name: 'Video' }, { tag: 'Anime', display_name: 'Anime' }],
    }],
  };
  const state = { queryCache: [{ state: { data } }] };
  const ssr = { route: '/workshop/browse', loaderData: [JSON.stringify(state)] };
  const page = `<!DOCTYPE html><html><head><script type="application/json" id="valve-ssr-data">${JSON.stringify(ssr)}</script></head><body></body></html>`;
  const res = workshop.parseBrowseHtml(page);
  assert.strictEqual(res.legacy, false);
  assert.strictEqual(res.total, 12345);
  assert.strictEqual(res.items.length, 1);
  assert.strictEqual(res.items[0].title, 'SSR 壁纸');
  assert.strictEqual(res.items[0].fileSize, 1980000);
  assert.deepStrictEqual(res.items[0].tags, ['Video', 'Anime']);
});

console.log('\n[7] 1.3 检索与筛选');

test('官方已下线的「应用」类型被剔掉', () => {
  assert.ok(!workshop.POPULAR_TAGS.includes('Application'), 'POPULAR_TAGS 不应再有 Application');
  assert.ok(!workshop.buildBrowseUrl({ tags: ['Application', 'Scene'] }).includes('Application'), '构造 URL 时不应带 Application');
  assert.ok(workshop.isRemovedTag('application') && workshop.isRemovedTag('应用'));
});

const filterFixture = path.join(__dirname, '..', 'logs', 'debug', 'ws.html');
if (!fs.existsSync(filterFixture)) {
  skipped++;
  console.log('  - 跳过「筛选分组解析」：缺少本地抓包夹具 logs/debug/ws.html（不进仓库）');
} else {
  test('筛选分组解析：Application 从类型组消失', () => {
    const html = fs.readFileSync(filterFixture, 'utf8');
    const groups = workshop.extractFilterGroups(html);
    assert.ok(groups && groups.length, '应能解析出分组');
    for (const g of groups) {
      assert.ok(!g.tags.some((t) => workshop.isRemovedTag(t.name)), `${g.name} 组里仍有已下线标签`);
    }
    const type = groups.find((g) => g.name === 'Type');
    assert.ok(type && type.tags.length >= 3, 'Type 组应保留 Scene/Video/Web');
  });
}

test('days 只在 trend 排序下拼进 URL', () => {
  const url = workshop.buildBrowseUrl({ sort: 'trend', days: 90 });
  assert.ok(url.includes('days=90'));
  const other = workshop.buildBrowseUrl({ sort: 'recent', days: 90 });
  assert.ok(!other.includes('days='), '非 trend 排序不该带 days');
});

console.log('\n[8] 创意工坊登录态（账号范围）');

test('从 cookie 里解析 steamID64', () => {
  const wc = require('../src/webcookie');
  assert.strictEqual(wc.steamIdFromCookie('steamLoginSecure=76561198000000001%7C%7CeyJhbGci; sessionid=abc'), '76561198000000001');
  assert.strictEqual(wc.steamIdFromCookie('sessionid=abc'), '');
  assert.strictEqual(wc.steamIdFromCookie(null), '');
});

test('登录 cookie 排在 steamCookie 最前，可置空退回匿名', () => {
  const net = require('../src/net');
  const before = net.steamCookie();
  net.setLoginCookie('steamLoginSecure=76561198000000001%7C%7CDUMMY');
  const withLogin = net.steamCookie();
  assert.ok(withLogin.startsWith('steamLoginSecure=76561198000000001'), '登录态必须放最前');
  assert.ok(withLogin.includes('mature_content=1'), '年龄确认等偏好 cookie 仍要保留');
  net.setLoginCookie('');
  assert.strictEqual(net.steamCookie(), before.replace(/^;\s*/, ''), '置空后应完全回到匿名 cookie');
});

test('缓存状态与账号一致性', () => {
  const wc = require('../src/webcookie');
  const s = wc.cachedStatus();
  assert.strictEqual(typeof s.loggedIn, 'boolean');
  assert.strictEqual(typeof s.fresh, 'boolean');
  if (s.loggedIn) {
    assert.ok(/^\d{17}$/.test(s.steamId), 'steamID64 应为 17 位数字');
    assert.ok(s.at > 0);
  }
});

// ---- 官方筛选语义：组内「或」、组间「与」、空组不过滤 ----
test('筛选分组：空组 = 不过滤', () => {
  const r = workshop.expandTagGroups([]);
  assert.deepStrictEqual(r.combos, [[]]);
  assert.strictEqual(r.truncated, false);
});

test('筛选分组：组内多选展开成「或」', () => {
  const r = workshop.expandTagGroups([{ name: 'Genre', tags: ['Anime', 'Fantasy'] }]);
  assert.strictEqual(r.combos.length, 2);
  assert.deepStrictEqual(r.combos, [['Anime'], ['Fantasy']]);
});

test('筛选分组：组间是「与」（笛卡尔积）', () => {
  const r = workshop.expandTagGroups([
    { name: 'Genre', tags: ['Anime', 'Fantasy'] },
    { name: 'Type', tags: ['Video', 'Scene'] },
  ]);
  assert.strictEqual(r.combos.length, 4);
  assert.deepStrictEqual(r.combos, [
    ['Anime', 'Video'], ['Anime', 'Scene'], ['Fantasy', 'Video'], ['Fantasy', 'Scene'],
  ]);
});

test('筛选分组：去重 / 去空格 / 剔除已下线标签', () => {
  const r = workshop.expandTagGroups([{ name: 'Genre', tags: ['Anime', 'Anime', ' Fantasy '] }]);
  assert.deepStrictEqual(r.combos.map((c) => c[0]), ['Anime', 'Fantasy']);
  const r2 = workshop.expandTagGroups([{ name: 'Type', tags: ['Application', 'Video'] }]);
  assert.deepStrictEqual(r2.combos, [['Video']]);
});

test('筛选分组：组合过多退化为每组取第一个并标记 truncated', () => {
  const r = workshop.expandTagGroups([
    { name: 'A', tags: ['1', '2', '3'] },
    { name: 'B', tags: ['4', '5', '6'] },
  ]);
  assert.strictEqual(r.truncated, true);
  assert.deepStrictEqual(r.combos, [['1'], ['4']]);
});

console.log('\n[9] LZ4 块编解码');

test('LZ4 往返：随机数据 + 可压缩数据 + 空串', () => {
  const lz4 = require('../src/lz4');
  const random = Buffer.alloc(4096);
  for (let i = 0; i < random.length; i++) random[i] = (i * 7919 + (i >> 3)) & 0xff;
  const plain = Buffer.alloc(8192, 0x20); // 大片重复，保证能压
  for (const src of [Buffer.alloc(0), Buffer.from('a'), plain, random]) {
    const c = lz4.compress(src);
    if (src.length === 0) { assert.strictEqual(c.length, 0); continue; }
    const d = lz4.decompress(c, src.length);
    assert.deepStrictEqual(d, src);
  }
  assert.ok(lz4.compress(plain).length < plain.length / 4, '重复数据应显著压缩');
  assert.ok(lz4.compress(Buffer.alloc(1024, 1)).length < 64, '单色块应压得很小');
});

test('LZ4 解压会拒绝损坏的 offset', () => {
  const lz4 = require('../src/lz4');
  // token=0x00：0 字面量 + 匹配长度 4；随后 offset=0（非法）
  const bad = Buffer.from([0x00, 0x00, 0x00, 0x41]);
  assert.throws(() => lz4.decompress(bad, 8), /offset/);
});

console.log('\n[10] DXT 解码');

test('DXT1 纯色块 -> RGBA 精确还原', () => {
  const dxt = require('../src/dxt');
  // c0 = c1 = 0xF800 (纯红)，索引全 0 -> 调色板第 0 项
  const block = Buffer.alloc(8);
  block.writeUInt16LE(0xf800, 0);
  block.writeUInt16LE(0xf800, 2);
  block.writeUInt32LE(0, 4);
  const rgba = dxt.decode(block, 7, 4, 4);
  for (let i = 0; i < 16; i++) {
    assert.deepStrictEqual([rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]], [255, 0, 0, 255]);
  }
  assert.strictEqual(dxt.payloadSize(7, 4, 4), 8);
  assert.strictEqual(dxt.payloadSize(7, 5, 3), 16); // 边缘块按 4x4 补齐
});

test('DXT5 显式 alpha 端点与 3bit 索引', () => {
  const dxt = require('../src/dxt');
  const block = Buffer.alloc(16);
  block[0] = 255; block[1] = 0;     // a0 > a1 -> 8 档插值
  block[2] = 0; block[3] = 0; block[4] = 0; block[5] = 0; block[6] = 0; block[7] = 0;
  block.writeUInt16LE(0x07e0, 8);   // 纯绿
  block.writeUInt16LE(0x07e0, 10);
  block.writeUInt32LE(0, 12);
  const rgba = dxt.decode(block, 4, 4, 4); // 4 号格式 = DXT5
  for (let i = 0; i < 16; i++) {
    assert.strictEqual(rgba[i * 4 + 1], 255, '绿色通道应为 255');
    assert.strictEqual(rgba[i * 4 + 3], 255, '索引 0 的 alpha 应为 a0');
  }
});

console.log('\n[11] 纹理路由与转换（2.0）');

const texlib = require('../src/tex');

/** 组装一个 TEX（默认移动端容器形态） */
function buildTex(opts) {
  const {
    format = texlib.TEX_FORMAT.DXT1, flags = 0,
    texW = 4, texH = 4, imgW = texW, imgH = texH,
    imageFormat = -1, videoMp4 = 0, container = 'TEXB0004',
    images = [],
  } = opts;
  const parts = [Buffer.from('TEXV0005\0'), Buffer.from('TEXI0001\0')];
  const head = Buffer.alloc(28);
  head.writeInt32LE(format, 0);
  head.writeInt32LE(flags, 4);
  head.writeInt32LE(texW, 8);
  head.writeInt32LE(texH, 12);
  head.writeInt32LE(imgW, 16);
  head.writeInt32LE(imgH, 20);
  head.writeUInt32LE(0, 24);
  parts.push(head, Buffer.from(container + '\0'));
  const ic = Buffer.alloc(4);
  ic.writeInt32LE(images.length, 0);
  parts.push(ic);
  if (container === 'TEXB0003' || container === 'TEXB0004') {
    const ifmt = Buffer.alloc(container === 'TEXB0004' ? 8 : 4);
    ifmt.writeInt32LE(imageFormat, 0);
    if (container === 'TEXB0004') ifmt.writeInt32LE(videoMp4, 4);
    parts.push(ifmt);
  }
  for (const img of images) {
    const mc = Buffer.alloc(4);
    mc.writeInt32LE(img.mips.length, 0);
    parts.push(mc);
    for (const m of img.mips) {
      const recLen = container === 'TEXB0001' ? 8 : 16;
      const rec = Buffer.alloc(recLen);
      rec.writeInt32LE(m.w, 0);
      rec.writeInt32LE(m.h, 4);
      if (recLen === 16) {
        rec.writeInt32LE(m.lz4 ? 1 : 0, 8);
        rec.writeInt32LE(m.decompressed || m.bytes.length, 12);
      }
      const len = Buffer.alloc(4);
      len.writeInt32LE(m.bytes.length, 0);
      parts.push(rec, len, m.bytes);
    }
  }
  return Buffer.concat(parts);
}

/** CRC32（PNG 分块用） */
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'latin1');
  const body = Buffer.concat([typeBuf, data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** 生成一张纯色 RGBA PNG，用来模拟直通图纹理 */
function tinyPng(w, h, rgba = [0x30, 0x60, 0x90, 0xff]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 4);
    for (let x = 0; x < w; x++) Buffer.from(rgba).copy(row, 1 + x * 4);
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('DXT1 纹理会被转成移动端形态（RGBA8 + 单 mip）', () => {
  const block = Buffer.alloc(8);
  block.writeUInt16LE(0xf800, 0);
  block.writeUInt16LE(0xf800, 2);
  const src = buildTex({ images: [{ mips: [{ w: 4, h: 4, bytes: block }] }] });
  const r = texlib.convertTexBuffer(src, { relPath: 'materials/背景.tex' });
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.route, 'convert-dxt');
  const out = texlib.parseTex(r.bytes);
  assert.strictEqual(out.header.format, texlib.TEX_FORMAT.RGBA8888);
  assert.strictEqual(out.container.imageFormat, texlib.FREE_IMAGE.UNKNOWN);
  assert.strictEqual(out.images[0].mips.length, 1);
  const mip = out.images[0].mips[0];
  const rgba = mip.lz4 ? require('../src/lz4').decompress(mip.bytes, mip.decompressedBytes) : mip.bytes;
  assert.strictEqual(rgba.length, 4 * 4 * 4);
  assert.strictEqual(rgba[0], 255);
  assert.strictEqual(rgba[1], 0);
  assert.ok(texlib.isMobileCompatible(out), '转换结果应通过移动端形态校验');
});

test('已是移动端形态的纹理原样保留（不重复压缩）', () => {
  const pixels = Buffer.alloc(4 * 4 * 4, 0x40);
  const src = buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    images: [{ mips: [{ w: 4, h: 4, bytes: pixels, lz4: 0, decompressed: pixels.length }] }],
  });
  const r = texlib.convertTexBuffer(src, { relPath: 'a.tex' });
  assert.strictEqual(r.changed, false);
  assert.strictEqual(r.route, 'keep-mobile');
});

test('超预算纹理保留原文件并给出理由', () => {
  const src = buildTex({ texW: 20000, texH: 20000, imgW: 20000, imgH: 20000, images: [{ mips: [{ w: 20000, h: 20000, bytes: Buffer.alloc(64) }] }] });
  const info = texlib.inspectTex(src, { maxRgbaBytes: 64 * 1024 * 1024 });
  assert.strictEqual(info.route, 'keep-budget');
  assert.ok(/预算/.test(info.reason));
  const r = texlib.convertTexBuffer(src, { maxRgbaBytes: 64 * 1024 * 1024 });
  assert.strictEqual(r.changed, false);
});

test('画质档位只对彩色图降采样，数据图保持原尺寸', () => {
  const preset = texlib.presetOf('balanced');
  const rawTex = () => buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    container: 'TEXB0001',
    texW: 8, texH: 8, imgW: 8, imgH: 8,
    images: [{ mips: [{ w: 8, h: 8, bytes: Buffer.alloc(8 * 8 * 4, 0x20) }] }],
  });
  const color = texlib.convertTexBuffer(rawTex(), {
    relPath: 'materials/background_color.tex', preset, semantic: 'color',
  });
  // 8x8 缩小一半 -> 4x4
  assert.strictEqual(color.width, 4);
  assert.strictEqual(color.downsampled, true);
  const data = texlib.convertTexBuffer(rawTex(), {
    relPath: 'materials/normal_map.tex', preset, semantic: 'data',
  });
  assert.strictEqual(data.width, 8);
  assert.strictEqual(data.downsampled, false);
});

test('直通图逻辑尺寸大于载荷时按载荷缩放，不再报“裁剪尺寸大于原图”', () => {
  const src = buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    texW: 8, texH: 8, imgW: 8, imgH: 8,
    imageFormat: texlib.FREE_IMAGE.PNG,
    images: [{ mips: [{ w: 4, h: 4, bytes: tinyPng(4, 4) }] }],
  });
  const r = texlib.convertTexBuffer(src, {
    relPath: 'materials/2k_earth_daymap.tex', preset: texlib.presetOf('balanced'), semantic: 'color', scale: 0.5,
  });
  assert.ok(r.changed, '应正常转换，而不是保留原文件');
  assert.strictEqual(r.width, 2, '4x4 载荷按 0.5 缩到 2x2');
  assert.strictEqual(r.height, 2);
});

test('同一目录里的纹理按整包统一倍率缩放（不会各缩各的）', () => {
  const dir = tmp('texscale');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  const raw = (w, h) => buildTex({
    format: texlib.TEX_FORMAT.RGBA8888,
    container: 'TEXB0001',
    texW: w, texH: h, imgW: w, imgH: h,
    images: [{ mips: [{ w, h, bytes: Buffer.alloc(w * h * 4, 0x40) }] }],
  });
  fs.writeFileSync(path.join(dir, 'materials', 'background.tex'), raw(16, 16));
  fs.writeFileSync(path.join(dir, 'materials', '1.tex'), raw(8, 8));
  fs.writeFileSync(path.join(dir, 'materials', 'normal_map.tex'), raw(8, 8));
  const res = texlib.convertTexDir(dir, { preset: 'balanced' });
  const parsed = (name) => texlib.parseTex(fs.readFileSync(path.join(dir, 'materials', name)));
  assert.strictEqual(parsed('background.tex').header.imageWidth, 8, '16->8，倍率 0.5');
  assert.strictEqual(parsed('1.tex').header.imageWidth, 4, '无名贴图也必须跟主图一起缩到 0.5');
  assert.strictEqual(parsed('normal_map.tex').header.imageWidth, 8, '数据图不做有损缩放');
  assert.strictEqual(parsed('background.tex').header.textureWidth, 8, '头里的实际纹理尺寸必须和载荷一致');
});

test('semanticOf 识别数据图 / 彩色图 / 未知', () => {
  assert.strictEqual(texlib.semanticOf('materials/normal_map.tex'), 'data');
  assert.strictEqual(texlib.semanticOf('materials/roughness.tex'), 'data');
  assert.strictEqual(texlib.semanticOf('materials/background_albedo.tex'), 'color');
  assert.strictEqual(texlib.semanticOf('materials/1.tex'), 'unknown');
});

test('纹理目录转换：统计与告警自洽', () => {
  const dir = tmp('texdir');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  const block = Buffer.alloc(8);
  block.writeUInt16LE(0xf800, 0);
  block.writeUInt16LE(0xf800, 2);
  fs.writeFileSync(path.join(dir, 'materials', 'a.tex'), buildTex({ images: [{ mips: [{ w: 4, h: 4, bytes: block }] }] }));
  fs.writeFileSync(path.join(dir, 'materials', 'broken.tex'), Buffer.from('not a tex'));
  const res = texlib.convertTexDir(dir, { onLog: () => {} });
  assert.strictEqual(res.stats.total, 2);
  assert.strictEqual(res.stats.converted, 1);
  assert.strictEqual(res.stats.failed, 1);
  assert.strictEqual(res.warnings.length, 1);
});

console.log('\n[12] 转换计划与断点');

test('buildPlan 记录资源清单，Checkpoint 能判重与落盘', () => {
  const cp = require('../src/convertplan');
  const dir = tmp('plan');
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shaders'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'materials', 'a.tex'), buildTex({ images: [{ mips: [{ w: 4, h: 4, bytes: Buffer.alloc(8) }] }] }));
  fs.writeFileSync(path.join(dir, 'sound', 'bgm.mp3'), Buffer.alloc(10));
  fs.writeFileSync(path.join(dir, 'shaders', 'a.frag'), 'void main(){}');
  const plan = cp.buildPlan({ dir, preset: texlib.presetOf('high') });
  assert.strictEqual(plan.version, cp.PLAN_VERSION);
  assert.strictEqual(plan.resourceCount, 3);
  const kinds = plan.resources.map((r) => r.kind).sort();
  assert.deepStrictEqual(kinds, ['audio', 'shader', 'texture']);
  assert.ok(plan.resources.filter((r) => r.kind !== 'audio').every((r) => /^[0-9a-f]{64}$/.test(r.sha256)));

  const file = path.join(dir, 'cp.json');
  const checkpoint = new cp.Checkpoint(file);
  checkpoint.bind('high|v2');
  assert.strictEqual(checkpoint.isResolved('materials/a.tex', 'deadbeef'), false);
  checkpoint.record('materials/a.tex', 'in', 'out', 'convert-dxt');
  assert.strictEqual(checkpoint.isResolved('materials/a.tex', 'out'), true);
  assert.strictEqual(checkpoint.flush(), true);
  const reloaded = new cp.Checkpoint(file);
  assert.strictEqual(reloaded.loadedFromDisk, true);
  assert.strictEqual(reloaded.isResolved('materials/a.tex', 'out'), true);
  // 换档位后旧断点作废
  reloaded.bind('balanced|v2');
  assert.strictEqual(reloaded.isResolved('materials/a.tex', 'out'), false);
});

test('损坏的 checkpoint 按"无断点"处理而不是抛错', () => {
  const cp = require('../src/convertplan');
  const file = path.join(tmp('cp-bad'), 'cp.json');
  fs.writeFileSync(file, '{ this is not json');
  const c = new cp.Checkpoint(file);
  assert.strictEqual(c.loadedFromDisk, false);
  assert.strictEqual(c.isResolved('a', 'b'), false);
});

console.log('\n[13] 流式容器读取');

test('openPkg 与 parsePkg 结果一致，且按条目读取', () => {
  const entries = [
    { path: 'project.json', data: Buffer.from('{"type":"scene"}') },
    { path: 'materials/材质.json', data: Buffer.alloc(500, 3) },
  ];
  const dir = tmp('openpkg');
  const file = path.join(dir, 'a.mpkg');
  fs.writeFileSync(file, pkgformat.buildPkg(pkgformat.MAGIC_MOBILE, entries));
  const reader = pkgformat.openPkg(file);
  try {
    assert.strictEqual(reader.magic, pkgformat.MAGIC_MOBILE);
    assert.strictEqual(reader.entryCount, 2);
    assert.strictEqual(reader.entries[0].path, 'project.json');
    assert.deepStrictEqual(reader.readEntry(0), entries[0].data);
    assert.deepStrictEqual(reader.readEntry('materials/材质.json'), entries[1].data);
  } finally {
    reader.close();
  }
});

console.log('\n[14] 着色器结构性补丁');

const shader = require('../src/shadercompat');

test('sample 变量只在代码区改名，注释里不动', () => {
  const src = '// sample stays in comment\nvec4 sample = texture2D(t, uv);\nfloat x = 1;\n';
  const r = shader.rewriteAll(src, { relPath: 'materials/a.frag' });
  assert.ok(r.text.includes('vec4 _sample ='), '代码区的 sample 应改名');
  assert.ok(r.text.includes('// sample stays in comment'), '注释里的 sample 不应改');
  assert.ok(/float x = 1\.0;/i.test(r.text), '字面量补点仍然生效');
});

test('音频频谱打包下标被展开成一维索引', () => {
  const src = 'float a = g_AudioSpectrum64Left[i / 4][i % 4];';
  const r = shader.rewritePackedAudioSpectrum(src);
  assert.strictEqual(r.count, 1);
  assert.ok(r.text.includes('g_AudioSpectrum64Left[int(i)]'), r.text);
});

test('vec3 颜色累加器只在结构吻合时改写', () => {
  const ok = 'vec3 drawSence(float sence){\nvec4 col = vec4(0.,0.,0.,0.);\nreturn col;\n}';
  const r = shader.rewriteVec3ColorAccumulator(ok);
  assert.strictEqual(r.count, 1);
  assert.ok(r.text.includes('vec3 col = vec3(0.,0.,0.);'));
  const other = 'vec4 col = vec4(0.,0.,0.,0.);\n';
  assert.strictEqual(shader.rewriteVec3ColorAccumulator(other).count, 0);
});

test('xray 不再注入 g_PointerState（引擎自带，重复声明会编译失败）', () => {
  const src = 'varying vec2 v_PointerUV;\nvarying float v_PointerScale;\nvoid main(){ unprojectedUVs += 0.5; }';
  const r = shader.rewriteXray(src);
  assert.strictEqual(r.count, 0);
  assert.strictEqual(r.text, src);
});

test('预处理条件里的多余分号被去掉', () => {
  const src = '#if AUDIOSAMPLES == 16\nfloat a = 1;\n#elif AUDIOSAMPLES == 32;\nfloat a = 2;\n#endif\n';
  const r = shader.rewritePreprocessorCondition(src);
  assert.strictEqual(r.count, 1);
  assert.ok(r.text.includes('#elif AUDIOSAMPLES == 32\n'), r.text);
});

test('频谱 uniform 整数组拷贝展开成逐元素循环', () => {
  const src = '\tfloat left[AUDIOSAMPLES] = g_AudioSpectrum32Left;\n\tfloat l = left[i];\n';
  const r = shader.rewriteAudioSpectrumArray(src);
  assert.strictEqual(r.count, 1);
  assert.ok(!r.text.includes('float left[AUDIOSAMPLES] = g_AudioSpectrum32Left'), r.text);
  assert.ok(r.text.includes('float left[AUDIOSAMPLES];'), r.text);
  assert.ok(r.text.includes('float l = left[i];'), '使用处保持不动');
  const small = shader.rewriteAudioSpectrumArray('\tfloat s[8] = g_AudioSpectrum32Left;\n');
  assert.ok(small.text.includes('_s') && small.text.includes('< 8;'), '循环上界应跟实际数组长度一致：' + small.text);
});

test('频谱动态下标改写成循环取值（移动端 GLSL ES 只接受常量下标）', () => {
  const src = [
    '\tfloat left[AUDIOSAMPLES];',
    '\tfloat right[AUDIOSAMPLES];',
    '\tfloat i = floor(v_TexCoord.x * len);',
    '\tfloat l = saturate(mix(left[i], right[i], 0.5));',
  ].join('\n') + '\n';
  const r = shader.rewriteDynamicArrayIndex(src);
  assert.strictEqual(r.count, 2, r.text);
  assert.ok(!/left\[i\]|right\[i\]/.test(r.text), r.text);
  assert.ok(r.text.includes('for (int _i'), r.text);
  assert.ok(r.text.includes('l = saturate(mix(left[_i'), r.text);
  assert.ok(shader.hasResidualDynamicArrayIndex(src), '原写法应被判为不可移植');
  assert.ok(!shader.hasResidualDynamicArrayIndex(r.text), '改写后不应再有动态下标');
});

test('常量下标 / 循环变量下标不动', () => {
  const src = '\tfloat arr[4];\n\tvec4 a = arr[3];\n\tfor (int k = 0; k < 4; k++) s += arr[k];\n';
  const r = shader.rewriteDynamicArrayIndex(src);
  assert.strictEqual(r.count, 0);
  assert.strictEqual(r.text, src);
});

test('赋值语句里的动态下标也能改写（不是声明就不能丢初值）', () => {
  const src = '\tfloat arr[4];\n\tvec4 albedo;\n\tfloat i = floor(u);\n\talbedo.rgb = mix(arr[i], vec3(0.), 0.5);\n';
  const r = shader.rewriteDynamicArrayIndex(src);
  assert.strictEqual(r.count, 1, r.text);
  assert.ok(r.text.includes('albedo.rgb = mix(arr[_i'), r.text);
});

test('引擎注入的指针/视差 uniform 重复声明被去掉（互动效果的编译杀手）', () => {
  const src = 'uniform vec4 g_PointerState;\nuniform vec4 g_ParallaxPosition;\nvoid main(){ vec2 p = g_PointerState.xy; }\n';
  const r = shader.rewriteEngineUniformDecl(src);
  assert.strictEqual(r.count, 2, r.text);
  assert.ok(!r.text.includes('uniform vec4 g_PointerState'), r.text);
  assert.ok(r.text.includes('g_PointerState.xy'), '用法必须保留');
});

test('CRLF 文件里的 `* 2.0 - 1` 也补成 1.0（行尾 \\r 曾让改写静默失效）', () => {
  const src = '\tvec3 n1 = texSample2D(g_Texture2, rippleCoords.xy).xyz * 2.0 - 1;\r\n\tvec3 n2 = 2.0 - 1;\r\n';
  const r = shader.rewriteAll(src, { relPath: 'shaders/effects/a.frag' });
  assert.strictEqual(r.literalsChanged, 2, r.text);
  assert.ok(r.text.includes('* 2.0 - 1.0;'), r.text);
  assert.ok(/\r\n/.test(r.text), '换行风格保持 CRLF');
});

test('整数表达式塞进 float 变量时包一层 float()', () => {
  const src = 'const int sampleCount = 50;\nconst float sampleDrop = sampleCount - 1;\n';
  const r = shader.rewriteIntFloatMix(src);
  assert.strictEqual(r.count, 1, r.text);
  assert.ok(r.text.includes('const float sampleDrop = float(sampleCount - 1);'), r.text);
});

test('int / float 混型运算给 int 那侧套 float()', () => {
  const src = 'for (int i = 0; i < n; ++i) { x += (i / drop); }\n';
  const r = shader.rewriteIntFloatMix(src);
  assert.strictEqual(r.count, 1, r.text);
  assert.ok(r.text.includes('(float(i) / drop)'), r.text);
});

test('重复改写是幂等的（否则复检会把 float() 套两层变成 floatfloat）', () => {
  const src = '\tfloat gap = u_gap / (100 * AUDIOSAMPLES);\r\n\tfloat left[AUDIOSAMPLES] = g_AudioSpectrum32Left;\r\n';
  const once = shader.rewriteAll(src, { relPath: 'x.frag' }).text;
  const twice = shader.rewriteAll(once, { relPath: 'x.frag' }).text;
  assert.strictEqual(twice, once);
  assert.ok(!/floatfloat/.test(twice), twice);
});

console.log('\n[15] 图层兼容（音频频谱 / 叠加层 / 互动）与音频剥离');

/** 造一个最小工程：带音频频谱层 + 子层 + 重叠属性 */
function makeLayerProject(name, shaderBody) {
  const dir = tmp(name);
  fs.mkdirSync(path.join(dir, 'effects', 'bar'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'effects', 'plain'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shaders', 'effects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shaders', 'effects', 'bar.frag'), shaderBody);
  fs.writeFileSync(path.join(dir, 'shaders', 'effects', 'plain.frag'), 'void main(){}\n');
  fs.writeFileSync(path.join(dir, 'effects', 'bar', 'effect.json'), JSON.stringify({ dependencies: ['shaders/effects/bar.frag'] }));
  fs.writeFileSync(path.join(dir, 'effects', 'plain', 'effect.json'), JSON.stringify({ dependencies: ['shaders/effects/plain.frag'] }));
  fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sound', 'bgm.mp3'), Buffer.alloc(64));
  return dir;
}

test('音频频谱层：shader 可移植时保留（不再直接删掉）', () => {
  const dir = makeLayerProject('keepAudioLayer', 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 386, name: '纯色', image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] },
      { id: 2, name: '普通纯色', image: 'models/util/solidlayer.json', effects: [{ file: 'effects/plain/effect.json' }] },
    ],
  }));
  const r = packer.repairSceneCompat(dir, {});
  assert.strictEqual(r.removed.length, 0);
  assert.strictEqual(r.kept.length, 1);
  assert.strictEqual(r.warnings.length, 0);
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.deepStrictEqual(scene.objects.map((o) => o.id), [386, 2]);
});

test('音频频谱层：shader 改写后仍不可移植时才移除，并把子层重挂到祖父层', () => {
  const dir = makeLayerProject('dropAudioLayer', 'uniform float g_AudioSpectrum32Left[32];\n\tfloat arr[AUDIOSAMPLES];\n\tfloat i = floor(u);\n\tfloat l = arr[i];\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 113, name: '容器', solid: true },
      { id: 386, name: '纯色', parent: 113, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] },
      { id: 114, name: 'Year 年', parent: 386 },
    ],
  }));
  const r = packer.repairSceneCompat(dir, {});
  assert.strictEqual(r.removed.length, 1);
  assert.ok(r.warnings[0].includes('纯色'), r.warnings[0]);
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.deepStrictEqual(scene.objects.map((o) => o.id), [113, 114]);
  assert.strictEqual(scene.objects.find((o) => o.id === 114).parent, 113, '子层要重挂到祖父层，不能变孤儿');
});

test('叠加层：alpha 字符串归一为数字，孤儿父级断开', () => {
  const dir = tmp('overlay');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 1, name: '底图' },
      { id: 2, name: '叠加', alpha: '0.35', parent: 99, multiply: '1 1 1' },
    ],
  }));
  const r = packer.repairSceneCompat(dir, {});
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(scene.objects[1].alpha, 0.35);
  assert.strictEqual(scene.objects[1].parent, undefined);
  assert.strictEqual(scene.objects[1].multiply, '1 1 1', '叠加属性必须原样保留');
  assert.deepStrictEqual(r.repaired.map((x) => x.action).sort(), ['alpha-numeric', 'orphan-parent-dropped']);
});

test('双主题图层：由用户属性控制的 visible 保留原样，交给 WE 运行时切换', () => {
  const dir = tmp('themes');
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    general: { properties: { theme: { value: 1 }, glow: { value: true } } },
  }));
  const writeScene = () => fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [
      { id: 1, name: '主题2', visible: { user: { name: 'theme', condition: '== 1' }, value: true } },
      { id: 2, name: '主题2-简写', visible: { user: 'theme', value: true } },
      { id: 3, name: '未知属性', visible: { user: { name: 'nope' }, value: true } },
      { id: 4, name: '纯值', visible: { value: false } },
    ],
  }));
  writeScene();
  const logs = [];
  const changed = packer.flattenSceneVisibility(dir, { onLog: (m) => logs.push(m) });
  const scene = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(typeof scene.objects[0].visible, 'object', '属性控制的主题层必须保留对象形式');
  assert.deepStrictEqual(scene.objects[0].visible, { user: { name: 'theme', condition: '== 1' }, value: true });
  assert.strictEqual(typeof scene.objects[1].visible, 'object', 'user 写成字符串的也要保留');
  assert.strictEqual(scene.objects[2].visible, true, '属性不存在的照样固化成布尔');
  assert.strictEqual(scene.objects[3].visible, false);
  assert.strictEqual(changed, 2, '只剩两条没有属性控制的图层被固化');
  assert.ok(logs.some((m) => m.includes('保留 2 个属性控制的图层')), logs.join('|'));

  // 旧行为仍可用：全部固化
  writeScene();
  packer.flattenSceneVisibility(dir, { onLog: () => {}, preservePropertyLayers: false });
  const frozen = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  assert.strictEqual(frozen.objects[0].visible, true, 'theme=1 时主题2 应可见');
  assert.strictEqual(frozen.objects[1].visible, true);
});

test('--drop-audio-layers 可强制移除音频频谱层', () => {
  const dir = makeLayerProject('forceDrop', 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 386, name: '纯色', image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] }],
  }));
  const r = packer.repairSceneCompat(dir, { dropAudioLayers: true });
  assert.strictEqual(r.removed.length, 1);
  assert.ok(r.removed[0].reason.includes('手动'));
});

test('有音频交互时保留音频，否则剥离', () => {
  const dir = makeLayerProject('audioKeep', 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/bar/effect.json' }] }],
  }));
  assert.ok(packer.sceneUsesAudioSpectrum(dir));
  assert.ok(packer.sceneHasAudioReactive(dir));
  const keptAudio = packer.stripAudio(dir, {});
  assert.strictEqual(keptAudio.removed, 0);
  assert.strictEqual(keptAudio.keptForAudioReactive, true);
  assert.ok(fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));

  const dir2 = makeLayerProject('audioStrip', 'void main(){}\n');
  fs.writeFileSync(path.join(dir2, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, effects: [{ file: 'effects/plain/effect.json' }] }],
  }));
  const removed = packer.stripAudio(dir2, {});
  assert.strictEqual(removed.removed, 1);
});

test('音频交互写在 JSON 属性里也算（同样保留音频）', () => {
  const dir = makeLayerProject('audioJson', 'void main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/plain/effect.json' }] }],
    audioSpectrum: true,
  }));
  assert.ok(!packer.sceneUsesAudioSpectrum(dir));
  assert.ok(packer.sceneHasAudioReactive(dir));
  const r = packer.stripAudio(dir, {});
  assert.strictEqual(r.removed, 0);
  assert.strictEqual(r.keptForAudioReactive, true);
  assert.ok(fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));
});

test('音频交互只写在未被引用的着色器里也算（保留音频）；--drop-audio 例外', () => {
  const dir = makeLayerProject('audioOrphan', 'void main(){}\n');
  fs.writeFileSync(path.join(dir, 'scene.json'), JSON.stringify({
    objects: [{ id: 1, image: 'models/util/solidlayer.json', effects: [{ file: 'effects/plain/effect.json' }] }],
  }));
  // 没挂到任何对象上的着色器（material / 子层间接引用，sceneUsesAudioSpectrum 解析不到）
  fs.writeFileSync(path.join(dir, 'effects', 'orphan.frag'), 'uniform float g_AudioSpectrum32Left[32];\nvoid main(){}\n');
  assert.ok(!packer.sceneUsesAudioSpectrum(dir), '场景对象依赖里确实没有频谱');
  assert.ok(packer.sceneHasAudioReactive(dir), '兜底扫描要能发现');
  assert.strictEqual(packer.stripAudio(dir, {}).keptForAudioReactive, true);
  assert.ok(fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));

  // 强制剥离：autoKeepAudioReactive=false（CLI --drop-audio）
  const r = packer.stripAudio(dir, { autoKeepAudioReactive: false });
  assert.strictEqual(r.keptForAudioReactive, false);
  assert.strictEqual(r.removed, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));
});

test('默认剥离音频，preserveAudio 时保留', () => {
  const dir = tmp('audio');
  fs.mkdirSync(path.join(dir, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sound', 'bgm.mp3'), Buffer.alloc(64));
  fs.writeFileSync(path.join(dir, 'scene.json'), '{}');
  const removed = packer.stripAudio(dir, {});
  assert.strictEqual(removed.removed, 1);
  assert.strictEqual(removed.bytes, 64);
  assert.ok(!fs.existsSync(path.join(dir, 'sound', 'bgm.mp3')));

  const dir2 = tmp('audio2');
  fs.mkdirSync(path.join(dir2, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'sound', 'bgm.mp3'), Buffer.alloc(64));
  const kept = packer.stripAudio(dir2, { preserveAudio: true });
  assert.strictEqual(kept.removed, 0);
  assert.ok(fs.existsSync(path.join(dir2, 'sound', 'bgm.mp3')));
});

(async () => {
  console.log('\n[16] 下载中心：队列 / 并发 / 断点');

const dlhub = require('../src/dlhub');

/** 造一个可手动控制完成时机的假 runner */
function deferredRunner() {
  const calls = [];
  let started = 0;
  const runner = (job, hooks) => {
    started++;
    let resolve;
    let reject;
    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    calls.push({ job, hooks, resolve, reject, started });
    return p;
  };
  return { runner, calls, get started() { return started; } };
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 等到条件成立（最多 timeout 毫秒）。
 * 调度靠事件循环推进：Windows 上跑全量测试时固定的 10ms 等待会被杀毒/文件写入拖过去，
 * 从而出现「running 还是 0」的假失败。改成轮询后慢机器也不会误报。
 */
async function waitUntil(fn, timeout = 2000, step = 10) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (fn()) return true;
    await sleepMs(step);
  }
  return !!fn();
}

await testAsync('并发上限 3：第 4 条任务排队，前一条结束后自动补位', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub1'), 'state.json'), maxConcurrent: 3 });
  const ids = [1, 2, 3, 4, 5].map((i) => hub.add({ id: String(i), title: `t${i}` }).id);
  await waitUntil(() => hub.stats().running === 3 && hub.stats().queued === 2);
  assert.strictEqual(hub.stats().running, 3, '只应有 3 条在跑');
  assert.strictEqual(hub.stats().queued, 2);
  d.calls[0].resolve({ result: { outFile: '/tmp/a.mpkg', size: 1, type: 'scene' } });
  await waitUntil(() => d.calls.length >= 4 && hub.stats().running === 3);
  assert.strictEqual(hub.stats().running, 3, '空出一个位置应立刻补上第 4 条');
  assert.strictEqual(hub.get(ids[0]).state, 'done');
  for (const c of d.calls) c.resolve({ result: {} });
  await sleepMs(30);
  hub.stop();
});

await testAsync('进度：下载阶段按字节算百分比，速度/ETA 随之更新', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub2'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '77' });
  await sleepMs(10);
  d.calls[0].hooks.onProgress({ phase: 'download', percent: 25, bytes: 25, total: 100, detail: '下载 a.png' });
  assert.strictEqual(job.progress.percent, 25);
  assert.strictEqual(job.progress.dlPercent, 25);
  assert.strictEqual(job.progress.bytes, 25);
  assert.strictEqual(job.progress.total, 100);
  assert.strictEqual(job.progress.detail, '下载 a.png');
  d.calls[0].hooks.onProgress({ phase: 'convert', done: 2, total: 4 });
  // 下载层进入打包后锁 100，纹理转换进度记在打包层（深色覆盖条），不再和下载混成一个百分比
  assert.strictEqual(job.state, 'packing', '进入打包阶段任务状态必须切到 packing，否则界面一直显示下载中');
  assert.strictEqual(job.progress.dlPercent, 100, '开始打包后下载层应为 100%');
  assert.strictEqual(job.progress.packDone, 2);
  assert.strictEqual(job.progress.packTotal, 4);
  assert.ok(job.progress.packPercent > 8 && job.progress.packPercent < 66, '纹理转换在打包层区间内推进');
  assert.strictEqual(job.progress.percent, job.progress.packPercent);
  assert.strictEqual(job.progress.speed, 0, '打包阶段不再挂下载速率');
  d.calls[0].resolve({ result: {} });
  await sleepMs(20);
  assert.strictEqual(hub.get(job.id).state, 'done');
  assert.strictEqual(hub.get(job.id).progress.percent, 100);
  assert.strictEqual(hub.get(job.id).progress.packPercent, 100);
  hub.stop();
});

await testAsync('速率：按采样窗口算，字节回退时作废', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub2b'), 'state.json'), maxConcurrent: 1 });
  const job = hub.add({ id: '78' });
  await sleepMs(10);
  const onProgress = d.calls[0].hooks.onProgress;
  onProgress({ phase: 'download', bytes: 0, total: 4096 });
  await sleepMs(700);
  onProgress({ phase: 'download', bytes: 1400, total: 4096 });
  // 700ms 传了 1400B → 约 2KB/s
  assert.ok(job.progress.speed > 1400 && job.progress.speed < 2600, `速率应在 ~2KB/s，实际 ${job.progress.speed}`);
  assert.ok(job.progress.eta > 0, 'ETA 应算出来');
  // 换了文件 / 重试导致字节回退：旧速率必须作废
  onProgress({ phase: 'download', bytes: 100, total: 4096 });
  assert.strictEqual(job.progress.speed, 0, '字节回退后速率重置为 0');
  assert.strictEqual(job.progress.eta, null);
  d.calls[0].resolve({ result: {} });
  await sleepMs(20);
  hub.stop();
});

await testAsync('取消：排队的立即取消，运行中的在阶段边界停', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub3'), 'state.json'), maxConcurrent: 1 });
  const j1 = hub.add({ id: '1' });
  const j2 = hub.add({ id: '2' });
  await sleepMs(10);
  assert.strictEqual(hub.cancel(j2.id), true);
  assert.strictEqual(j2.state, 'cancelled');
  assert.strictEqual(hub.cancel(j1.id), true);
  assert.strictEqual(d.calls[0].hooks.isCancelled(), true, '运行中的任务应看到取消标记');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await sleepMs(20);
  assert.strictEqual(j1.state, 'cancelled');
  hub.stop();
});

await testAsync('失败后重试会重新排队', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub4'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '9' });
  await sleepMs(10);
  d.calls[0].reject(new Error('网络断了'));
  await sleepMs(20);
  assert.strictEqual(job.state, 'failed');
  assert.match(job.error, /网络断了/);
  const again = hub.retry(job.id);
  assert.strictEqual(again.state, 'queued');
  await sleepMs(20);
  assert.strictEqual(d.calls.length, 2, '重试应产生第二次执行');
  d.calls[1].resolve({ result: {} });
  await sleepMs(20);
  assert.strictEqual(job.state, 'done');
  hub.stop();
});

await testAsync('队列落盘：重启后未完成任务重新排队、完成记录保留', async () => {
  const dir = tmp('hub5');
  const file = path.join(dir, 'state.json');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file, maxConcurrent: 3 });
  const a = hub.add({ id: '11', title: '完成过的' });
  await sleepMs(10);
  d.calls[0].resolve({ result: { outFile: '/tmp/x.mpkg', size: 12, type: 'scene' } });
  await sleepMs(20);
  const b = hub.add({ id: '12', title: '跑到一半' });
  await sleepMs(10);
  hub.persistNow();
  hub.stop();

  const d2 = deferredRunner();
  const hub2 = dlhub.createHub({ runner: d2.runner, file, maxConcurrent: 3 });
  assert.strictEqual(hub2.get(a.id).state, 'done', '完成的记录应保留');
  assert.strictEqual(hub2.get(b.id).state, 'queued', '中断的任务应重新排队');
  await sleepMs(20);
  assert.strictEqual(d2.calls.length, 1, '重启后自动续跑');
  d2.calls[0].resolve({ result: {} });
  await sleepMs(10);
  hub2.stop();
});

await testAsync('历史超过 20 条会裁剪，运行中也能 forget（先取消再删记录）', async () => {
  let n = 0;
  const fastRunner = () => Promise.resolve({ result: { outFile: `/tmp/x${++n}.mpkg`, size: 1, type: 'scene' } });
  const hub = dlhub.createHub({ runner: fastRunner, file: path.join(tmp('hub6'), 'state.json'), maxConcurrent: 3 });
  for (let i = 0; i < 27; i++) hub.add({ id: String(100 + i) });
  await sleepMs(200);
  assert.ok(hub.list().length <= 23, `历史应被裁剪到 20 条左右，实际 ${hub.list().length}`);
  const doneId = hub.list().find((j) => j.state === 'done').id;
  assert.strictEqual(hub.forget(doneId), true, '已完成任务可移除');
  const queued = hub.add({ id: '999' });
  assert.strictEqual(hub.forget(queued.id), true, '排队中的也应能移除');
  assert.strictEqual(hub.get(queued.id), null, '移除后记录立刻消失');
  assert.strictEqual(queued.cancelRequested, true, '移除排队任务要同时发取消信号');
  hub.stop();
});

await testAsync('暂停 / 继续：只在下载中生效，暂停可被取消打断', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6b'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '7001' });
  await sleepMs(10);
  assert.strictEqual(job.state, 'downloading');
  assert.strictEqual(hub.pause(job.id), true);
  assert.strictEqual(job.paused, true);
  assert.strictEqual(hub.view(job).paused, true, '接口返回要带 paused');
  assert.strictEqual(d.calls[0].hooks.isPaused(), true, 'runner 应能看到暂停标记');
  assert.strictEqual(hub.resume(job.id), true);
  assert.strictEqual(job.paused, false);
  assert.strictEqual(d.calls[0].hooks.isPaused(), false);
  assert.strictEqual(hub.pause(job.id), true, '再次暂停');
  assert.strictEqual(hub.cancel(job.id), true);
  assert.strictEqual(job.paused, false, '取消要清掉暂停，否则分块循环卡在等待里');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await sleepMs(20);
  assert.strictEqual(job.state, 'cancelled');
  // 已结束的不能再暂停
  assert.strictEqual(hub.pause(job.id), false);
  hub.stop();
});

await testAsync('暂停成功后结束：不能把「已暂停」留在 done 卡片上', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6c'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '7002' });
  await sleepMs(10);
  hub.pause(job.id);
  assert.strictEqual(job.paused, true);
  // 暂停在最后几个分块时，任务仍可能跑完
  d.calls[0].resolve({ result: { outFile: '/tmp/p2.mpkg', size: 1, type: 'scene' } });
  await sleepMs(20);
  assert.strictEqual(job.state, 'done');
  assert.strictEqual(job.paused, false, '完成的任务必须清掉暂停标记');
  assert.strictEqual(hub.view(job).paused, false);
  hub.stop();
});

await testAsync('暂停中失败 → 重试不应继承暂停（否则一进下载就卡住）', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6d'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '7003' });
  await sleepMs(10);
  hub.pause(job.id);
  d.calls[0].reject(new Error('网络断了'));
  await sleepMs(20);
  assert.strictEqual(job.state, 'failed');
  assert.strictEqual(job.paused, false, '失败时也要清掉暂停标记');
  const again = hub.retry(job.id);
  assert.strictEqual(again.paused, false, '重试必须从非暂停状态开始');
  await sleepMs(20);
  assert.strictEqual(d.calls.length, 2);
  d.calls[1].resolve({ result: {} });
  await sleepMs(20);
  assert.strictEqual(job.state, 'done');
  hub.stop();
});

await testAsync('移除运行中任务：立刻从列表消失，但记录等停下来才删；同条目重下会被拒', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub6e'), 'state.json'), maxConcurrent: 3 });
  const job = hub.add({ id: '8001' });
  await sleepMs(10);
  assert.strictEqual(job.state, 'downloading');
  assert.strictEqual(hub.forget(job.id), true);
  assert.strictEqual(hub.list().some((j) => j.id === job.id), false, '列表里应立刻看不到');
  assert.ok(hub.get(job.id), '记录要留到 runner 真正退出');
  assert.strictEqual(job.cancelRequested, true);
  assert.throws(() => hub.add({ id: '8001' }), /已有任务在跑/, '同条目不能并发写同一个下载目录');
  d.calls[0].reject(new (require('../src/packjob').CancelledError)());
  await sleepMs(30);
  assert.strictEqual(hub.get(job.id), null, '停止后记录应自动删掉');
  // 现在可以重新下了
  const again = hub.add({ id: '8001' });
  assert.ok(again.id);
  hub.stop();
});

await testAsync('HTTP 接口：创建 / 列表 / 取消 / 文件', async () => {
  const http = require('http');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub7'), 'state.json'), maxConcurrent: 3 });
  const server = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;

  const req = (method, p, body) => new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {} }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });

  const ping = await req('GET', '/api/hub/ping');
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(ping.json.maxConcurrent, 3);

  const created = await req('POST', '/api/hub/jobs', { id: '300', title: '接口测试' });
  assert.strictEqual(created.status, 200);
  const jobId = created.json.jobId;

  const list = await req('GET', '/api/hub/jobs');
  assert.strictEqual(list.json.jobs.length, 1);
  assert.strictEqual(list.json.jobs[0].title, '接口测试');

  const one = await req('GET', `/api/hub/jobs/${jobId}`);
  assert.strictEqual(one.status, 200);
  assert.strictEqual(one.json.itemId, '300');

  const pause = await req('POST', `/api/hub/jobs/${jobId}/pause`);
  assert.strictEqual(pause.status, 200, '运行中的任务应能暂停');
  const resumed = await req('POST', `/api/hub/jobs/${jobId}/resume`);
  assert.strictEqual(resumed.status, 200, '暂停中的任务应能继续');

  const cancel = await req('POST', `/api/hub/jobs/${jobId}/cancel`);
  assert.strictEqual(cancel.status, 200);

  const missing = await req('GET', '/api/hub/jobs/d999');
  assert.strictEqual(missing.status, 404);

  // 文件接口：伪造一个已完成任务
  const fdir = tmp('hubfile');
  fs.mkdirSync(fdir, { recursive: true });
  const outFile = path.join(fdir, 'x.mpkg');
  fs.writeFileSync(outFile, Buffer.from('mpkg-bytes'));
  const j = hub.add({ id: '301' });
  j.state = 'done';
  j.result = { outFile, size: 10, type: 'scene' };
  const file = await req('GET', `/api/hub/file/${j.id}`);
  assert.strictEqual(file.status, 200);
  assert.strictEqual(file.text, 'mpkg-bytes');

  // 安卓端「导入壁纸引擎」要靠绝对路径：列表接口必须带 outPath
  const jobsList = await req('GET', '/api/hub/jobs');
  const listed = (JSON.parse(jobsList.text).jobs || []).find((x) => x.id === j.id);
  assert.ok(listed, '列表里应能看到该任务');
  assert.strictEqual(listed.outPath, outFile, '列表必须返回成品绝对路径 outPath');
  assert.strictEqual(listed.outFile, 'x.mpkg', 'outFile 仍只给文件名');
  // 详情抽屉读的是 result.outPath（不是顶层），两个地方都要给
  assert.strictEqual(listed.result && listed.result.outPath, outFile, 'result 里也要带绝对路径');

  server.close();
  hub.stop();
});

await testAsync('ensureHub：已有 hub 时直接复用（不重复拉起进程）', async () => {
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('hub8'), 'state.json'), maxConcurrent: 3 });
  const server = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const info = await dlhub.pingHub(port, 2000);
  assert.ok(info && info.ok, 'ping 应返回 ok');
  assert.strictEqual(info.embedded, undefined);
  server.close();
  hub.stop();
});

  await testAsync('整条流水线：工坊目录 -> mpkg（async）', async () => {    const itemDir = makeItemDir();
    const outDir = tmp('out2');
    const res = await packer.packFromItemDir(itemDir, { id: '999', title: 'Async', outDir, onLog: () => {} });
    assert.ok(fs.existsSync(res.outFile));
  });
  await testAsync('打包接入档位 / 计划 / 音频 / 视频 magic（2.0）', async () => {
    const itemDir = makeItemDir();
    const outDir = tmp('out2v');
    const logs = [];
    const res = await packer.packFromItemDir(itemDir, {
      id: '1000',
      title: 'V2',
      outDir,
      preset: 'smooth',
      videoMagic: '0014',
      onLog: (l) => logs.push(l),
    });
    assert.ok(fs.existsSync(res.outFile));
    assert.strictEqual(res.preset.id, 'smooth');
    assert.strictEqual(res.magic, pkgformat.MAGIC_MOBILE); // 类型不是 video，仍用 0020
    assert.ok(res.tex && typeof res.tex.converted === 'number');
    assert.ok(res.shader && typeof res.shader.total === 'number');
    assert.ok(res.audio && typeof res.audio.removed === 'number');
    assert.ok(res.plan && res.plan.resourceCount > 0, '应返回转换计划摘要');
    assert.strictEqual(res.plan.preset.id, 'smooth');
    assert.strictEqual(res.planFile, null, '不续转时不保留工作目录，planFile 应为 null');
    // 续转时保留工作目录并把计划/断点落盘
    const keep = await packer.packFromItemDir(makeItemDir(), {
      id: '1001', title: 'V2Resume', outDir: tmp('out2r'), resume: true, onLog: () => {},
    });
    assert.ok(fs.existsSync(keep.planFile), '续转时应写出转换计划');
    assert.ok(fs.existsSync(keep.checkpointFile), '续转时应写出断点文件');
    const planDisk = JSON.parse(fs.readFileSync(keep.planFile, 'utf8'));
    assert.strictEqual(planDisk.version, 2);
    assert.ok(planDisk.resources.length > 0);
    // 视频类型 + 显式指定时用 0014
    assert.strictEqual(packer.pickMagic('video', '0014'), pkgformat.MAGIC_MOBILE_VIDEO);
    assert.strictEqual(packer.pickMagic('video'), pkgformat.MAGIC_MOBILE);
    assert.strictEqual(packer.pickMagic('scene', '0014'), pkgformat.MAGIC_MOBILE);
  });

  await testAsync('打包各阶段会推进度事件（prepare → inspect → convert → shader → write → done）', async () => {
    const itemDir = makeItemDir();
    const phases = [];
    const convertInfo = [];
    const res = await packer.packFromItemDir(itemDir, {
      id: '1002', title: 'Progress', outDir: tmp('out2p'),
      onLog: () => {},
      onProgress: (p) => {
        if (!phases.includes(p.phase)) phases.push(p.phase);
        if (p.phase === 'convert' && p.total) convertInfo.push([p.done, p.total]);
      },
    });
    assert.ok(fs.existsSync(res.outFile));
    assert.deepStrictEqual(phases, ['prepare', 'inspect', 'convert', 'shader', 'write', 'done']);
    assert.ok(convertInfo.length >= 2, '转换阶段应收到达标/总数');
    assert.strictEqual(convertInfo[0][0], 0, '转换从 0 开始');
  });

  await testAsync('未知容器输入会报错', async () => {    const f = path.join(tmp('bad'), 'x.pkg');
    fs.writeFileSync(f, Buffer.from('not a pkg at all'));
    await assert.rejects(() => packer.packFromPath(f, { onLog: () => {} }), /magic|长度/);
  });

  console.log('\n[17] CDN 节点分类 / 排序 / 失败换点');
  const cdn = require('../src/cdn');

  test('主机名分类：阿里、Edgenext、Akamai、Fastly、就近集群', () => {
    const ali = cdn.classifyHost('alibaba.cdn.steampipe.steamcontent.com');
    assert.strictEqual(ali.provider, 'alibaba');
    assert.strictEqual(ali.domestic, true, '阿里 CDN 应视为国内节点');
    const edge = cdn.classifyHost('edgenext.cdn.steampipe.steamcontent.com');
    assert.strictEqual(edge.domestic, true);
    const hkg = cdn.classifyHost('cache10-hkg1.steamcontent.com');
    assert.strictEqual(hkg.cluster, 'hkg');
    assert.strictEqual(hkg.region, 'hk');
    assert.strictEqual(hkg.domestic, false);
    const tpe = cdn.classifyHost('cache3-tpe-hnet.steamcontent.com');
    assert.strictEqual(tpe.cluster, 'tpe');
    const fastly = cdn.classifyHost('fastly.cdn.steampipe.steamcontent.com');
    assert.strictEqual(fastly.provider, 'fastly');
    const akamai = cdn.classifyHost('steampipe.akamaized.net');
    assert.strictEqual(akamai.provider, 'akamai');
  });

  test('国内客户端的地域优先级：国内 > 港台 > 日新韩 > 远端', () => {
    const mk = (host) => ({ Host: host });
    assert.strictEqual(cdn.tierOf(mk('alibaba.cdn.steampipe.steamcontent.com'), 'CN'), 0);
    assert.strictEqual(cdn.tierOf(mk('cache10-hkg1.steamcontent.com'), 'CN'), 1);
    assert.strictEqual(cdn.tierOf(mk('cache3-tpe-hnet.steamcontent.com'), 'CN'), 1);
    assert.strictEqual(cdn.tierOf(mk('cache8-tyo3.steamcontent.com'), 'CN'), 2);
    assert.strictEqual(cdn.tierOf(mk('fastly.cdn.steampipe.steamcontent.com'), 'CN'), 3);
    // 海外客户端：本国集群优先，国内节点不再加分
    assert.strictEqual(cdn.tierOf(mk('cache5-lax1.steamcontent.com'), 'US'), 0);
    assert.ok(cdn.tierOf(mk('alibaba.cdn.steampipe.steamcontent.com'), 'US') > 0);
  });

  test('排序：同 tier 比延迟，慢太多会被更近的节点压过，失败垫底', () => {
    const results = [
      { server: { Host: 'alibaba.cdn.steampipe.steamcontent.com' }, ok: true, latencyMs: 9000 },
      { server: { Host: 'cache10-hkg1.steamcontent.com' }, ok: true, latencyMs: 600 },
      { server: { Host: 'fastly.cdn.steampipe.steamcontent.com' }, ok: false, error: 'timeout' },
    ];
    const ranked = cdn.rankResults(results, 'CN');
    assert.strictEqual(ranked[ranked.length - 1].host, 'fastly.cdn.steampipe.steamcontent.com', '失败节点排最后');
    assert.strictEqual(ranked[0].host, 'cache10-hkg1.steamcontent.com', '9 秒的国内节点不该压过 0.6 秒的香港节点');
    // 国内节点足够快时优先
    const ranked2 = cdn.rankResults([
      { server: { Host: 'alibaba.cdn.steampipe.steamcontent.com' }, ok: true, latencyMs: 300 },
      { server: { Host: 'cache10-hkg1.steamcontent.com' }, ok: true, latencyMs: 600 },
    ], 'CN');
    assert.strictEqual(ranked2[0].host, 'alibaba.cdn.steampipe.steamcontent.com');
  });

  test('失败换点：按排序依次换，全部失败后自动重置再来一轮', () => {
    const a = { Host: 'a' };
    const b = { Host: 'b' };
    const picker = new cdn.ServerPicker([a, b]);
    assert.strictEqual(picker.next(), a);
    picker.fail(a);
    assert.strictEqual(picker.next(), b, 'a 失败后应换 b');
    picker.fail(b);
    assert.strictEqual(picker.alive().length, 0);
    const again = picker.next();
    assert.ok(again === a || again === b, '全部判死后要能重置再试');
    assert.strictEqual(picker.rounds, 1);
  });

  console.log('\n[17b] 下载引擎：只剩纯 JS（SteamCMD 已移除）');
  test('activeEngine 固定 steamjs，旧的 WE_MPKG_ENGINE=steamcmd 不再生效', () => {
    const packjob = require('../src/packjob');
    const had = Object.prototype.hasOwnProperty.call(process.env, 'WE_MPKG_ENGINE');
    const old = process.env.WE_MPKG_ENGINE;
    process.env.WE_MPKG_ENGINE = 'steamcmd';
    try {
      assert.strictEqual(packjob.activeEngine(), 'steamjs');
    } finally {
      if (had) process.env.WE_MPKG_ENGINE = old;
      else delete process.env.WE_MPKG_ENGINE;
    }
  });

  console.log('\n[18] 视频纹理识别 / 重封装');

  // 造一个桌面版视频纹理：TEXB0004 + imageFormat=-1 + videoMp4=0 + flags=34，mip 载荷是 MP4
  const mp4Stub = Buffer.from('000000186674797069736F6D0000020069736F6D6D703431', 'hex');
  const makeVideoTex = (w, h) => tex.buildVideoTex({ format: 0, flags: 34, unk: 0, width: w, height: h, mp4: mp4Stub });

  test('4K 视频纹理被判为需转码（不是 raw 像素）', () => {
    const info = tex.inspectTex(makeVideoTex(3840, 2160));
    assert.strictEqual(info.route, 'video-texture-shrink');
    assert.strictEqual(info.width, 3840);
    assert.ok(!/原始像素/.test(info.reason));
  });

  test('视频目标尺寸跟随画质档位，且按最长边缩', () => {
    const high = { id: 'high', reduction: 1, maxDimension: 4096 };
    const balanced = { id: 'balanced', reduction: 2, maxDimension: 2048 };
    const smooth = { id: 'smooth', reduction: 4, maxDimension: 1024 };
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, high), 1920);
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, balanced), 1920);
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, smooth), 960);
    assert.strictEqual(videoUtil.targetLongEdge(1080, 1920, smooth), 480);
    assert.strictEqual(videoUtil.targetLongEdge(1920, 1080, high), 0);
    assert.strictEqual(videoUtil.targetLongEdge(3840, 2160, { id: 'original', reduction: 1, maxDimension: 0 }), 0);
  });

  // 安卓上 os.tmpdir() 会退回只读的 /tmp：临时根目录必须自己验证可写
  test('临时根目录：候选不可写时回退到工程内可写目录', () => {
    const blocked = path.join(os.tmpdir(), `wempkg-blocked-${Date.now()}`);
    fs.writeFileSync(blocked, 'x'); // 已存在的普通文件，往里 mkdir 必然失败
    const savedWem = process.env.WEM_TMPDIR;
    const savedTmp = process.env.TMPDIR;
    process.env.WEM_TMPDIR = blocked;
    delete process.env.TMPDIR;
    try {
      const root = videoUtil.tempRoot();
      assert.notStrictEqual(root, blocked, '不可写的候选不能被选为临时根目录');
      fs.accessSync(root, fs.constants.W_OK);
      assert.ok(fs.statSync(root).isDirectory(), '临时根目录必须是可写目录');
    } finally {
      if (savedWem === undefined) delete process.env.WEM_TMPDIR;
      else process.env.WEM_TMPDIR = savedWem;
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      try { fs.rmSync(blocked, { force: true }); } catch { /* ignore */ }
    }
  });

  test('均衡/流畅档位会缩视频纹理，原始档位保持字节不变', () => {
    const buf = makeVideoTex(3840, 2160);
    const smoothInfo = tex.inspectTex(buf, { preset: 'smooth' });
    assert.strictEqual(smoothInfo.route, 'video-texture-shrink');
    assert.ok(/960/.test(smoothInfo.reason));
    const original = tex.convertTexBuffer(buf, { preset: 'original' });
    assert.strictEqual(original.changed, false);
  });

  test('1080p 视频纹理原样保留，不改写任何字节', () => {
    const buf = makeVideoTex(1920, 1080);
    const info = tex.inspectTex(buf);
    assert.strictEqual(info.route, 'video-texture');
    const r = tex.convertTexBuffer(buf, { preset: 'high' });
    assert.strictEqual(r.changed, false);
    assert.strictEqual(r.route, 'video-texture');
  });

  test('视频纹理重封装后能被解析回同一个 MP4 载荷', () => {
    const buf = makeVideoTex(1920, 1080);
    const t = tex.parseTex(buf);
    const v = tex.videoPayload(t);
    assert.ok(v, '应识别出视频载荷');
    assert.strictEqual(v.data.length, mp4Stub.length);
    assert.ok(v.data.equals(mp4Stub));
    assert.strictEqual(t.header.flags & tex.TEX_FLAGS.IsVideoTexture, 32, 'IsVideoTexture 位要保留');
  });

  test('普通像素纹理转换后必须清掉 IsVideoTexture 位（否则手机端按视频纹理找流，整块黑）', () => {
    const w = 4, h = 4;
    const mips = [
      { width: w, height: h, lz4: 0, decompressedBytes: 0, bytes: Buffer.alloc(w * h * 4, 0x80) },
      { width: 2, height: 2, lz4: 0, decompressedBytes: 0, bytes: Buffer.alloc(2 * 2 * 4, 0x80) },
    ];
    const parts = [
      sstr('TEXV0005'), sstr('TEXI0001'),
      i32Buf(tex.TEX_FORMAT.RGBA8888), i32Buf(34), i32Buf(w), i32Buf(h), i32Buf(w), i32Buf(h), i32Buf(0),
      sstr('TEXB0004'), i32Buf(1), i32Buf(tex.FREE_IMAGE.UNKNOWN), i32Buf(0), i32Buf(mips.length),
    ];
    for (const m of mips) {
      parts.push(i32Buf(m.width), i32Buf(m.height), i32Buf(0), i32Buf(0), i32Buf(m.bytes.length), m.bytes);
    }
    const src = Buffer.concat(parts);
    const r = tex.convertTexBuffer(src, { relPath: 'materials/bg.tex', preset: 'high' });
    assert.ok(r.changed, '多 mip 的原始像素纹理应被转换');
    const out = tex.parseTex(r.bytes);
    assert.strictEqual(out.header.flags & tex.TEX_FLAGS.IsVideoTexture, 0, '输出不应保留 IsVideoTexture');
    assert.strictEqual(out.header.flags & tex.TEX_FLAGS.ClampUVs, 2, 'ClampUVs 等无关标志要保留');
  });

  console.log('\n[19] 桌面下载中心：保存 .mpkg 的链接');
  test('主页面浮层的保存链接必须走主服务 /api/file/<id>', () => {
    const s = fs.readFileSync(path.join(__dirname, '..', 'public', 'dlcenter.js'), 'utf8');
    assert.ok(s.includes('href="/api/file/'), '应该指向主服务转发接口');
    assert.ok(!s.includes('href="api/hub/file/'), '不能再用下载中心端口上的相对路径（在主页面会 404）');
  });

  console.log('\n[20] 代理设置 / 错误人话');
  test('代理字符串规范化：补 scheme、拒绝 socks', () => {
    const config = require('../src/config');
    assert.strictEqual(config.normalizeProxy('127.0.0.1:7890'), 'http://127.0.0.1:7890');
    assert.strictEqual(config.normalizeProxy('HTTP://127.0.0.1:7890'), 'HTTP://127.0.0.1:7890');
    assert.strictEqual(config.normalizeProxy(''), '');
    assert.throws(() => config.normalizeProxy('socks5://127.0.0.1:1080'), /只支持 http/);
    assert.throws(() => config.setOutputDir(''), /不能为空/);
  });
  test('net.js 导出 testProxy，且不再导出写死的 PROXY', () => {
    const net = require('../src/net');
    assert.strictEqual(typeof net.testProxy, 'function');
    assert.strictEqual(typeof net.currentProxy, 'function');
    assert.strictEqual(net.PROXY, undefined);
  });
  test('EResult 15/85/88 映射成人话', () => {
    const errors = require('../src/errors');
    assert.match(errors.humanizeMessage('EResult 15'), /没有访问权限/);
    assert.match(errors.humanizeMessage('EResult 85'), /账号或密码错误/);
    assert.match(errors.humanizeMessage('EResult 88'), /Steam Guard 验证码错误/);
    assert.match(errors.humanizeMessage('ECONNREFUSED 127.0.0.1:7890'), /测试连通性/);
    assert.doesNotMatch(errors.humanizeMessage('exceeded bandwidth limit'), /封禁/);
    assert.match(errors.humanizeMessage('account banned'), /封禁/);
    assert.strictEqual(errors.eresultOf('eresult: 84'), 84);
  });
  test('安卓系统代理：net.json 解析只认 http，PAC/空值退回直连', () => {
    const config = require('../src/config');
    assert.strictEqual(config.systemProxyFromNet(null), '');
    assert.strictEqual(config.systemProxyFromNet({}), '');
    assert.strictEqual(config.systemProxyFromNet({ proxy: '' }), '');
    assert.strictEqual(config.systemProxyFromNet({ proxy: '127.0.0.1:7891' }), 'http://127.0.0.1:7891');
    assert.strictEqual(config.systemProxyFromNet({ proxy: 'http://192.168.1.5:8080' }), 'http://192.168.1.5:8080');
    // 只支持 HTTP 代理：SOCKS 交给代理软件的 TUN 去接管，不让 Node 误当 HTTP 用
    assert.strictEqual(config.systemProxyFromNet({ proxy: 'socks5://127.0.0.1:1080' }), '');
    // 空代理 + VPN 标记 = 直连（系统路由进 VPN）
    const info = config.systemNetInfo();
    assert.strictEqual(typeof info.vpn, 'boolean');
    assert.strictEqual(typeof info.proxy, 'string');
  });

  test('不再写死 7890：代理提示跟随系统 / VPN', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const srv = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.ok(!/placeholder="http:\/\/127\.0\.0\.1:7890"/.test(html), '输入框不能再把 7890 当默认值');
    assert.ok(js.includes('function proxyHintText'), '设置页提示应该按「手动 / 系统代理 / VPN / 直连」区分');
    assert.ok(js.includes('proxyVpn'), 'VPN 已连接时要有对应文案');
    assert.ok(!/'http:\/\/127\.0\.0\.1:7890'/.test(srv.split('hint:')[1].slice(0, 200)), '检索失败提示不该让用户去填固定端口');
    assert.ok(srv.includes('defaultProxy: redactProxy(configMod.effectiveProxy())'), '设置接口要返回「实际生效的代理」');
    assert.ok(srv.includes('systemNet: configMod.systemNetInfo()'));
  });

  test('安卓外壳把系统代理/VPN 状态写给 Node', () => {
    const dir = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app');
    const sp = fs.readFileSync(path.join(dir, 'SystemProxy.java'), 'utf8');
    assert.ok(sp.includes('registerDefaultNetworkCallback'), '要监听默认网络变化（VPN 连上/断开）');
    assert.ok(sp.includes('getHttpProxy'), '系统代理要从 LinkProperties 读，不能写死端口');
    assert.ok(sp.includes('TRANSPORT_VPN'), '要识别 VPN 传输');
    assert.ok(sp.includes('net.json'), '结果写进 .cache/net.json 给 Node');
    assert.ok(sp.includes('onLinkPropertiesChanged'), '代理改端口后要重新采样');
    const ma = fs.readFileSync(path.join(dir, 'MainActivity.java'), 'utf8');
    assert.ok(ma.includes('SystemProxy.watch'), '启动时要开始监听');
    const nr = fs.readFileSync(path.join(dir, 'NodeRunner.java'), 'utf8');
    assert.ok(nr.includes('SystemProxy.writeNow'), '起 Node 前要再采样一次');
    const manifest = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
    assert.ok(manifest.includes('ACCESS_NETWORK_STATE'), '读网络状态需要权限');
  });

  test('设置页必须有代理输入 / 测试按钮，后端有 /api/proxy/test', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="proxyInput"'));
    assert.ok(html.includes('id="testProxy"'));
    const srv = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.ok(srv.includes("'/api/proxy/test'"));
    assert.ok(srv.includes('configMod.setProxy'));
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(js.includes('async function testProxyConn'));
  });

  console.log('\n[21] 凭据加密');
  test('securestore 写入后文件不含明文，读回来一致', () => {
    const securestore = require('../src/securestore');
    const f = path.join(os.tmpdir(), `we-mpkg-secret-${Date.now()}.json`);
    securestore.writeJson(f, { refreshToken: 'SECRET-TOKEN-XYZ', accountName: '测试账号' });
    const raw = fs.readFileSync(f, 'utf8');
    assert.ok(raw.includes('__we_mpkg_enc'), '应该是加密信封');
    assert.ok(!raw.includes('SECRET-TOKEN-XYZ'), '不能以明文出现');
    assert.deepStrictEqual(securestore.readJson(f), { refreshToken: 'SECRET-TOKEN-XYZ', accountName: '测试账号' });
    fs.unlinkSync(f);
  });

  console.log('\n[22] P1：批量下载 / 兼容性报告 / 设备推荐 / 自动更新 / CI');
  test('兼容性报告：application 判 bad，空 scene 判 warn', () => {
    const compat = require('../src/compat');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-compat-'));
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'application', title: 'x' }));
    const a = compat.inspect(dir, { type: 'application' });
    assert.strictEqual(a.level, 'bad');
    assert.ok(a.warnings.some((w) => /application/.test(w)));
    const b = compat.inspect(dir, { type: 'scene' });
    assert.strictEqual(b.level, 'warn');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('版本比较与更新检查（离线只验比较逻辑）', () => {
    const u = require('../src/update');
    assert.strictEqual(u.compare('2.2.0', '2.1.2'), 1);
    assert.strictEqual(u.compare('v2.1.2', '2.1.2'), 0);
    assert.strictEqual(u.compare('2.0.9', '2.1.0'), -1);
    // beta 版本：同核心号时正式版更高
    assert.strictEqual(u.compare('2.4.0-beta.1', '2.4.0'), -1);
    assert.strictEqual(u.compare('2.4.0-beta.2', '2.4.0-beta.1'), 1);
    assert.strictEqual(u.compare('2.4.0-beta.1', '2.3.3'), 1);
    assert.match(u.currentVersion(), /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
  });
  await testAsync('net.getText 默认不带 Cookie，跨域重定向会剥离 Cookie', async () => {
    const http = require('http');
    const net = require('../src/net');
    const config = require('../src/config').config;
    const oldProxy = config.PROXY;
    config.PROXY = '';
    net.setLoginCookie('session=STEAM-SECRET');
    const seen = [];
    const serverB = http.createServer((req, res) => {
      seen.push(req.headers.cookie || '');
      res.end('b');
    });
    await new Promise((r) => serverB.listen(0, '127.0.0.1', r));
    const portB = serverB.address().port;
    const serverA = http.createServer((req, res) => {
      if (req.url === '/go') {
        res.writeHead(302, { Location: `http://127.0.0.1:${portB}/catch` });
        return res.end();
      }
      seen.push(req.headers.cookie || '');
      res.end('a');
    });
    await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
    const portA = serverA.address().port;
    try {
      seen.length = 0;
      await net.getText(`http://127.0.0.1:${portA}/`);
      assert.ok(!seen[0].includes('STEAM-SECRET'), '默认请求不应带 Steam Cookie');

      seen.length = 0;
      await net.getText(`http://127.0.0.1:${portA}/`, { headers: { Cookie: 'session=STEAM-SECRET' } });
      assert.ok(seen[0].includes('STEAM-SECRET'), '显式 Cookie 应保留');

      seen.length = 0;
      await net.getText(`http://127.0.0.1:${portA}/go`, { headers: { Cookie: 'session=STEAM-SECRET' } });
      const bCookie = seen.find((c) => c === '') !== undefined ? '' : seen[seen.length - 1];
      assert.ok(!bCookie.includes('STEAM-SECRET'), '跨 origin 重定向不能带 Cookie');
    } finally {
      net.setLoginCookie('');
      config.PROXY = oldProxy;
      await new Promise((r) => serverA.close(r));
      await new Promise((r) => serverB.close(r));
    }
  });

  await testAsync('并发的 getManifestFrom 不会污染共享 client 的节点选择', async () => {
    const steamjs = require('../src/steamjs');
    const client = {
      getContentServers: async () => ({ servers: [{ host: 'original' }] }),
      getManifest(appId, depotId, manifestId, branch, cb) {
        Promise.resolve(this.getContentServers()).then((data) => {
          setTimeout(() => cb(null, `${manifestId}:${data.servers[0].host}`), 40);
        });
      },
    };
    const [a, b] = await Promise.all([
      steamjs.getManifestFrom(client, '111', { host: 'server-a' }),
      steamjs.getManifestFrom(client, '222', { host: 'server-b' }),
    ]);
    assert.match(a, /server-a/);
    assert.match(b, /server-b/);
    const restored = await client.getContentServers();
    assert.strictEqual(restored.servers[0].host, 'original', '并发结束后必须恢复原始方法');
  });

  await testAsync('分块断点按 offset 标识：相同 sha 的多块不会被误跳过', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-dup-chunk-'));
    const target = path.join(dir, 'dup.bin');
    const chunk = Buffer.from('AB');
    const chunks = [
      { offset: 0, sha: 'same-sha', size: 2 },
      { offset: 2, sha: 'same-sha', size: 2 },
    ];
    const fileSha = crypto.createHash('sha1').update('ABAB').digest('hex');
    let calls = 0;
    const client = {
      downloadChunk(appId, depotId, sha, server, cb) {
        calls++;
        setImmediate(() => cb(null, chunk));
      },
    };
    try {
      await steamjs.downloadFileResumable(client, { size: 4, sha: fileSha, chunks }, target, {
        servers: [{ Host: 'fake' }],
        onLog: () => {},
      });
      assert.strictEqual(calls, 2, 'offset 不同的两个块都必须下载');
      assert.strictEqual(fs.readFileSync(target).toString(), 'ABAB');
      assert.ok(!fs.existsSync(target + '.part.json'), '完成后应删除断点文件');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testAsync('旧的 sha 断点记录会被丢弃并按 offset 重下', async () => {
    const steamjs = require('../src/steamjs');
    const crypto = require('crypto');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'we-mpkg-old-chunk-'));
    const target = path.join(dir, 'old.bin');
    const partFile = target + '.part.json';
    const chunk = Buffer.from('AB');
    const chunks = [
      { offset: 0, sha: 'same-sha', size: 2 },
      { offset: 2, sha: 'same-sha', size: 2 },
    ];
    const fileSha = crypto.createHash('sha1').update('ABAB').digest('hex');
    fs.writeFileSync(target, Buffer.from('AB\0\0'));
    fs.writeFileSync(partFile, JSON.stringify({ size: 4, done: ['same-sha'] }));
    let calls = 0;
    const client = {
      downloadChunk(appId, depotId, sha, server, cb) {
        calls++;
        setImmediate(() => cb(null, chunk));
      },
    };
    try {
      await steamjs.downloadFileResumable(client, { size: 4, sha: fileSha, chunks }, target, {
        servers: [{ Host: 'fake' }],
        onLog: () => {},
      });
      assert.strictEqual(calls, 2, '不可信的旧断点不能跳过任何块');
      assert.strictEqual(fs.readFileSync(target).toString(), 'ABAB');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('前端有批量下载、兼容性块、设备推荐与更新入口', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const id of ['batchBar', 'batchStart', 'd-compat', 'd-device', 'checkUpdate']) {
      assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
    }
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(js.includes('async function startBatch'));
    assert.ok(js.includes('function renderCompat'));
    assert.ok(js.includes('function detectDevice'));
    assert.ok(js.includes('async function checkUpdate'));
    assert.ok(js.includes("d.release.assets.apk"), '安卓应使用 APK 资产直链');
    assert.ok(js.includes('openExternal(link.href)'), 'APK 直链应交给系统浏览器打开');
  });
  test('GitHub Actions 打 tag 自动构建 portable/APK 并发布', () => {
    const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(wf, /tags:\s*\n\s*- 'v\*'/);
    assert.ok(wf.includes('build-portable.ps1'));
    assert.ok(wf.includes('assembleRelease'));
    assert.ok(wf.includes('softprops/action-gh-release'));
    assert.ok(!wf.includes('pwpwsh'), 'shell 拼写错误会让任务直接失败');
  });

  test('离线网页包：zip 写入器结构正确（可被系统解压）', () => {
    const zipmod = require('../src/zip');
    const dir = tmp('zip');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub', 'b.json'), '{"x":1}');
    const r = zipmod.zipDirToBuffer(dir);
    assert.strictEqual(r.entries, 2, '应写入 2 个文件');
    assert.strictEqual(r.buffer.slice(0, 2).toString('latin1'), 'PK', '缺少本地文件头签名');
    const eocd = r.buffer.length - 22;
    assert.strictEqual(r.buffer.readUInt32LE(eocd), 0x06054b50, '缺少 EOCD');
    assert.strictEqual(r.buffer.readUInt16LE(eocd + 8), 2, 'EOCD 记录数不对');
    assert.ok(r.buffer.readUInt32LE(eocd + 12) > 0, '中央目录大小应大于 0');
  });

  test('离线网页包：注入 viewport / 触屏脚本 / manifest / sw，产出 zip', () => {
    const webe = require('../src/webexport');
    const jpeg = require('jpeg-js');
    const dir = tmp('webexp');
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'),
      '<!DOCTYPE html><html><head><title>t</title></head><body><canvas id="c"></canvas></body></html>');
    fs.writeFileSync(path.join(dir, 'assets', 'page.html'), '<html><head></head><body>frag</body></html>');
    fs.writeFileSync(path.join(dir, 'assets', 'main.js'), 'window.x=1;');
    // 4x4 的预览图，验证图标生成链路
    const px = Buffer.alloc(4 * 4 * 4, 200);
    fs.writeFileSync(path.join(dir, 'preview.jpg'), jpeg.encode({ data: px, width: 4, height: 4 }, 80).data);
    const out = webe.exportWebProject(dir, {
      id: '3843961367', title: '测试 网页/壁纸', outDir: path.join(dir, 'out'), keepDir: true,
    });
    assert.ok(out.webExport, '应标记为离线网页包');
    assert.ok(out.outFile.endsWith('_web.zip'), '输出应为 zip');
    assert.ok(fs.existsSync(out.outFile));
    assert.ok(out.size > 0);
    const root = fs.readFileSync(path.join(out.dir, 'index.html'), 'utf8');
    assert.ok(/name="viewport"/.test(root), '根 html 缺少 viewport');
    assert.ok(root.includes('we-touch.js') && root.includes('we-pwa.js'), '缺少触屏/PWA 脚本引用');
    assert.ok(root.includes('manifest.webmanifest'), '缺少 manifest 引用');
    // 深层 html 的资源路径要加 ../
    const nested = fs.readFileSync(path.join(out.dir, 'assets', 'page.html'), 'utf8');
    assert.ok(nested.includes('../we-touch.js'), '子目录 html 的脚本路径应是相对上级');
    const manifest = JSON.parse(fs.readFileSync(path.join(out.dir, 'manifest.webmanifest'), 'utf8'));
    assert.strictEqual(manifest.display, 'fullscreen');
    assert.strictEqual(manifest.icons.length, 2, '应有 192/512 两个图标');
    assert.ok(fs.existsSync(path.join(out.dir, 'icon-192.jpg')));
    const sw = fs.readFileSync(path.join(out.dir, 'sw.js'), 'utf8');
    assert.ok(sw.includes("'./index.html'") && sw.includes("'./assets/main.js'"), 'sw 预缓存列表不完整');
    assert.ok(fs.readFileSync(path.join(out.dir, 'we-touch.js'), 'utf8').includes("'touchstart'"), '触屏脚本应监听 touchstart');
    // 打包时 WE 私有资源要被跳过
    assert.strictEqual(webe.pickEntryHtml(dir), 'index.html');
  });

  test('离线网页包：非 web 条目直接报错，不产出 zip', () => {
    const webe = require('../src/webexport');
    const dir = tmp('notweb');
    fs.writeFileSync(path.join(dir, 'scene.pkg'), 'x');
    let err = null;
    try {
      webe.exportWebProject(dir, { id: '1', title: 'scene', outDir: path.join(dir, 'out') });
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.strictEqual(err.code, 'NOT_WEB');
  });

  test('原始资源：video 类型原样打成 zip（mp4 与 project.json 都在）', () => {
    const re = require('../src/rawexport');
    const dir = tmp('rawvideo');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'video', file: 'a.mp4', title: 'v' }));
    fs.writeFileSync(path.join(dir, 'a.mp4'), Buffer.alloc(2048, 7));
    const out = re.exportRaw(dir, { id: '1001', title: '视频 测试', outDir: path.join(dir, 'out') });
    assert.ok(out.rawExport, '应标记为原始资源包');
    assert.strictEqual(out.type, 'video');
    assert.ok(out.outFile.endsWith('_1001_raw.zip'), '命名应为 _raw.zip');
    assert.ok(fs.existsSync(out.outFile));
    assert.strictEqual(out.entries, 2, '应包含 mp4 与 project.json');
  });

  test('原始资源：scene 类型先解包 scene.pkg 再打包', () => {
    const re = require('../src/rawexport');
    const pkgformat = require('../src/pkgformat');
    const dir = tmp('rawscene');
    const src = path.join(dir, 'inner');
    fs.mkdirSync(path.join(src, 'materials'), { recursive: true });
    fs.writeFileSync(path.join(src, 'materials', 'a.tex'), 'tex-bytes');
    fs.writeFileSync(path.join(src, 'shader.vert'), 'void main(){}');
    const built = pkgformat.packDirToBuffer(src, pkgformat.MAGIC_PC);
    fs.writeFileSync(path.join(dir, 'scene.pkg'), built.buffer);
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'scene', file: 'scene.pkg', title: 's' }));
    const out = re.exportRaw(dir, { id: '1002', title: '场景测试', outDir: path.join(dir, 'out') });
    assert.strictEqual(out.type, 'scene');
    assert.strictEqual(out.unpacked, 2, '应解出 2 个文件');
    assert.strictEqual(out.entries, 2, 'zip 里应只有解包出来的文件');
    assert.ok(out.warnings.some((w) => /scene\.pkg/.test(w)));
  });

  test('原始资源：web 类型走离线网页包，并统一命名 _raw.zip', () => {
    const re = require('../src/rawexport');
    const dir = tmp('rawweb');
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body>hi</body></html>');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'web', file: 'index.html' }));
    const out = re.exportRaw(dir, { id: '1003', title: '网页测试', outDir: path.join(dir, 'out') });
    assert.strictEqual(out.type, 'web');
    assert.ok(out.rawExport && out.webExport, 'web 包同时应带 webExport 标记');
    assert.ok(out.outFile.endsWith('_1003_raw.zip'));
    assert.strictEqual(out.entry, 'index.html');
  });

  await testAsync('web 类型打包 mpkg 直接报错，不再转视频', async () => {
    const dir = tmp('webpack');
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body>x</body></html>');
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'web', file: 'index.html', title: 'w' }));
    let err = null;
    try {
      await packer.packFromItemDir(dir, { id: '9', title: 'w', onLog: () => {} });
    } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.strictEqual(err.code, 'WEB_NO_MPKG');
  });

  test('前端「下载原始资源」：Web 按钮置灰，结果走打开文件；设置页旧选项已移除', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="d-raw"'), '缺少「下载原始资源」勾选项');
    assert.ok(!html.includes('id="rawOnly"'), '设置页的「只下载原始文件」应已删除');
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(js.includes('function isWebItem'), '应能按 tags 识别 web 条目');
    assert.ok(js.includes("tr('webNoMpkg')"), 'Web 条目应提示不支持 mpkg');
    assert.ok(js.includes('raw: rawMode'), '提交任务时应带上 raw 开关');
    assert.ok(!js.includes("mode: webMode"), '旧的 mode=web 分支应已移除');
    assert.ok(js.includes('result.rawExport'), '结果区应能识别原始资源包');
    assert.ok(js.includes('openFile'), '安卓端应改成打开文件');
    const dlc = fs.readFileSync(path.join(__dirname, '..', 'public', 'dlcenter.js'), 'utf8');
    assert.ok(dlc.includes("act === 'openfile'"), '下载中心也应有打开文件动作');
    // 原始资源判定已收进共用模块 joblib.js（dlcenter 与 downloads 页面都读它）
    const jl = fs.readFileSync(path.join(__dirname, '..', 'public', 'joblib.js'), 'utf8');
    assert.ok(jl.includes('result.rawExport'), '原始资源判定应在 joblib 里');
    assert.ok(dlc.includes('J.view'), '浮层应复用 joblib 的任务视图');
    const dlpage = fs.readFileSync(path.join(__dirname, '..', 'public', 'downloads.js'), 'utf8');
    assert.ok(dlpage.includes('J.view'), '独立下载中心页也应复用同一份任务视图');
  });

  test('任务视图统一：状态/阶段/动作/指纹只在 joblib 里维护', () => {
    const jl = fs.readFileSync(path.join(__dirname, '..', 'public', 'joblib.js'), 'utf8');
    for (const q of ['function view(', 'function aggregate(', 'function fingerprint(', "act: 'retry-node'", "act: 'relogin'", "act: 'reveal'", 'function errorKind(']) {
      assert.ok(jl.includes(q), `joblib 缺少 ${q}`);
    }
    // 两套 UI 不能再各自维护一份状态文案表（那正是暂停指纹漏判的来源）
    const dlc = fs.readFileSync(path.join(__dirname, '..', 'public', 'dlcenter.js'), 'utf8');
    const dlpage = fs.readFileSync(path.join(__dirname, '..', 'public', 'downloads.js'), 'utf8');
    assert.ok(!dlc.includes('STATE_TEXT = {') && !dlpage.includes('STATE_TEXT = {'), '状态文案表不该再复制一份');
    assert.ok(!dlc.includes('PHASE_TEXT = {') && !dlpage.includes('PHASE_TEXT = {'), '阶段文案表不该再复制一份');
  });

  test('进度条分层：下载层一直在，打包层只在打包阶段出现', () => {
    require(path.join(__dirname, '..', 'public', 'joblib.js'));
    const J = globalThis.WE_JOBS;
    assert.ok(J, 'joblib 应挂到 globalThis');

    const downloading = { id: '1', state: 'downloading', progress: { phase: 'download', percent: 62, dlPercent: 62, packPercent: 0, bytes: 45, total: 72 } };
    const v1 = J.view(downloading, { zh: true });
    assert.strictEqual(v1.dlPct, 62);
    assert.strictEqual(v1.packPct, null, '下载阶段不该有打包层');
    assert.ok(!v1.bar.includes('class="pack"'), '下载阶段不该画深色层');

    const packing = { id: '2', state: 'packing', progress: { phase: 'convert', percent: 43, dlPercent: 100, packPercent: 43, bytes: 72, total: 72 } };
    const v2 = J.view(packing, { zh: true });
    assert.strictEqual(v2.dlPct, 100, '打包阶段下载层锁 100');
    assert.strictEqual(v2.packPct, 43);
    assert.ok(v2.bar.includes('class="pack"'), '打包阶段要画出深色覆盖层');
    assert.ok(v2.bar.includes('layered'), '两层结构要带 layered 类');
    assert.strictEqual(v2.stateText, '打包中');

    // state 还停在 downloading、但 phase 已经进打包：前端也要认出来
    const mixed = { id: '3', state: 'downloading', progress: { phase: 'convert', percent: 20, dlPercent: 100, packPercent: 20 } };
    const v3 = J.view(mixed, { zh: true });
    assert.strictEqual(v3.packPct, 20, 'phase 进入打包就该显示打包层');
    assert.strictEqual(v3.stateText, '打包中');

    const done = { id: '4', state: 'done', progress: { percent: 100, dlPercent: 100, packPercent: 100 } };
    const v4 = J.view(done, { zh: true });
    assert.strictEqual(v4.pct, 100);
    assert.strictEqual(v4.packPct, null, '完成后收掉深色层，整条恢复成完成色');
  });

  test('触摸不粘滞：hover 只给真鼠标，触屏走按下反馈并释放焦点', () => {
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'public', p), 'utf8');
    const styles = ['style.css', 'dlcenter.css', 'downloads.css'].map(read);

    // 1) 所有 :hover 规则都必须待在「真鼠标」媒体查询里，否则触屏点完会一直高亮
    for (const css of styles) {
      const hoverRules = css.split('\n').filter((l) => l.includes(':hover') && !l.trim().startsWith('/*'));
      for (const line of hoverRules) {
        const idx = css.indexOf(line);
        const before = css.slice(0, idx);
        const openIdx = before.lastIndexOf('@media (hover: hover) and (pointer: fine)');
        assert.ok(openIdx >= 0, `hover 规则必须包进真鼠标媒体查询：${line.trim()}`);
        // 媒体查询块在规则之前且还没闭合
        const opened = (before.slice(openIdx).match(/\{/g) || []).length;
        const closed = (before.slice(openIdx).match(/\}/g) || []).length;
        assert.ok(opened > closed, `hover 规则落在了媒体查询外面：${line.trim()}`);
      }
    }

    // 2) 触屏要有等价的按下反馈（:active），不然点完毫无反馈
    for (const css of styles) assert.ok(css.includes(':active'), '缺少触屏按下反馈 :active');

    // 3) 两个页面都要在 touchend 后释放焦点
    for (const js of ['app.js', 'downloads.js']) {
      const src = read(js);
      assert.ok(src.includes("addEventListener('touchend'"), `${js} 缺少 touchend 处理`);
      assert.ok(src.includes('activeElement') && src.includes('.blur()'), `${js} 触摸抬起后没有释放焦点`);
      assert.ok(src.includes("tag === 'INPUT'"), `${js} 不该 blur 输入框`);
    }

    // 4) 全局 touch-action，去掉按下态的延迟
    assert.ok(read('style.css').includes('touch-action: manipulation'), '缺少 touch-action: manipulation');

    // 5) 下载中心拖拽：丢捕获要收手，否则面板会跟着之后的手指走
    const dlc = read('dlcenter.js');
    assert.ok(dlc.includes("'lostpointercapture'"), 'dlcenter.js 缺少 lostpointercapture 兜底');
  });

  test('设置界面视觉统一：tab 等高、控件同高、间距同节奏', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
    const rule = (sel) => {
      // 只认行首的选择器，避免 ".status .hint {" 抢走 ".hint {" 的匹配
      const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = new RegExp('\\n' + esc + ' ?\\{').exec(css);
      assert.ok(m, `找不到规则 ${sel}`);
      const start = m.index + m[0].length;
      return css.slice(start, css.indexOf('}', start));
    };

    // 1) tab 高度写死 + 单行居中，选中态只加粗不改尺寸
    const tab = rule('.tabs .tab');
    assert.ok(/height:\s*40px/.test(tab), 'tab 必须有固定高度');
    assert.ok(/line-height:\s*38px/.test(tab), 'tab 行高要扣掉 2px 选中下划线');
    assert.ok(/white-space:\s*nowrap/.test(tab), 'tab 文案不能换行');
    assert.ok(/text-overflow:\s*ellipsis/.test(tab), 'tab 过长要走省略号而不是撑高');
    assert.ok(/flex:\s*1 1 0/.test(tab) && /min-width:\s*0/.test(tab), 'tab 要能均分且允许收缩');
    assert.ok(!/padding:\s*9px/.test(tab), '不要再用上下 padding 撑高度');

    // 1b) 选中态不许改字重：字重一变文字宽度就变，居中后整行会左右挪，点 tab 像跳一下
    const tabOn = rule('.tabs .tab.on');
    assert.ok(/font-weight:\s*500/.test(tab), 'tab 字重要固定，别让选中态切换字重');
    assert.ok(!/font-weight/.test(tabOn), '选中态不能改 font-weight');
    assert.ok(/text-shadow/.test(tabOn), '加粗观感要用 text-shadow 模拟，不占布局');

    // 2) 表单标签行与输入框高度固定，避免不同字段高度不一致
    assert.ok(/line-height:\s*18px/.test(rule('.field span')), '字段标签要做成固定 18px 行');
    const input = rule('.field input');
    assert.ok(/height:\s*40px/.test(input), '输入框固定 40px 高');
    assert.ok(/padding:\s*0 12px/.test(input), '输入框不再用上下 padding 撑高度');

    // 3) 单选行与按钮同高，行内容垂直居中
    assert.ok(/min-height:\s*44px/.test(rule('.radio-row')), '单选行要给最小高度');
    assert.ok(/align-items:\s*center/.test(rule('.row')), '按钮行要垂直居中');
    assert.ok(/align-items:\s*center/.test(rule('.primary')), '主按钮文字要垂直居中，和 ghost 一致');

    // 4) 提示文案统一行高，段落高度不再随内容忽高忽低
    assert.ok(/line-height:\s*1\.5/.test(rule('.hint')), '提示文案统一 1.5 行高');

    // 5) 设置弹窗高度固定：五个 tab 内容长短不同，卡片不能跟着伸缩
    const card = rule('.modal-card');
    assert.ok(/height:\s*min\(76vh,\s*640px\)/.test(card), '弹窗高度要写死，否则切 tab 会整卡变高变矮');
    assert.ok(/display:\s*flex/.test(card) && /flex-direction:\s*column/.test(card), '卡片要能分区：头部/标签固定，内容区自己滚');
    assert.ok(!/overflow-y:\s*auto/.test(card), '滚动应该交给 .modal-body，卡片本身不滚');
    const body = rule('.modal-body');
    assert.ok(/overflow-y:\s*auto/.test(body), '.modal-body 要能独立滚动');
    assert.ok(/flex:\s*1/.test(body) && /min-height:\s*0/.test(body), '.modal-body 要占满剩余高度并且能缩');
    assert.ok(/flex:\s*none/.test(rule('.tabs')), 'tab 排不能参与伸缩');
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(/body\.scrollTop = 0/.test(app), '换 tab 后内容区要回到顶部');
  });

  test('前端 8 项：顶栏任务条 / 卡片直达 / 类型徽标 / 设置分 tab / 打开文件夹', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const id of ['hubCount', 'hubPct', 'hubBar', 'settingsTabs']) {
      assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
    }
    for (const tab of ['account', 'network', 'output', 'display', 'about']) {
      assert.ok(html.includes(`data-tab="${tab}"`), `缺少设置 tab ${tab}`);
      assert.ok(html.includes(`id="tab-${tab}"`), `缺少设置面板 tab-${tab}`);
    }
    // 设置弹窗里重复的 <hr> 已经删掉：账号/网络/输出/关于之间靠 tab 分隔
    const hrs = (html.match(/<hr \/>/g) || []).length;
    assert.strictEqual(hrs, 1, '设置弹窗里只应保留网络页里的那一条分隔线');

    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    for (const q of ['function typeOf(', 'type-badge', 'data-act="quickdl"', 'async function quickDownload', 'function switchSettingsTab', 'function syncQualitySelect', 'function setCardPicked']) {
      assert.ok(js.includes(q), `app.js 缺少 ${q}`);
    }

    const srv = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert.ok(srv.includes("'/api/reveal'"), '后端应提供 /api/reveal');
    assert.ok(srv.includes('只能打开输出目录里的文件'), 'reveal 必须限制在输出/下载目录内');

    const dlc = fs.readFileSync(path.join(__dirname, '..', 'public', 'dlcenter.js'), 'utf8');
    assert.ok(dlc.includes('renderPill'), '顶栏任务条应由浮层模块更新');
    assert.ok(!dlc.includes("createElement('div');\n    pill"), '右下角小药丸应由顶栏任务条取代');
    assert.ok(dlc.includes("api('api/cdn/test'"), '换节点重试前应强制重新测速');
  });

  console.log('\n[23] 安全：Host 白名单 / id 数字校验 / JSON Content-Type');

test('Host 白名单：rebinding 域名一律拒，回环与 IP 字面量放行', () => {
  const guard = require('../src/guard');
  assert.strictEqual(guard.checkHost('127.0.0.1:3090').ok, true);
  assert.strictEqual(guard.checkHost('localhost:3091').ok, true);
  assert.strictEqual(guard.checkHost('[::1]:3090').ok, true);
  assert.strictEqual(guard.checkHost('192.168.1.20:3091').ok, true, '局域网 IP 字面量（远程模式）要放行');
  assert.strictEqual(guard.checkHost('r.evil.com:3091').ok, false, 'rebinding 的 Host 是域名，必须拒');
  assert.strictEqual(guard.checkHost('evil.com').ok, false);
  assert.strictEqual(guard.checkHost('').ok, false, '没有 Host 也要拒');
  assert.strictEqual(guard.hostNameOf('[::1]:3090'), '::1');
  assert.strictEqual(guard.hostNameOf('127.0.0.1:3090'), '127.0.0.1');
  const old = process.env.WE_MPKG_ALLOW_HOST;
  process.env.WE_MPKG_ALLOW_HOST = 'wempkg.example.com';
  try {
    assert.strictEqual(guard.checkHost('wempkg.example.com:3091').ok, true, 'WE_MPKG_ALLOW_HOST 是逃生口');
  } finally {
    if (old === undefined) delete process.env.WE_MPKG_ALLOW_HOST; else process.env.WE_MPKG_ALLOW_HOST = old;
  }
});

test('条目 id 只接受纯数字，目录穿越写法抛 400', () => {
  const guard = require('../src/guard');
  assert.strictEqual(guard.assertItemId(' 12345 '), '12345');
  assert.strictEqual(guard.isValidItemId(12345), true);
  for (const bad of ['../evil', '12/34', 'a1', '', '-1', '1e3', null, '1'.repeat(21), '../..', '12%2F34', '..\\evil']) {
    assert.strictEqual(guard.isValidItemId(bad), false, `应拒绝 id=${bad}`);
    assert.throws(() => guard.assertItemId(bad), (e) => e.statusCode === 400 && e.code === 'BAD_ITEM_ID');
  }
  assert.strictEqual(guard.isValidJobId('d123'), true);
  assert.strictEqual(guard.isValidJobId('123'), false);
  assert.throws(() => guard.assertJobId('../x'), (e) => e.code === 'BAD_JOB_ID');
});

test('写接口必须 application/json（text/plain 简单请求拦掉）', () => {
  const guard = require('../src/guard');
  const req = (method, headers) => ({ method, headers });
  assert.strictEqual(guard.jsonBodyOk(req('GET', {})), true);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'application/json' })), true);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'application/json; charset=utf-8', 'content-length': '3' })), true);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'text/plain', 'content-length': '3' })), false);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '3' })), false);
  assert.strictEqual(guard.jsonBodyOk(req('POST', { 'content-type': 'text/plain', 'transfer-encoding': 'chunked' })), false);
  assert.strictEqual(guard.jsonBodyOk(req('POST', {})), true, '空 body 的 POST（pause/resume）要放行');
});

test('所有入口都接了 guard（server / dlhub / packjob / workshop / CLI / 前端）', () => {
  const guard = require('../src/guard');
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const srv = read('src/server.js');
  assert.ok(srv.includes("require('./guard')"));
  assert.ok(/guard\.checkHost|guard\.assertItemId|guard\.isValidJobId/.test(srv));
  const dl = read('src/dlhub.js');
  assert.ok(dl.includes("require('./guard')"));
  assert.ok(dl.includes('jsonBodyOk'));
  const pj = read('src/packjob.js');
  assert.ok(pj.includes('assertItemId'), '下载目录 js-<id> 前必须校验 id');
  const ws = read('src/workshop.js');
  assert.ok(ws.includes('assertItemId') && ws.includes('isValidItemId'));
  const cli = read('bin/wempkg.js');
  assert.ok(cli.includes("require('../src/guard')"));
  const cli2 = read('bin/steamjs.js');
  assert.ok(cli2.includes("require('../src/guard')") && cli2.includes('assertItemId'), 'bin/steamjs.js 的 downloads/<id> 也要校验');
  assert.ok(guard.isValidJobAction('cancel') && guard.isValidJobAction('forget') && guard.isValidJobAction('pause') && guard.isValidJobAction('resume') && guard.isValidJobAction('retry'));
  for (const bad of ['', '../x', 'exec', 'retry-node']) assert.strictEqual(guard.isValidJobAction(bad), false, `动作 ${bad} 不该放行`);
  assert.ok(srv.includes('isValidJobAction'), '主服务要白名单任务动作');
  assert.ok(dl.includes('isValidJobAction'), '下载中心要白名单任务动作');
  const php = read('public/index.html');
  assert.ok(!php.includes('d-audio'), '「保留音频」勾选项应已删除');
  const js = read('public/app.js');
  assert.ok(!js.includes('d-audio') && !js.includes('keepAudio,'), '前端不应再读音频勾选项');
  assert.ok(js.includes('preserveAudio: isWebItem(it)') && js.includes('preserveAudio: rawMode'), '音频由 raw 模式决定');
  const pack = read('src/pack.js');
  assert.ok(pack.includes('sceneHasAudioReactive'), '有音频交互时要自动保留音频');
});

  console.log('\n[24] 健壮性收尾：SSE / 畸形 JSON / 绝对超时 / 缓存治理');

await testAsync('SSE：下载中心主动推任务列表，不再靠轮询', async () => {
  const http = require('http');
  const d = deferredRunner();
  const hub = dlhub.createHub({ runner: d.runner, file: path.join(tmp('sse'), 'state.json'), maxConcurrent: 2 });
  const srv = dlhub.createServer({ hub, port: 0 });
  await new Promise((r) => srv.once('listening', r));
  const port = srv.address().port;

  const frames = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/hub/events', headers: { Accept: 'text/event-stream' } }, (res) => {
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/);
    res.setEncoding('utf8');
    res.on('data', (c) => {
      for (const part of c.split('\n\n')) {
        const line = part.trim();
        if (line.startsWith('data: ')) {
          try { frames.push(JSON.parse(line.slice(6))); } catch { /* ping */ }
        }
      }
    });
  });
  req.on('error', () => { /* 收尾时销毁会触发，忽略 */ });

  // 首帧（订阅时推的当前快照）
  await sleepMs(700);
  assert.ok(frames.length >= 1, '订阅后应收到快照');
  assert.ok(Array.isArray(frames[frames.length - 1].jobs));

  // 新任务进来后应主动再推一帧，且能带出这条任务
  const job = hub.add({ id: '555' });
  await sleepMs(800);
  const last = frames[frames.length - 1];
  assert.ok(last.jobs.some((j) => j.id === job.id), '新任务应通过推流送达');

  req.destroy();
  await new Promise((r) => srv.close(r));
  hub.stop();
});

await testAsync('畸形 JSON 请求体返回 400，不是 500', async () => {
  const EventEmitter = require('events');
  const { readJsonBody } = require('../src/server');
  const mkReq = (chunks) => {
    const req = new EventEmitter();
    setImmediate(() => { for (const c of chunks) req.emit('data', Buffer.from(c)); req.emit('end'); });
    return req;
  };
  const ok = await readJsonBody(mkReq(['{"a":1}']));
  assert.strictEqual(ok.a, 1);
  const empty = await readJsonBody(mkReq(['']));
  assert.deepStrictEqual(empty, {});
  await assert.rejects(() => readJsonBody(mkReq(['{"a":'])), (e) => e.statusCode === 400 && e.code === 'BAD_JSON');
  // 静态检查：请求体不再有裸 JSON.parse
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.ok(!/JSON\.parse\(\(await readBody\(req\)\)/.test(srvSrc), '请求体解析要统一走 readJsonBody');
  const hubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dlhub.js'), 'utf8');
  assert.ok(hubSrc.includes('请求体不是合法 JSON'), '下载中心的 POST 也要 400');
});

await testAsync('net：服务端慢速滴漏数据也会被总超时打断', async () => {
  const http = require('http');
  const net = require('../src/net');
  const config = require('../src/config').config;
  const oldFallback = config.USE_CURL_FALLBACK;
  config.USE_CURL_FALLBACK = false; // 别让 curl 兜底把测试拖长
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    const t = setInterval(() => res.write('.'), 150); // 一直在滴，空闲超时永远不会触发
    res.on('close', () => clearInterval(t));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const t0 = Date.now();
  try {
    await net.request(`http://127.0.0.1:${port}/`, { timeout: 3000, totalTimeout: 900, retries: 0 });
    assert.fail('应该超时');
  } catch (e) {
    assert.strictEqual(e.code, 'ETIMEDOUT_TOTAL', `实际错误: ${e.code} ${e.message}`);
    assert.ok(Date.now() - t0 < 2500, '总超时应按 totalTimeout 生效，而不是等 3s 空闲超时');
  } finally {
    config.USE_CURL_FALLBACK = oldFallback;
    await new Promise((r) => srv.close(r));
  }
});

await testAsync('cachegc：临时目录 / 着色器缓存 / 续转计划 / 日志都会按策略限额', async () => {
  const cachegc = require('../src/cachegc');
  const root = tmp('gc');
  const cacheDir = path.join(root, '.cache');
  const logDir = path.join(root, 'logs');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const DAY = 24 * 3600 * 1000;
  const at = (ms) => new Date(Date.now() - ms);

  // 临时目录：12 天前的要删，1 小时前的留着（正在用）
  for (const name of ['pkg-old', 'pkg-new']) {
    const p = path.join(cacheDir, name);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'x.bin'), Buffer.alloc(1024));
    const age = name === 'pkg-old' ? 12 * DAY : 3600 * 1000;
    fs.utimesSync(p, at(age), at(age));
  }
  // 着色器 blob 缓存：5 天前的属于「宽限期」内，不该被当成临时目录删掉
  const itemDir = path.join(cacheDir, 'item-123');
  fs.mkdirSync(itemDir, { recursive: true });
  fs.utimesSync(itemDir, at(5 * DAY), at(5 * DAY));

  // 续转计划：8 份新的（名额内）+ 4 份「5 天没动且指纹也老」的（名额外的）
  const planRoot = path.join(cacheDir, 'pack-plan');
  fs.mkdirSync(planRoot, { recursive: true });
  const mkPlan = (name, ageMs, stampAgeMs) => {
    const p = path.join(planRoot, name);
    fs.mkdirSync(p, { recursive: true });
    fs.mkdirSync(path.join(p, 'project'), { recursive: true });
    fs.writeFileSync(path.join(p, 'project', 'a.txt'), 'x');
    if (stampAgeMs !== null) {
      fs.writeFileSync(path.join(p, 'source-stamp.json'), JSON.stringify({ stamp: 'abc', at: Date.now() - stampAgeMs }));
    }
    fs.utimesSync(p, at(ageMs), at(ageMs));
  };
  for (let i = 0; i < 8; i++) mkPlan(`new${i}`, 3600 * 1000, 3600 * 1000);
  for (let i = 0; i < 4; i++) mkPlan(`stale${i}`, 5 * DAY, null);
  // 双条件用例：目录 40 天没动，但指纹是 2 天前更新的 → 说明源条目后来又续转过，不能删
  mkPlan('keepByStamp', 40 * DAY, 2 * DAY);
  // 名额外的计划：目录 5 天、指纹 4 天 —— 两个都超过 3 天线，应当清掉（旧的 30 天指纹门槛会漏删）
  mkPlan('evictByShortStamp', 5 * DAY, 4 * DAY);

  // 主打包临时目录 pack-<ts>-xxx 属于临时残骸；pack-plan 目录本身不能被误清
  const packTmp = path.join(cacheDir, 'pack-1700000000-abcd');
  fs.mkdirSync(packTmp, { recursive: true });
  fs.writeFileSync(path.join(packTmp, 'scene.json'), '{}');
  fs.utimesSync(packTmp, at(12 * DAY), at(12 * DAY));

  // 日志：一个 12 分钟没动的大文件（可截尾）、一个刚写的大文件（正在写，跳过）
  const quietLog = path.join(logDir, 'dlhub.log');
  fs.writeFileSync(quietLog, `head\n${'x'.repeat(2 * 1024 * 1024)}`);
  fs.utimesSync(quietLog, at(12 * 60 * 1000), at(12 * 60 * 1000));
  const busyLog = path.join(logDir, 'node.log');
  fs.writeFileSync(busyLog, `head\n${'x'.repeat(2 * 1024 * 1024)}`);

  const r = cachegc.run({
    cacheDir, logDir, logger: () => {},
    tempMaxAgeMs: 3 * DAY, tempKeepNewest: 1,
    itemMaxAgeMs: 30 * DAY, itemKeepNewest: 20,
    planKeepNewest: 8, planEvictMinAgeMs: 3 * DAY,
    logMaxBytes: 1 * 1024 * 1024, logTailBytes: 64 * 1024, logQuietMs: 10 * 60 * 1000,
  });

  assert.ok(!fs.existsSync(path.join(cacheDir, 'pkg-old')), '12 天前的临时目录要删');
  assert.ok(fs.existsSync(path.join(cacheDir, 'pkg-new')), '1 小时前的临时目录算在用，保留');
  assert.ok(!fs.existsSync(packTmp), '12 天前的 pack- 临时目录（主打包残骸）也要清');
  assert.ok(fs.existsSync(planRoot), 'pack-plan 目录不能被临时前缀规则误清');
  assert.ok(fs.existsSync(itemDir), '着色器 blob 缓存 5 天不该按临时目录删');
  for (let i = 0; i < 8; i++) assert.ok(fs.existsSync(path.join(planRoot, `new${i}`)), '名额内的新计划都要留');
  for (let i = 0; i < 4; i++) assert.ok(!fs.existsSync(path.join(planRoot, `stale${i}`)), '名额外的陈旧计划要清');
  assert.ok(fs.existsSync(path.join(planRoot, 'keepByStamp')), '指纹还新鲜的计划不能只看目录 mtime 就删');
  assert.ok(!fs.existsSync(path.join(planRoot, 'evictByShortStamp')), '名额外的计划：指纹超 3 天就该清，不受 30 天线约束');
  const left = fs.readdirSync(planRoot).length;
  assert.strictEqual(left, 9, `pack-plan 应剩 9 份（8 新 + 1 靠指纹保住），实际 ${left}`);
  assert.ok(fs.statSync(quietLog).size < 1024 * 1024, '静默的大日志应被截尾');
  assert.strictEqual(fs.statSync(busyLog).size, 2 * 1024 * 1024 + 5, '正在写的日志不能动');
  assert.strictEqual(r.logs.skipped, 1, '正在写的日志应记为跳过');
});

await testAsync('安卓首启优化：node_modules 瘦身 + assets 单 zip + buildId 跳过解包', async () => {
  const { execFileSync } = require('child_process');
  const root = tmp('assets-slim');

  // 1) 瘦身脚本：造一个带「文档/测试/protobufjs cli/lodash 多副本」的假 node_modules
  const nm = path.join(root, 'node_modules');
  const mk = (rel, content) => {
    const p = path.join(nm, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  mk('foo/index.js', 'module.exports=1;');
  mk('foo/README.md', '# doc');
  mk('foo/test/a.js', 'x');
  mk('foo/docs/guide.md', 'x');
  mk('foo/index.d.ts', 'x');
  mk('foo/index.js.map', '{}');
  mk('foo/.eslintrc.js', 'x');
  mk('protobufjs/index.js', 'module.exports=2;');
  mk('protobufjs/cli/bin/pbjs', 'x');
  mk('protobufjs/cli/node_modules/lodash/lodash.js', 'x');
  mk('protobufjs/cli/node_modules/lodash/fp/map.js', 'x');
  mk('lodash/lodash.js', 'x');
  mk('lodash/fp/map.js', 'x');
  mk('lodash/LICENSE', 'x');
  mk('lodash/package.json', '{}');
  execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'prune-node-modules.js'), nm], { stdio: 'pipe' });

  assert.ok(fs.existsSync(path.join(nm, 'foo', 'index.js')), '运行时 .js 要留');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'README.md')), '*.md 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'test')), 'test/ 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'index.d.ts')), '*.d.ts 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'foo', 'index.js.map')), '*.map 要删');
  assert.ok(!fs.existsSync(path.join(nm, 'protobufjs', 'cli')), 'protobufjs 的 cli 整套要删');
  assert.ok(fs.existsSync(path.join(nm, 'protobufjs', 'index.js')), 'protobufjs 本体要留');
  assert.ok(!fs.existsSync(path.join(nm, 'lodash', 'fp')), 'lodash 的 fp/ 副本要删');
  assert.ok(fs.existsSync(path.join(nm, 'lodash', 'lodash.js')), 'lodash 运行时入口要留');

  // 2) 打包脚本：同一份内容两次打包 buildId 必须一致（NodeRunner 靠它判断要不要重解）
  const proj = path.join(root, 'assets', 'nodejs-project');
  fs.mkdirSync(path.join(proj, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(proj, 'bin', 'a.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(proj, 'src', 'b.js'), 'console.log(2)\n');
  const bundle = path.join(__dirname, '..', 'tools', 'make-assets-bundle.js');
  execFileSync(process.execPath, [bundle, proj], { stdio: 'pipe' });
  const manifestPath = path.join(root, 'assets', 'nodejs-build.json');
  const m1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(fs.existsSync(path.join(root, 'assets', 'nodejs-project.zip')), '应产出 nodejs-project.zip');
  assert.ok(!fs.existsSync(proj), '打包后展开目录应删掉');
  assert.strictEqual(m1.files, 3);
  assert.ok(m1.buildId && m1.buildId.length === 40, 'buildId 应是 sha1');
  execFileSync(process.execPath, [bundle, path.join(root, 'assets')], { stdio: 'pipe' });
  const m2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (fs.existsSync(path.join(root, 'assets', 'nodejs-project.zip'))) {
    // 第二次跑时目录已删，zip 不动；buildId 不变即可
    assert.strictEqual(m1.buildId, m2.buildId, '同样内容 buildId 必须稳定');
  }

  // 3) 安卓侧确实用了 stamp + zip（源码断言，和仓库其它前端用例同风格）
  const java = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'NodeRunner.java'), 'utf8');
  assert.ok(java.includes('nodejs-project.zip'), 'NodeRunner 要从 zip 解包');
  assert.ok(java.includes('.nodejs-stamp'), 'NodeRunner 要有 buildId stamp');
  assert.ok(java.includes('ensureProject'), 'NodeRunner 要有统一入口');
  assert.ok(java.includes('prepareInBackground'), 'NodeRunner 要支持提前预热');
  assert.ok(java.includes('cleanRuntimeDirs'), '升级重解时只清运行时目录');
  const activity = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'MainActivity.java'), 'utf8');
  assert.ok(activity.includes('NodeRunner.prepareInBackground'), '进页面就该开始预热解包');
  // 仓库里带的 assets 必须是打包好的形态（否则 APK 缺依赖）
  const assetsDir = path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'assets');
  assert.ok(fs.existsSync(path.join(assetsDir, 'nodejs-project.zip')), '仓库 assets 要带 nodejs-project.zip');

  assert.ok(fs.existsSync(path.join(assetsDir, 'nodejs-build.json')), '仓库 assets 要带 buildId 清单');
});

test('依赖树：steam-appticket 的 protobufjs 被 override 到 7.x，不再嵌套 6.x', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.overrides && pkg.overrides['steam-appticket'], 'package.json 要有 overrides.steam-appticket');
  assert.ok(/^[^0-9]*7\./.test(pkg.overrides['steam-appticket'].protobufjs || ''), 'override 要指向 7.x');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const stray = [];
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!key.includes('node_modules/protobufjs')) continue;
    const ver = String(meta.version || '');
    // 6.x 的 cli 工具链有 ~19MB，手机端根本用不到
    if (!ver.startsWith('7.')) stray.push(`${key} -> ${ver}`);
  }
  assert.deepStrictEqual(stray, [], `锁里不该再有 protobufjs 6.x: ${stray.join(', ')}`);
});

test('导出原始资源：project.json 的 file 写成 scene.json 时，仍按目录里的 scene.pkg 导出', () => {
  const rawexport = require('../src/rawexport');
  const pkgformat = require('../src/pkgformat');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rawpkg-'));
  try {
    fs.mkdirSync(path.join(dir, 'scene.pkg.dir'));
    // 造一个最小 scene.pkg（里面有一个 scene.json）
    const pkg = pkgformat.buildPkg('PKGV0004', [{ path: 'scene.json', data: Buffer.from('{"objects":[]}') }]);
    fs.writeFileSync(path.join(dir, 'scene.pkg'), pkg);
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ type: 'Scene', file: 'scene.json', title: 't' }));
    let threw = null;
    try {
      const r = rawexport.exportRaw(dir, { id: '1', title: 't', outDir: dir });
      assert.ok(fs.existsSync(r.outFile), '应产出 raw zip');
    } catch (e) { threw = e; }
    assert.ok(!threw, `不应报错，实际: ${threw && threw.message}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('纹理转换：像素行序保持原样，移动端形态不被二次编码', () => {
  const t = require('../src/tex');
  const W = 4, H = 4;
  // 桌面端存储：前两行（底部）蓝，后两行（顶部）红
  const rgba = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const isRed = y >= 2;
      rgba[o] = isRed ? 255 : 0;
      rgba[o + 1] = 0;
      rgba[o + 2] = isRed ? 0 : 255;
      rgba[o + 3] = 255;
    }
  }
  const src = buildTex({
    format: t.TEX_FORMAT.RGBA8888, container: 'TEXB0003', imageFormat: -1,
    texW: W, texH: H,
    images: [{ mips: [{ w: W, h: H, bytes: rgba }] }],
  });
  const out = t.convertTexBuffer(src, { preset: 'original', force: true });
  assert.ok(out.changed, '桌面端 RGBA 应该被转换');
  const parsed = t.parseTex(out.bytes);
  const mip = parsed.images[0].mips[0];
  let px = Buffer.from(mip.bytes);
  if (mip.lz4 === 1) px = require('../src/lz4').decompress(px, mip.decompressedBytes);
  // 行序保持与源一致：第一行仍为蓝（源里行 0）
  assert.strictEqual(px[2], 255, '第一行应为蓝');
  const lastRow = (H - 1) * W * 4;
  assert.strictEqual(px[lastRow], 255, '最后一行应为红');

  // 已是移动端形态（单 mip RGBA8）不能被重新编码/翻转
  const mobile = t.writeMobileTex({
    flags: 0, unk: 0,
    images: [{ pixels: rgba, width: W, height: H }],
  });
  const kept = t.convertTexBuffer(mobile, { preset: 'original' });
  assert.strictEqual(kept.route, 'keep-mobile');
  assert.ok(!kept.changed, '移动端形态应原样保留');
});

test('筛选中英对照：官方中文页按 tag id 对齐生成译名，请求值仍是英文', () => {
  const en = [
    { name: 'Age Rating', tags: [{ name: 'Everyone', id: '1' }, { name: 'Mature', id: '3' }] },
    { name: 'Genre', tags: [{ name: 'Anime', id: '10' }, { name: 'Fantasy', id: '20' }] },
  ];
  // 中文页：顺序打乱 + 有一个 id 不同（模拟官方增删标签），只能靠 id 对上
  const zh = [
    { name: '年龄分级', tags: [{ name: '成人', id: '3' }, { name: '所有人', id: '1' }] },
    { name: '类型', tags: [{ name: '奇幻', id: '20' }, { name: '动漫', id: '10' }, { name: '新增标签', id: '99' }] },
  ];
  const labels = workshop.buildFilterLabels(en, zh);
  assert.ok(labels, '应生成对照表');
  assert.strictEqual(labels.groups['Age Rating'], '年龄分级');
  assert.strictEqual(labels.groups.Genre, '类型');
  assert.strictEqual(labels.tags.Everyone, '所有人');
  assert.strictEqual(labels.tags.Mature, '成人');
  assert.strictEqual(labels.tags.Anime, '动漫');
  assert.strictEqual(labels.tags.Fantasy, '奇幻');
  assert.strictEqual(labels.tags['新增标签'], undefined, '中文页新增标签不应写进英文映射');
  // 结构不对时返回 null，前端退回内置词表
  assert.strictEqual(workshop.buildFilterLabels(en, null), null);
  assert.strictEqual(workshop.buildFilterLabels([], []), null);

  // 分组顺序/数量不一致时按 tag id 交集配对（不下标硬对齐），排在后面的分组也能对上
  const en2 = [
    { name: 'Type', tags: [{ name: 'Scene', id: '100' }, { name: 'Video', id: '101' }] },
    { name: 'Asset Type', tags: [{ name: 'Scene', id: '200' }, { name: 'Web', id: '201' }] },
    { name: 'Script Type', tags: [{ name: 'JS', id: '300' }, { name: 'Lua', id: '301' }] },
  ];
  const zh2 = [
    { name: '脚本类型', tags: [{ name: 'JS 脚本', id: '300' }, { name: 'Lua 脚本', id: '301' }] },
    { name: '类型', tags: [{ name: '场景', id: '100' }, { name: '视频', id: '101' }] },
    { name: '素材类型', tags: [{ name: '场景', id: '200' }, { name: '网页', id: '201' }] },
  ];
  const shifted = workshop.buildFilterLabels(en2, zh2);
  assert.strictEqual(shifted.groups['Asset Type'], '素材类型', '顺序打乱也要对上');
  assert.strictEqual(shifted.tags['JS'], 'JS 脚本');
  assert.strictEqual(shifted.tags['Web'], '网页');
  // 同名标签在多个分组里出现时共用一条译名（取值都是「场景」）
  assert.strictEqual(shifted.tags['Scene'], '场景');
});


  console.log('\n[25] 视频壁纸在线播放：边下边播');
  {
    const vp = require('../src/videoplay');
    test('pickVideoFile 只认视频扩展名，多文件取体积最大的', () => {
      const files = [
        { filename: 'preview.jpg', size: 100, flags: 0 },
        { filename: 'project.json', size: 10, flags: 0 },
        { filename: 'video/a.mp4', size: 5000, flags: 0 },
        { filename: 'video/b.mkv', size: 9000, flags: 0 },
        { filename: 'video/empty.mp4', size: 1, flags: 64 },
      ];
      assert.strictEqual(vp.pickVideoFile(files).filename, 'video/b.mkv');
      assert.strictEqual(vp.pickVideoFile([{ filename: 'project.json', size: 1 }]), null, '没有视频时要返回 null');
    });
    test('manifest 分块：兼容 cb_original / cbOriginal，缺长度时按 offset 推', () => {
      const sha = 'a'.repeat(40);
      // Steam 的 ChunkData 里没有 size 字段：块长度是 cb_original / cb_compressed，
      // protobufjs 出来后可能是下划线也可能被转驼峰，两种都要认
      const a = vp.normalizeChunks({
        size: '3000',
        chunks: [
          { offset: '0', sha, cb_original: 1000 },
          { offset: 1000, sha, cbOriginal: 1000 },
          { offset: 2000, sha },
        ],
      });
      assert.strictEqual(a.length, 3);
      assert.deepStrictEqual(a.map((c) => c.offset), [0, 1000, 2000]);
      assert.deepStrictEqual(a.map((c) => c.size), [1000, 1000, 1000], '缺长度的块要补到文件末尾');
      const b = vp.normalizeChunks({ size: 2000, chunks: [{ offset: 0, sha }, { offset: 1000, sha }] });
      assert.deepStrictEqual(b.map((c) => c.size), [1000, 1000], '完全没长度时按相邻 offset 差推算');
      assert.strictEqual(vp.normalizeChunks({ chunks: [{ offset: 0, sha: 'zz' }] }).length, 0, 'sha 不是有效 hash 要丢弃');
    });
    test('播放缓存落在输出目录下（<输出目录>/play/<id>）', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
      assert.ok(/function playDir\(id\)[\s\S]{0,120}config\.OUTPUT_DIR, 'play'/.test(src), 'playDir 要跟着 OUTPUT_DIR 走');
      assert.ok(src.includes('adoptLegacy'), '2.5.x 留在 .cache/play 的缓存要能挪过去，别让下过的分块白丢');
    });
    test('弱网调度：前台高优并行 + 预读 + 后台全量缓存', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
      assert.ok(/FG_LANES/.test(src) && /activeFg/.test(src), '前台块要有限道并行，不能退化成串行');
      assert.ok(src.includes('READAHEAD_CHUNKS') && src.includes('SEEK_AHEAD_CHUNKS'), '必须有预读/拖动预取窗口');
      assert.ok(src.includes('enqueueFullCache'), '要能把整个文件排进后台队列');
      const sweepFn = src.slice(src.indexOf('async function sweep'), src.indexOf('const sweeper'));
      assert.ok(sweepFn.includes('enqueueFullCache'), 'sweep 要给没下完的会话续排，别闲置回收');
      assert.ok(src.includes('CHUNK_TIMEOUT_MS'), '单块要有超时，卡住的节点得换');
      const vp = require('../src/videoplay');
      assert.ok(vp.metaOf.toString().includes('caching'), 'meta 要能告诉页面后台还在不在缓存');
    });
    test('分块 sha 校验：下的时候查，读盘的时候再查，坏块剔掉重下', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
      assert.ok(/function sha1Of\(/.test(src) && src.includes("createHash('sha1')"), '要按 manifest 的 sha1 校验');
      assert.ok(src.includes('内容分块校验失败'), '下载时 sha 对不上要换节点重试，不能直接写盘');
      assert.ok(src.includes('readChunkVerified'), '播的时候要读整块校验，发现坏块剔掉重下');
      const bg = src.slice(src.indexOf('async function bgVerify'), src.indexOf('/** 给页面用的状态摘要'));
      assert.ok(bg.includes('s.done.delete') && bg.includes('requestChunk'), '后台校验发现坏块要撤 done 再排队');
    });
    test('播放器：全屏横竖屏、手势、44pt 触控目标、小窗精简控件', () => {
      const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'player.js'), 'utf8');
      const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'player.html'), 'utf8');
      const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
      const java = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java',
        'com', 'wempkg', 'app', 'MainActivity.java'), 'utf8');

      assert.ok(js.includes('enterFullscreen') && js.includes('bridge.setImmersive(true)'), '全屏要切到原生沉浸式');

      // 2.5.15：seek 必须显式取 #pc-seek 再绑定；2.5.9 起误删 `const seek = $('pc-seek')`，
      // 顶层 `seek.addEventListener` 抛 ReferenceError，player.js 从这行开始全废 —— 小窗控件不显示、start() 不跑、一直卡「正在连接 Steam」
      assert.ok(/const seek\s*=\s*\$\(['"]pc-seek['"]\)/.test(js), 'seek 要先取 #pc-seek 再 addEventListener，否则整段脚本因 ReferenceError 中断');
      assert.ok(js.includes('seek.addEventListener'), '进度条仍要绑定事件');

      assert.ok(js.includes('isPortraitVideo') && js.includes('bridge.setOrientation(want)'), '全屏要按视频比例锁横竖屏');
      assert.ok(js.includes('DOUBLE_MS') && js.includes("seekBy(g.side === 'L' ? -10 : 10)"), '双击左退右进 10s');
      assert.ok(js.includes('LONG_MS') && js.includes('video.playbackRate = 3'), '长按右侧 3× 倍速');
      assert.ok(js.includes("g.side === 'L' ? 'bright' : 'vol'"), '左侧调亮度、右侧调音量');
      assert.ok(js.includes('function toggleControls') && /function showControls[\s\S]{0,220}syncTime\(\)/.test(js),
        '单击切控件，且控件出现不打断播放');
      assert.ok(/\.pc-btn\s*\{[^}]*min-width:\s*44px[^}]*min-height:\s*44px/.test(css), '触控目标不小于 44×44');
      assert.ok(js.includes('enterMini') && html.includes('pm-bar') && html.includes('pm-expand'), '小窗/画中画要独立精简控件');
      assert.ok(css.includes('.player-stage.is-fs') && css.includes('.player-stage.is-mini'), '全屏与小窗各有一套布局');
      assert.ok(css.includes('env(safe-area-inset-left)'), '横屏控件要避开刘海/手势边缘');
      assert.ok(java.includes('public void setImmersive(') && java.includes('public void setOrientation(')
        && java.includes('public void keepScreenOn('), 'MainActivity 要提供沉浸式 / 方向 / 常亮三个桥');

      // 2.5.9：① 全局悬浮窗（申请权限 + 原生小窗）② 弹层化（返回不刷新主页）③ 纯播放器（细进度条无文字）
      assert.ok(js.includes('openOverlayMini') && js.includes('isOverlayMini') && js.includes('window.Mini'),
        '小窗要交给原生全局悬浮窗，走 Mini 精简桥');
      assert.ok(java.includes('doOpenOverlayMini') && java.includes('hasOverlayPermission')
        && java.includes('TYPE_APPLICATION_OVERLAY'), '原生要能申请悬浮窗权限并开全局小窗');
      assert.ok(css.includes('.is-overlay-mini') && css.includes('.player-buffer') && css.includes('.player-dialog'),
        '纯播放器弹层要有细进度条，悬浮窗铺满小窗');
      const manifest = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main',
        'AndroidManifest.xml'), 'utf8');
      assert.ok(manifest.includes('SYSTEM_ALERT_WINDOW'), 'Manifest 要声明悬浮窗权限');
      const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
      assert.ok(appSrc.includes('openPlayer') && appSrc.includes("type === 'player:close'")
        && appSrc.includes('restoreFromOverlay'), '播放器以主页弹层打开，返回只关层，悬浮窗可恢复');
      assert.ok(!html.includes('player-bar') && html.includes('player-buffer'), '播放器页不再有顶栏/信息区，只留底部细进度条');

      // 2.5.10：悬浮窗可拖动 + 播放进度继承 + 小窗失败/t 不吞掉弹层
      assert.ok(java.includes('updateViewLayout') && java.includes('miniX'),
        '全局小窗要能拖动，位置记到偏好里');
      assert.ok(java.includes('String openOverlayMini(') && /return "needpermission"|out\[0\] = "needpermission"/.test(java),
        '开小窗要回状态，没授权时网页保留弹层');
      // 2.5.16：恢复大屏要把「播放位置 + 壁纸 id」一起带回去，并把 App 拉到前台（否则只关窗、什么都不出现）
      assert.ok(/restoreOverlayMini\(\s*String\s+id\s*,\s*String\s+pos\s*\)/.test(java),
        '恢复大屏要把小窗里的播放位置带回去');
      assert.ok(java.includes('REORDER_TO_FRONT') && java.includes('restoreOverlayMiniInternal(final String id'),
        '恢复大屏要先把 App 拉回前台、并按 id 重开，不能只 evaluateJavascript');
      assert.ok(js.includes('resumeAt') && js.includes('mini=1&t=') && js.includes('restoreOverlayMini(String('),
        '小窗进出都要继承播放进度');
      assert.ok(appSrc.includes('restoreFromOverlay(at, id)') && appSrc.includes("'&t=' + pos"),
        '主页重开弹层要接着小窗的进度播，并认原生带过来的 id');
      assert.ok(js.includes('location.origin + \'/player.html?mini=1') , '小窗地址必须绝对路径，否则原生同源校验直接拒');
      assert.ok(js.includes('needpermission') && js.includes('hasOverlayPermission'), '没权限时不关弹层，等授权回来自动开');
      const srv = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
      assert.ok(/ext === '\.html' \? 'no-store/.test(srv), 'index.html 不能被 WebView 缓存住，否则新弹层永远不生效');

      // 2.5.16：拖拽不抖（rAF 合帧 + 原生保留小数余量）、图标同尺寸 SVG
      assert.ok(js.includes('requestAnimationFrame(flush)') && js.includes('{ passive: false }')
        && js.includes('e.preventDefault()'), '小窗拖拽要按帧合并位移并阻止默认滚动，否则窗口移动一顿一顿');
      assert.ok(java.includes('miniAccX') && java.includes('miniAccX -= ix'),
        '原生拖拽要累加并保留不足 1px 的余量，不能每次 Math.round 丢掉零头');
      const pmBar = (html.match(/<div id="pm-bar"[\s\S]*?<\/div>/) || [''])[0];
      assert.ok((pmBar.match(/class="pm-ico"/g) || []).length === 3 && css.includes('.pm-ico {')
        && !/[▶⤢✕]/.test(pmBar), '小窗三个控件图标要统一成同尺寸 SVG');
      assert.ok(js.includes("classList.toggle('is-playing'"), '播放/暂停图标靠 class 切换显隐，尺寸始终一致');

      // 2.5.17：在线播放必须留在当前页弹层；全屏返回不卡横屏；开关有过渡
      assert.ok(appSrc.includes('function ensurePlayerOverlay') && !appSrc.includes('location.href = url'),
        '缺弹层要当场建，绝不能再退化成一整页跳转 /player.html');
      assert.ok(appSrc.includes('pw.__androidBack()'), '返回键要先交给 iframe 内的播放器（全屏→退全屏，再退才关层）');
      assert.ok(java.includes('resetPlayerModes') && java.includes('SCREEN_ORIENTATION_UNSPECIFIED'),
        '关播放器/返回后要强制把方向交还系统，否则一直卡横屏');
      assert.ok(java.includes('openNativeFromPlayerUrl') && !java.includes('tryOpenPlayerInline'),
        '网页播放器已删除：旧 /player.html 导航要直接改成原生播放页，不能再进弹层');
      assert.ok(/window\.WE_PLAYER\s*=\s*\{[\s\S]{0,240}?open\(id, at\)/.test(appSrc),
        '原生拦截后要用 WE_PLAYER.open 在弹层里播');
      assert.ok(css.includes('wePlayerIn') && css.includes('.player-dialog.is-closing'),
        '弹层开关要有淡入淡出过渡，不要硬切');

      // 2.5.18：原生播放器（Media3/ExoPlayer）作为可切换内核，默认仍走网页播放器
      const gradle = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'build.gradle'), 'utf8');
      assert.ok(gradle.includes('androidx.media3:media3-exoplayer') && gradle.includes('androidx.media3:media3-ui'),
        '原生播放内核要引入 Media3（ExoPlayer + PlayerView）');
      const playerAct = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java',
        'com', 'wempkg', 'app', 'PlayerActivity.java'), 'utf8');
      assert.ok(playerAct.includes('new ExoPlayer.Builder') && playerAct.includes('PlayerView'),
        'PlayerActivity 要用 ExoPlayer 播放并带官方控件');
      assert.ok(playerAct.includes('PictureInPictureParams') && playerAct.includes('SCREEN_ORIENTATION_SENSOR_LANDSCAPE'),
        '原生播放页要支持系统画中画，并按视频比例锁横竖屏');
      assert.ok(manifest.includes('supportsPictureInPicture'),
        'Manifest 要给播放页声明画中画能力');
      assert.ok(java.includes('openNativePlayer') && appSrc.includes('openNativePlayer'),
        '原生播放页要有桥，网页能把绝对播放地址交过去');
      assert.ok(appSrc.includes('function playItem') && !appSrc.includes('PLAYER_ENGINE_KEY')
        && !fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8')
          .includes('name="playerEngine"'),
        '安卓只剩原生播放页一套内核：没有网页播放器选项，playItem 有桥就一律走原生');

      // 2.5.19：Media3 + 硬解 + FFmpeg 音频兜底（用户定下的技术路线）
      assert.ok(playerAct.includes('DefaultRenderersFactory') && playerAct.includes('EXTENSION_RENDERER_MODE_ON')
        && playerAct.includes('setEnableDecoderFallback(true)'),
        '原生内核要「硬解优先 + 失败回退软解」，并给 FFmpeg 扩展渲染器留位');
      assert.ok(playerAct.includes('handleAudioDecodeFailure') && playerAct.includes('api/play/audio'),
        '音轨平台解不了时要走 FFmpeg 音频兜底，不能直接报错退出');
      assert.ok(playerAct.includes('GestureDetector') && playerAct.includes('SEEK_STEP_MS')
        && playerAct.includes('LONG_PRESS_SPEED'),
        '原生播放页要搬网页手势：双击左右 ±10 秒、长按 3×、上下滑调亮度音量');
      assert.ok(playerAct.includes('dyTotal') && playerAct.includes('view.getHeight()')
        && playerAct.includes('"亮度 "') && playerAct.includes('"音量 "'),
        '加减音量和亮度要用纵向滑动，并按当前 view 尺寸判定（横竖屏跟着视频方向走）');
      assert.ok(playerAct.includes('enterPip()') && playerAct.includes('IconButton'),
        '原生播放页要有图标样式的「小窗」按钮，不能只靠按 Home 自动进 PiP');
      assert.ok(playerAct.includes('updateTopBarInset') && playerAct.includes('Type.statusBars')
        && playerAct.includes('applyStatusBarInsetFromWindow'),
        '状态栏露出时顶部按钮要跟着下移；平时不预留黑边（按状态栏可见高度动态让位）');
      assert.ok(playerAct.includes('toggleOrientation') && playerAct.includes('IconButton.BACK'),
        '播放页要有右上「横竖屏切换」和左上「返回」按钮');
      assert.ok(playerAct.includes('syncTopBarVisibility') && playerAct.includes('ValueAnimator'),
        '顶部按钮与渐变要跟随控件显隐，并且下移是平滑动画（改位移不改 margin）');
      assert.ok(appSrc.includes('openNativePlayerWithAudio'),
        '网页要把音轨兜底地址一起交给原生播放页');
      const vpAudioSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
      assert.ok(vpAudioSrc.includes('serveAudioFallback') && vpAudioSrc.includes("'-c:a', 'aac'")
        && vpAudioSrc.includes('findFfmpeg'),
        '音频兜底要用仓库自带的 ffmpeg 抽 AAC（不引入额外的 JNI 依赖）');
      const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
      assert.ok(srvSrc.includes("'/api/play/audio'") && srvSrc.includes('/api/hub/play/audio'),
        '主服务要把 /api/play/audio 转发到下载中心');

      assert.ok(java.includes('CrashGuard.install') && java.includes('reportLastCrash')
        && fs.existsSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java',
          'com', 'wempkg', 'app', 'CrashGuard.java')),
        '崩溃要写进 crash.log 并在下次启动导出到下载目录（手机上没法抓 logcat）');
      // 兜底抽到 src/oops.js，主服务与独立下载中心子进程都要装：
      // 以前只装了 bin/wempkg.js，桌面端 hub 崩掉就没人兜
      const oopsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'oops.js'), 'utf8');
      const wempkgBin = fs.readFileSync(path.join(__dirname, '..', 'bin', 'wempkg.js'), 'utf8');
      const dlhubBin = fs.readFileSync(path.join(__dirname, '..', 'bin', 'dlhub.js'), 'utf8');
      assert.ok(oopsSrc.includes("process.on('uncaughtException'") && oopsSrc.includes("process.on('unhandledRejection'")
        && wempkgBin.includes("require('../src/oops').install")
        && dlhubBin.includes("require('../src/oops').install")
        && wempkgBin.indexOf("require('../src/oops')") < wempkgBin.indexOf("require('../src/config')")
        && dlhubBin.indexOf("require('../src/oops')") < dlhubBin.indexOf("require('../src/dlhub')"),
        'node 侧未捕获异常要兜住，且主服务/下载中心两个入口都装（libnode 在 App 进程里）');
      // 崩溃日志必须「读尾巴 + 读完删掉」：整份读会随日志膨胀拖慢启动，renameTo 不覆盖
      // 会让同一份旧崩溃每次启动都被当成新崩溃再导出
      const crashSrc = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java',
        'com', 'wempkg', 'app', 'CrashGuard.java'), 'utf8');
      assert.ok(crashSrc.includes('RandomAccessFile') && crashSrc.includes('f.delete()')
        && !crashSrc.includes('while ((n = in.read(buf)) != -1)'),
        '崩溃/日志只能读尾部并读完即删（renameTo 不覆盖，日志会无限增长）');
      const nodeRunnerSrc = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java',
        'com', 'wempkg', 'app', 'NodeRunner.java'), 'utf8');
      assert.ok(nodeRunnerSrc.includes('rotateLogIfBig') && nodeRunnerSrc.includes('LOG_MAX_BYTES'),
        'node.log 是原生层 append 打开的，启动前必须按大小轮转');
      const srvSrc2 = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
      assert.ok(srvSrc2.includes("'/api/health'") && srvSrc2.includes("require('./oops').snapshot()"),
        '/api/health 要把内部错误计数暴露出来，前端才能提示重试');
      const playerSrc = fs.readFileSync(path.join(__dirname, '..', 'android', 'app', 'src', 'main', 'java',
        'com', 'wempkg', 'app', 'PlayerActivity.java'), 'utf8');
      assert.ok(/onDestroy\(\) \{[\s\S]{0,200}uiHandler\.removeCallbacks/.test(playerSrc),
        'onDestroy 要把挂在 uiHandler 上的轮询也清掉，别留悬挂回调');
      // 筛选条件拉取失败（断网/Steam 连不上）不能只留一行红字：
      // 必须能自动重试、联网后补拉、下拉刷新也带上，否则用户只能重启页面
      assert.ok(appSrc.includes('function scheduleFiltersRetry') && appSrc.includes("addEventListener('online'")
        && appSrc.includes('filtersRetryTimer')
        && /const jobs = \[load\(\)\];[\s\S]{0,200}loadFilters\(\{ showLoading: true \}\)/.test(appSrc)
        && appSrc.includes('id="filterRetry"'),
        '筛选加载失败要能恢复：自动重试 + online 补拉 + 下拉刷新一起刷');
      // 2.5.23 补的几处：重试链不能被「有请求在飞」吞掉；失败提示要能在手机（筛选区收起）看见；
      // 加载失败要清骨架屏；是否已加载不能再用数组长度推断
      assert.ok(appSrc.includes('filtersPending') && appSrc.includes('state.filtersLoaded')
        && appSrc.includes('filtersFailedShort') && appSrc.includes("tr('filtersFailedShort')")
        && /catch \(e\) \{[\s\S]{0,300}\$\('grid'\)\.innerHTML = ''/.test(appSrc)
        && !appSrc.includes('state.filterGroups && state.filterGroups.length'),
        '筛选/列表失败态要可见、可恢复，别再拿数组长度当加载标志');

      // ---------------- 审核报告（2.5.24）----------------
      // H1：整数括号只在浮点语境里包 float()，数组维度/for 条件/整型声明白白包会编不过
      {
        const shader = require('../src/shadercompat');
        const src = [
          'float arr[(2+3)];',
          'for (int i = 0; i < (AUDIOSAMPLES - 1); i++) { sample(); }',
          'int k = (BARSTYLE + HDR);',
          'float g = u_gap / (100 * AUDIOSAMPLES);',
          '#define MIX (2+3)',
        ].join('\n');
        const out = shader.rewriteComboArithmetic(src).text;
        assert.ok(out.includes('float arr[(2+3)]'), '数组维度不能被包成 float(...)（GLSL 要求整型常量）');
        assert.ok(out.includes('i < (AUDIOSAMPLES - 1)'), 'for 条件里的整数括号不能包 float（int/float 比较非法）');
        assert.ok(out.includes('int k = (BARSTYLE + HDR)'), '赋值给 int 的表达式不能包 float');
        assert.ok(out.includes('#define MIX (2+3)'), '预处理宏不能改');
        assert.ok(out.includes('float(100 * AUDIOSAMPLES)'), '真正的浮点运算仍然要包 float');
        assert.ok(shader.rewriteComboArithmetic(out).count === 0, '改写必须幂等（重跑不能出现 floatfloat）');
      }
      // H2：续转要真跳过解包，而不是把转好的纹理又覆盖回原样
      const packSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'pack.js'), 'utf8');
      assert.ok(packSrc.includes('extract-done.json') && packSrc.includes('reusedProject')
        && /reusedProject\) \{[\s\S]{0,400}prepareProjectDir/.test(packSrc),
        '续转在源快照未变时必须复用已解包的 project/，否则等于从头再跑');
      // M1：下载中心要有共享口令，盲发 /api/ 请求不能操控本机队列
      const hubSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'dlhub.js'), 'utf8');
      assert.ok(hubSrc.includes("'X-We-Hub-Token'") && hubSrc.includes('we_hub_sess')
        && hubSrc.includes('下载中心令牌无效'),
        '下载中心 /api/ 要校验主服务口令，浏览器页面走进程级 Cookie');
      // M1/M3：反代下的来源判断与令牌换会话
      const srvSrc3 = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
      assert.ok(srvSrc3.includes('function requestIsLocal') && srvSrc3.includes("'x-forwarded-for'")
        && srvSrc3.includes('SESSION_COOKIE_SECONDS')
        && /searchParams\.delete\(\x27token\x27\)/.test(srvSrc3),
        '放在反代后面要认 X-Forwarded-For；令牌换完 Cookie 要把 URL 里的 token 摘掉');
      const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
      assert.ok(cfgSrc.includes('TRUST_PROXY'),
        '反代信任必须显式开关（WE_MPKG_TRUST_PROXY=1），不能默认信任转发头');
      // M7：临时静态服务要按分隔符比前缀；/api/reveal 要解符号链接
      const wrSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'webrender.js'), 'utf8');
      assert.ok(wrSrc.includes('root + path.sep'),
        '裸 startsWith 会放行 /proj2 这类同前缀兄弟目录');
      assert.ok(srvSrc3.includes('realpathSync'),
        '/api/reveal 只比字符串前缀，目录内符号链接能指到外面');
      // M6：prune 不能删 NOTICE/LICENSE（那是第三方许可义务）
      const pruneSrc = fs.readFileSync(path.join(__dirname, '..', 'tools', 'prune-node-modules.js'), 'utf8');
      assert.ok(pruneSrc.includes('KEEP_LICENSE'),
        'node_modules 裁剪必须保留 LICENSE/NOTICE，否则违反 Apache-2.0 等许可');
      const portableSrc = fs.readFileSync(path.join(__dirname, '..', 'build-portable.ps1'), 'utf8');
      assert.ok(!portableSrc.includes("@('*.md', '*.map', '*.ts', '*.txt')"),
        '绿色版打包不能再把 *.md / *.txt 一律排除（会连许可证一起删）');
      // H3：GPL/LGPL 全文必须随仓库分发，README 不能再宣称"产物全部 MIT"
      const gpl = path.join(__dirname, '..', 'licenses', 'GPL-3.0.txt');
      const lgpl = path.join(__dirname, '..', 'licenses', 'LGPL-2.1.txt');
      assert.ok(fs.existsSync(gpl) && fs.existsSync(lgpl)
        && fs.readFileSync(gpl, 'utf8').includes('GNU GENERAL PUBLIC LICENSE')
        && fs.readFileSync(lgpl, 'utf8').includes('GNU LESSER GENERAL PUBLIC LICENSE'),
        '内置 GPL/LGPL 二进制必须附许可全文');
      const readmeSrc = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
      assert.ok(!readmeSrc.includes('全部代码与产物统一适用 MIT')
        && readmeSrc.includes('licenses/GPL-3.0.txt'),
        'README 必须说明随附的 FFmpeg 按 GPL/LGPL 分发，不是全部 MIT');
      // H4：CI 下载的二进制必须校验哈希
      const relSrc = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
      assert.ok(!relSrc.includes('gyan.dev') && relSrc.includes('Get-FileHash ffmpeg.zip'),
        'Windows ffmpeg 必须固定版本并校验 SHA-256');
      assert.ok(relSrc.includes('466E2530240822541ECC8289ED33126F74DF41E567214CA9CE3ED8D40E459E38'),
        '预编译原生库下载必须校验 SHA-256');
      // Low：批处理用退出码判断登录；续传探针读对字段
      const batSrc = fs.readFileSync(path.join(__dirname, '..', 'get-token.bat'), 'utf8');      assert.ok(/steamjs status[\s\S]{0,220}if errorlevel 1 goto :login/.test(batSrc),
        'steamjs status 只回 0/1，判断条件不能用 2');
      const probeSrc = fs.readFileSync(path.join(__dirname, '..', 'tools', 'test-resume.js'), 'utf8');
      assert.ok(probeSrc.includes('doneOffsets'),
        '续传探针要读 doneOffsets（落盘字段名），不是 done');

      // 2.5.11：弹层尺寸用内联样式锁死；半死连接自愈；连不上 Steam 不无限转圈
      assert.ok(appSrc.includes("overlay.style.cssText = 'position:fixed") && appSrc.includes('z-index:9999')
        && appSrc.includes('frame.style.cssText'),
        '弹层与 iframe 必须内联锁全屏，别退化成 300×150 小窗');
      const pk = fs.readFileSync(path.join(__dirname, '..', 'src', 'packjob.js'), 'utf8');
      assert.ok(!pk.includes('connected === false') && pk.includes('if (sharedClient) return sharedClient'),
        '共享连接不做 connected 自检：慢连接要直接复用，别把还在工作的连接误判成半死丢掉');
      const vpSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'videoplay.js'), 'utf8');
      assert.ok(vpSrc.includes('DETAIL_TIMEOUT_MS') && vpSrc.includes('resetSharedClient()'),
        '取详情要有 30s 超时：CM 连接半死（socket 在但不回包）会一直卡「正在连接 Steam」，超时后重连再试一次');
      assert.ok(vpSrc.includes('OPEN_TIMEOUT_MS') && vpSrc.includes('function withTimeout'),
        '开播放会话要有总超时兜底，不能无限转圈');
      assert.ok(js.includes('META_TIMEOUT_MS') && js.includes('T.slow'), '前端也要有超时与慢速提示');

      // 2.5.13：取消弹层背景（透明遮罩，播放器卡片直接浮在主页上）；小窗整体拖拽去拖拽条
      const dlgStart = css.indexOf('.player-dialog {');
      const dlgRule = dlgStart >= 0 ? css.slice(dlgStart, css.indexOf('}', dlgStart)) : '';
      assert.ok(dlgRule.includes('background: transparent') && !dlgRule.includes('backdrop-filter'),
        '弹层不再用模糊/半透明遮罩，背景全透明，播放器直接浮在主页上');
      assert.ok(appSrc.includes('background:transparent') && !appSrc.includes('backdrop-filter:blur'),
        '弹层内联样式也要透明，不再有遮罩');
      assert.ok(java.includes('moveBy(double dxRatio, double dyRatio)') && !java.includes('bar.setOnTouchListener'),
        '小窗整体拖拽走网页侧 Mini.moveBy，不再用顶部原生拖拽条');
      assert.ok(js.includes('miniBridge.moveBy(dx, dy)') && js.includes("qs.get('mini') === '1' || !!window.Mini"),
        '小窗拖拽由网页 touchmove 驱动，且用 Mini 桥兜底判断小窗身份，控件不会因 mini 参数丢失而不显示');
      const gestureGuard = /if \(!isOverlayMini\) \{\s*touch\.addEventListener\('touchstart'/.test(js);
      assert.ok(gestureGuard && js.includes('end if (!isOverlayMini) 手势'),
        '小窗模式要禁用手势（双击/长按/左右滑/单击切控件），避免和拖拽抢触控');
      assert.ok(html.includes('pm-play') && html.includes('pm-expand') && html.includes('pm-close'),
        '小窗只保留暂停 / 恢复全屏 / 关闭三个按钮');

      // 2.5.14：小窗 viewport 固定窗口宽（去掉 overview 缩放，避免视频周围黑边）
      assert.ok(html.includes('width=220, initial-scale=1, maximum-scale=1, user-scalable=no'),
        '小窗要把 viewport 固定成窗口宽 220，否则按屏幕宽布局会在视频周围留黑边');
      assert.ok(java.includes('setUseWideViewPort(true)') && html.includes('width=220, initial-scale=1'),
        '小窗 viewport 固定窗口宽 220，配合 useWideViewPort 让固定 viewport 生效、无缩放无黑边');
    });
    test('parseRange：整段 / 开区间 / 后缀 / 越界 / 非法', () => {
      assert.deepStrictEqual(vp.parseRange('bytes=0-99', 1000), { start: 0, end: 99, partial: true });
      assert.deepStrictEqual(vp.parseRange('bytes=500-', 1000), { start: 500, end: 999, partial: true });
      assert.deepStrictEqual(vp.parseRange('bytes=-200', 1000), { start: 800, end: 999, partial: true });
      assert.deepStrictEqual(vp.parseRange('bytes=0-9999', 1000), { start: 0, end: 999, partial: true }, '末尾越界要截断');
      assert.strictEqual(vp.parseRange(null, 1000), null, '无 Range 时返回 null 走整段');
      assert.strictEqual(vp.parseRange('bytes=1001-', 1000), 'bad');
      assert.strictEqual(vp.parseRange('bytes=abc', 1000), 'bad');
    });
    test('播放接口落在下载中心进程（共享一条 Steam 连接），页面与详情入口齐全', () => {
      const root = path.join(__dirname, '..');
      const srv = fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
      assert.ok(srv.includes('/api/play/meta'), '主服务要有 meta 转发');
      assert.ok(srv.includes('/api/play/video'), '主服务要有取流转发');
      const hubSrc = fs.readFileSync(path.join(root, 'src', 'dlhub.js'), 'utf8');
      assert.ok(hubSrc.includes('/api/hub/play/meta') && hubSrc.includes('/api/hub/play/video'), '真正的取流必须在下载中心进程');
      const page = fs.readFileSync(path.join(root, 'public', 'player.html'), 'utf8');
      assert.ok(page.includes('id="p-video"'), '播放页要有 video');
      assert.ok(fs.existsSync(path.join(root, 'public', 'player.js')), '播放页要有脚本');
      const appSrc = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
      assert.ok(appSrc.includes("typeOf(seed).key !== 'typeVideo'"), '只有视频类壁纸才露在线播放入口');
    });
  }

  console.log(`\n结果: ${passed} 通过 / ${failed} 失败${skipped ? ` / ${skipped} 跳过` : ''}`);
  if (failed) {
    for (const f of failures) console.error(`\n失败: ${f.name}\n${f.error.stack}`);
    process.exitCode = 1;
  }
})();

test('src / tools / public 下的 JS 不能带 UTF-8 BOM（只有 .ps1 需要 BOM）', () => {
  const root = path.join(__dirname, '..');
  const bad = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      if (!/\.[cm]?js$/.test(e.name)) continue;
      const head = fs.readFileSync(p).subarray(0, 3);
      if (head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) bad.push(path.relative(root, p).split(path.sep).join('/'));
    }
  };
  for (const d of ['src', 'tools', 'public']) walk(path.join(root, d));
  assert.deepStrictEqual(bad, [], `这些 JS 文件带 BOM（Node 能容忍但没必要）：${bad.join(', ')}`);
});

test('packDirToFile 与 packDirToBuffer 字节完全一致（2.5.30 流式打包）', () => {
  const dir = tmp('pdir-stream');
  fs.writeFileSync(path.join(dir, 'project.json'), '{"type":"scene"}');
  fs.mkdirSync(path.join(dir, 'textures'));
  // 故意超过 1MB 分块边界，覆盖跨块拷贝与 offset 累加
  fs.writeFileSync(path.join(dir, 'textures', 'big.bin'), Buffer.alloc(1048576 + 12345, 0x5A));
  fs.writeFileSync(path.join(dir, 'z.txt'), 'z');
  const buf = pkgformat.packDirToBuffer(dir, pkgformat.MAGIC_MOBILE);
  const out = path.join(tmp('pout'), 'a.mpkg');
  const res = pkgformat.packDirToFile(dir, out, pkgformat.MAGIC_MOBILE);
  assert.strictEqual(res.size, buf.buffer.length, '流式写的总长要等于内存版');
  assert.deepStrictEqual(
    res.entries.map((e) => e.path),
    buf.entries.map((e) => e.path),
    '条目顺序要与内存版一致（project.json 在最前）');
  assert.ok(fs.readFileSync(out).equals(buf.buffer), '流式产出的字节要逐字节相同，否则解包会错位');
});

test('writeMpkg 原子写：先落 .part 再改名，失败不留半截（2.5.30 M4）', () => {
  const dir = tmp('pdir-atomic');
  fs.writeFileSync(path.join(dir, 'project.json'), '{"type":"video"}');
  const outDir = tmp('pout-atomic');
  const out = path.join(outDir, 'x.mpkg');
  const built = packer.writeMpkg(dir, out, { magic: pkgformat.MAGIC_MOBILE });
  assert.ok(fs.existsSync(out), '目标文件要出现');
  assert.ok(!fs.existsSync(out + '.part'), '改名成功后不能残留 .part');
  assert.strictEqual(fs.statSync(out).size, built.size);
  const parsed = pkgformat.parsePkg(fs.readFileSync(out));
  assert.ok(parsed.entries.some((e) => e.path === 'project.json'), '产物要能被重新解析');
  // 中途失败：目标目录不可写（用一个已存在的同名目录占位）时，不能留下可被误读的半截文件
  const badOut = path.join(outDir, 'y.mpkg');
  fs.mkdirSync(badOut);
  assert.throws(() => packer.writeMpkg(dir, badOut, { magic: pkgformat.MAGIC_MOBILE }));
  assert.ok(!fs.existsSync(badOut + '.part'), '失败要清掉 .part');
});

test('多帧纹理按累计像素算预算（2.5.30 M5）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'tex.js'), 'utf8');
  assert.ok(src.includes('totalRgbaBytes'), 'inspectTex 要累计所有帧的 RGBA 体积');
  assert.ok(/totalRgbaBytes\s*>\s*maxRgbaBytes/.test(src), '累计超预算要能触发跳过');
  assert.ok(src.includes("route: 'keep-frames-budget'") || src.includes("'keep-frames-budget'"), '需要有独立的 keep-frames-budget 路由');
  // 不能只按单帧判断：旧的 largest*4 检查之外必须还有 frames>1 的分支
  assert.ok(/frames\s*>\s*1[\s\S]{0,120}totalRgbaBytes/.test(src), '多帧判断要挂在 frames > 1 上');
});

test('安卓凭据加密落盘（2.5.30 M2）', () => {
  const root = path.join(__dirname, '..');
  const runner = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'NodeRunner.java'), 'utf8');
  const importFn = runner.slice(runner.indexOf('importToken(Context'));
  assert.ok(importFn.includes('writeEncryptedJson'), 'importToken 必须走加密落盘');
  assert.ok(!/FileWriter[\s\S]{0,200}steam-token/.test(importFn), '不能再用 FileWriter 明文写凭据');
  assert.ok(runner.includes('AES/GCM/NoPadding') && runner.includes('GCMParameterSpec'), '要用 AES-256-GCM');
  assert.ok(!runner.includes('cipher.getAuthTag()'), '安卓 Cipher 没有 getAuthTag()，编译会挂——tag 要从 doFinal 输出尾部切');
  assert.ok(runner.includes('.secret-key'), '密钥文件要与 node 侧 securestore 同名（.cache/.secret-key）');
  assert.ok(runner.includes('__we_mpkg_enc'), '信封格式要与 src/securestore.js 的 aes 分支一致');
  // 2.5.31 回退：明文流量收紧把本机取流（Media3 → 127.0.0.1）拦了，先放回 true；
  // 真要收紧得单独验证设备行为，不能顺手带进发版。
  const manifest = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
  assert.ok(manifest.includes('android:usesCleartextTraffic="true"'), '本机 http 取流必须能用，别再关全局明文');
  assert.ok(!manifest.includes('android:networkSecurityConfig'), '不要在没验证的情况下挂 network security config');
});

test('文档里的平台与 Node 版本与实际构建一致（2.5.30 M9）', () => {
  const root = path.join(__dirname, '..');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const gradle = fs.readFileSync(path.join(root, 'android', 'app', 'build.gradle'), 'utf8');
  const sdk = gradle.match(/compileSdk\s+([0-9]+)/)[1];
  assert.strictEqual(sdk, '36', 'compileSdk 变了就要同步改 README');
  assert.ok(readme.includes('Android 16'), 'targetSdk 36 是 Android 16，别写成 17');
  assert.ok(!readme.includes('Android 17'), 'README 不能再出现 Android 17');
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  const ciNode = ci.match(/node-version:\s*'([0-9]+)'/)[1];
  assert.ok(readme.includes(`Node ${ciNode}`), `README 自带运行时版本要与 CI 的 Node ${ciNode} 一致`);
  assert.ok(!readme.includes('Node 22 运行时'), 'README 不能再写 Node 22');
  // M8：合规段落要真存在，且别把「批量镜像」写成可用卖点
  assert.ok(readme.includes('合规与免责'), 'README 要有独立的合规与免责章节');
  for (const k of ['个人、单账号', '批量镜像', '二次分发', '成人分级', '与 Valve']) {
    assert.ok(readme.includes(k), `免责章节缺关键词：${k}`);
  }
});

test('小窗被关掉后自动停止播放（2.5.32）', () => {
  const root = path.join(__dirname, '..');
  const act = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'PlayerActivity.java'), 'utf8');
  assert.ok(act.includes('pipEntered'), '要记录「进过小窗」，否则分不清 onStop 是小窗被关还是普通退到后台');
  assert.ok(/protected void onStop\(\)[\s\S]{0,360}pipCloseCheck/.test(act), 'onStop 里要挂小窗关闭检查');
  assert.ok(/private void stopPlayback\(\)[\s\S]{0,420}player\.stop\(\)/.test(act), '要真的停播（pause + stop），只 pause 会留音频/解码');
  assert.ok(/onResume\(\)[\s\S]{0,220}removeCallbacks\(pipCloseCheck\)/.test(act), '小窗放回全屏时必须撤掉这个检查，否则会误停');
  assert.ok(/audioPlayer[\s\S]{0,80}audioPlayer\.stop\(\)/.test(act), 'ffmpeg 音频兜底播放器也要一起停');
});

test('主服务转发到下载中心时都带共享口令（2.5.29 播放回归）', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const hub = fs.readFileSync(path.join(__dirname, '..', 'src', 'dlhub.js'), 'utf8');
  assert.ok(/function hubHeaders[\s\S]{0,220}X-We-Hub-Token/.test(hub), 'dlhub 要提供 hubHeaders()');
  assert.ok(hub.includes('hubJson, hubUrl, hubHeaders'), 'hubHeaders 要能被 server 引到');
  // 四处自己动手转发的请求：少一处就会 403「下载中心令牌无效」→ ExoPlayer 报 Source error
  for (const p of ['/api/hub/play/video', '/api/hub/play/audio']) {
    const i = srv.indexOf(p);
    assert.ok(i > 0 && srv.slice(i - 260, i).includes('hubHeaders'), `${p} 转发没带口令`);
  }
  const sseAt = srv.indexOf("path: '/api/hub/events'");
  assert.ok(sseAt > 0 && srv.slice(sseAt, sseAt + 160).includes('hubHeaders'), 'SSE 转发没带口令');
  const fileAt = srv.indexOf("/api/hub/file/");
  assert.ok(fileAt > 0 && srv.slice(fileAt, fileAt + 220).includes('hubHeaders'), '成品下载转发没带口令');
});

test('cachegc 的临时目录保留份数容得下 3 并发', () => {  const cachegc = require('../src/cachegc');
  // 下载中心并发 3，每条任务各留一个 pkg-<ts>/webrender 目录；保留份数必须 ≥ 4，
  // 否则第 4 条任务刚建目录就可能被当成残骸回收，出现「边跑边删」。
  assert.ok(cachegc.DEFAULT.tempKeepNewest >= 4, `tempKeepNewest=${cachegc.DEFAULT.tempKeepNewest}，至少要 4`);
});

test('深浅色：三态切换、跟随系统、颜色全部走语义令牌', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  for (const id of ['themeBtn', 'tab-display']) {
    assert.ok(html.includes(`id="${id}"`) || html.includes(`data-tab="display"`), `index.html 缺少 ${id}`);
  }
  assert.ok(html.includes('data-tab="display"'), '设置里要有「显示」tab');
  for (const v of ['auto', 'light', 'dark']) {
    assert.ok(html.includes(`name="themeMode" value="${v}"`), `缺少 ${v} 单选`);
  }
  // 首屏防闪：data-theme 必须在样式表之前定好
  const bootAt = html.indexOf("prefers-color-scheme");
  const cssAt = html.indexOf('style.css?v=');
  assert.ok(bootAt > 0 && bootAt < cssAt, '主题引导脚本要排在样式表之前');

  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  for (const q of ['function applyTheme', 'function initTheme', 'function cycleTheme', 'function resolveTheme', 'THEME_MODE_KEY']) {
    assert.ok(js.includes(q), `app.js 缺少 ${q}`);
  }
  assert.ok(js.includes("matchMedia('(prefers-color-scheme: dark)')"), '要监听系统深浅色变化');
  assert.ok(js.includes('Android.setTheme'), '安卓端要同步状态栏图标');
  assert.ok(/const SETTINGS_TABS = \['account', 'network', 'output', 'display', 'about'\]/.test(js), '设置 tab 顺序要含 display');

  // 颜色令牌：两套主题 + 组件里不许再出现硬编码色值（令牌区之后）
  const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
  assert.ok(/:root\[data-theme="light"\]/.test(css), '缺少浅色令牌块');
  const marker = css.indexOf('/* ---- theme tokens end ---- */');
  assert.ok(marker > 0, '缺少令牌区结束标记');
  const body = css.slice(marker);
  assert.strictEqual((body.match(/#[0-9a-fA-F]{3,8}/g) || []).length, 0, '组件规则里不能再写死颜色（要用 var(--token)）');
  assert.strictEqual((body.match(/rgba?\(/g) || []).length, 0, '组件规则里不能再写死 rgba');
  for (const f of ['dlcenter.css', 'downloads.css']) {
    const text = fs.readFileSync(path.join(root, 'public', f), 'utf8');
    assert.strictEqual((text.match(/#[0-9a-fA-F]{3,8}/g) || []).length, 0, `${f} 还有硬编码颜色`);
  }
  // 安卓原生侧要接主题
  const java = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'MainActivity.java'), 'utf8');
  assert.ok(java.includes('public void setTheme(final boolean dark)'), 'MainActivity 要提供 setTheme 桥');
  // 「跟随系统」：安卓主题固定，WebView 的 prefers-color-scheme 恒为浅色，必须由原生报 uiMode
  assert.ok(java.includes('public boolean isNightMode()'), 'MainActivity 要提供 isNightMode 桥');
  assert.ok(java.includes('UI_MODE_NIGHT_MASK'), '要读系统 uiMode');
  assert.ok(java.includes('onConfigurationChanged'), '系统切深浅色要通知网页');
  assert.ok(js.includes('window.Android.isNightMode'), 'app.js 的跟随系统要优先问原生');
  assert.ok(html.includes('Android.isNightMode'), '首屏引导脚本也要问原生，否则加载瞬间会闪');
  const manifest = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
  assert.ok(/configChanges="[^"]*uiMode/.test(manifest), 'Activity 要接 uiMode，切深浅色时不重建 WebView');
});

test('关于页显示当前版本，启动时自动检查更新并提示', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  for (const id of ['aboutVersion', 'updateBanner', 'updateBannerText', 'updateBannerGo', 'updateBannerClose']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  for (const q of ['function autoCheckUpdate', 'function renderAboutVersion', 'function showUpdateBanner', 'aboutVersionLabel']) {
    assert.ok(js.includes(q), `app.js 缺少 ${q}`);
  }
  assert.ok(/autoCheckUpdate\(\);/.test(js), 'init 里要调用自动检查');
  assert.ok(js.includes("api('/api/update/check')"), '启动检查走 6 小时缓存接口，不要 force');
  assert.ok(!/autoCheckUpdate[\s\S]{0,200}update\/check\?force=1/.test(js), '启动检查不该强制刷新');
  // 服务端本来就有这个接口，返回 current / latest / hasUpdate
  const srv = fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
  assert.ok(srv.includes("'/api/update/check'"));
  const upd = require('../src/update');
  assert.strictEqual(upd.currentVersion(), require('../package.json').version, '关于页版本号要跟 package.json 一致');
});

/** 极简 zip 读取：只支持 deflate/store，够用来核对 assets 里的 JS 是不是最新的 */
function readZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（找不到 EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    out.set(name, method === 0 ? raw : zlib.inflateRawSync(raw));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test('安卓 assets 里的 JS 必须与仓库源码一致（防止提交旧 zip）', () => {
  const root = path.join(__dirname, '..');
  const zipPath = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'nodejs-project.zip');
  assert.ok(fs.existsSync(zipPath), '缺少 nodejs-project.zip：安卓 assets 必须要有一份 JS');
  const entries = readZipEntries(fs.readFileSync(zipPath));
  const dirs = ['bin', 'src', 'public'];
  let checked = 0;
  for (const [name, data] of entries) {
    if (!dirs.some((d) => name.startsWith(d + '/'))) continue;
    const disk = path.join(root, name);
    assert.ok(fs.existsSync(disk), `zip 里有仓库不存在的文件：${name}`);
    // Windows 检出会把工作区换成 CRLF，zip 里是 LF：比较前统一换行符
    const norm = (t) => t.replace(/\r\n/g, '\n');
    assert.strictEqual(norm(data.toString('utf8')), norm(fs.readFileSync(disk, 'utf8')),
      `assets 里的 ${name} 落后于仓库源码，请重打 zip`);
    checked++;
  }
  assert.ok(checked > 20, 'zip 里 JS 文件数量异常');
  // 单独兜一道：临时目录修复必须在包里（这个 bug 就是靠它才没进 2.4.13 的 APK）
  const video = entries.get('src/video.js').toString('utf8');
  assert.ok(video.includes('function tempRoot'), 'assets 里的 video.js 缺少 tempRoot 修复');
});

test('首启引导：向导 + 主界面提示条（权限/输出目录/登录/加速器）', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  for (const id of ['onboardBanner', 'onboardBannerText', 'onboardBannerGo', 'onboardBannerClose']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  const js = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  for (const q of ['function maybeShowOnboardHint', 'function closeOnboardHint', 'window.WE_SET_OUTPUT',
                   'onboardText', 'onboardGo', 'ONBOARD_KEY']) {
    assert.ok(js.includes(q), `app.js 缺少 ${q}`);
  }
  assert.ok(js.includes('加速器'), '提示文案要提到加速器');
  // 中英文表都要有，否则界面上会直接显示 onboardText 这种键名
  const zhBlock = js.slice(js.indexOf('zh: {'), js.indexOf('en: {'));
  const enBlock = js.slice(js.indexOf('en: {'));
  for (const block of [zhBlock, enBlock]) {
    for (const key of ['onboardText:', 'onboardGo:']) {
      assert.ok(block.includes(key), `i18n 表缺少 ${key}`);
    }
  }
  // 已登录不该弹，关掉后不再弹
  assert.ok(/if \(!bar \|\| state.loggedIn\) return;/.test(js), '已登录时不显示首启提示');
  const java = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'java', 'com', 'wempkg', 'app', 'MainActivity.java'), 'utf8');
  for (const q of ['onboardPanel', 'btnOnboardStorage', 'btnOnboardDir', 'btnOnboardDone',
                   '"onboarded"', 'refreshOnboardState', 'pushOnboardOutput',
                   'btnStorage.setVisibility(onboarded ? View.VISIBLE : View.GONE)']) {
    assert.ok(java.includes(q), `MainActivity 缺少 ${q}`);
  }
  const xml = fs.readFileSync(path.join(root, 'android', 'app', 'src', 'main', 'res', 'layout', 'activity_main.xml'), 'utf8');
  for (const id of ['onboardPanel', 'onboardPermText', 'onboardDirText', 'btnOnboardStorage', 'btnOnboardDir', 'btnOnboardDone']) {
    assert.ok(xml.includes(`"@+id/${id}"`), `activity_main.xml 缺少 ${id}`);
  }
});

test('ffmpeg 候选：只用新版，旧版 lite 彻底移除', () => {
  const video = require('../src/video');
  const webrender = require('../src/webrender');
  const list = video.ffmpegCandidates().filter(Boolean);
  const wList = (webrender.FFMPEG_CANDIDATES || []).filter(Boolean);
  for (const p of list.concat(wList)) {
    assert.ok(!String(p).includes('ffmpeg-lite'), '2018 的 ffmpeg-lite 不能再出现在候选里');
    assert.ok(!String(p).includes('npm-ff'), 'npm-ff（4.1.0 tarball）不应再被引用');
  }
  // 新版路径仍在列表里（.cache/toolchain/ffmpeg + 绿色版 tools/ffmpeg），保证「装了就能用」
  assert.ok(list.some((p) => p.includes(path.join('.cache', 'toolchain', 'ffmpeg'))));
  assert.ok(wList.some((p) => p.includes(path.join('.cache', 'toolchain', 'ffmpeg'))));
  assert.ok(list.some((p) => p.includes(path.join('tools', 'ffmpeg'))));
});

test('ffmpeg 缺失时给下载地址 + 安装位置 + 步骤，不静默降级', () => {
  const help = require('../src/ffmpeg');
  const text = help.missingHelp();
  assert.ok(text.includes(help.DOWNLOAD_URL), '要给出下载地址');
  assert.ok(/https:\/\//.test(help.DOWNLOAD_URL));
  assert.ok(text.includes(path.join('.cache', 'toolchain', 'ffmpeg', 'bin', 'ffmpeg.exe')), '要给出放置路径');
  assert.ok(text.includes('tools\\ffmpeg\\ffmpeg.exe'), '绿色版的放置路径也要写');
  assert.ok(text.includes('WEM_FFMPEG'), '要提环境变量这个备选');
  const short = help.missingHelpShort();
  assert.ok(short.includes(help.DOWNLOAD_URL) && short.length < 400, '单行版要短，能塞进任务警告');
  // 打包流程里的警告必须带上安装指引，而不是只说「没找到」
  const vsrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'video.js'), 'utf8');
  assert.ok(vsrc.includes('missingHelpShort()'), '打包警告要给安装指引');
  const wsrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'webrender.js'), 'utf8');
  assert.ok(wsrc.includes('missingHelp()'), '编码 mp4 失败要给完整步骤');
  // 绿色版脚本 / CI 都不能再引用 lite
  const portable = fs.readFileSync(path.join(__dirname, '..', 'build-portable.ps1'), 'utf8');
  assert.ok(!portable.includes("'.cache\\toolchain\\ffmpeg-lite"), 'build-portable.ps1 不能再取 lite');
  const ci = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(!/path: \.cache\/toolchain\/ffmpeg-lite/.test(ci), 'CI 缓存目录要改成新版路径');
  // 说明文档要给安装方法
  const green = fs.readFileSync(path.join(__dirname, '..', 'packaging', 'README-GREEN.txt'), 'utf8');
  assert.ok(green.includes('ffmpeg-release-essentials.zip'), '绿色版说明里要有下载地址');
  assert.ok(green.includes('tools\\ffmpeg\\ffmpeg.exe'));
});

test('发版说明集中在 release-notes/，根目录不再散落', () => {
  const root = path.join(__dirname, '..');
  const loose = fs.readdirSync(root).filter((f) => /^RELEASE-NOTES-.*\.txt$/.test(f));
  assert.deepStrictEqual(loose, [], '根目录不应再有 RELEASE-NOTES-*.txt，统一放到 release-notes/');
  const dir = path.join(root, 'release-notes');
  assert.ok(fs.existsSync(path.join(dir, 'README.md')), '目录里要有一份命名约定说明');
  const files = fs.readdirSync(dir).filter((f) => /^RELEASE-NOTES-.*\.txt$/.test(f));
  assert.ok(files.length > 0, '历史发版说明要留在 release-notes/');
  for (const f of files) {
    const body = fs.readFileSync(path.join(dir, f), 'utf8');
    const version = f.replace(/^RELEASE-NOTES-/, '').replace(/\.txt$/, '');
    // 老文件头部写法不统一（有的带 v 前缀），只要求第一行出现版本号
    assert.ok(body.split(/\r?\n/)[0].includes(version), `${f} 第一行应该写出版本号 ${version}`);
  }
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(ci.includes('release-notes/RELEASE-NOTES-${VERSION}.txt'), 'CI 要从新目录取正文');
  assert.ok(!ci.includes('[ -f "RELEASE-NOTES-${VERSION}.txt" ]'), '不能再从根目录取');
});

test('首次登录后页面要自己刷新：不掐轮询、重取配置、重抓列表', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  // 关设置页不能把登录轮询掐掉（手机上点完登录就关抽屉是常态）
  const close = js.slice(js.indexOf('function closeSettings()'), js.indexOf('function closeSettings()') + 400);
  assert.ok(!close.includes('clearTimeout(state.loginPoll)'), '关闭设置页不应中断登录轮询');
  // 登录完成后的收尾
  assert.ok(js.includes('async function afterLoginDone'), '登录完成要有统一的收尾函数');
  const after = js.slice(js.indexOf('async function afterLoginDone'), js.indexOf('async function afterLoginDone') + 1200);
  assert.ok(after.includes('refreshAuthState'), '要重新拉 /api/config 而不是只改本地变量');
  assert.ok(after.includes('load()'), '登录后要用账号范围重抓列表');
  // 点下载前再确认一次，避免「后台已登录、页面还显示未登录」
  assert.ok(js.includes('async function ensureLoggedIn'), '点下载前要问一次服务端登录态');
  for (const fn of ['async function quickDownload', 'async function startBatch', 'async function startDownload']) {
    const body = js.slice(js.indexOf(fn), js.indexOf(fn) + 900);
    assert.ok(body.includes('ensureLoggedIn'), `${fn} 要先确认登录态`);
  }
  assert.ok(js.includes("addEventListener('visibilitychange'"), '从后台回来要刷新登录态');
  // 服务端：没有进行中的登录时按磁盘凭据回答，别一律 idle
  const srv = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  const status = srv.slice(srv.indexOf("'/api/login/status'"), srv.indexOf("'/api/login/status'") + 900);
  assert.ok(status.includes("hasToken ? 'done' : 'idle'"), '登录状态接口要根据 token 判断已登录');
});

test('重开详情页要接回该壁纸的下载进度与日志', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  // 关抽屉只是停轮询，任务还在下载中心里跑；重开时不能从空白开始
  const open = js.slice(js.indexOf('function openDetail'), js.indexOf('function openDetail') + 1600);
  assert.ok(open.includes('restoreItemJob(id)'), '打开详情页要按 itemId 恢复任务');
  assert.ok(js.includes('async function restoreItemJob'), '要有按 itemId 找回任务的函数');
  const fn = js.slice(js.indexOf('async function restoreItemJob'), js.indexOf('async function restoreItemJob') + 900);
  assert.ok(fn.includes('itemId'), '要按 itemId 匹配，不能只认当前页面的 jobId');
  assert.ok(fn.includes("api('/api/jobs')"), '要从服务端任务列表里找，重启 App 后也能恢复');
  assert.ok(fn.includes('applyProgress') && fn.includes('pollJob'), '恢复后要立刻画进度并继续轮询');
  assert.ok(/queued:\s*5/.test(fn) && /done:\s*0/.test(fn), '同一壁纸有多条记录时进行中的优先');
});

test('脚本里不留开发机绝对路径：node / 工具链 / 调试脚本都自动探测', () => {
  const root = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  // 调试脚本：相对 __dirname
  const tw = read(path.join('tools', 'test-webrender.js'));
  assert.ok(tw.includes('__dirname'), 'test-webrender.js 要用相对路径');
  assert.ok(!/D:[\/]SteamCMD/.test(tw), 'test-webrender.js 不能写死开发机路径');
  // 桌面打包脚本：node 从参数或 PATH 探测
  const portable = read('build-portable.ps1');
  assert.ok(!/\$NodeExe\s*=\s*'[A-Za-z]:/.test(portable), 'build-portable.ps1 的 NodeExe 不能再有绝对路径默认值');
  assert.ok(portable.includes('Get-Command node'), 'node 要能从 PATH 探测');
  // 安卓打包脚本：工具链 / node 都有明确来源与报错
  const apk = read(path.join('android', 'build-apk.ps1'));
  assert.ok(!/\$Toolchain\s*=\s*'[A-Za-z]:/.test(apk), 'build-apk.ps1 的 Toolchain 不能再默认绝对路径');
  assert.ok(apk.includes('WE_MPKG_TOOLCHAIN'), '要支持环境变量覆盖');
  assert.ok(apk.includes('Get-Command node'), 'node 要能从 PATH 探测');
  const bat = read(path.join('android', 'install-and-test.bat'));
  const tcLines = bat.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('set "TC='));
  assert.ok(tcLines.every((l) => !/^set "TC=[A-Za-z]:/.test(l)), 'install-and-test.bat 不能无条件把某个盘符路径当默认值');
  assert.ok(bat.includes('if exist "D:\\SteamCMD\\toolchain"'), '常见位置只能出现在“存在才用”的判断里');
  assert.ok(bat.includes('WE_MPKG_TOOLCHAIN'), '要支持环境变量覆盖');
  // 图标脚本：相对脚本自身
  const icons = read(path.join('android', 'make-icons.ps1'));
  assert.ok(!/D:\\SteamCMD/.test(icons), 'make-icons.ps1 不能写死开发机路径');
  assert.ok(icons.includes('$PSScriptRoot'), '路径要相对脚本自身');
  // 绿色版脚本内置的 ffmpeg 只能是新版（不能回到 lite）
  assert.ok(!portable.includes('ffmpeg-lite'), 'build-portable.ps1 不能再用 lite');
});

test('PowerShell 脚本必须带 UTF-8 BOM（否则 Windows PowerShell 5.1 会把中文注释解成乱码并报语法错）', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  for (const dir of ['', 'android']) {
    for (const f of fs.readdirSync(path.join(root, dir))) {
      if (f.endsWith('.ps1')) files.push(path.join(dir, f));
    }
  }
  assert.ok(files.length >= 3, '应该能找到几个 ps1 脚本');
  for (const f of files) {
    const head = fs.readFileSync(path.join(root, f)).subarray(0, 3);
    assert.ok(head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF, `${f} 缺少 UTF-8 BOM`);
  }
});

test('绿色版分发要随附 Node 的 MIT 许可（缺官方 LICENSE 时有兜底）', () => {
  const root = path.join(__dirname, '..');
  const lic = path.join(root, 'licenses', 'NodeJS-MIT.txt');
  assert.ok(fs.existsSync(lic), 'licenses/NodeJS-MIT.txt 应该存在');
  const body = fs.readFileSync(lic, 'utf8');
  assert.ok(/Permission is hereby granted, free of charge/.test(body), '要是 MIT 正文');
  assert.ok(/Copyright Node\.js contributors/.test(body));
  const ps = fs.readFileSync(path.join(root, 'build-portable.ps1'), 'utf8');
  assert.ok(ps.includes("licenses\\NodeJS-MIT.txt"), '脚本要引用这份兜底');
  assert.ok(!ps.includes('请手工补'), '不能只提示“请手工补”，得有实际兜底');
});

async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`  ✘ ${name}\n      ${e.message}`);
  }
}



