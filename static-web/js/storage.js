/**
 * 图片与索引的存取层（默认 IndexedDB）。
 *
 * 对外只暴露两个对象，用来把「存在哪里、怎么存」和业务逻辑彻底隔开：
 * - `images`：图库。图片以「内容哈希」为主键寻址，文件名只是附带信息；
 * - `index`：索引文档，整份读写。
 *
 * 图片 id 的约定（见 `hashBlob`）：
 * - 取图片字节的 SHA-1，40 位小写十六进制，同一份字节永远得到同一个 id；
 * - 它就是 `images` / `blobs` 两个 store 的主键，同时写进索引条目的 `id`，
 *   因此「这张图有没有存过」只查 id，与外部传入的文件名、时间、来源都无关；
 * - 文件名不参与寻址，仅用于展示与排序，重名时加哈希前缀区分。
 *
 * 换成别的后端（OPFS、远端接口、IPFS、内存）时只需重写这两个对象的实现，
 * core.js 与页面代码都不用动：外界只调方法，不关心数据落在哪。
 *
 * 约定：
 * - 所有方法入参都是一个 object，返回值也是一个 object；
 * - 写入类方法统一带 `ok: 1 | 0`，失败时附 `error` 文案。
 */

/** 库名；换后端时可以整个忽略 */
const DB_NAME = 'localpixseek';

/** 库版本；结构变了就改这个数字，版本对不上的库会被整体重建 */
const DB_VERSION = 2;

const STORES = {
  images: 'images',
  blobs: 'blobs',
  index: 'index'
};

/** 图片表的唯一索引：同名图片只允许一条记录，靠后缀区分 */
const BY_NAME = 'byName';

/** 索引文档的单例主键 */
const INDEX_KEY = 'index';

/** 界面上展示的存储位置，由两个对象各自提供 */
const LABELS = {
  images: 'IndexedDB/images',
  index: 'IndexedDB/index'
};

/** 已知图片扩展名，用于把「名字」拆成「主干 + 后缀」 */
const KNOWN_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.tif', '.tiff'];

const errorText = (error) => (error instanceof Error ? error.message : String(error));

const fail = (error, extra = {}) => ({ ok: 0, error: errorText(error), ...extra });

/* ------------------------------------------------------------------ 工具 */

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

/** 内容哈希：优先 WebCrypto 的 SHA-1，非安全上下文退回字节级 FNV */
const hashBlob = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-1', bytes);
    return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
  }
  const a = fnv1a(String(bytes.length));
  let b = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index += 1) {
    b ^= bytes[index];
    b = Math.imul(b, 0x01000193) >>> 0;
  }
  return `${hex8(a)}${hex8(b)}${hex8(a ^ b)}${hex8(b >>> 7)}${hex8(a + b)}`.slice(0, 40);
};

/** 文件名消毒：只取 basename，去掉路径分隔符与可疑字符 */
const sanitizeName = (input, fallback = 'image') => {
  const base = String(input ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\\:<>"|?*\u0000-\u001f]/g, '_').trim();
  return (cleaned.length === 0 ? fallback : cleaned).slice(0, 160);
};

/** 把名字拆成主干与后缀；后缀只在已知图片类型时才算数 */
const splitName = (name) => {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { stem: name, ext: '' };
  const ext = name.slice(dot).toLowerCase();
  if (!KNOWN_EXTENSIONS.includes(ext)) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext };
};

/** 同名冲突时依次尝试的候选名：原名 → 原名-哈希前缀 → 原名-哈希前缀-2..8 */
const candidateNames = (name, id) => {
  const { stem, ext } = splitName(sanitizeName(name));
  const base = (stem || 'image').slice(0, 120);
  const names = [`${base}${ext}`];
  const tag = id.slice(0, 8);
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    names.push(`${base}-${tag}${attempt > 1 ? `-${attempt}` : ''}${ext}`);
  }
  return names;
};

const isNameConflict = (error) =>
  Boolean(error) && (error.name === 'ConstraintError' || String(error.message ?? '').includes('ConstraintError'));

