/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 MacroCN
 * 容器读写实现参考 nxdyy/pkg2mpkg（MIT），版权归原作者；
 * 见 THIRD-PARTY-NOTICES.md 与 licenses/pkg2mpkg-MIT.txt。
 */
'use strict';
/**
 * Wallpaper Engine 容器格式（.pkg / .mpkg）编解码。
 *
 * 容器结构（桌面版 PKGV0024 与手机版 PKGM0020 完全一致，只有 magic 不同）：
 *   [int32 长度][magic 字符串]                  // "PKGV0024" / "PKGM0020"
 *   [int32 条目数]
 *   N × ( [int32 路径长度][路径 UTF-8][int32 offset][int32 length] )   // offset 相对数据区起点
 *   [数据区]
 *
 * 参考：nxdyy/pkg2mpkg 的读写实现。
 */
const fs = require('fs');
const path = require('path');

const MAGIC_PC = 'PKGV0024';
const MAGIC_MOBILE = 'PKGM0020';
/** 视频类壁纸在移动端用的容器魔数（部分实现用 PKGM0014） */
const MAGIC_MOBILE_VIDEO = 'PKGM0014';

function readInt32(buf, off) {
  if (off + 4 > buf.length) throw new Error(`容器头部越界（offset=${off}）`);
  return buf.readInt32LE(off);
}

function readSizedString(buf, off) {
  const len = readInt32(buf, off);
  if (len < 0 || len > 8192) throw new Error(`非法的字符串长度 ${len}（offset=${off}），可能不是 PKG/MPKG 文件`);
  const start = off + 4;
  if (start + len > buf.length) throw new Error('字符串越界，文件可能已损坏');
  return { value: buf.subarray(start, start + len).toString('utf8'), next: start + len };
}

/**
 * 解析 PKG/MPKG
 * @param {Buffer|string} input Buffer 或文件路径
 * @returns {{magic:string, entryCount:number, dataStart:number, entries:Array<{path:string,offset:number,length:number,data:Buffer}>}}
 */
function parsePkg(input) {
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const magic = readSizedString(buf, 0);
  if (!/^PKG[VM]\d{4}$/.test(magic.value)) {
    throw new Error(`不认识的容器 magic: "${magic.value}"`);
  }
  let off = magic.next;
  const entryCount = readInt32(buf, off);
  off += 4;
  if (entryCount < 0 || entryCount > 200000) throw new Error(`条目数异常: ${entryCount}`);
  const entries = [];
  for (let i = 0; i < entryCount; i++) {
    const p = readSizedString(buf, off);
    off = p.next;
    const offset = readInt32(buf, off);
    const length = readInt32(buf, off + 4);
    off += 8;
    entries.push({ index: i, path: p.value, offset, length, data: null });
  }
  const dataStart = off;
  for (const e of entries) {
    if (e.offset < 0 || e.length < 0) throw new Error(`条目 ${e.path} 的 offset/length 非法`);
    const abs = dataStart + e.offset;
    if (abs + e.length > buf.length) {
      throw new Error(`条目 ${e.path} 数据越界（需要 ${abs + e.length} 字节，实际 ${buf.length}）`);
    }
    e.data = buf.subarray(abs, abs + e.length);
  }
  return { magic: magic.value, entryCount, dataStart, entries, buffer: buf };
}

function writeSizedString(s) {
  const b = Buffer.from(s, 'utf8');
  const head = Buffer.alloc(4);
  head.writeInt32LE(b.length, 0);
  return Buffer.concat([head, b]);
}

/**
 * 组装容器
 * @param {string} magic
 * @param {Array<{path:string,data:Buffer}>} entries
 */
