# LocalPixSeek 以图搜图

一个零构建、轻量、本地运行的以图搜图服务。

基础逻辑：把图片放进本地文件夹 → 对整幅画面统计特征并一键生成索引 → 用任意图片检索相似图。

## 技术栈

前端：HTML + CSS + JS

后端：Node + sharp

## 启动

```bash
npm i
npm run start
```

打开 <http://127.0.0.1:8617>。

## 目录

```
.
├── lib/core.js        核心：编码 / 索引 / 检索 / 生成测试图；全部算法均在此文件
├── server.js          HTTP 层：静态文件 + JSON API + multipart 解析
├── public/
│   ├── index.html     单页界面，用于交互
│   ├── styles.css
│   └── app.js         前端编排
├── images/            图片库，上传与生成的图片在此处进行本地存储
└── data/index.json    索引文件，在此处本地存储
```

## 其余版本

- [LocalPixSeek-static_web](https://github.com/qzddmyc/LocalPixSeek-static_web)：同一套逻辑的**纯浏览器**实现，不需要 Node 与 `sharp`，存储使用 IndexedDB。
- [LocalPixSeek-go](https://github.com/qzddmyc/LocalPixSeek-go)：基于 Go 语言开发的版本，存储使用 BadgerDB。

说明：上述两份版本，在此仓库的基础上新增了**文搜图**功能。

> 三个项目的关系如下：
> 
> ```mermaid
> flowchart LR
>     A["LocalPixSeek"]
>     B["LocalPixSeek-static_web"]
>     C["LocalPixSeek-go"]
>     A -->|"纯前端化 + 新增文搜图"| B
>     B -->|"使用 Go 语言重构"| C
> ```

## 界面

左侧竖向导航切换三个工作区：

| 分组 | 内容 |
| --- | --- |
| 图片库 | 上传、按种子 / 色相 / 尺寸生成图片、网格浏览、状态标记、删除 |
| 索引 | 一键全量建索引、进度、索引元信息 |
| 以图搜图 | 拖入、选择或粘贴查询图、调整返回上限与最低分、重新搜索、查看命中结果 |

检索参数默认为空值，此时按服务端默认值检索。

生成参数与检索参数都带格式校验：一旦填了非法值，对应输入框变成浅红底，其动作按钮同时置灰禁用并显示禁止光标。检索参数非法时会先回填上一次的合法取值再继续检索。

## 核心函数（`lib/core.js`）

| 函数 | 作用 |
| --- | --- |
| `encodeImage(input)` | 读图（Buffer 或路径）→ 整图 80 维向量 → int8 量化 → base64 |
| `buildIndex(options)` | 扫描 `images/` 全量建索引，按文件签名增量复用已有向量 |
| `upsertIndexEntry(fileName)` | 单张图片写入索引（`deleteLibraryImage` 的反向操作） |
| `deleteLibraryImage(fileName)` | 删图 + 同步摘除索引条目 |
| `searchImage(input, options)` | 查询图编码后与全库做余弦比对，按相对阈值筛选 |
| `generateTestImage(options)` | 生成测试图；`seed` 0–4294967295 整数、`hue` 0–359 整数、`size` 64–2048 整数。`seed` / `hue` 留空则随机，`size` 留空取 512；非整数或越界返回 400 |
| `sampleImage` / `encodeWholeVector` / `cosine` | 采样、向量编码、相似度等底层实现 |

## 算法说明

整图向量共 80 维，分两个 Block：

- **Block A（0–63）**：Lab 空间里 a / b 两个色度轴的直方图，每轴 8 档。`histW` 长度固定为 64，亮度分档后只有 `il = 0` 一档真正写入，`il >= 1` 的槽位会被 TypedArray 静默丢弃，因此 Block A 只反映最低亮度档的颜色分布。
- **Block B（64–79）**：全局统计特征（Lab 各通道均值 / 标准差、饱和度、明暗占比、实心度与纵横比等）。

两个 Block 各自 L2 归一化后按权重合成（`0.35` / `1.4`），整体再归一化一次。存库时按 ±127 量化成 int8 再 base64（80 字节 → 108 字符），读回时重新归一化。

检索时计算余弦相似度，命中条件是 **严格大于** 相对阈值：

$$
\text{threshold} = \max(\text{minScore},\ \text{mean} + 0.6 \times (\max - \text{mean}))
$$

一个都不达标时退化为 top-3 并标记 `weak: true`，便于区分「图库里确实没有相似图」与「阈值定得太高」。

索引里记录编码器指纹 `lab3d-80d-v1`：加载时指纹或维度对不上就判定为不兼容，并提示重建索引，不会拿不可比的向量去算余弦。

## API

所有响应都是 JSON。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/status` | 图库统计、索引元信息、检索默认参数 |
| `GET` | `/api/images` | 图片列表，含 `indexed` / `stale` 标记 |
| `POST` | `/api/images` | multipart 上传，字段名 `file`；只存图不写索引 |
| `DELETE` | `/api/images/:name` | 删除图片并摘除索引条目 |
| `POST` | `/api/index` | 全量重建索引，默认异步并立刻返回 `202`；带 `?wait=1` 时同步等待完成并返回 `200` |
| `GET` | `/api/index/progress` | 索引任务进度，前端每 180ms 轮询一次 |
| `POST` | `/api/search` | 检索。支持 multipart（`file`）或 JSON `{ "image": "<base64>" }`；查询参数 `limit`、`minScore`，不传则用默认值 12 / 0.55 |
| `POST` | `/api/generate` | 生成测试图，只存图不写索引；JSON body 可选：`seed`（0–4294967295 整数）、`hue`（0–359 整数）、`size`（64–2048 整数）；`seed` / `hue` 留空即随机，`size` 留空取 512 |

示例：

```bash
# 上传
curl -F "file=@photo.jpg" http://127.0.0.1:8617/api/images

# 全量建索引并等待完成
curl -X POST "http://127.0.0.1:8617/api/index?wait=1"

# 用图片检索
curl -F "file=@query.jpg" "http://127.0.0.1:8617/api/search?limit=5&minScore=0.6"

# 生成一张测试图（不传 seed / hue 则随机；传参时结果确定）
# 只接受整数：seed 0–4294967295、hue 0–359、size 64–2048，非整数或越界返回 400
curl -X POST -H "content-type: application/json" \
     -d '{"seed":777,"hue":300,"size":512}' \
     http://127.0.0.1:8617/api/generate
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LOCALPIXSEEK_PORT` | `8617` | 监听端口 |
| `LOCALPIXSEEK_HOST` | `127.0.0.1` | 监听地址 |
| `LOCALPIXSEEK_LIBRARY` | `./images` | 图片库目录 |
| `LOCALPIXSEEK_DATA` | `./data` | 索引文件目录 |

## 实现上的取舍

- **零 Web 框架**：只用 `node:http`，multipart 由手写解析，所以除了 `sharp` 之外没有任何运行时依赖。
- **索引写入原子性**：先写 `index.json.tmp` 再 `renameSync`，进程中途被杀不会留下半截 JSON。
- **上传限 30MB、解码限 6400 万像素（`MAX_INPUT_PIXELS = 64 × 1024 × 1024`）**：防止超大图把内存打满。
- **删除图片会同步清索引**：避免索引里留下指向已删除文件的孤立条目。
- **前端上传前先压图**：大于 400KB 的图会在 Canvas 里缩到 ≤1280px 的 JPEG，服务端同样会缩到 256×256，这样省掉大部分传输体积。

## 可调参数

`lib/core.js` 里的相关常量与函数：

- `ENCODER_CONFIG.sample`：采样边长，默认 256
- `VECTOR_DIM`：整图向量维度，默认 80
- `SEARCH_DEFAULTS`：检索默认参数，返回上限默认 12 张，最低分默认 0.55
- `relativeThreshold`：相对阈值的抬升系数，默认 0.6
- `searchImage`：返回条数上限 40 张、弱相关兜底 3 条，均为固定值