/* ------------------------------------------------------------- 数据库句柄 */

let dbPromise = null;

const openDatabase = () => {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('当前环境不支持 IndexedDB，请改用本地静态服务器打开页面'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      upgradeDatabase(request.result);
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'));
    request.onblocked = () => reject(new Error('IndexedDB 被其他页面占用，请关闭其他标签页后重试'));
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
};

/**
 * 建库：一次建出三个 store 的结构。
 *
 * 结构完全由 `DB_VERSION` 决定，打开时库结构与版本对不上就整体重建，不读取任何既有内容。
 */
const createStores = (db) => {
  const imageStore = db.createObjectStore(STORES.images, { keyPath: 'id' });
  imageStore.createIndex(BY_NAME, 'name', { unique: true });
  db.createObjectStore(STORES.blobs, { keyPath: 'id' });
  db.createObjectStore(STORES.index, { keyPath: 'id' });
};

const upgradeDatabase = (db) => {
  for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
  createStores(db);
};

/**
 * 跑一个事务，等到 `oncomplete` 才认成功 —— 只看请求回调会把「还没提交」当成「已经写好」。
 *
 * @param {string[]} names 涉及的 store
 * @param {'readonly'|'readwrite'} mode
 * @param {(tx: IDBTransaction, box: { value: any }) => void} run 在里面发请求，把结果塞进 box
 */
const withTransaction = async (names, mode, run) => {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(names, mode);
    } catch (error) {
      reject(error);
      return;
    }
    const box = { value: null };
    let settled = false;
    const settleFail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve(box.value);
    };
    // error 事件自请求冒泡到事务；此时 tx.error 还没赋值，真正的原因在 event.target.error 上
    tx.onerror = (event) => settleFail(event?.target?.error ?? tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => settleFail(tx.error ?? new Error('IndexedDB 事务被中止'));
    try {
      run(tx, box);
    } catch (error) {
      settleFail(error);
      try {
        tx.abort();
      } catch {
        // 事务已经结束，忽略重复 abort
      }
    }
  });
};

/* ------------------------------------------------------- 底层读写（内部） */

const normalizeMeta = (record) => ({
  id: record.id,
  name: record.name,
  bytes: Number(record.bytes ?? 0),
  mtimeMs: Number(record.mtimeMs ?? 0),
  format: record.format ?? null,
  addedAt: record.addedAt ?? null
});

const readAllMetas = async () => {
  const metas = await withTransaction([STORES.images], 'readonly', (tx, box) => {
    const request = tx.objectStore(STORES.images).getAll();
    request.onsuccess = () => {
      box.value = request.result ?? [];
    };
  });
  return metas.map(normalizeMeta);
};

const readMeta = async (id) => {
  const record = await withTransaction([STORES.images], 'readonly', (tx, box) => {
    const request = tx.objectStore(STORES.images).get(id);
    request.onsuccess = () => {
      box.value = request.result ?? null;
    };
  });
  return record ? normalizeMeta(record) : null;
};

const readBlob = async (id) => {
  const value = await withTransaction([STORES.blobs], 'readonly', (tx, box) => {
    const request = tx.objectStore(STORES.blobs).get(id);
    request.onsuccess = () => {
      box.value = request.result?.blob ?? null;
    };
  });
  return value ?? null;
};

/* ---------------------------------------------------------------- 图片 */

/** id → objectURL 缓存；内容哈希当键，图片内容不会变，所以地址永远有效 */
const urlCache = new Map();

const forgetUrl = (id) => {
  const url = urlCache.get(id);
  if (!url) return;
  URL.revokeObjectURL(url);
  urlCache.delete(id);
};

/**
 * 图库对象：外界只通过它增删查，不知道底下是 IndexedDB 还是别的什么。
 *
 * 主键 `id` 就是图片内容的哈希，因此：
 * - 同一张图不管传进来几次、叫什么名字，都只会存一份；
 * - 判断「是否已存在」只看哈希，与文件名无关。
 */
