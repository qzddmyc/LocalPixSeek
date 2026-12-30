'use strict';

/**
 * LocalPixSeek 核心逻辑（单文件）。
 *
 * 全部算法都在这里：图片解码采样 → 80 维整图向量编码 → 索引落盘 → 余弦检索。
 * 编码器统计整幅画面，输入任意一张图即可直接入库或检索。
 *
 * 对外暴露的函数分五组：
 * 1. 编码：`encodeImage` / `encodeWholeVector` / `rgbToLab` / `cosine`
 * 2. 图片库：`saveLibraryImage` / `deleteLibraryImage` / `listImages`
 * 3. 索引：`buildIndex` / `loadIndex` / `writeIndex` / `emptyIndex`
 * 4. 检索：`searchImage` / `relativeThreshold` / `quantizeVector` / `dequantizeVector`
 * 5. 演示图：`generateTestImage`
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

/* ------------------------------------------------------------------ 常量 */

/**
 * 编码器参数快照。
 *
 * ⚠️ 任一字段变化都必须同步提升 `version`，否则两套向量会落在不同尺度上，
 * 余弦比较会失真（索引里存了这份快照，加载时会做一致性校验）。
 */
const ENCODER_CONFIG = {
  version: 1,
  /** 采样边长：原图直接拉伸到这个正方形再统计 */
  sample: 256,
  /** a / b 直方图档数 */
  binsAB: 8,
  /** L 直方图档数 */
  binsL: 4,
  /** 直方图维度：'3d' = L×a×b，'2d' = a×b */
  hist: '3d',
  /** Block A（颜色分布）能量权重 */
  weightA: 0.35,
  /** Block B（统计特征 + 形状）能量权重 */
  weightB: 1.4,
  /** Block B 内平均加权色度距离（整图分支下恒等于 1/20）的尺度因子 */
  bMeanScale: 20,
  /** Block B 内色散度的尺度因子 */
  bStdScale: 8
};

/** 向量维度 */
const VECTOR_DIM = 80;

/** 编码器指纹：写进索引，加载时校验 */
const ENCODER_ID = 'lab3d-80d-v1';

/** 索引文件 schema 版本 */
const INDEX_SCHEMA = 1;

/** 检索默认参数 */
const SEARCH_DEFAULTS = { limit: 12, minScore: 0.55 };

/** 上传体积上限（字节） */
const DEFAULT_MAX_BYTES = 30 * 1024 * 1024;

/** 解码像素上限，防止解压炸弹 */
const MAX_INPUT_PIXELS = 64 * 1024 * 1024;

/** 采样点总数 */
const SAMPLE = ENCODER_CONFIG.sample;

/** 允许入库的扩展名（真实格式在这里反查，扩展名只用于列目录时过滤） */
const LIBRARY_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.tiff', '.tif']);

/** sharp 的 format 名 → 落盘扩展名 */
const FORMAT_TO_EXT = {
  jpeg: '.jpg',
  png: '.png',
  webp: '.webp',
  gif: '.gif',
  avif: '.avif',
  tiff: '.tiff'
};

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff'
};

/** 默认目录布局：<APP_ROOT>/images 存图，<APP_ROOT>/data 存索引 */
const APP_ROOT = path.resolve(__dirname, '..');

/* ------------------------------------------------------------------ 工具 */

const errorText = (error) => (error instanceof Error ? error.message : String(error));

const ensureDir = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const clampInt = (value, min, max) => Math.max(min, Math.min(max, value));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 32 位 FNV-1a：用于生成便宜的签名串 */
const fnv1a = (text) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash >>> 0;
};

const hex8 = (value) => (value >>> 0).toString(16).padStart(8, '0');

/**
 * 文件签名：文件名 + 大小 + 修改时间 + 编码器指纹。
 *
 * 签名一致就认为向量可复用，这是增量重建索引的唯一判据 ——
 * 它比纯 mtime 稳（复制文件不会改变内容），也比纯内容哈希便宜。
 */
const fileSignature = (fileName, size, mtimeMs) =>
  `${ENCODER_ID}#${hex8(fnv1a(fileName))}#${size}#${Math.round(mtimeMs)}`;

