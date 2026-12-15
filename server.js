'use strict';

/**
 * LocalPixSeek 的 HTTP 服务（零依赖，只用 node:http）。
 *
 * 所有算法都在 lib/core.js，这里只负责：静态文件、图片库读写、索引任务调度、
 * 检索入口。启动方式：`node server.js`，默认 http://127.0.0.1:8617
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const core = require('./lib/core');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number.parseInt(process.env.LOCALPIXSEEK_PORT ?? '8617', 10);
const HOST = process.env.LOCALPIXSEEK_HOST ?? '127.0.0.1';

const LIBRARY_DIR = path.resolve(process.env.LOCALPIXSEEK_LIBRARY ?? path.join(__dirname, 'images'));
const DATA_DIR = path.resolve(process.env.LOCALPIXSEEK_DATA ?? path.join(__dirname, 'data'));
const INDEX_FILE = path.join(DATA_DIR, 'index.json');

const PATHS = { libraryDir: LIBRARY_DIR, dataDir: DATA_DIR, indexFile: INDEX_FILE };
const MAX_BYTES = core.DEFAULT_MAX_BYTES;

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

/* ---------------------------------------------------------------- 响应工具 */

const sendJson = (res, statusCode, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
};

const sendError = (res, statusCode, message, extra = {}) =>
  sendJson(res, statusCode, { error: message, ...extra });

const sendFile = (res, filePath, contentType, extraHeaders = {}) => {
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': stat.size,
    'cache-control': 'no-cache',
    ...extraHeaders
  });
  fs.createReadStream(filePath).pipe(res);
};

/* ------------------------------------------------------------ 请求体读取 */

/**
 * 读满整个请求体。
 *
 * @param {http.IncomingMessage} req
 * @param {number} limit 字节上限
 * @returns {Promise<Buffer>}
 */
const readBody = (req, limit = MAX_BYTES) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error(`请求体超过 ${Math.round(limit / 1024 / 1024)}MB 上限`), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

/* -------------------------------------------------------- multipart 解析 */

/**
 * 解析 multipart/form-data。
 *
 * 自己写而不是引入依赖：请求体已经在内存里，按 boundary 切片足够可靠。
 *
 * @returns {Array<{name: string, fileName: string|null, contentType: string, data: Buffer}>}
 */
const parseMultipart = (buffer, contentType) => {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType ?? '');
  const rawBoundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!rawBoundary) throw Object.assign(new Error('缺少 multipart boundary'), { statusCode: 400 });

  const delimiter = Buffer.from(`--${rawBoundary}`);

  const positions = [];
  let cursor = buffer.indexOf(delimiter);
  while (cursor !== -1) {
    positions.push(cursor);
    cursor = buffer.indexOf(delimiter, cursor + delimiter.length);
  }
  if (positions.length < 2) throw Object.assign(new Error('multipart 请求体格式不正确'), { statusCode: 400 });

  const parts = [];
  for (let index = 0; index < positions.length - 1; index += 1) {
    let chunk = buffer.subarray(positions[index] + delimiter.length, positions[index + 1]);
    if (chunk.length >= 2 && chunk[0] === 0x0d && chunk[1] === 0x0a) chunk = chunk.subarray(2);
    if (chunk.length >= 2 && chunk[chunk.length - 2] === 0x0d && chunk[chunk.length - 1] === 0x0a) {
      chunk = chunk.subarray(0, chunk.length - 2);
    }
    const headerEnd = chunk.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;

    const headerText = chunk.subarray(0, headerEnd).toString('utf8');
    const data = chunk.subarray(headerEnd + 4);

    let name = '';
    let fileName = null;
    let partType = 'application/octet-stream';
    for (const line of headerText.split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === 'content-disposition') {
        const nameMatch = /\bname="([^"]*)"/i.exec(value);
        const fileMatch = /\bfilename="([^"]*)"/i.exec(value);
        name = nameMatch?.[1] ?? '';
        fileName = fileMatch ? fileMatch[1] : null;
      } else if (key === 'content-type') {
        partType = value;
      }
    }
    parts.push({ name, fileName, contentType: partType, data });
  }
  return parts;
};

