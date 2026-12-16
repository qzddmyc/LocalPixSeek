/**
 * LocalPixSeek 核心逻辑（浏览器版）。
 *
 * 与 lib/core.js 一一对应：同样的编码器、同样的索引 schema、同样的检索阈值，
 * 区别只在于把文件系统换成了 IndexedDB（由 storage.js 提供）。
 *
 * 对外只导出一个单例 `pixseek`；内部成员一律以 `_` 开头，表示不供页面直接调用。
 * 每个方法的入参与返回值都是 object，便于以后扩展参数而不破坏调用方。
 */

import {
  ENCODER_CONFIG,
  ENCODER_ID,
  VECTOR_DIM,
  MAX_INPUT_PIXELS,
  LIBRARY_EXTENSIONS,
  FORMAT_TO_EXT,
  sniffImageFormat,
  encodeImage,
  dequantizeVector,
  decodeBitmap,
  errorText
} from './encoder.js';

import { images as imageStore, index as indexStore } from './storage.js';

/* ------------------------------------------------------------------ 常量 */

/** 索引文档 schema 版本 */
const INDEX_SCHEMA = 1;

/** 检索默认参数 */
const SEARCH_DEFAULTS = { limit: 12, minScore: 0.55 };

/** 单张图片体积上限（字节） */
const DEFAULT_MAX_BYTES = 30 * 1024 * 1024;

/** 演示图参数取值范围，与界面校验共用 */
const GENERATE_LIMITS = {
  seedMax: 0xffffffff,
  hueMax: 359,
  sizeMin: 64,
  sizeMax: 2048,
  sizeDefault: 512
};

/** 界面展示用的存储位置：由存储层的两个对象各自提供 */
const LIBRARY_LABEL = imageStore.label;
const INDEX_LABEL = indexStore.label;

/** 不支持格式时用于回显的兜底 */
const UNKNOWN_FORMAT = 'unknown';

/* ------------------------------------------------------------------ 工具 */

const clampInt = (value, min, max) => Math.max(min, Math.min(max, value));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withStatus = (statusCode, message) => Object.assign(new Error(message), { statusCode });

/** 32 位 FNV-1a，与后端同名函数一致 */
const fnv1a = (text) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash >>> 0;
};

const hex8 = (value) => (value >>> 0).toString(16).padStart(8, '0');

/** 文件签名：文件名 + 大小 + 修改时间 + 编码器指纹，增量重建索引的唯一判据 */
const fileSignature = (fileName, size, mtimeMs) =>
  `${ENCODER_ID}#${hex8(fnv1a(fileName))}#${size}#${Math.round(mtimeMs)}`;

/** 把上传名里的图片后缀去掉，只留主干；没名字时回落到 image */
const imageStem = (input) => {
  const base = String(input ?? '').split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : '';
  const stem = (dot > 0 && LIBRARY_EXTENSIONS.has(ext) ? base.slice(0, dot) : base).trim();
  return stem || 'image';
};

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

/* --------------------------------------------------------- 生成参数校验 */

/** 缺省判定：undefined / null / 空串都算“没填”，交给上层走随机 */
const isAbsent = (value) =>
  value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

const normalizeSeed = (value) => {
  if (isAbsent(value)) return Math.floor(Math.random() * (GENERATE_LIMITS.seedMax + 1));
  const seed = Number(value);
  if (!Number.isInteger(seed) || seed < 0 || seed > GENERATE_LIMITS.seedMax) {
    throw withStatus(400, `种子必须是 0–${GENERATE_LIMITS.seedMax} 的整数`);
  }
  return seed;
};

const normalizeHue = (value) => {
  if (isAbsent(value)) return Math.floor(Math.random() * 360);
  const hue = Number(value);
  if (!Number.isInteger(hue) || hue < 0 || hue > GENERATE_LIMITS.hueMax) {
    throw withStatus(400, `色相必须是 0–${GENERATE_LIMITS.hueMax} 的整数`);
  }
  return hue;
};

