/**
 * 浏览器版编码器：图片 → 80 维整图向量 → int8 量化 → base64。
 *
 * 算法与 lib/core.js 逐行对应（ENCODER_CONFIG / 直方图分档 / 权重 / 量化方式均一致），
 * 这样同一张图在前后端得到的向量处在同一尺度上。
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

const VECTOR_DIM = 80;
const ENCODER_ID = 'lab3d-80d-v1';
const SAMPLE = ENCODER_CONFIG.sample;

/** 解码像素上限，防止解压炸弹 */
const MAX_INPUT_PIXELS = 64 * 1024 * 1024;

/** 允许入库的扩展名（真实格式由魔数嗅探，扩展名只用于列目录时过滤） */
const LIBRARY_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.tiff', '.tif']);

/** 真实格式 → 落盘扩展名 */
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

/** Blob.type → 真实格式，魔数判断不了时兜底用 */
const MIME_TO_FORMAT = {
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/tiff': 'tiff'
};

/* ------------------------------------------------------------------ 工具 */

const errorText = (error) => (error instanceof Error ? error.message : String(error));

const clampInt = (value, min, max) => Math.max(min, Math.min(max, value));

const withStatus = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/** 把 bytes 数组转 base64（分段拼接，避免超长参数爆栈） */
const bytesToBase64 = (bytes) => {
  const chunk = 0x8000;
  let text = '';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(text);
};

const base64ToBytes = (text) => {
  const binary = atob(String(text ?? ''));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

/* ---------------------------------------------------------------- 格式嗅探 */

const readHead = async (blob, size = 32) => new Uint8Array(await blob.slice(0, size).arrayBuffer());

const ascii = (bytes, offset, length) => {
  let text = '';
  for (let index = 0; index < length; index += 1) text += String.fromCharCode(bytes[offset + index] ?? 0);
  return text;
};

/**
 * 从文件头字节判断真实格式，和 sharp 的 metadata().format 对齐。
 *
 * @returns {Promise<string|null>} jpeg / png / webp / gif / avif / tiff，判断不出返回 null
 */
const sniffImageFormat = async (blob) => {
  if (!blob || typeof blob.slice !== 'function') return null;
  const head = await readHead(blob);
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'png';
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return 'gif';
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') return 'webp';
  if (ascii(head, 4, 4) === 'ftyp') {
    const brand = ascii(head, 8, 4);
    if (brand === 'avif' || brand === 'avis') return 'avif';
  }
  if (ascii(head, 0, 4) === 'II*\u0000' || ascii(head, 0, 4) === 'MM\u0000*') return 'tiff';
  return null;
};

/* ---------------------------------------------------------------- 颜色空间 */

/** sRGB → XYZ(D65) → Lab，与 core.js 完全一致 */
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

/* ------------------------------------------------------------------ 编码器 */

/**
 * 由采样数据算出 80 维整图向量。
 *
 * - Block A（0–63）：Lab 的 L×a×b 三维直方图（4×4×4），Hellinger 归一化；
 * - Block B（64–79）：颜色统计 + 明暗 + 饱和度 + 形状，16 维。
 *
 * @param {Uint8Array|Uint8ClampedArray} rgba 长度 = size × size × 4 的 RGBA 缓冲
 * @param {number} size 采样边长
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

/* ---------------------------------------------------------------- 量化 */

/** 向量 → int8（±127）再 base64，索引体积压到 1/4 */
const quantizeVector = (vector) => {
  const bytes = new Uint8Array(vector.length);
  for (let index = 0; index < vector.length; index += 1) {
    const value = clampInt(Math.round(vector[index] * 127), -127, 127);
    bytes[index] = value & 0xff;
  }
  return bytesToBase64(bytes);
};

/** base64（int8）→ Float32Array，读回后重新 L2 归一化 */
const dequantizeVector = (base64) => {
  const bytes = base64ToBytes(base64);
  const vector = new Float32Array(bytes.length);
  let norm = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const raw = bytes[index];
    const value = raw > 127 ? raw - 256 : raw;
    vector[index] = value / 127;
    norm += vector[index] * vector[index];
  }
  norm = Math.sqrt(norm) || 1;
  for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
  return vector;
};

/* ------------------------------------------------------------- 采样 / 编码 */

/**
 * 解码图片（EXIF 归正由 imageOrientation: 'from-image' 完成），并检查像素上限。
 *
 * @returns {Promise<ImageBitmap>}
 */
const decodeBitmap = async (blob) => {
  if (!blob || typeof blob.arrayBuffer !== 'function') {
    throw withStatus(400, '无法识别的图片：没有图片数据');
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch (error) {
    throw withStatus(400, `无法识别的图片：${errorText(error)}`);
  }
  if (bitmap.width * bitmap.height > MAX_INPUT_PIXELS) {
    bitmap.close?.();
    throw withStatus(400, `图片像素过多（上限 ${MAX_INPUT_PIXELS}）`);
  }
  return bitmap;
};

/**
 * 图片 → 80 维整图向量。
 *
 * 对应 core.js 的采样流水线：EXIF 归正 → 透明底压白 → 拉伸到 256×256 → 统计。
 *
 * @param {Blob} blob 图片 Blob/File
 */
const sampleImage = async (blob) => {
  const format = (await sniffImageFormat(blob)) ?? MIME_TO_FORMAT[blob?.type] ?? 'unknown';
  const bitmap = await decodeBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE;
    canvas.height = SAMPLE;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('当前浏览器不支持 Canvas 2D');

    // flatten({ background: '#ffffff' }) 的等价做法：先铺白底再绘制
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, SAMPLE, SAMPLE);
    context.drawImage(bitmap, 0, 0, SAMPLE, SAMPLE);

    const rgba = context.getImageData(0, 0, SAMPLE, SAMPLE).data;
    const encoded = encodeWholeVector(rgba, SAMPLE);
    return {
      vector: encoded.vector,
      width: bitmap.width,
      height: bitmap.height,
      format
    };
  } finally {
    bitmap.close?.();
  }
};

/**
 * 图片 → 可入库的编码结果。
 *
 * @param {Blob} blob 图片 Blob/File
 */
const encodeImage = async (blob) => {
  const sampled = await sampleImage(blob);
  const base64 = quantizeVector(sampled.vector);
  const bytes = base64ToBytes(base64);
  if (bytes.length !== VECTOR_DIM) {
    throw new Error(`向量维度异常：期望 ${VECTOR_DIM} 字节，实际 ${bytes.length}`);
  }
  return { ...sampled, base64 };
};

export {
  ENCODER_CONFIG,
  ENCODER_ID,
  VECTOR_DIM,
  SAMPLE,
  MAX_INPUT_PIXELS,
  LIBRARY_EXTENSIONS,
  FORMAT_TO_EXT,
  EXT_TO_MIME,
  clampInt,
  errorText,
  bytesToBase64,
  base64ToBytes,
  sniffImageFormat,
  rgbToLab,
  encodeWholeVector,
  quantizeVector,
  dequantizeVector,
  decodeBitmap,
  sampleImage,
  encodeImage
};