const pickFilePart = (parts) => {
  const filePart = parts.find((part) => part.fileName !== null && part.data.length > 0);
  if (!filePart) throw Object.assign(new Error('请求里没有图片文件'), { statusCode: 400 });
  return filePart;
};

/** 从请求体里取查询图：multipart 文件 / JSON 的 base64 或 dataURL */
const resolveImageInput = async (req) => {
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  const body = await readBody(req);

  if (contentType.includes('multipart/form-data')) {
    const parts = parseMultipart(body, req.headers['content-type']);
    return { buffer: pickFilePart(parts).data, name: 'query' };
  }

  if (contentType.includes('application/json')) {
    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      throw Object.assign(new Error('JSON 解析失败'), { statusCode: 400 });
    }
    const text = payload.base64 ?? payload.dataUrl ?? payload.image;
    if (typeof text !== 'string' || text.length === 0) {
      throw Object.assign(new Error('JSON 里缺少 base64 图片字段'), { statusCode: 400 });
    }
    const cleaned = text.includes(',') && text.startsWith('data:') ? text.slice(text.indexOf(',') + 1) : text;
    return { buffer: Buffer.from(cleaned, 'base64'), name: payload.name ?? 'query' };
  }

  if (body.length > 0) return { buffer: body, name: 'query' };
  throw Object.assign(new Error('请求里没有图片'), { statusCode: 400 });
};

/* ------------------------------------------------------------ 索引任务 */

/**
 * 索引任务状态。
 *
 * 建索引是 CPU + IO 密集的，同步跑会让 30MB 上传等请求全部排队，
 * 所以改成「后台跑 + 前端轮询进度」。
 */
const indexJob = {
  running: false,
  startedAt: null,
  finishedAt: null,
  phase: 'idle',
  done: 0,
  total: 0,
  file: null,
  result: null,
  error: null
};

const runIndexJob = () => {
  indexJob.running = true;
  indexJob.startedAt = Date.now();
  indexJob.finishedAt = null;
  indexJob.phase = 'scan';
  indexJob.done = 0;
  indexJob.total = 0;
  indexJob.file = null;
  indexJob.result = null;
  indexJob.error = null;

  core
    .buildIndex({
      ...PATHS,
      onProgress: (progress) => {
        indexJob.phase = progress.phase;
        indexJob.done = progress.done;
        indexJob.total = progress.total;
        indexJob.file = progress.file ?? null;
      }
    })
    .then((result) => {
      indexJob.result = result;
      indexJob.phase = 'done';
      indexJob.done = result.count;
      indexJob.total = result.count;
    })
    .catch((error) => {
      indexJob.error = core.errorText(error);
      indexJob.phase = 'error';
    })
    .finally(() => {
      indexJob.running = false;
      indexJob.finishedAt = Date.now();
      indexJob.file = null;
    });
};

/* ------------------------------------------------------------------ 路由 */

const handleStatus = (req, res) => {
  sendJson(res, 200, { ...core.getStatus(PATHS), job: indexJob });
};

const handleListImages = (req, res) => {
  sendJson(res, 200, { images: core.listImages(PATHS) });
};

const handleUpload = async (req, res) => {
  const body = await readBody(req);
  const parts = parseMultipart(body, req.headers['content-type']);
  const filePart = pickFilePart(parts);
  const originalName = filePart.fileName || 'upload';

  const saved = await core.saveLibraryImage(filePart.data, originalName, PATHS);
  sendJson(res, 200, saved);
};

const handleDeleteImage = async (req, res, fileName) => {
  const result = core.deleteLibraryImage(decodeURIComponent(fileName), PATHS);
  sendJson(res, 200, result);
};

const handleIndexStart = async (req, res) => {
  if (indexJob.running) {
    sendJson(res, 202, { started: false, running: true, job: indexJob });
    return;
  }
  runIndexJob();
  const url = new URL(req.url, 'http://localhost');
  if (url.searchParams.get('wait') === '1') {
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!indexJob.running) {
          clearInterval(timer);
          resolve();
        }
      }, 60);
    });
    sendJson(res, 200, { started: true, running: false, job: indexJob });
    return;
  }
  sendJson(res, 202, { started: true, running: true, job: indexJob });
};

const handleIndexProgress = (req, res) => {
  sendJson(res, 200, { job: indexJob });
};