function buildPkg(magic, entries) {
  if (!/^PKG[VM]\d{4}$/.test(magic)) throw new Error(`非法 magic: ${magic}`);
  const headerParts = [writeSizedString(magic)];
  const count = Buffer.alloc(4);
  count.writeInt32LE(entries.length, 0);
  headerParts.push(count);

  let dataOffset = 0;
  const dataParts = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    const head = [writeSizedString(normalizeEntryPath(e.path))];
    const off = Buffer.alloc(4);
    off.writeInt32LE(dataOffset, 0);
    const len = Buffer.alloc(4);
    len.writeInt32LE(data.length, 0);
    head.push(off, len);
    headerParts.push(...head);
    dataParts.push(data);
    dataOffset += data.length;
  }
  return Buffer.concat([...headerParts, ...dataParts]);
}

/** 统一用正斜杠，去掉危险片段 */
function normalizeEntryPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * 流式打开一个 PKG/MPKG：只把目录读进内存，条目数据按需读。
 *
 * 为什么要它：`parsePkg` 会把整个文件读进 Buffer。一条几 GB 的参考包
 * （或者几百 MB 的原始包）直接读进来，安卓上很容易 OOM。这里改成
 * 「先读表、再按条目读切片」，同一份逻辑，内存只跟单条大小有关。
 *
 * @param {string} file
 * @returns {{magic:string, entryCount:number, dataStart:number,
 *           entries:Array<{path:string,offset:number,length:number}>,
 *           readEntry:Function, close:Function, size:number}}
 */
function openPkg(file) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const readAt = (pos, length) => {
    if (pos < 0 || length < 0 || pos + length > size) throw new Error('容器读取越界');
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const n = fs.readSync(fd, buf, done, length - done, pos + done);
      if (!n) throw new Error('容器文件提前结束');
      done += n;
    }
    return buf;
  };
  const readI32 = (pos) => readAt(pos, 4).readInt32LE(0);
  const readStr = (pos) => {
    const len = readI32(pos);
    if (len < 0 || len > 8192) throw new Error(`非法的字符串长度 ${len}，可能不是 PKG/MPKG 文件`);
    return { value: readAt(pos + 4, len).toString('utf8'), next: pos + 4 + len };
  };

  try {
    const magic = readStr(0);
    if (!/^PKG[VM]\d{4}$/.test(magic.value)) throw new Error(`不认识的容器 magic: "${magic.value}"`);
    let off = magic.next;
    const entryCount = readI32(off);
    off += 4;
    if (entryCount < 0 || entryCount > 200000) throw new Error(`条目数异常: ${entryCount}`);
    const entries = [];
    for (let i = 0; i < entryCount; i++) {
      const p = readStr(off);
      off = p.next;
      const offset = readI32(off);
      const length = readI32(off + 4);
      off += 8;
      if (offset < 0 || length < 0) throw new Error(`条目 ${p.value} 的 offset/length 非法`);
      entries.push({ index: i, path: p.value, offset, length });
    }
    const dataStart = off;
    for (const e of entries) {
      if (dataStart + e.offset + e.length > size) throw new Error(`条目 ${e.path} 数据越界`);
    }
    return {
      magic: magic.value,
      entryCount,
      dataStart,
      entries,
      size,
      readEntry: (i) => {
        const e = typeof i === 'number' ? entries[i] : entries.find((x) => x.path === i);
        if (!e) throw new Error(`没有该条目: ${i}`);
        return readAt(dataStart + e.offset, e.length);
      },
      close: () => fs.closeSync(fd),
    };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

/** 防止路径穿越：拒绝绝对路径、盘符、.. */
function safeJoin(baseDir, relPath) {
  const cleaned = normalizeEntryPath(relPath);
  const parts = cleaned.split('/').filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..') || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`条目路径不安全，拒绝写入: ${relPath}`);
  }
  const target = path.resolve(baseDir, parts.join(path.sep));
  const base = path.resolve(baseDir);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error(`条目路径逃逸出目标目录: ${relPath}`);
  }
  return target;
}

/** 解包到目录 */
function extractPkg(input, outDir, opts = {}) {
  const pkg = parsePkg(input);
  const files = [];
  fs.mkdirSync(outDir, { recursive: true });
  for (const e of pkg.entries) {
    const dest = safeJoin(outDir, e.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.data);
    files.push({ path: e.path, dest, size: e.length });
  }
  return { magic: pkg.magic, entryCount: pkg.entryCount, files, outDir };
}