/** 文件名消毒：只取 basename，去掉路径分隔符与可疑字符 */
const safeFileName = (input) => {
  const base = path.basename(String(input ?? '')).replace(/[\\/:*?"<>|]/g, '_');
  const trimmed = base.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, 160);
};

const formatFromExtension = (fileName) => {
  const ext = path.extname(fileName).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
};

const isLibraryFileName = (fileName) => {
  const safe = safeFileName(fileName);
  return Boolean(safe) && LIBRARY_EXTENSIONS.has(path.extname(safe).toLowerCase());
};

/** 解析目录配置：调用方可以覆盖任意一项，未给出的走默认值 */
const resolvePaths = (options = {}) => ({
  libraryDir: options.libraryDir ?? path.join(APP_ROOT, 'images'),
  dataDir: options.dataDir ?? path.join(APP_ROOT, 'data'),
  indexFile: options.indexFile ?? path.join(options.dataDir ?? path.join(APP_ROOT, 'data'), 'index.json')
});

/** 列出图片库里的文件名（按名字排序，保证结果稳定） */
const listLibraryFileNames = (options = {}) => {
  const { libraryDir } = resolvePaths(options);
  let entries;
  try {
    entries = fs.readdirSync(libraryDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && isLibraryFileName(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
};

const sha1OfBuffer = (buffer) => crypto.createHash('sha1').update(buffer).digest('hex');
const sha1OfFile = (filePath) => sha1OfBuffer(fs.readFileSync(filePath));

const cosine = (left, right) => {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let index = 0; index < length; index += 1) {
    dot += left[index] * right[index];
    normLeft += left[index] * left[index];
    normRight += right[index] * right[index];
  }
  if (normLeft === 0 || normRight === 0) return 0;
  return dot / (Math.sqrt(normLeft) * Math.sqrt(normRight));
};

/* -------------------------------------------------------------- 颜色空间 */

/** sRGB → XYZ(D65) → Lab */
const rgbToLab = (r, g, b) => {
  const lin = (value) => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r);
  const G = lin(g);
  const B = lin(b);

  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X);
  const fy = f(Y);
  const fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
};

/* ---------------------------------------------------------------- 编码器 */

/**
 * 由采样数据算出 80 维整图向量。
 *
 * - Block A（0–63）：Lab 的 L×a×b 三维直方图（4×4×4），Hellinger 归一化；
 * - Block B（64–79）：颜色统计 + 明暗 + 饱和度 + 形状，16 维。
 *
 * 每个采样点的权重恒为 1，形状特征因此固定为实心度 1、纵横比 0.5。
 *
 * @param {Uint8Array} rgba 长度 = size × size × 4 的 RGBA 缓冲
 * @param {number} size 采样边长
 * @returns {{vector: Float32Array, coverage: number, pixelCount: number, residualMass: number}}
 */
const encodeWholeVector = (rgba, size) => {
  const total = size * size;
  const binsAB = ENCODER_CONFIG.binsAB;
  const binsL = ENCODER_CONFIG.binsL;

  const labL = new Float32Array(total);
  const labA = new Float32Array(total);
  const labB = new Float32Array(total);
  const kept = new Int32Array(total);
  const histA = new Int32Array(binsAB);
  const histB = new Int32Array(binsAB);
  let n = 0;
  let sumL = 0;
  let sumA = 0;
  let sumB = 0;
  let sumL2 = 0;
  let sumA2 = 0;
  let sumB2 = 0;
  let dark = 0;
  let bright = 0;
  let sat = 0;

  for (let index = 0; index < total; index += 1) {
    const offset = index * 4;
    const [L, A, B] = rgbToLab(rgba[offset], rgba[offset + 1], rgba[offset + 2]);
    labL[index] = L;
    labA[index] = A;
    labB[index] = B;
    kept[n] = index;
    n += 1;

    const ia = clampInt(Math.floor(((A + 128) / 256) * binsAB), 0, binsAB - 1);
    const ib = clampInt(Math.floor(((B + 128) / 256) * binsAB), 0, binsAB - 1);
    histA[ia] += 1;
    histB[ib] += 1;

    sumL += L;
    sumA += A;
    sumB += B;
    sumL2 += L * L;
    sumA2 += A * A;
    sumB2 += B * B;
    if (L < 35) dark += 1;
    if (L > 88) bright += 1;
    sat += Math.hypot(A, B);
  }

  const dims = new Float32Array(VECTOR_DIM);
  if (n === 0) {
    return { vector: dims, coverage: 0, pixelCount: 0, residualMass: 0 };
  }

  /* a / b 的中位数（取中位 bin 再取 bin 中心），只用于统计量 */
  const medianBin = (histogram) => {
    let acc = 0;
    for (let index = 0; index < histogram.length; index += 1) {
      acc += histogram[index];
      if (acc >= n / 2) return index;
    }
    return histogram.length - 1;
  };
  const binCenter = (index) => -128 + (index + 0.5) * (256 / binsAB);
  const medA = binCenter(medianBin(histA));
  const medB = binCenter(medianBin(histB));

  /*
   * 第二遍：直方图，每个采样点权重恒为 1。
   * histW 长度固定为 64：slot >= 64 的写入会被 TypedArray 静默丢弃，
   * 实际生效的是 L 的最低一档（il = 0）。
   */
  const use3d = ENCODER_CONFIG.hist !== '2d';
  const histW = new Float32Array(64);
  let sumW = 0;
  let wA = 0;
  let wB = 0;
  let wAA = 0;
  let wBB = 0;
  for (let pointer = 0; pointer < n; pointer += 1) {
    const index = kept[pointer];
    const L = labL[index];
    const A = labA[index];
    const B = labB[index];
    const weight = 1;

    const ia = clampInt(Math.floor(((A + 128) / 256) * binsAB), 0, binsAB - 1);
    const ib = clampInt(Math.floor(((B + 128) / 256) * binsAB), 0, binsAB - 1);
    const il = clampInt(Math.floor((L / 100) * binsL), 0, binsL - 1);
    const slot = use3d ? (il * binsAB + ia) * binsAB + ib : ia * binsAB + ib;
    histW[slot] += weight;
    sumW += weight;
    wA += A * weight;
    wB += B * weight;
    wAA += A * A * weight;
    wBB += B * B * weight;
  }

  /* Block A（0–63）：Hellinger 归一化直方图 */
  let normA = 0;
  if (sumW > 1e-6) {
    for (let index = 0; index < 64; index += 1) {
      const value = Math.sqrt(histW[index] / sumW);
      dims[index] = value;
      normA += value * value;
    }
  } else {
    for (let pointer = 0; pointer < n; pointer += 1) {
      const index = kept[pointer];
      const ia = clampInt(Math.floor(((labA[index] + 128) / 256) * binsAB), 0, binsAB - 1);
      const ib = clampInt(Math.floor(((labB[index] + 128) / 256) * binsAB), 0, binsAB - 1);
      const il = clampInt(Math.floor((labL[index] / 100) * binsL), 0, binsL - 1);
      const slot = use3d ? (il * binsAB + ia) * binsAB + ib : ia * binsAB + ib;
      dims[slot] += 1;
    }
    for (let index = 0; index < 64; index += 1) {
      dims[index] = Math.sqrt(dims[index] / n);
      normA += dims[index] * dims[index];
    }
  }
  normA = Math.sqrt(normA) || 1;

  /* Block B（64–79）：16 维统计 + 形状 */
  const meanL = sumL / n;
  const meanA = sumA / n;
  const meanB = sumB / n;
  const stdL = Math.sqrt(Math.max(0, sumL2 / n - meanL * meanL));
  const stdA = Math.sqrt(Math.max(0, sumA2 / n - meanA * meanA));
  const stdB = Math.sqrt(Math.max(0, sumB2 / n - meanB * meanB));

  const blockB = dims.subarray(64);
  const sMean = ENCODER_CONFIG.bMeanScale;
  const sStd = ENCODER_CONFIG.bStdScale;
  let k = 0;
  blockB[k] = sumW / n / sMean;
  k += 1;
  blockB[k] = sumW > 0 ? wA / sumW / 20 : 0;
  k += 1;
  blockB[k] = sumW > 0 ? wB / sumW / 20 : 0;
  k += 1;
  blockB[k] = sumW > 0 ? Math.sqrt(Math.max(0, wAA / sumW - (wA / sumW) ** 2)) / sStd : 0;
  k += 1;
  blockB[k] = sumW > 0 ? Math.sqrt(Math.max(0, wBB / sumW - (wB / sumW) ** 2)) / sStd : 0;
  k += 1;
  blockB[k] = (meanL - 60) / 30;
  k += 1;
  blockB[k] = meanA / 18;
  k += 1;
  blockB[k] = meanB / 24;
  k += 1;
  blockB[k] = stdL / 20;
  k += 1;
  blockB[k] = stdA / 10;
  k += 1;
  blockB[k] = stdB / 12;
  k += 1;
  blockB[k] = dark / n;
  k += 1;
  blockB[k] = bright / n;
  k += 1;
  blockB[k] = sat / n / 40;
  k += 1;

  /* 形状统计：全部采样点都计入，故实心度恒为 1、纵横比取 0.5 的截断上限 */
  let minX = size;
  let maxX = -1;
  let minY = size;
  let maxY = -1;
  for (let pointer = 0; pointer < n; pointer += 1) {
    const index = kept[pointer];
    const x = index % size;
    const y = (index - x) / size;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const boxW = Math.max(1, maxX - minX + 1);
  const boxH = Math.max(1, maxY - minY + 1);
  blockB[k] = n / (boxW * boxH);
  k += 1;
  blockB[k] = Math.min(2, boxW / boxH) / 2;

  /* 两个 Block 各自归一化后按权重合成，再整体 L2 归一化 */
  let normB = 0;
  for (let index = 0; index < 16; index += 1) normB += blockB[index] * blockB[index];
  normB = Math.sqrt(normB) || 1;

  for (let index = 0; index < 64; index += 1) dims[index] = (dims[index] / normA) * ENCODER_CONFIG.weightA;
  for (let index = 0; index < 16; index += 1) blockB[index] = (blockB[index] / normB) * ENCODER_CONFIG.weightB;

  let norm = 0;
  for (let index = 0; index < VECTOR_DIM; index += 1) norm += dims[index] * dims[index];
  norm = Math.sqrt(norm) || 1;
  for (let index = 0; index < VECTOR_DIM; index += 1) dims[index] /= norm;

  return {
    vector: dims,
    coverage: n / total,
    pixelCount: n,
    residualMass: sumW / n
  };
};

/* ------------------------------------------------------------- 采样 / 编码 */

/** 建一条 sharp 流水线：EXIF 归正 → 透明底压白 → 拉伸到 SAMPLE 正方形 → 3 通道 raw */
const samplingPipeline = (input) =>
  sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize(SAMPLE, SAMPLE, { fit: 'fill', kernel: 'lanczos3' })
    .removeAlpha()
    .raw();

/**
 * 图片 → 80 维整图向量。
 *
 * @param {Buffer|string} input 图片缓冲或本地文件路径
 * @returns {Promise<{vector: Float32Array, width: number, height: number, format: string}>}
 */
const sampleImage = async (input) => {
  const meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' }).metadata();
  const { data } = await samplingPipeline(input).toBuffer({ resolveWithObject: true });
  const rgba = Buffer.alloc(SAMPLE * SAMPLE * 4);
  for (let index = 0; index < SAMPLE * SAMPLE; index += 1) {
    rgba[index * 4] = data[index * 3];
    rgba[index * 4 + 1] = data[index * 3 + 1];
    rgba[index * 4 + 2] = data[index * 3 + 2];
    rgba[index * 4 + 3] = 255;
  }
  const encoded = encodeWholeVector(rgba, SAMPLE);
  return {
    vector: encoded.vector,
    width: meta.width ?? SAMPLE,
    height: meta.height ?? SAMPLE,
    format: meta.format ?? 'unknown'
  };
};

/* ---------------------------------------------------------------- 量化 */

/** 向量 → int8（±127）再 base64，索引体积压到 1/4 */
const quantizeVector = (vector) => {
  const buffer = Buffer.alloc(vector.length);
  for (let index = 0; index < vector.length; index += 1) {
    const value = clampInt(Math.round(vector[index] * 127), -127, 127);
    buffer[index] = value & 0xff;
  }
  return buffer.toString('base64');
};

/** base64（int8）→ Float32Array，读回后重新 L2 归一化 */
const dequantizeVector = (base64) => {
  const buffer = Buffer.from(String(base64 ?? ''), 'base64');
  const vector = new Float32Array(buffer.length);
  let norm = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    const raw = buffer[index];
    const value = raw > 127 ? raw - 256 : raw;
    vector[index] = value / 127;
    norm += vector[index] * vector[index];
  }
  norm = Math.sqrt(norm) || 1;
  for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
  return vector;
};

/**
 * 图片 → 可入库的编码结果。
 *
 * @param {Buffer|string} input
 * @returns {Promise<{vector: Float32Array, base64: string, width: number, height: number, format: string}>}
 */
const encodeImage = async (input) => {
  const sampled = await sampleImage(input);
  const base64 = quantizeVector(sampled.vector);
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length !== VECTOR_DIM) {
    throw new Error(`向量维度异常：期望 ${VECTOR_DIM} 字节，实际 ${bytes.length}`);
  }
  return { ...sampled, base64 };
};