const handleSearch = async (req, res) => {
  const input = await resolveImageInput(req);
  const url = new URL(req.url, 'http://localhost');
  const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
  const minScore = Number.parseFloat(url.searchParams.get('minScore') ?? '');
  const result = await core.searchImage(input.buffer, {
    ...PATHS,
    limit: Number.isFinite(limit) ? limit : undefined,
    minScore: Number.isFinite(minScore) ? minScore : undefined
  });
  sendJson(res, 200, result);
};

const handleGenerate = async (req, res) => {
  const body = await readBody(req, 1024 * 1024);
  let payload = {};
  if (body.length > 0) {
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      throw Object.assign(new Error('JSON 解析失败'), { statusCode: 400 });
    }
    // 合法 JSON 也可能是 null / 数字，取属性前先收敛成对象
    if (payload === null || typeof payload !== 'object') payload = {};
  }
  // 参数原样交给 core 校验：缺省即随机，非整数或越界由 core 抛 400
  const generated = await core.generateTestImage({
    ...PATHS,
    seed: payload.seed,
    hue: payload.hue,
    size: payload.size
  });
  sendJson(res, 200, generated);
};

const handleLibraryImage = (req, res, encodedName) => {
  let decoded;
  try {
    decoded = decodeURIComponent(encodedName);
  } catch {
    sendError(res, 400, '文件名编码不正确');
    return;
  }
  const safe = core.safeFileName(decoded);
  if (!safe || safe !== decoded || !core.isLibraryFileName(safe)) {
    sendError(res, 400, '非法文件名');
    return;
  }
  const filePath = path.join(LIBRARY_DIR, safe);
  if (path.dirname(filePath) !== LIBRARY_DIR || !fs.existsSync(filePath)) {
    sendError(res, 404, `图片不存在：${safe}`);
    return;
  }
  sendFile(res, filePath, core.formatFromExtension(safe), { 'cache-control': 'public, max-age=60' });
};

const handleStatic = (req, res, urlPath) => {
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, relative);
  if (path.dirname(filePath) !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    sendError(res, 403, '拒绝访问');
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendError(res, 404, `找不到 ${urlPath}`);
    return;
  }
  sendFile(res, filePath, STATIC_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream');
};

/* ---------------------------------------------------------------- 服务器 */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const method = req.method ?? 'GET';

  try {
    if (method === 'GET' && pathname === '/api/status') return handleStatus(req, res);
    if (method === 'GET' && pathname === '/api/images') return handleListImages(req, res);
    if (method === 'POST' && pathname === '/api/images') return await handleUpload(req, res);
    if (method === 'POST' && pathname === '/api/index') return await handleIndexStart(req, res);
    if (method === 'GET' && pathname === '/api/index/progress') return handleIndexProgress(req, res);
    if (method === 'POST' && pathname === '/api/search') return await handleSearch(req, res);
    if (method === 'POST' && pathname === '/api/generate') return await handleGenerate(req, res);

    if (pathname.startsWith('/api/images/')) {
      if (method === 'DELETE') return await handleDeleteImage(req, res, pathname.slice('/api/images/'.length));
      if (method === 'GET') return handleLibraryImage(req, res, pathname.slice('/api/images/'.length));
    }

    if (pathname.startsWith('/images/')) {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, '方法不允许');
      return handleLibraryImage(req, res, pathname.slice('/images/'.length));
    }

    if (method === 'GET' || method === 'HEAD') return handleStatic(req, res, pathname);

    return sendError(res, 405, `不支持的方法 ${method}`);
  } catch (error) {
    const statusCode = error?.statusCode ?? 500;
    if (statusCode >= 500) console.error('[LocalPixSeek]', error);
    if (!res.headersSent) sendError(res, statusCode, core.errorText(error));
    else res.end();
  }
});

core.ensureDir(LIBRARY_DIR);
core.ensureDir(DATA_DIR);

server.listen(PORT, HOST, () => {
  console.log(`LocalPixSeek 服务已启动 → http://${HOST}:${PORT}`);
  console.log(`图片库：${LIBRARY_DIR}`);
  console.log(`索引文件：${INDEX_FILE}`);
  console.log(`编码器：${core.ENCODER_ID}（${core.VECTOR_DIM} 维）`);
});