const normalizeSize = (value) => {
  if (isAbsent(value)) return GENERATE_LIMITS.sizeDefault;
  const size = Number(value);
  if (!Number.isInteger(size) || size < GENERATE_LIMITS.sizeMin || size > GENERATE_LIMITS.sizeMax) {
    throw withStatus(400, `尺寸必须是 ${GENERATE_LIMITS.sizeMin}–${GENERATE_LIMITS.sizeMax} 的整数`);
  }
  return size;
};

/* ---------------------------------------------------------------- 演示图 */

const drawRoundedRect = (context, x, y, width, height, radius) => {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  if (typeof context.roundRect === 'function') {
    context.roundRect(x, y, width, height, r);
    return;
  }
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
};

/**
 * 按 seed / hue / size 画一张测试图（渐变底 + 若干色块），返回 PNG Blob。
 *
 * 形状与配色规则照抄后端的 SVG 版本，随机数调用顺序也完全一致，
 * 因此同一个 seed 在前后端得到的是结构相同的图。
 */
const drawTestImage = async ({ seed, hue, size }) => {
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
    shapes.push({ cx, cy, radius, rotated, fill, opacity: Number(opacity), degrees: Math.round(rng() * 90) });
  }

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前浏览器不支持 Canvas 2D');

  const gradient = context.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, background);
  gradient.addColorStop(1, accent);
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);

  for (const shape of shapes) {
    context.save();
    context.globalAlpha = shape.opacity;
    context.fillStyle = shape.fill;
    if (shape.rotated) {
      context.translate(shape.cx, shape.cy);
      context.rotate((shape.degrees * Math.PI) / 180);
      drawRoundedRect(context, -shape.radius, -shape.radius, shape.radius * 2, shape.radius * 2, shape.radius * 0.35);
      context.fill();
    } else {
      context.beginPath();
      context.arc(shape.cx, shape.cy, shape.radius, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
  }

  const inset = Math.round(size * 0.04);
  context.globalAlpha = 0.35;
  context.strokeStyle = '#ffffff';
  context.lineWidth = Math.max(1, Math.round(size / 128));
  context.strokeRect(inset, inset, Math.round(size * 0.92), Math.round(size * 0.92));
  context.globalAlpha = 1;

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('测试图编码失败');
  return blob;
};

/* ---------------------------------------------------------------- 单例 */

const pixseek = {
  /* -------------------------------------------------------------- 元信息 */

  encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
  searchDefaults: { ...SEARCH_DEFAULTS },
  generateLimits: { ...GENERATE_LIMITS },
  maxBytes: DEFAULT_MAX_BYTES,
  storage: { images: LIBRARY_LABEL, index: INDEX_LABEL },

  /** 建索引任务的对外状态，与后端的 indexJob 结构一致 */
  _job: {
    running: false,
    startedAt: null,
    finishedAt: null,
    phase: 'idle',
    done: 0,
    total: 0,
    file: null,
    result: null,
    error: null
  },

  /* ---------------------------------------------------------------- 工具 */

  _errorText: errorText,

  /** 把存储层的 { ok: 0, error } 变成异常，调用方只需要处理 throw */
  _unwrap(result, fallback = '存储操作失败') {
    if (result && result.ok === 1) return result;
    throw new Error((result && result.error) || fallback);
  },

  /**
   * 取某张图的可访问地址。
   *
   * objectURL 的生成与回收全在存储层的 `images` 对象里做；
   * 图库改成远程地址（比如 IPFS）时，这里一行都不用改。
   */
  async _urlFor(id) {
    const resolved = await imageStore.resolveUrl({ id });
    if (!resolved.ok || !resolved.url) return null;
    return resolved.url;
  },

  /** 图库清单（元信息，按名字排序，保证结果稳定） */
  async _library() {
    const listed = pixseek._unwrap(await imageStore.list());
    return (listed.images ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
  },

  /** 读索引并校验兼容性：schema / 编码器指纹 / 维度 任一不符都返回 compatible: false */
  async _loadIndex() {
    const record = await indexStore.read();
    if (!record.ok) return { exists: false, compatible: false, index: null, reason: record.error };
    if (!record.exists) return { exists: false, compatible: false, index: null, reason: 'missing' };
    const parsed = record.value;
    if (!parsed || typeof parsed !== 'object') {
      return { exists: true, compatible: false, index: null, reason: '索引文件为空' };
    }
    if (parsed.schema !== INDEX_SCHEMA) {
      return {
        exists: true,
        compatible: false,
        index: null,
        reason: `schema 不匹配（${parsed.schema} ≠ ${INDEX_SCHEMA}）`
      };
    }
    if (!parsed.encoder || parsed.encoder.id !== ENCODER_ID || parsed.encoder.dim !== VECTOR_DIM) {
      return {
        exists: true,
        compatible: false,
        index: null,
        reason: `编码器不匹配（需要 ${ENCODER_ID}/${VECTOR_DIM} 维）`
      };
    }
    if (!Array.isArray(parsed.entries)) {
      return { exists: true, compatible: false, index: null, reason: '索引缺少 entries' };
    }
    return { exists: true, compatible: true, index: parsed, reason: null };
  },

  _emptyIndex() {
    return {
      schema: INDEX_SCHEMA,
      encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
      builtAt: null,
      count: 0,
      entries: []
    };
  },

  /** 写索引；存储层事务提交后才算成功 */
  async _writeIndex(nextIndex) {
    const written = await indexStore.write({ value: nextIndex });
    if (!written.ok) throw new Error(written.error ?? '索引写入失败');
    return written;
  },

  /* ---------------------------------------------------------------- 图片 */

  /**
   * 图库清单 + 每张图的索引状态。
   *
   * 元信息只查一次存储层；图片地址由 `images.resolveUrl` 按需给（内部有缓存）。
   *
   * @returns {Promise<{ok: 1, images: Array<object>}>}
   */
  async images() {
    const metas = await pixseek._library();
    const loaded = await pixseek._loadIndex();
    const indexedById = new Map();
    if (loaded.compatible && loaded.index) {
      for (const entry of loaded.index.entries) indexedById.set(entry.id, entry);
    }

    const images = [];
    for (const meta of metas) {
      const entry = indexedById.get(meta.id);
      const signature = fileSignature(meta.name, meta.bytes, meta.mtimeMs);
      const url = await pixseek._urlFor(meta.id);
      if (!url) continue;
      images.push({
        id: meta.id,
        name: meta.name,
        url,
        bytes: meta.bytes,
        mtime: new Date(meta.mtimeMs).toISOString(),
        indexed: Boolean(entry),
        stale: Boolean(entry) && entry.signature !== signature,
        width: entry?.width ?? null,
        height: entry?.height ?? null,
        format: entry?.format ?? meta.format ?? null
      });
    }
    return { ok: 1, images };
  },

  /**
   * 存一张图进图库。
   *
   * - id 由存储层按内容哈希生成，因此「同名不同内容」会多存一张、「同内容不同名」只存一份；
   * - 扩展名跟着真实解码格式走，不信任客户端给的文件名；
   * - 名字只作展示与排序用，重名时存储层会自动加哈希后缀。
   *
   * @param {{blob: Blob, name?: string, mtimeMs?: number}} [options]
   * @returns {Promise<{ok: 0|1, id?: string, name?: string, reused?: boolean, bytes?: number, format?: string, error?: string}>}
   */
  async saveImage({ blob, name, mtimeMs } = {}) {
    try {
      if (!blob || typeof blob.arrayBuffer !== 'function') {
        throw withStatus(400, '请求里没有图片文件');
      }
      if (blob.size > DEFAULT_MAX_BYTES) {
        throw withStatus(
          413,
          `图片超过 ${Math.round(DEFAULT_MAX_BYTES / 1024 / 1024)}MB 上限`
        );
      }

      const format = (await sniffImageFormat(blob)) ?? null;
      const ext = format ? FORMAT_TO_EXT[format] : null;
      if (!format || !ext) {
        // 格式判断不出来时，只有能真正解码才算有救，否则按后端的两条错误分别报出去
        let decodable = false;
        try {
          const bitmap = await decodeBitmap(blob);
          bitmap.close?.();
          decodable = true;
        } catch (error) {
          if (format) throw error;
        }
        if (!decodable) throw withStatus(400, `无法识别的图片：${UNKNOWN_FORMAT}`);
        throw withStatus(415, `不支持的图片格式：${format ?? UNKNOWN_FORMAT}`);
      }

      const stamp = Number(mtimeMs ?? blob.lastModified ?? 0) || Date.now();
      const saved = await imageStore.add({
        blob,
        name: `${imageStem(name)}${ext}`,
        format,
        mtimeMs: stamp
      });
      if (!saved.ok) return { ok: 0, error: saved.error ?? '保存失败' };
      return {
        ok: 1,
        id: saved.id,
        name: saved.name,
        reused: saved.reused,
        bytes: saved.bytes,
        format: saved.format ?? format
      };
    } catch (error) {
      return { ok: 0, error: errorText(error) };
    }
  },

  /**
   * 删除图库里的图片；顺带把索引条目摘掉，避免孤儿条目继续被检索到。
   *
   * @param {{id: string}} [options]
   */
  async deleteImage({ id } = {}) {
    try {
      if (!id) throw withStatus(400, '缺少图片 id');
      const existing = await imageStore.get({ id });
      if (!existing.ok) throw new Error(existing.error ?? '读取图片失败');
      if (!existing.exists) throw withStatus(404, '图片不存在');

      const removed = await imageStore.remove({ id });
      if (!removed.ok) throw new Error(removed.error ?? '删除失败');

      const loaded = await pixseek._loadIndex();
      if (loaded.compatible && loaded.index) {
        const kept = loaded.index.entries.filter((entry) => entry.id !== id);
        if (kept.length !== loaded.index.entries.length) {
          await pixseek._writeIndex({ ...loaded.index, entries: kept, count: kept.length });
        }
      }
      return { ok: 1, id, name: removed.name ?? existing.image?.name ?? null, indexFile: INDEX_LABEL };
    } catch (error) {
      return { ok: 0, error: errorText(error), id };
    }
  },

  /* ---------------------------------------------------------------- 索引 */

  /**
   * 全量重建索引（带增量复用）。
   *
   * 签名未变就复用已有向量，签名变了或新图才真正编码；
   * 图库里已经删掉的图片留下的孤儿条目会被清掉。
   *
   * @param {{onProgress?: (progress: {phase: string, done: number, total: number, file?: string, error?: string}) => void}} [options]
   */
  async buildIndex({ onProgress } = {}) {
    const startedAt = Date.now();
    const report = typeof onProgress === 'function' ? onProgress : () => {};

    const metas = await pixseek._library();
    const previous = await pixseek._loadIndex();
    const previousById = new Map();
    if (previous.compatible && previous.index) {
      for (const entry of previous.index.entries) previousById.set(entry.id, entry);
    }

    const nextEntries = [];
    let encoded = 0;
    let reused = 0;
    let skipped = 0;
    const total = metas.length;
    report({ phase: 'scan', done: 0, total });

    for (let index = 0; index < metas.length; index += 1) {
      const meta = metas[index];
      const id = meta.id;
      const name = meta.name;
      const blob = await imageStore.getBlob({ id }).then((got) => (got.ok && got.exists ? got.blob : null));
      if (!blob) {
        skipped += 1;
        report({ phase: 'skip', done: index + 1, total, file: name });
        continue;
      }

      const signature = fileSignature(name, meta.bytes, meta.mtimeMs);
      const cached = previousById.get(id);
      if (cached && cached.signature === signature && typeof cached.vector === 'string') {
        nextEntries.push(cached);
        reused += 1;
        report({ phase: 'reuse', done: index + 1, total, file: name });
        continue;
      }

      try {
        const result = await encodeImage(blob);
        nextEntries.push({
          id,
          vector: result.base64,
          signature,
          width: result.width,
          height: result.height,
          format: result.format,
          addedAt: new Date().toISOString()
        });
        encoded += 1;
        report({ phase: 'encode', done: index + 1, total, file: name });
      } catch (error) {
        skipped += 1;
        report({ phase: 'skip', done: index + 1, total, file: name, error: errorText(error) });
      }

      // 让出主线程：图多时页面才不会整段卡死，进度也能及时画出来
      if (index % 4 === 3) await sleep(0);
    }

    const keptIds = new Set(nextEntries.map((entry) => entry.id));
    const removed = [...previousById.keys()].filter((id) => !keptIds.has(id));

    const nextIndex = {
      schema: INDEX_SCHEMA,
      encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
      builtAt: nextEntries.length > 0 ? new Date().toISOString() : null,
      count: nextEntries.length,
      entries: nextEntries
    };
    await pixseek._writeIndex(nextIndex);
    report({ phase: 'done', done: total, total });

    return {
      ok: 1,
      count: nextEntries.length,
      encoded,
      reused,
      skipped,
      removed,
      elapsedMs: Date.now() - startedAt,
      builtAt: nextIndex.builtAt,
      encoder: ENCODER_ID
    };
  },

  /**
   * 增量补一条索引：改一张图不必重建全库。
   *
   * @param {{id: string}} [options]
   */
  async upsertIndexEntry({ id } = {}) {
    try {
      if (!id) throw withStatus(400, '缺少图片 id');
      const existing = await imageStore.get({ id, withBlob: true });
      if (!existing.ok) throw new Error(existing.error ?? '读取图片失败');
      if (!existing.exists || !existing.image?.blob) throw withStatus(404, '图片不存在');

      const loaded = await pixseek._loadIndex();
      const base = loaded.compatible && loaded.index ? loaded.index : pixseek._emptyIndex();
      const meta = existing.image;
      const result = await encodeImage(meta.blob);
      const entry = {
        id,
        vector: result.base64,
        signature: fileSignature(meta.name, meta.bytes, meta.mtimeMs),
        width: result.width,
        height: result.height,
        format: result.format,
        addedAt: new Date().toISOString()
      };
      const entries = base.entries.filter((item) => item.id !== id);
      entries.push(entry);
      entries.sort((a, b) => a.id.localeCompare(b.id));
      const nextIndex = { ...base, count: entries.length, entries, builtAt: new Date().toISOString() };
      await pixseek._writeIndex(nextIndex);
      return { ok: 1, id, name: meta.name, count: entries.length };
    } catch (error) {
      return { ok: 0, error: errorText(error), id };
    }
  },

  /* ------------------------------------------------------------ 索引任务 */

  _snapshotJob() {
    return JSON.parse(JSON.stringify(pixseek._job));
  },

  /**
   * 起一个后台建索引任务。
   *
   * 浏览器只有一个线程，这里靠 buildIndex 内部的 await 让出执行权，
   * 页面照常刷新进度，效果与后端的「后台任务 + 轮询」一致。
   */
  startIndex({ wait = false } = {}) {
    const job = pixseek._job;
    if (job.running) {
      return { started: false, running: true, job: pixseek._snapshotJob() };
    }
    job.running = true;
    job.startedAt = Date.now();
    job.finishedAt = null;
    job.phase = 'scan';
    job.done = 0;
    job.total = 0;
    job.file = null;
    job.result = null;
    job.error = null;

    const finished = pixseek
      .buildIndex({
        onProgress: (progress) => {
          job.phase = progress.phase;
          job.done = progress.done;
          job.total = progress.total;
          job.file = progress.file ?? null;
        }
      })
      .then((result) => {
        job.result = result;
        job.phase = 'done';
        job.done = result.count;
        job.total = result.count;
      })
      .catch((error) => {
        job.error = errorText(error);
        job.phase = 'error';
      })
      .finally(() => {
        job.running = false;
        job.finishedAt = Date.now();
        job.file = null;
      });

    if (wait) {
      return finished.then(() => ({ started: true, running: false, job: pixseek._snapshotJob() }));
    }
    return { started: true, running: true, job: pixseek._snapshotJob() };
  },

  /** 读当前任务状态，供页面轮询 */
  indexProgress() {
    return { job: pixseek._snapshotJob() };
  },

  /* ---------------------------------------------------------------- 检索 */

  /**
   * 相对阈值：绝对下限 0.55，加上「均值 + 0.6 × (最高分 − 均值)」的抬升。
   *
   * 即使全库都比较像，也只有明显更接近的结果能过线；
   * 同时避免只有一个结果时阈值被自身抬高。
   */
  relativeThreshold(scores, minScore = SEARCH_DEFAULTS.minScore) {
    if (scores.length === 0) return minScore;
    let sum = 0;
    let max = -Infinity;
    for (const score of scores) {
      sum += score;
      if (score > max) max = score;
    }
    const mean = sum / scores.length;
    return Math.max(minScore, mean + 0.6 * (max - mean));
  },

  /**
   * 按图检索。
   *
   * @param {{blob: Blob, limit?: number, minScore?: number}} [options]
   */
  async search({ blob, limit, minScore } = {}) {
    const startedAt = Date.now();
    const takeLimit = clampInt(
      typeof limit === 'number' && Number.isFinite(limit) ? limit : SEARCH_DEFAULTS.limit,
      1,
      40
    );
    const thresholdBase = typeof minScore === 'number' && Number.isFinite(minScore) ? minScore : SEARCH_DEFAULTS.minScore;

    const loaded = await pixseek._loadIndex();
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
      query = await encodeImage(blob);
    } catch (error) {
      throw withStatus(400, `查询图无法解码：${errorText(error)}`);
    }

    // 一次拿到元信息，既可判断图片是否还在，又能在命中时按需取图（不重复读字节）
    const metas = await pixseek._library();
    const metaById = new Map();
    for (const meta of metas) metaById.set(meta.id, meta);

    const scored = [];
    for (const entry of loaded.index.entries) {
      if (!metaById.has(entry.id)) continue;
      const vector = dequantizeVector(entry.vector);
      const score = cosine(query.vector, vector);
      scored.push({ id: entry.id, score, width: entry.width ?? null, height: entry.height ?? null });
    }

    if (scored.length === 0) {
      return {
        indexEmpty: true,
        items: [],
        threshold: null,
        candidates: 0,
        elapsedMs: Date.now() - startedAt,
        reason: '索引里的图片都已不存在'
      };
    }

    scored.sort((a, b) => b.score - a.score);
    const threshold = pixseek.relativeThreshold(scored.map((item) => item.score), thresholdBase);
    let hits = scored.filter((item) => item.score > threshold);
    let weak = false;
    if (hits.length === 0) {
      // 一个都没过线时给出前 3 名，但明确标成「弱相关」，避免前端空白无从判断
      hits = scored.slice(0, 3);
      weak = true;
    }

    const pickLimit = hits.slice(0, takeLimit);
    const picked = [];
    for (const item of pickLimit) {
      const meta = metaById.get(item.id);
      if (!meta) continue;
      const url = await pixseek._urlFor(item.id);
      if (!url) continue;
      picked.push({
        id: item.id,
        name: meta.name,
        score: Number(item.score.toFixed(4)),
        width: item.width,
        height: item.height,
        weak,
        url
      });
    }

    return {
      indexEmpty: false,
      items: picked,
      threshold: Number(threshold.toFixed(4)),
      candidates: scored.length,
      elapsedMs: Date.now() - startedAt,
      reason: null
    };
  },

  /* ---------------------------------------------------------------- 状态 */

  /** 首页要的全部状态：图库 / 索引 / 待建 / 过期 / 孤儿 */
  async status() {
    const metas = await pixseek._library();
    const loaded = await pixseek._loadIndex();
    const entryById = new Map();
    if (loaded.compatible && loaded.index) {
      for (const entry of loaded.index.entries) entryById.set(entry.id, entry);
    }
    const libraryIds = new Set(metas.map((meta) => meta.id));
    const orphan = [...entryById.keys()].filter((id) => !libraryIds.has(id));

    const images = metas.map((meta) => {
      const entry = entryById.get(meta.id);
      return {
        id: meta.id,
        name: meta.name,
        indexed: Boolean(entry),
        stale: Boolean(entry) && entry.signature !== fileSignature(meta.name, meta.bytes, meta.mtimeMs)
      };
    });

    return {
      library: {
        count: images.length,
        indexed: images.filter((image) => image.indexed && !image.stale).length,
        pending: images.filter((image) => !image.indexed).length,
        stale: images.filter((image) => image.stale).length,
        dir: LIBRARY_LABEL
      },
      index: {
        exists: loaded.exists,
        compatible: loaded.compatible,
        reason: loaded.reason,
        count: loaded.compatible && loaded.index ? loaded.index.count : 0,
        builtAt: loaded.compatible && loaded.index ? loaded.index.builtAt : null,
        encoder: ENCODER_ID,
        dim: VECTOR_DIM,
        file: INDEX_LABEL
      },
      orphan,
      encoder: { id: ENCODER_ID, dim: VECTOR_DIM, config: ENCODER_CONFIG },
      search: { ...SEARCH_DEFAULTS },
      job: pixseek._snapshotJob()
    };
  },

  /* -------------------------------------------------------------- 演示图 */

  /**
   * 生成一张测试图并直接入库。
   *
   * 传同一个 seed / hue 就能复现同一张图，方便反复验证「检索是否命中」；
   * 同参数的图内容一致，存储层按哈希判重时会直接复用已有记录。
   *
   * @param {{seed?: number, hue?: number, size?: number}} [options] 留空即随机；非整数或越界抛 400
   */
  async generateTestImage({ seed, hue, size } = {}) {
    try {
      const resolvedSeed = normalizeSeed(seed);
      const resolvedHue = normalizeHue(hue);
      const resolvedSize = normalizeSize(size);

      const blob = await drawTestImage({ seed: resolvedSeed, hue: resolvedHue, size: resolvedSize });
      const saved = await imageStore.add({
        blob,
        name: `generated-${hex8(resolvedSeed)}-${resolvedHue}.png`,
        format: 'png',
        mtimeMs: Date.now()
      });
      if (!saved.ok) return { ok: 0, error: saved.error ?? '保存失败' };
      return {
        ok: 1,
        id: saved.id,
        name: saved.name,
        seed: resolvedSeed,
        hue: resolvedHue,
        size: resolvedSize,
        reused: saved.reused
      };
    } catch (error) {
      return { ok: 0, error: errorText(error) };
    }
  },

  /* ---------------------------------------------------------------- 维护 */

  /** 清空整个库（调试用；页面默认不调用） */
  async clearAll() {
    const cleared = await imageStore.clear();
    if (!cleared.ok) return { ok: 0, error: cleared.error, images: false, index: false };
    const dropped = await indexStore.clear();
    return { ok: dropped.ok, removed: cleared.removed, images: true, index: dropped.ok === 1 };
  }
};

export {
  INDEX_SCHEMA,
  SEARCH_DEFAULTS,
  DEFAULT_MAX_BYTES,
  GENERATE_LIMITS,
  MAX_INPUT_PIXELS,
  ENCODER_CONFIG,
  ENCODER_ID,
  VECTOR_DIM,
  fileSignature,
  imageStem,
  cosine,
  mulberry32,
  hslToHex
};

export default pixseek;
export { pixseek };