/* -------------------------------------------------------------- 图片库 */

/**
 * 把上传的图片存进图片库。
 *
 * - 扩展名由 **真实解码格式** 决定，不信任客户端给的文件名；
 * - 内容相同（sha1 一致）直接复用已有文件，避免同一张图索引两遍；
 * - 同名但内容不同就追加 hash 后缀。
 *
 * @param {Buffer} buffer 原始图片数据
 * @param {string} originalName 客户端文件名（只用来取展示名）
 * @returns {Promise<{file: string, reused: boolean, bytes: number, hash: string, format: string}>}
 */
const saveLibraryImage = async (buffer, originalName, options = {}) => {
  const { libraryDir } = resolvePaths(options);
  ensureDir(libraryDir);

  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning' }).metadata();
  } catch (error) {
    throw Object.assign(new Error(`无法识别的图片：${errorText(error)}`), { statusCode: 400 });
  }
  const ext = FORMAT_TO_EXT[meta.format];
  if (!ext) throw Object.assign(new Error(`不支持的图片格式：${meta.format ?? 'unknown'}`), { statusCode: 415 });

  const hash = sha1OfBuffer(buffer);
  const baseName = (safeFileName(originalName) ?? 'image').replace(/\.(jpe?g|png|webp|gif|avif|tiff?)$/i, '') || 'image';

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffixed = attempt === 0 ? baseName : `${baseName}-${hash.slice(0, 8)}${attempt > 1 ? `-${attempt}` : ''}`;
    const fileName = `${suffixed}${ext}`;
    const filePath = path.join(libraryDir, fileName);
    if (!fs.existsSync(filePath)) {
      await fsp.writeFile(filePath, buffer);
      return { file: fileName, reused: false, bytes: buffer.length, hash, format: meta.format };
    }
    if (sha1OfFile(filePath) === hash) {
      return { file: fileName, reused: true, bytes: buffer.length, hash, format: meta.format };
    }
  }

  throw new Error('文件名冲突过多，请换一个名字再试');
};