/** 把目录打成容器（不写文件，返回 Buffer） */
function packDirToBuffer(dir, magic = MAGIC_MOBILE, opts = {}) {
  const list = walk(dir, opts);
  const entries = list.map((abs) => ({
    path: path.relative(dir, abs).split(path.sep).join('/'),
    data: fs.readFileSync(abs),
  }));
  // project.json 放最前面，部分实现依赖这个顺序
  entries.sort((a, b) => {
    if (a.path === 'project.json') return -1;
    if (b.path === 'project.json') return 1;
    // 用码位比较而不是 localeCompare：后者随语言环境变化，会让不同平台产出不同顺序
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
  });
  const buf = buildPkg(magic, entries);
  return { buffer: buf, entries: entries.map((e) => ({ path: e.path, size: e.data.length })) };
}

/**
 * 目录 -> 容器文件，流式写盘。
 *
 * 和 packDirToBuffer 的区别：内存峰值不再等于成品两倍——
 * 只把「表头 + 单条数据」留在内存里，数据按 1MB 分块读、直接写进目标文件。
 * 写完再 rename，调用方中断也不会留下半截 .mpkg（见 pack.writeMpkg）。
 */
function packDirToFile(dir, outFile, magic = MAGIC_MOBILE, opts = {}) {
  const list = walk(dir, opts);
  const entries = list.map((abs) => ({
    path: path.relative(dir, abs).split(path.sep).join('/'),
    abs,
    size: fs.statSync(abs).size,
  }));
  entries.sort((a, b) => {
    if (a.path === 'project.json') return -1;
    if (b.path === 'project.json') return 1;
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
  });

  // 先算表头：offset 只跟前面各条的长度有关，提前累加即可，不需要读内容
  const headerParts = [writeSizedString(magic)];
  const countBuf = Buffer.alloc(4);
  countBuf.writeInt32LE(entries.length, 0);
  headerParts.push(countBuf);
  let dataOffset = 0;
  for (const e of entries) {
    headerParts.push(writeSizedString(normalizeEntryPath(e.path)));
    const off = Buffer.alloc(4);
    off.writeInt32LE(dataOffset, 0);
    const len = Buffer.alloc(4);
    len.writeInt32LE(e.size, 0);
    headerParts.push(off, len);
    dataOffset += e.size;
  }
  const header = Buffer.concat(headerParts);

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const CHUNK = 1048576;
  const out = fs.openSync(outFile, 'w');
  try {
    fs.writeSync(out, header, 0, header.length);
    const chunk = Buffer.allocUnsafe(CHUNK);
    for (const e of entries) {
      const fd = fs.openSync(e.abs, 'r');
      try {
        let left = e.size;
        while (left > 0) {
          const n = fs.readSync(fd, chunk, 0, Math.min(CHUNK, left), e.size - left);
          if (!n) throw new Error(`读取 ${e.path} 时文件提前结束（大小在打包过程中变了？）`);
          fs.writeSync(out, chunk, 0, n);
          left -= n;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } finally {
    fs.closeSync(out);
  }
  return {
    outFile,
    size: header.length + dataOffset,
    entries: entries.map((e) => ({ path: e.path, size: e.size })),
    magic,
  };
}

function walk(dir, opts = {}) {
  const out = [];
  const ents = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of ents) {
    const abs = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      out.push(...walk(abs, opts));
    } else if (ent.isFile()) {
      if (opts.skip && opts.skip(ent.name, abs)) continue;
      out.push(abs);
    }
  }
  return out;
}

module.exports = {
  MAGIC_PC,
  MAGIC_MOBILE,
  MAGIC_MOBILE_VIDEO,
  parsePkg,
  openPkg,
  buildPkg,
  extractPkg,
  packDirToBuffer,
  packDirToFile,
  normalizeEntryPath,
  safeJoin,
};