const images = {
  /** 界面上展示的存储位置 */
  label: LABELS.images,

  /**
   * 存一张图。
   *
   * @param {{blob: Blob, name?: string, format?: string, mtimeMs?: number}} [options]
   * @returns {Promise<{ok: 0|1, exists: boolean, reused: boolean, id: string, name: string, bytes: number, format: string|null, error?: string}>}
   */
  async add({ blob, name, format = null, mtimeMs } = {}) {
    try {
      if (!blob || typeof blob.arrayBuffer !== 'function') throw new Error('缺少图片数据');
      const id = await hashBlob(blob);
      const bytes = Number(blob.size ?? 0);
      const stamp = Number(mtimeMs ?? blob.lastModified ?? 0) || Date.now();

      const existing = await readMeta(id);
      if (existing) {
        return {
          ok: 1,
          exists: true,
          reused: true,
          id,
          name: existing.name,
          bytes: existing.bytes,
          format: existing.format
        };
      }

      let lastError = null;
      for (const candidate of candidateNames(name, id)) {
        try {
          await withTransaction([STORES.images, STORES.blobs], 'readwrite', (tx) => {
            tx.objectStore(STORES.images).put({
              id,
              name: candidate,
              bytes,
              mtimeMs: stamp,
              format,
              addedAt: new Date().toISOString()
            });
            tx.objectStore(STORES.blobs).put({ id, blob });
          });
          forgetUrl(id);
          return { ok: 1, exists: false, reused: false, id, name: candidate, bytes, format };
        } catch (error) {
          // 同名冲突 → 换一个候选名再试；其他错误直接抛出去
          if (!isNameConflict(error)) throw error;
          lastError = error;
        }
      }
      throw lastError ?? new Error('文件名冲突过多，请换一个名字再试');
    } catch (error) {
      return fail(error, { exists: false, reused: false, id: null, name: null, bytes: 0, format: null });
    }
  },

  /**
   * 图库清单（不含字节，列图时不把每张图都读进内存）。
   *
   * @returns {Promise<{ok: 0|1, images: Array<{id: string, name: string, bytes: number, mtimeMs: number, format: string|null, addedAt: string|null}>}>}
   */
  async list() {
    try {
      const metas = (await readAllMetas()).sort((a, b) => a.name.localeCompare(b.name));
      return { ok: 1, images: metas };
    } catch (error) {
      return fail(error, { images: [] });
    }
  },

  /**
   * 按哈希判断图片是否已存在，不需要读出字节。
   *
   * @param {{id?: string, hash?: string}} [options]
   */
  async has({ id, hash } = {}) {
    const key = id ?? hash;
    try {
      if (!key) throw new Error('缺少图片 id');
      const meta = await readMeta(key);
      return { ok: 1, exists: Boolean(meta), id: key, name: meta?.name ?? null };
    } catch (error) {
      return fail(error, { exists: false, id: key ?? null, name: null });
    }
  },

  /**
   * 取一张图（元信息 + 可选字节）。
   *
   * @param {{id: string, withBlob?: boolean}} [options]
   */
  async get({ id, withBlob = false } = {}) {
    try {
      if (!id) throw new Error('缺少图片 id');
      const meta = await readMeta(id);
      if (!meta) return { ok: 1, exists: false, image: null };
      const blob = withBlob ? await readBlob(id) : null;
      if (withBlob && !blob) return { ok: 1, exists: false, image: null };
      return { ok: 1, exists: true, image: { ...meta, blob } };
    } catch (error) {
      return fail(error, { exists: false, image: null });
    }
  },

  /** 只取字节 */
  async getBlob({ id } = {}) {
    try {
      if (!id) throw new Error('缺少图片 id');
      const blob = await readBlob(id);
      return { ok: 1, id, exists: Boolean(blob), blob };
    } catch (error) {
      return fail(error, { id: id ?? null, exists: false, blob: null });
    }
  },

  /** 删一张图；元信息与字节同事务删除，并回收它的 objectURL */
  async remove({ id } = {}) {
    try {
      if (!id) throw new Error('缺少图片 id');
      const meta = await readMeta(id);
      if (!meta) return { ok: 1, removed: false, id, name: null };
      await withTransaction([STORES.images, STORES.blobs], 'readwrite', (tx) => {
        tx.objectStore(STORES.images).delete(id);
        tx.objectStore(STORES.blobs).delete(id);
      });
      forgetUrl(id);
      return { ok: 1, removed: true, id, name: meta.name };
    } catch (error) {
      return fail(error, { removed: false, id: id ?? null, name: null });
    }
  },

  /** 清空图库 */
  async clear() {
    try {
      const before = (await readAllMetas()).length;
      await withTransaction([STORES.images, STORES.blobs], 'readwrite', (tx) => {
        tx.objectStore(STORES.images).clear();
        tx.objectStore(STORES.blobs).clear();
      });
      for (const id of [...urlCache.keys()]) forgetUrl(id);
      return { ok: 1, removed: before };
    } catch (error) {
      return fail(error, { removed: 0 });
    }
  },

  /**
   * 拿到可访问的图片地址（objectURL，内部缓存）。
   *
   * @param {{id: string}} [options]
   * @returns {Promise<{ok: 0|1, url: string|null}>}
   */
  async resolveUrl({ id } = {}) {
    try {
      if (!id) throw new Error('缺少图片 id');
      const cached = urlCache.get(id);
      if (cached) return { ok: 1, url: cached };
      const blob = await readBlob(id);
      if (!blob) return { ok: 1, url: null };
      const url = URL.createObjectURL(blob);
      urlCache.set(id, url);
      return { ok: 1, url };
    } catch (error) {
      return fail(error, { url: null });
    }
  },

  /** 回收单张图的地址 */
  releaseUrl({ id } = {}) {
    try {
      forgetUrl(id);
      return { ok: 1 };
    } catch (error) {
      return fail(error);
    }
  },

  /** 回收全部地址（清库或卸载页面时调用） */
  releaseAll() {
    try {
      for (const id of [...urlCache.keys()]) forgetUrl(id);
      return { ok: 1 };
    } catch (error) {
      return fail(error);
    }
  }
};