/** 删除图库里的图片；顺带把索引条目摘掉，避免孤儿条目继续被检索到 */
const deleteLibraryImage = (fileName, options = {}) => {
  const safe = safeFileName(fileName);
  if (!safe || !isLibraryFileName(safe)) {
    throw Object.assign(new Error(`非法的文件名：${fileName}`), { statusCode: 400 });
  }
  const { libraryDir, indexFile } = resolvePaths(options);
  const filePath = path.join(libraryDir, safe);
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error(`图片不存在：${safe}`), { statusCode: 404 });
  }
  fs.unlinkSync(filePath);

  const loaded = loadIndex(options);
  if (loaded.compatible && loaded.index) {
    const kept = loaded.index.entries.filter((entry) => entry.file !== safe);
    if (kept.length !== loaded.index.entries.length) {
      const next = { ...loaded.index, entries: kept, count: kept.length };
      writeIndex(next, options);
    }
  }
  return { file: safe, indexFile };
};

/* ------------------------------------------------------------------ 索引 */

const emptyIndex = () => ({
  schema: INDEX_SCHEMA,
  encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
  builtAt: null,
  count: 0,
  entries: []
});

/**
 * 读索引并校验兼容性。
 *
 * schema / 编码器指纹 / 维度 任一不一致都返回 `compatible: false` + `reason`，
 * 上层据此提示「重新生成索引」而不是拿不可比的向量去算余弦。
 */
