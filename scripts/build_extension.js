// Role: 装配 Chrome MV3 扩展产物 dist/extension/ 并校验唯一源码同步。
// 契约：docs/specs/extension.md；不修改原始快照，仅同步已验证源码与静态数据。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { validate } = require('./validate_dataset');

const ROOT = path.resolve(__dirname, '..');
const EXT_SRC = path.join(ROOT, 'extension');
const OUT_DIR = path.join(ROOT, 'dist', 'extension');
const ZIP_OUT = path.join(ROOT, 'dist', 'railway-map-extension.zip');

// 纯 Node 生成抗锯齿 PNG 图标（圆角深蓝底 + 白色可达同心环），零外部依赖。
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const half = (size - 1) / 2;
  const maxR = size * 0.46;
  const ring1 = size * 0.31;
  const ring2 = size * 0.16;
  const ringW = Math.max(1.2, size * 0.065);
  const corner = size * 0.22;

  function sdRoundBox(x, y, bx, by, r) {
    const qx = Math.abs(x) - bx + r;
    const qy = Math.abs(y) - by + r;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  }

  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      const dx = x - half;
      const dy = y - half;
      const dBox = sdRoundBox(dx, dy, maxR, maxR, corner);
      const alpha = Math.max(0, Math.min(1, 0.5 - dBox));
      const pOff = rowOff + 1 + x * 4;
      if (alpha <= 0) {
        raw[pOff] = raw[pOff + 1] = raw[pOff + 2] = raw[pOff + 3] = 0;
        continue;
      }
      const t = (x + y) / (2 * size);
      let r = 0 + t * 24;
      let g = 113 - t * 18;
      let b = 227 - t * 12;

      const dist = Math.hypot(dx, dy);
      const dOuter = Math.abs(dist - ring1) - ringW * 0.55;
      const dInner = dist - ring2 * 0.72;
      const outerMix = Math.max(0, Math.min(1, 0.75 - dOuter));
      const innerMix = Math.max(0, Math.min(1, 0.75 - dInner));
      const whiteMix = Math.max(outerMix * 0.9, innerMix);

      // 右上角绿色可达光点（呼应绿快红慢色阶）
      const dotDist = Math.hypot(dx - ring1 * 0.71, dy + ring1 * 0.71) - Math.max(1.4, size * 0.09);
      const dotMix = Math.max(0, Math.min(1, 0.75 - dotDist));

      r = r * (1 - whiteMix) + 255 * whiteMix;
      g = g * (1 - whiteMix) + 255 * whiteMix;
      b = b * (1 - whiteMix) + 255 * whiteMix;

      r = r * (1 - dotMix) + 34 * dotMix;
      g = g * (1 - dotMix) + 197 * dotMix;
      b = b * (1 - dotMix) + 94 * dotMix;

      raw[pOff] = Math.round(r);
      raw[pOff + 1] = Math.round(g);
      raw[pOff + 2] = Math.round(b);
      raw[pOff + 3] = Math.round(alpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function buildExtension(opts = {}) {
  const netPath = path.join(ROOT, 'public', 'data', 'net.json');
  const manifestPath = path.join(ROOT, 'public', 'data', 'manifest.json');
  const meta = validate(JSON.parse(fs.readFileSync(netPath, 'utf8')));
  const dataManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (meta.release !== dataManifest.current) {
    throw new Error(`manifest(${dataManifest.current}) 与 net.json(${meta.release}) 版本不一致`);
  }

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  copyTree(EXT_SRC, OUT_DIR);

  // 从唯一出处同步共享核心与当前快照（避免手工维护双份）
  const sharedFiles = [
    ['lib/engine.js', 'engine.js'],
    ['public/engine-worker.js', 'engine-worker.js'],
    ['public/journey-stats.js', 'journey-stats.js'],
    ['public/places.js', 'places.js'],
    ['public/data/net.json', 'data/net.json'],
    ['public/data/manifest.json', 'data/manifest.json'],
  ];
  for (const [relSrc, relDst] of sharedFiles) {
    const absSrc = path.join(ROOT, relSrc);
    const absDst = path.join(OUT_DIR, relDst);
    if (!fs.existsSync(absSrc)) throw new Error(`缺失共享源文件：${relSrc}`);
    fs.mkdirSync(path.dirname(absDst), { recursive: true });
    fs.copyFileSync(absSrc, absDst);
  }

  const iconsDir = path.join(OUT_DIR, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(iconsDir, `icon-${size}.png`), renderIconPng(size));
  }

  // 校验扩展清单引用的所有静态文件存在
  const extManifest = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'manifest.json'), 'utf8'));
  const requiredFiles = [
    extManifest.background?.service_worker,
    extManifest.side_panel?.default_path,
    ...Object.values(extManifest.icons || {}),
    ...(extManifest.content_scripts || []).flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
  ].filter(Boolean);
  for (const rel of requiredFiles) {
    const full = path.join(OUT_DIR, rel);
    if (!fs.existsSync(full)) throw new Error(`扩展清单引用缺失：${rel}`);
  }

  let zipBuilt = false;
  if (opts.zip) {
    fs.rmSync(ZIP_OUT, { force: true });
    execFileSync('zip', ['-rq', ZIP_OUT, '.'], { cwd: OUT_DIR });
    zipBuilt = true;
  }

  return {
    outDir: OUT_DIR,
    zipPath: zipBuilt ? ZIP_OUT : null,
    release: meta.release,
    stations: meta.stations,
    trips: meta.trips,
  };
}

if (require.main === module) {
  const zip = process.argv.includes('--zip');
  const res = buildExtension({ zip });
  console.log(`Chrome 扩展已装配：${res.outDir}（快照 ${res.release}，${res.stations} 站 / ${res.trips} 趟车）`);
  if (res.zipPath) {
    const mb = (fs.statSync(res.zipPath).size / (1024 * 1024)).toFixed(2);
    console.log(`跨机安装包已生成：${res.zipPath}（${mb} MB）`);
  }
}

module.exports = { buildExtension };
