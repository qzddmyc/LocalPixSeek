'use strict';

/* 前端只做界面编排与请求调度，编码与检索全部在服务端 lib/core.js。 */

const $ = (id) => document.getElementById(id);

const TABS = ['library', 'index', 'search'];

const state = {
  images: [],
  queryFile: null,
  tab: 'library',
  /** 上一次通过校验的检索参数原文，空串表示留空、由服务端取默认值 */
  searchParams: { limit: '', minScore: '' },
  searching: false,
  /** 已进入待确认状态的删除按钮，同一时刻只会有一个 */
  armed: null,
  /** 用户关掉过进度条，后台任务完成前不再弹出 */
  progressDismissed: false,
  /** 生成参数存在非法输入 */
  generateInvalid: false,
  /** 生成请求进行中 */
  generating: false,
  /** 检索参数存在非法输入 */
  searchInvalid: false
};

/* ---------------------------------------------------------------- 基础 */

let toastTimer = 0;

const toast = (message, kind = 'ok') => {
  const el = $('toast');
  $('toast-text').textContent = message;
  el.className = `toast${kind === 'err' ? ' is-err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
};

const api = async (url, options = {}) => {
  const response = await fetch(url, options);
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`);
  }
  return payload;
};

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const formatTime = (iso) => {
  if (!iso) return '\u2014';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

/* ------------------------------------------------------------ 空态组件 */

const buildEmpty = (title, note) => {
  const box = document.createElement('div');
  box.className = 'empty';

  const heading = document.createElement('p');
  heading.className = 'empty-title';
  heading.textContent = title;

  const detail = document.createElement('p');
  detail.className = 'empty-note';
  detail.textContent = note;

  box.append(heading, detail);
  return box;
};

/* ---------------------------------------------------------- 客户端压缩 */

/**
 * 上传前在浏览器里把图压到 <= 1280px 的 JPEG。
 *
 * 服务端采样只到 256×256，前端先压一遍能显著减少上传体积与传输时间；
 * 压不动（比如浏览器解码失败）就直接退回原文件。
 */
const shrinkImage = async (file, maxEdge = 1280, quality = 0.88) => {
  if (file.size < 400 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
};

/* -------------------------------------------------------------- 三态影像 */

/**
 * 统一装配缩略图的三态占位：加载中（流动骨架）→ 无法访问（静止渐变）→ 正常影像。
 * 判定顺序固定，骨架类在图片 load 后移除，error 时改成无法访问态。
 */
const buildMedia = (src, alt, onLoad) => {
  const media = document.createElement('div');
  media.className = 'tile-media is-skeleton';

  const img = document.createElement('img');
  img.alt = alt;
  img.loading = 'lazy';

  const swapToUnavailable = () => {
    media.classList.remove('is-skeleton');
    media.classList.add('is-unavailable');
    img.remove();
    const label = document.createElement('span');
    label.className = 'media-state';
    label.textContent = '图片无法访问';
    media.append(label);
  };

  img.addEventListener(
    'load',
    () => {
      media.classList.remove('is-skeleton');
      onLoad?.(img);
    },
    { once: true }
  );
  img.addEventListener('error', swapToUnavailable, { once: true });
  img.src = src;

  media.append(img);
  return media;
};

/* ---------------------------------------------------------------- 状态 */

const renderStatus = (status) => {
  $('stat-library').textContent = status.library.count;
  $('stat-indexed').textContent = status.library.indexed;
  $('stat-pending').textContent = status.library.pending;
  $('stat-stale').textContent = status.library.stale;

  const base = status.library.dir.split(/[\\/]/).filter(Boolean).pop() ?? 'images';
  $('library-dir').textContent = `${base}/`;
  const parts = status.index.file.split(/[\\/]/).filter(Boolean);
  $('index-file').textContent = parts.slice(-2).join('/');
  $('index-count').textContent = status.index.count;
  $('index-built').textContent = formatTime(status.index.builtAt);
  $('index-encoder').textContent = `${status.encoder.id} · ${status.encoder.dim} 维`;

  const note = $('index-note');
  if (!status.index.compatible && status.index.reason === 'missing') {
    note.textContent = '索引尚未生成，点下方按钮生成。';
  } else if (!status.index.compatible) {
    note.textContent = `索引不可用：${status.index.reason}，需要重建。`;
  } else {
    const todo = [];
    if (status.library.pending > 0) todo.push(`${status.library.pending} 张未建索引`);
    if (status.library.stale > 0) todo.push(`${status.library.stale} 张图片已改动`);
    if (status.orphan.length > 0) todo.push(`${status.orphan.length} 条记录待清理`);
    note.textContent = todo.length > 0 ? `${todo.join(' · ')}，重新生成即可同步。` : '索引与图库一致。';
  }
};

const loadStatus = async () => {
  const status = await api('/api/status');
  renderStatus(status);
  return status;
};

/* ---------------------------------------------------------------- 图库 */

const badgeFor = (image) => {
  if (!image.indexed) return { cls: 'is-wait', text: '待建' };
  if (image.stale) return { cls: 'is-stale', text: '需重建' };
  return { cls: 'is-ok', text: '已索引' };
};

const buildTile = (image) => {
  const tile = document.createElement('div');
  tile.className = 'tile';

  const meta = document.createElement('div');
  meta.className = 'tile-meta';
  // 未建索引的图拿不到服务端记录的尺寸，等图片加载完用 naturalWidth/Height 补上
  const writeMeta = (dims) => {
    meta.textContent = `${dims} \u00B7 ${formatBytes(image.bytes)}`;
  };
  writeMeta(image.width && image.height ? `${image.width}×${image.height}` : '\u2014');

  const media = buildMedia(
    `${image.url}?v=${Math.round(new Date(image.mtime).getTime())}`,
    image.file,
    (img) => {
      if (!image.width || !image.height) writeMeta(`${img.naturalWidth}×${img.naturalHeight}`);
    }
  );

  const badge = badgeFor(image);
  const badgeEl = document.createElement('span');
  badgeEl.className = `tile-badge ${badge.cls}`;
  badgeEl.textContent = badge.text;
  media.append(badgeEl);

  const body = document.createElement('div');
  body.className = 'tile-body';

  const name = document.createElement('span');
  name.className = 'tile-name';
  name.textContent = image.file;
  name.title = image.file;

  const actions = document.createElement('div');
  actions.className = 'tile-actions';

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn btn-mini is-danger';
  deleteBtn.textContent = '删除';
  deleteBtn.addEventListener('click', () => armDelete(deleteBtn, image));

  actions.append(deleteBtn);
  body.append(name, meta, actions);
  tile.append(media, body);
  return tile;
};

const renderImages = () => {
  disarmDelete();
  const grid = $('image-grid');
  if (state.images.length === 0) {
    grid.replaceChildren(buildEmpty('暂无图片', '先上传或生成一张'));
    return;
  }
  grid.replaceChildren(...state.images.map(buildTile));
};

const loadImages = async () => {
  const data = await api('/api/images');
  state.images = data.images;
  renderImages();
};

/* 删除确认靠按钮自身的两次点击：首点进入待确认态，再点才真的删除 */
const disarmDelete = () => {
  const armed = state.armed;
  if (!armed) return;
  state.armed = null;
  clearTimeout(armed.timer);
  armed.button.classList.remove('is-armed');
  armed.button.textContent = '删除';
};

const armDelete = (button, image) => {
  if (state.armed?.button === button) {
    removeImage(image);
    return;
  }
  disarmDelete();
  button.classList.add('is-armed');
  button.textContent = '确认删除';
  state.armed = { button, timer: setTimeout(disarmDelete, 4000) };
};

const removeImage = async (image) => {
  disarmDelete();
  try {
    await api(`/api/images/${encodeURIComponent(image.file)}`, { method: 'DELETE' });
    // 已建索引的图在删除时索引条目会被一并摘掉，这一点放在删除结果里说明
    toast(image.indexed ? `已删除 ${image.file}，索引记录同步移除` : `已删除 ${image.file}`);
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  }
};

/* ---------------------------------------------------------------- 上传 */

const uploadFiles = async (files) => {
  const list = Array.from(files ?? []);
  if (list.length === 0) return;

  for (let index = 0; index < list.length; index += 1) {
    const file = list[index];
    try {
      toast(`上传 ${index + 1}/${list.length}：${file.name}`);
      const payload = await shrinkImage(file);
      const form = new FormData();
      form.append('file', payload, payload.name || file.name);
      const saved = await api('/api/images', { method: 'POST', body: form });
      toast(`${saved.file} 已上传，索引需手动生成`);
    } catch (error) {
      toast(`${file.name} 上传失败：${error.message}`, 'err');
    }
  }
  await refresh();
};

/* ---------------------------------------------------------------- 索引 */

const setProgress = (visible, ratio, text) => {
  $('index-progress').classList.toggle('hidden', !visible || state.progressDismissed);
  $('index-bar').style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
  if (text) $('index-text').textContent = text;
};

/* 双击进度区域只影响显示，后台任务照常跑完 */
const dismissProgress = () => {
  state.progressDismissed = true;
  $('index-progress').classList.add('hidden');
};

const PHASE_TEXT = {
  scan: '扫描图库',
  encode: '生成向量',
  reuse: '复用已有向量',
  skip: '跳过',
  done: '完成'
};

const pollIndexProgress = async () => {
  const { job } = await api('/api/index/progress');
  const ratio = job.total > 0 ? job.done / job.total : job.running ? 0.05 : 1;
  const label = PHASE_TEXT[job.phase] ?? job.phase;
  setProgress(true, ratio, `${label} ${job.done}/${job.total}${job.file ? ` · ${job.file}` : ''}`);
  return job;
};

const finishIndex = (job) => {
  if (job.error) {
    setProgress(true, 1, `索引失败：${job.error}`);
    $('index-bar').classList.add('is-error');
    toast(`索引失败：${job.error}`, 'err');
    return;
  }
  const result = job.result;
  if (!result) {
    setProgress(false, 0, '');
    return;
  }
  $('index-bar').classList.remove('is-error');
  setProgress(
    true,
    1,
    `完成 ${result.count} 条 · 新编码 ${result.encoded} · 复用 ${result.reused} · ${result.elapsedMs}ms`
  );
  toast(`索引完成：${result.count} 条`);
};

const waitForIndexFinished = async () => {
  while (true) {
    const job = await pollIndexProgress();
    if (!job.running) {
      finishIndex(job);
      await refresh();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
};

const runIndex = async () => {
  const button = $('index-btn');
  button.disabled = true;
  state.progressDismissed = false;
  setProgress(true, 0, '准备中');
  try {
    const started = await api('/api/index', { method: 'POST' });
    if (!started.running && started.job?.result) {
      finishIndex(started.job);
      return;
    }
    await waitForIndexFinished();
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    button.disabled = false;
  }
};

const resumeIndexProgress = async () => {
  try {
    const { job } = await api('/api/index/progress');
    if (job.running) {
      $('index-btn').disabled = true;
      await waitForIndexFinished();
      $('index-btn').disabled = false;
    }
  } catch {
    // 首屏状态刷新会兜底
  }
};
/* ---------------------------------------------------------- 随机生成测试图 */

/* 三个参数的取值范围必须与 lib/core.js 的 GENERATE_LIMITS 保持一致；
   留空表示交给后端随机生成。 */
const GEN_RULES = {
  seed: { label: '种子', min: 0, max: 4294967295 },
  hue: { label: '色相', min: 0, max: 359 },
  size: { label: '尺寸', min: 64, max: 2048 }
};

const GEN_FIELDS = [
  ['gen-seed', GEN_RULES.seed],
  ['gen-hue', GEN_RULES.hue],
  ['gen-size', GEN_RULES.size]
];

/* ------------------------------------------------------------ 输入校验 */

/** 输入框内是整数且在区间内；留空视为交给后端随机，算合格 */
const isRangedInteger = (id, rule) => {
  const raw = $(id).value.trim();
  if (raw === '') return true;
  const value = Number(raw);
  return Number.isInteger(value) && value >= rule.min && value <= rule.max;
};

/** 盯住一个输入框的合法性：不合格就标浅红，并让对应按钮不可点 */
const markFieldValid = (id, valid) => {
  $(id).classList.toggle('is-invalid', !valid);
};

const readRangedInteger = (id, rule) => {
  const raw = $(id).value.trim();
  if (raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${rule.label}必须是整数`);
  if (value < rule.min || value > rule.max) {
    throw new Error(`${rule.label}需在 ${rule.min}–${rule.max} 之间`);
  }
  return value;
};

const readGenerateOptions = () => ({
  seed: readRangedInteger('gen-seed', GEN_RULES.seed),
  hue: readRangedInteger('gen-hue', GEN_RULES.hue),
  size: readRangedInteger('gen-size', GEN_RULES.size)
});

/** 逐个标记生成参数并同步生成按钮；返回是否全部合格 */
const syncGenerateValidity = () => {
  let invalid = false;
  for (const [id, rule] of GEN_FIELDS) {
    const valid = isRangedInteger(id, rule);
    markFieldValid(id, valid);
    if (!valid) invalid = true;
  }
  state.generateInvalid = invalid;
  $('generate-btn').disabled = invalid || state.generating;
  return !invalid;
};

/** 清空三个生成参数，恢复为全部随机 */
const resetGenerateFields = () => {
  for (const [id] of GEN_FIELDS) $(id).value = '';
  syncGenerateValidity();
};

const generateImage = async () => {
  if (!syncGenerateValidity()) return;
  const button = $('generate-btn');
  state.generating = true;
  button.disabled = true;
  try {
    const options = readGenerateOptions();
    const result = await api('/api/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options)
    });
    toast(`已生成 ${result.file}，索引需手动生成`);
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    state.generating = false;
    syncGenerateValidity();
  }
};

/* ---------------------------------------------------------------- 检索 */

const renderQueryPreview = (file) => {
  const figure = $('query-preview');
  figure.classList.remove('is-unavailable');
  figure.replaceChildren();
  if (!file) {
    const placeholder = document.createElement('span');
    placeholder.className = 'query-placeholder';
    placeholder.textContent = '拖入、选择或粘贴';
    figure.append(placeholder);
    return;
  }
  const img = document.createElement('img');
  img.alt = file.name;
  const objectUrl = URL.createObjectURL(file);
  img.addEventListener('load', () => URL.revokeObjectURL(objectUrl), { once: true });
  img.addEventListener(
    'error',
    () => {
      figure.replaceChildren();
      figure.classList.add('is-unavailable');
      const label = document.createElement('span');
      label.className = 'query-placeholder';
      label.textContent = '图片无法访问';
      figure.append(label);
    },
    { once: true }
  );
  img.src = objectUrl;
  figure.append(img);
};

const INDEX_EMPTY_REASON = { missing: '尚未生成索引' };

/** 后端 reason 可能是 'missing' 这类内部枚举，也可能是已经写好的中文说明 */
const describeIndexEmpty = (result) => {
  const reason = result.reason;
  if (!reason) return '需要先生成索引';
  return INDEX_EMPTY_REASON[reason] ?? reason;
};

const renderResults = (result) => {
  const grid = $('result-grid');

  if (!result) {
    grid.replaceChildren(buildEmpty('暂无结果', '选择或粘贴一张查询图开始检索'));
    return;
  }
  if (result.indexEmpty) {
    grid.replaceChildren(
      buildEmpty('索引为空', describeIndexEmpty(result))
    );
    return;
  }
  if (result.items.length === 0) {
    grid.replaceChildren(buildEmpty('无命中', '降低最低分后重试'));
    return;
  }

  const head = document.createElement('div');
  head.className = 'result-head';
  const parts = [
    `阈值 ${result.threshold}`,
    `候选 ${result.candidates}`,
    `命中 ${result.items.length}`,
    `耗时 ${result.elapsedMs}ms`
  ];
  for (const text of parts) {
    const span = document.createElement('span');
    span.textContent = text;
    head.append(span);
  }
  if (result.items[0]?.weak) {
    const note = document.createElement('span');
    note.className = 'result-weak';
    note.textContent = '当前无命中：无严格大于阈值的结果，仅显示分数相对较高的至多3张';
    head.append(note);
  }

  const tiles = result.items.map((item, index) => {
    const tile = document.createElement('div');
    tile.className = 'tile';

    const media = buildMedia(`${item.url}?v=${Date.now()}`, item.file);

    const rank = document.createElement('span');
    rank.className = 'tile-rank';
    rank.textContent = String(index + 1);

    const score = document.createElement('span');
    score.className = `tile-score${item.weak ? ' is-weak' : ''}`;
    score.textContent = `${Math.round(item.score * 100)}%`;

    media.append(rank, score);

    const body = document.createElement('div');
    body.className = 'tile-body';

    const name = document.createElement('span');
    name.className = 'tile-name';
    name.textContent = item.file;
    name.title = item.file;

    const meta = document.createElement('div');
    meta.className = 'tile-meta';
    const dims = item.width && item.height ? `${item.width}×${item.height}` : '\u2014';
    meta.textContent = `${dims} \u00B7 ${item.score.toFixed(3)}`;

    body.append(name, meta);
    tile.append(media, body);
    return tile;
  });

  grid.replaceChildren(head, ...tiles);
};

const searchWithBlob = async (blob, label) => {
  const form = new FormData();
  form.append('file', blob, label || 'query.jpg');
  // 留空的参数不下发，让服务端用自己的默认值
  const params = new URLSearchParams();
  const { limit, minScore } = state.searchParams;
  if (limit !== '') params.set('limit', limit);
  if (minScore !== '') params.set('minScore', minScore);
  const query = params.toString();
  return api(`/api/search${query ? `?${query}` : ''}`, { method: 'POST', body: form });
};

/* 两个检索参数的范围与后端 SEARCH_DEFAULTS / core.searchImage 的限制对齐。
   留空表示不传，由服务端取默认值。 */
const SEARCH_RULES = {
  limit: { label: '返回上限', min: 1, max: 40, integer: true },
  minScore: { label: '最低阈值', min: 0, max: 1, integer: false }
};

const SEARCH_FIELDS = [
  ['search-limit', SEARCH_RULES.limit],
  ['search-min', SEARCH_RULES.minScore]
];

/** 返回输入框内的合法原文；留空返回空串，表示交给服务端默认值 */
const readRangedNumber = (id, rule) => {
  const raw = $(id).value.trim();
  if (raw === '') return '';
  const value = Number(raw);
  if (!Number.isFinite(value) || (rule.integer && !Number.isInteger(value))) {
    throw new Error(`${rule.label}必须是${rule.integer ? '整数' : '数字'}`);
  }
  if (value < rule.min || value > rule.max) {
    throw new Error(`${rule.label}需在 ${rule.min}–${rule.max} 之间`);
  }
  return raw;
};

const isRangedNumber = (id, rule) => {
  try {
    readRangedNumber(id, rule);
    return true;
  } catch {
    return false;
  }
};

const restoreSearchParams = () => {
  $('search-limit').value = state.searchParams.limit;
  $('search-min').value = state.searchParams.minScore;
};

/** 检索参数不合格时，查询图的入口按钮也一并不可点 */
const syncQueryActions = () => {
  const pick = $('query-pick');
  // label 不是表单控件，:disabled 不生效，靠 aria-disabled 命中禁用样式；
  // 同时摘掉 for，避免禁用态下仍能唤起文件选择
  pick.setAttribute('aria-disabled', state.searchInvalid ? 'true' : 'false');
  if (state.searchInvalid) pick.removeAttribute('for');
  else pick.setAttribute('for', 'query-input');
  $('paste-btn').disabled = state.searchInvalid;
};

/** 逐个标记检索参数并同步按钮；返回是否全部合格 */
const syncSearchValidity = () => {
  let invalid = false;
  for (const [id, rule] of SEARCH_FIELDS) {
    const valid = isRangedNumber(id, rule);
    markFieldValid(id, valid);
    if (!valid) invalid = true;
  }
  state.searchInvalid = invalid;
  syncQueryActions();
  syncResearchButton();
  return !invalid;
};

/** 校验并采用当前输入；不合法就提示并把超范围的值换回上一次通过的取值 */
const commitSearchParams = () => {
  if (!syncSearchValidity()) {
    restoreSearchParams();
    toast('参数超出范围，已恢复为上一次取值', 'err');
    syncSearchValidity();
    return false;
  }
  state.searchParams = {
    limit: readRangedNumber('search-limit', SEARCH_RULES.limit),
    minScore: readRangedNumber('search-min', SEARCH_RULES.minScore)
  };
  return true;
};

const resetSearchParams = () => {
  $('search-limit').value = '';
  $('search-min').value = '';
  state.searchParams = { limit: '', minScore: '' };
  syncSearchValidity();
};

const syncResearchButton = () => {
  $('research-btn').disabled = !state.queryFile || state.searching || state.searchInvalid;
};

const showPendingResults = () => {
  const grid = $('result-grid');
  const box = buildEmpty('检索中', '正在编码并比对索引');
  grid.replaceChildren(box);
};

const searchWithFile = async (file) => {
  // 参数不合格时会恢复上一次取值并提示，随后照恢复后的取值继续检索
  const paramsValid = commitSearchParams();
  state.searching = true;
  syncResearchButton();
  try {
    showPendingResults();
    const payload = await shrinkImage(file);
    const result = await searchWithBlob(payload, payload.name || file.name);
    renderResults(result);
    // 参数被恢复时保留那条提示，避免被结果提示顶掉
    if (result.indexEmpty) toast(describeIndexEmpty(result), 'err');
    else if (paramsValid) toast(`命中 ${result.items.length} 张`);
  } catch (error) {
    renderResults(null);
    toast(error.message, 'err');
  } finally {
    state.searching = false;
    syncResearchButton();
    $('query-input').value = '';
  }
};

/** 改完上限 / 阈值后用同一张查询图再搜一次 */
const research = async () => {
  if ($('research-btn').disabled || !state.queryFile || state.searching) return;
  await searchWithFile(state.queryFile);
};

/* ---------------------------------------------------------------- 剪贴板 */

const CLIPBOARD_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif'
};

const extForMime = (mime) => CLIPBOARD_EXT[mime] ?? (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');

const imageMimeOf = (types) => {
  for (const type of types ?? []) if (type.startsWith('image/')) return type;
  return null;
};

const wrapClipboardBlob = (blob, mime) => new File([blob], `clipboard.${extForMime(mime)}`, { type: mime });

/** 读取系统剪贴板里的第一张图片；不是图片就抛错，交给调用方提示 */
const readClipboardImage = async () => {
  if (!navigator.clipboard?.read) {
    throw new Error('当前浏览器不支持读取剪贴板，请改用选择或拖入');
  }
  let items;
  try {
    items = await navigator.clipboard.read();
  } catch (error) {
    throw new Error(error?.name === 'NotAllowedError' ? '剪贴板读取被拒绝，请授权后重试' : '剪贴板读取失败');
  }
  for (const item of items) {
    const mime = imageMimeOf(item.types);
    if (!mime) continue;
    const blob = await item.getType(mime);
    return wrapClipboardBlob(blob, mime);
  }
  throw new Error('剪贴板里没有图片');
};

/** 键盘粘贴（Ctrl+V）走的是 paste 事件，同步取事件里带的图片 */
const clipboardImageFromEvent = (event) => {
  for (const item of event.clipboardData?.items ?? []) {
    if (item.kind !== 'file') continue;
    const mime = imageMimeOf([item.type]);
    if (!mime) continue;
    const blob = item.getAsFile();
    if (blob) return wrapClipboardBlob(blob, mime);
  }
  return null;
};

const useQueryFile = async (file) => {
  state.queryFile = file;
  renderQueryPreview(file);
  syncResearchButton();
  await searchWithFile(file);
};

const pasteQueryImage = async () => {
  try {
    await useQueryFile(await readClipboardImage());
  } catch (error) {
    toast(error.message, 'err');
  }
};

/* ---------------------------------------------------------------- 导航 */

const switchTab = (name) => {
  if (!TABS.includes(name)) return;
  state.tab = name;
  for (const tab of TABS) {
    $(`panel-${tab}`).hidden = tab !== name;
    const button = $(`tab-${tab}`);
    if (tab === name) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
};

/* ---------------------------------------------------------------- 刷新 */

const refresh = async () => {
  await Promise.all([loadStatus(), loadImages()]);
};

/* ---------------------------------------------------------------- 绑定 */

const bindDropZone = (id, onDrop) => {
  const target = $(id);
  target.addEventListener('dragover', (event) => {
    event.preventDefault();
    target.classList.add('is-drop');
  });
  target.addEventListener('dragleave', () => target.classList.remove('is-drop'));
  target.addEventListener('drop', async (event) => {
    event.preventDefault();
    target.classList.remove('is-drop');
    await onDrop(event.dataTransfer?.files);
  });
};

const bindEvents = () => {
  for (const tab of TABS) {
    $(`tab-${tab}`).addEventListener('click', () => switchTab(tab));
  }

  $('upload-input').addEventListener('change', async (event) => {
    const input = event.target;
    // 先把 FileList 复制成数组：置空 input.value 会同步清空原来的 FileList
    const files = Array.from(input.files ?? []);
    input.value = '';
    await uploadFiles(files);
  });

  $('query-input').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    await useQueryFile(file);
  });

  $('paste-btn').addEventListener('click', pasteQueryImage);
  $('research-btn').addEventListener('click', research);
  $('search-reset').addEventListener('click', resetSearchParams);
  $('gen-reset').addEventListener('click', resetGenerateFields);
  syncResearchButton();

  // 搜索页支持直接 Ctrl+V：粘贴事件自带的图片优先，拿不到再退回读剪贴板
  window.addEventListener('paste', async (event) => {
    if (state.tab !== 'search') return;
    const file = clipboardImageFromEvent(event);
    if (file) {
      event.preventDefault();
      await useQueryFile(file);
      return;
    }
    if (document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
    await pasteQueryImage();
  });

  $('refresh-btn').addEventListener('click', async () => {
    try {
      await refresh();
      toast('已刷新');
    } catch (error) {
      toast(error.message, 'err');
    }
  });

  $('index-btn').addEventListener('click', runIndex);
  $('index-progress').addEventListener('dblclick', dismissProgress);
  $('generate-btn').addEventListener('click', generateImage);

  // 五个参数框实时校验：不合法立刻标浅红并锁住对应按钮
  for (const [id] of GEN_FIELDS) {
    $(id).addEventListener('input', syncGenerateValidity);
    $(id).addEventListener('change', syncGenerateValidity);
  }
  for (const [id] of SEARCH_FIELDS) {
    $(id).addEventListener('input', syncSearchValidity);
    $(id).addEventListener('change', syncSearchValidity);
  }
  syncGenerateValidity();
  syncSearchValidity();

  window.addEventListener('hashchange', () => {
    const next = location.hash.replace('#', '');
    if (next !== state.tab) switchTab(next);
  });

  bindDropZone('image-grid', async (files) => {
    if (files && files.length > 0) await uploadFiles(files);
  });

  bindDropZone('query-preview', async (files) => {
    const file = files?.[0];
    if (!file) return;
    await useQueryFile(file);
  });
};

const boot = async () => {
  bindEvents();
  const fromHash = location.hash.replace('#', '');
  switchTab(TABS.includes(fromHash) ? fromHash : 'library');
  try {
    await refresh();
    await resumeIndexProgress();
  } catch (error) {
    toast(`初始化失败：${error.message}`, 'err');
  }
};

boot();