const loadIndex = (options = {}) => {
  const { indexFile } = resolvePaths(options);
  if (!fs.existsSync(indexFile)) {
    return { exists: false, compatible: false, index: null, reason: 'missing' };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  } catch (error) {
    return { exists: true, compatible: false, index: null, reason: `索引文件损坏：${errorText(error)}` };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { exists: true, compatible: false, index: null, reason: '索引文件为空' };
  }
  if (parsed.schema !== INDEX_SCHEMA) {
    return { exists: true, compatible: false, index: null, reason: `schema 不匹配（${parsed.schema} ≠ ${INDEX_SCHEMA}）` };
  }
  if (!parsed.encoder || parsed.encoder.id !== ENCODER_ID || parsed.encoder.dim !== VECTOR_DIM) {
    return { exists: true, compatible: false, index: null, reason: `编码器不匹配（需要 ${ENCODER_ID}/${VECTOR_DIM} 维）` };
  }
  if (!Array.isArray(parsed.entries)) {
    return { exists: true, compatible: false, index: null, reason: '索引缺少 entries' };
  }
  return { exists: true, compatible: true, index: parsed, reason: null };
};

/** 原子写索引：先落 .tmp 再 rename，中途崩溃不会留下半个索引 */
const writeIndex = (index, options = {}) => {
  const { indexFile, dataDir } = resolvePaths(options);
  ensureDir(dataDir);
  const tmpFile = `${indexFile}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(index), 'utf8');
  fs.renameSync(tmpFile, indexFile);
  return { indexFile, count: index.count ?? index.entries?.length ?? 0 };
};

/**
 * 全量重建索引（带增量复用）。
 *
 * 遍历图片库里所有图片：签名未变就复用已有向量，签名变了或新图才真正编码，
 * 图库里已经删掉的文件留下的孤儿条目会被清掉。
 *
 * @param {{onProgress?: (progress: {phase: string, done: number, total: number, file?: string}) => void}} [options]
 * @returns {Promise<{count: number, encoded: number, reused: number, skipped: number, removed: string[], elapsedMs: number, builtAt: string|null, encoder: string}>}
 */
const buildIndex = async (options = {}) => {
  const startedAt = Date.now();
  const { libraryDir } = resolvePaths(options);
  ensureDir(libraryDir);

  const files = listLibraryFileNames(options);
  const previous = loadIndex(options);
  const previousByFile = new Map();
  if (previous.compatible && previous.index) {
    for (const entry of previous.index.entries) previousByFile.set(entry.file, entry);
  }

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const nextEntries = [];
  let encoded = 0;
  let reused = 0;
  let skipped = 0;
  const total = files.length;

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const filePath = path.join(libraryDir, file);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (error) {
      skipped += 1;
      onProgress({ phase: 'skip', done: index + 1, total, file });
      continue;
    }

    const signature = fileSignature(file, stat.size, stat.mtimeMs);
    const cached = previousByFile.get(file);
    if (cached && cached.signature === signature && typeof cached.vector === 'string') {
      nextEntries.push(cached);
      reused += 1;
      onProgress({ phase: 'reuse', done: index + 1, total, file });
      continue;
    }

    try {
      const result = await encodeImage(filePath);
      nextEntries.push({
        file,
        vector: result.base64,
        signature,
        width: result.width,
        height: result.height,
        format: result.format,
        addedAt: new Date().toISOString()
      });
      encoded += 1;
      onProgress({ phase: 'encode', done: index + 1, total, file });
    } catch (error) {
      skipped += 1;
      onProgress({ phase: 'skip', done: index + 1, total, file, error: errorText(error) });
    }

    // 让出事件循环：大图库里也能及时响应进度轮询
    if (index % 4 === 3) await sleep(0);
  }

  const keptFiles = new Set(nextEntries.map((entry) => entry.file));
  const removed = [...previousByFile.keys()].filter((file) => !keptFiles.has(file));

  const nextIndex = {
    schema: INDEX_SCHEMA,
    encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
    builtAt: nextEntries.length > 0 ? new Date().toISOString() : null,
    count: nextEntries.length,
    entries: nextEntries
  };
  writeIndex(nextIndex, options);
  onProgress({ phase: 'done', done: total, total });

  return {
    count: nextEntries.length,
    encoded,
    reused,
    skipped,
    removed,
    elapsedMs: Date.now() - startedAt,
    builtAt: nextIndex.builtAt,
    encoder: ENCODER_ID
  };
};

/** 增量补一条索引：改一张图不必重建全库（`deleteLibraryImage` 的反向操作） */
const upsertIndexEntry = async (fileName, options = {}) => {
  const safe = safeFileName(fileName);
  if (!safe || !isLibraryFileName(safe)) {
    throw Object.assign(new Error(`非法的文件名：${fileName}`), { statusCode: 400 });
  }
  const { libraryDir } = resolvePaths(options);
  const filePath = path.join(libraryDir, safe);
  if (!fs.existsSync(filePath)) {
    throw Object.assign(new Error(`图片不存在：${safe}`), { statusCode: 404 });
  }

  const loaded = loadIndex(options);
  const base = loaded.compatible && loaded.index ? loaded.index : emptyIndex();
  const stat = fs.statSync(filePath);
  const result = await encodeImage(filePath);
  const entry = {
    file: safe,
    vector: result.base64,
    signature: fileSignature(safe, stat.size, stat.mtimeMs),
    width: result.width,
    height: result.height,
    format: result.format,
    addedAt: new Date().toISOString()
  };
  const entries = base.entries.filter((item) => item.file !== safe);
  entries.push(entry);
  entries.sort((a, b) => a.file.localeCompare(b.file));
  const nextIndex = { ...base, count: entries.length, entries, builtAt: new Date().toISOString() };
  writeIndex(nextIndex, options);
  return { file: safe, count: entries.length };
};

/* ------------------------------------------------------------------ 检索 */

/**
 * 相对阈值：绝对下限 0.55，加上「均值 + 0.6 × (最高分 − 均值)」的抬升。
 *
 * 这样即使全库都比较像（分数整体偏高），也只有明显更接近的结果能过线。
 *
 * 单个候选没有可比较的分布，直接使用 minScore：否则均值与最高分相同，
 * 阈值会被抬到恰好等于那个分数，`score > threshold` 永远不成立。
 */
const relativeThreshold = (scores, minScore = SEARCH_DEFAULTS.minScore) => {
  if (scores.length < 2) return minScore;
  let sum = 0;
  let max = -Infinity;
  for (const score of scores) {
    sum += score;
    if (score > max) max = score;
  }
  const mean = sum / scores.length;
  return Math.max(minScore, mean + 0.6 * (max - mean));
};

/**
 * 按图检索。
 *
 * @param {Buffer|string} input 查询图（缓冲或本地路径）
 * @param {{libraryDir?: string, dataDir?: string, indexFile?: string, limit?: number, minScore?: number, fileBaseUrl?: string}} [options]
 * @returns {Promise<{indexEmpty: boolean, items: Array, threshold: number|null, candidates: number, elapsedMs: number, reason?: string}>}
 */
const searchImage = async (input, options = {}) => {
  const startedAt = Date.now();
  const limit = clampInt(options.limit ?? SEARCH_DEFAULTS.limit, 1, 40);
  const minScore = typeof options.minScore === 'number' ? options.minScore : SEARCH_DEFAULTS.minScore;
  const { libraryDir } = resolvePaths(options);

  const loaded = loadIndex(options);
  if (!loaded.compatible || !loaded.index || loaded.index.entries.length === 0) {
    return {
      indexEmpty: true,
      items: [],
      threshold: null,
      candidates: 0,
      elapsedMs: Date.now() - startedAt,
      reason: loaded.compatible ? '索引里还没有任何图片' : loaded.reason
    };
  }

  let query;
  try {
    query = await encodeImage(input);
  } catch (error) {
    throw Object.assign(new Error(`查询图无法解码：${errorText(error)}`), { statusCode: 400 });
  }
  const scored = [];
  for (const entry of loaded.index.entries) {
    if (!fs.existsSync(path.join(libraryDir, entry.file))) continue;
    const vector = dequantizeVector(entry.vector);
    const score = cosine(query.vector, vector);
    scored.push({ file: entry.file, score, width: entry.width ?? null, height: entry.height ?? null });
  }

  if (scored.length === 0) {
    return { indexEmpty: true, items: [], threshold: null, candidates: 0, elapsedMs: Date.now() - startedAt, reason: '索引里的图片都已不存在' };
  }

  scored.sort((a, b) => b.score - a.score);
  const threshold = relativeThreshold(scored.map((item) => item.score), minScore);
  let hits = scored.filter((item) => item.score > threshold);
  let weak = false;
  if (hits.length === 0) {
    // 一个都没过线时给出前 3 名，但明确标成「弱相关」，避免前端空白无从判断
    hits = scored.slice(0, 3);
    weak = true;
  }

  const baseUrl = options.fileBaseUrl ?? '/images/';
  const items = hits.slice(0, limit).map((item) => ({
    file: item.file,
    score: Number(item.score.toFixed(4)),
    width: item.width,
    height: item.height,
    weak,
    url: `${baseUrl}${encodeURIComponent(item.file)}`
  }));

  return {
    indexEmpty: false,
    items,
    threshold: Number(threshold.toFixed(4)),
    candidates: scored.length,
    elapsedMs: Date.now() - startedAt,
    reason: null
  };
};

/* ------------------------------------------------------------------ 状态 */

/**
 * 图片库清单 + 每张图的索引状态。
 *
 * `stale` 表示索引里的向量与磁盘上的文件已经对不上（文件被改过），需要重建。
 */
const listImages = (options = {}) => {
  const { libraryDir } = resolvePaths(options);
  ensureDir(libraryDir);
  const loaded = loadIndex(options);
  const indexedByFile = new Map();
  if (loaded.compatible && loaded.index) {
    for (const entry of loaded.index.entries) indexedByFile.set(entry.file, entry);
  }

  const images = [];
  for (const file of listLibraryFileNames(options)) {
    const filePath = path.join(libraryDir, file);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    const entry = indexedByFile.get(file);
    const signature = fileSignature(file, stat.size, stat.mtimeMs);
    images.push({
      file,
      url: `/images/${encodeURIComponent(file)}`,
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      indexed: Boolean(entry),
      stale: Boolean(entry) && entry.signature !== signature,
      width: entry?.width ?? null,
      height: entry?.height ?? null,
      format: entry?.format ?? path.extname(file).slice(1).toLowerCase()
    });
  }
  return images;
};

/** 首页要的全部状态：图库 / 索引 / 待建 / 过期 / 孤儿 */
const getStatus = (options = {}) => {
  const images = listImages(options);
  const loaded = loadIndex(options);
  const indexedFiles = new Set(
    loaded.compatible && loaded.index ? loaded.index.entries.map((entry) => entry.file) : []
  );
  const libraryFiles = new Set(images.map((image) => image.file));
  const orphan = [...indexedFiles].filter((file) => !libraryFiles.has(file));

  return {
    library: {
      count: images.length,
      indexed: images.filter((image) => image.indexed && !image.stale).length,
      pending: images.filter((image) => !image.indexed).length,
      stale: images.filter((image) => image.stale).length,
      dir: resolvePaths(options).libraryDir
    },
    index: {
      exists: loaded.exists,
      compatible: loaded.compatible,
      reason: loaded.reason,
      count: loaded.compatible && loaded.index ? loaded.index.count : 0,
      builtAt: loaded.compatible && loaded.index ? loaded.index.builtAt : null,
      encoder: ENCODER_ID,
      dim: VECTOR_DIM,
      file: resolvePaths(options).indexFile
    },
    orphan,
    encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
    search: { ...SEARCH_DEFAULTS }
  };
};

/* ---------------------------------------------------------------- 演示图 */

/** 确定性的 PRNG（mulberry32），保证同 seed 生成同一张图 */
const mulberry32 = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** HSL → #rrggbb */
const hslToHex = (h, s, l) => {
  const hue = ((h % 360) + 360) % 360;
  const sat = clampInt(s, 0, 100) / 100;
  const light = clampInt(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  const table = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x]
  ][Math.floor(hue / 60) % 6];
  const toHex = (value) =>
    Math.round((value + m) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(table[0])}${toHex(table[1])}${toHex(table[2])}`;
};