/* ---------------------------------------------------------------- 索引 */

/** 索引对象：整份文档读写，外界不关心它落在哪 */
const index = {
  /** 界面上展示的存储位置 */
  label: LABELS.index,

  /** @returns {Promise<{ok: 0|1, exists: boolean, value: object|null, savedAt: number|null, error?: string}>} */
  async read() {
    try {
      const record = await withTransaction([STORES.index], 'readonly', (tx, box) => {
        const request = tx.objectStore(STORES.index).get(INDEX_KEY);
        request.onsuccess = () => {
          box.value = request.result ?? null;
        };
      });
      if (!record) return { ok: 1, exists: false, value: null, savedAt: null };
      return { ok: 1, exists: true, value: record.value ?? null, savedAt: record.savedAt ?? null };
    } catch (error) {
      return fail(error, { exists: false, value: null, savedAt: null });
    }
  },

  /**
   * 整份写入。
   *
   * @param {{value: object}} [options]
   * @returns {Promise<{ok: 0|1, savedAt: number|null, count: number, error?: string}>}
   */
  async write({ value } = {}) {
    let savedAt = null;
    try {
      if (!value || typeof value !== 'object') throw new Error('索引内容必须是对象');
      savedAt = Date.now();
      await withTransaction([STORES.index], 'readwrite', (tx) => {
        tx.objectStore(STORES.index).put({ id: INDEX_KEY, value, savedAt });
      });
      return { ok: 1, savedAt, count: value.count ?? value.entries?.length ?? 0 };
    } catch (error) {
      return fail(error, { savedAt, count: 0 });
    }
  },

  /** 删除索引文档 */
  async clear() {
    try {
      await withTransaction([STORES.index], 'readwrite', (tx) => {
        tx.objectStore(STORES.index).delete(INDEX_KEY);
      });
      return { ok: 1, removed: true };
    } catch (error) {
      return fail(error, { removed: false });
    }
  }
};

const storage = { images, index };

export default storage;
export { images, index };