/** 生成图参数的取值范围：种子占满 32 位无符号空间，与 mulberry32 的取值域一致 */
const GENERATE_LIMITS = {
  seedMax: 0xffffffff,
  hueMax: 359,
  sizeMin: 64,
  sizeMax: 2048,
  sizeDefault: 512
};

const rejectOption = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** 缺省判定：undefined / null / 空串都算“没填”，交给上层走随机 */
const isAbsent = (value) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/**
 * 三个参数一律「缺省即随机，非法即报错」。
 * 静默取绝对值或截断小数会产出一张用户没要求的图，比直接报错更难排查。
 */
const normalizeSeed = (value) => {
  if (isAbsent(value)) return Math.floor(Math.random() * (GENERATE_LIMITS.seedMax + 1));
  const seed = Number(value);
  if (!Number.isInteger(seed) || seed < 0 || seed > GENERATE_LIMITS.seedMax) {
    throw rejectOption(`种子必须是 0–${GENERATE_LIMITS.seedMax} 的整数`);
  }
  return seed;
};

/** 色相严格限制 0–359，不做取模：越界取值直接报错，与界面校验保持一致 */
const normalizeHue = (value) => {
  if (isAbsent(value)) return Math.floor(Math.random() * 360);
  const hue = Number(value);
  if (!Number.isInteger(hue) || hue < 0 || hue > GENERATE_LIMITS.hueMax) {
    throw rejectOption(`色相必须是 0–${GENERATE_LIMITS.hueMax} 的整数`);
  }
  return hue;
};

const normalizeSize = (value) => {
  if (isAbsent(value)) return GENERATE_LIMITS.sizeDefault;
  const size = Number(value);
  if (!Number.isInteger(size) || size < GENERATE_LIMITS.sizeMin || size > GENERATE_LIMITS.sizeMax) {
    throw rejectOption(`尺寸必须是 ${GENERATE_LIMITS.sizeMin}–${GENERATE_LIMITS.sizeMax} 的整数`);
  }
  return size;
};

/**
 * 生成一张测试图（渐变底 + 若干色块），直接落进图片库。
 *
 * 传同一个 seed / hue 就能复现同一张图，方便反复验证「检索是否命中」。
 *
 * @param {{seed?: number, hue?: number, size?: number}} [options] 留空即随机；非整数或越界抛 400
 * @returns {Promise<{file: string, seed: number, hue: number, size: number, reused: boolean}>}
 */
const generateTestImage = async (options = {}) => {
  const { libraryDir } = resolvePaths(options);
  ensureDir(libraryDir);

  const seed = normalizeSeed(options.seed);
  const hue = normalizeHue(options.hue);
  const size = normalizeSize(options.size);
  const rng = mulberry32(seed ^ 0x9e3779b9);

  const background = hslToHex(hue, 46 + rng() * 24, 26 + rng() * 20);
  const accent = hslToHex(hue + 150 + rng() * 60, 62 + rng() * 30, 52 + rng() * 24);
  const shapes = [];
  const count = 3 + Math.floor(rng() * 4);
  for (let index = 0; index < count; index += 1) {
    const cx = Math.round(size * (0.15 + rng() * 0.7));
    const cy = Math.round(size * (0.15 + rng() * 0.7));
    const radius = Math.round(size * (0.06 + rng() * 0.22));
    const rotated = rng() < 0.45;
    const fill = hslToHex(hue + index * 47 + rng() * 40, 58 + rng() * 32, 42 + rng() * 34);
    const opacity = (0.55 + rng() * 0.4).toFixed(2);
    shapes.push(
      rotated
        ? `<rect x="${cx - radius}" y="${cy - radius}" width="${radius * 2}" height="${radius * 2}" rx="${Math.round(radius * 0.35)}" fill="${fill}" opacity="${opacity}" transform="rotate(${Math.round(
            rng() * 90
          )} ${cx} ${cy})"/>`
        : `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${fill}" opacity="${opacity}"/>`
    );
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${background}"/>
      <stop offset="100%" stop-color="${accent}"/>
    </linearGradient>
  </defs>
  <rect width="${size}" height="${size}" fill="url(#bg)"/>
  ${shapes.join('\n  ')}
  <rect x="${Math.round(size * 0.04)}" y="${Math.round(size * 0.04)}" width="${Math.round(size * 0.92)}" height="${Math.round(size * 0.92)}" fill="none" stroke="#ffffff" stroke-opacity="0.35" stroke-width="${Math.max(1, Math.round(size / 128))}"/>
</svg>`;

  const buffer = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
  const fileName = `generated-${hex8(seed)}-${hue}.png`;
  const filePath = path.join(libraryDir, fileName);

  const hash = sha1OfBuffer(buffer);
  if (fs.existsSync(filePath) && sha1OfFile(filePath) === hash) {
    return { file: fileName, seed, hue, size, reused: true };
  }
  await fsp.writeFile(filePath, buffer);
  return { file: fileName, seed, hue, size, reused: false };
};

/* ------------------------------------------------------------------ 导出 */

module.exports = {
  // 常量
  ENCODER_CONFIG,
  ENCODER_ID,
  INDEX_SCHEMA,
  VECTOR_DIM,
  SEARCH_DEFAULTS,
  DEFAULT_MAX_BYTES,
  MAX_INPUT_PIXELS,
  LIBRARY_EXTENSIONS,
  APP_ROOT,
  GENERATE_LIMITS,

  // 工具
  ensureDir,
  errorText,
  fnv1a,
  hex8,
  fileSignature,
  safeFileName,
  isLibraryFileName,
  formatFromExtension,
  resolvePaths,
  listLibraryFileNames,

  // 编码
  rgbToLab,
  encodeWholeVector,
  sampleImage,
  encodeImage,
  cosine,

  // 量化
  quantizeVector,
  dequantizeVector,

  // 图片库
  saveLibraryImage,
  deleteLibraryImage,
  listImages,

  // 索引
  emptyIndex,
  loadIndex,
  writeIndex,
  buildIndex,
  upsertIndexEntry,
  getStatus,

  // 检索
  relativeThreshold,
  searchImage,

  // 演示图
  mulberry32,
  hslToHex,
  generateTestImage
};
