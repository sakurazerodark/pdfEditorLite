# AGENTS.md

本文件用于指导后续编码代理在本仓库中工作。请优先遵循这里的项目边界、协同架构、当前状态和验证要求。

## 文档管理原则

- 项目需求、当前状态、检查清单、近期 TODO 统一维护在 `AGENTS.md`。
- 如果发现代码与本文冲突，以当前代码为准；先更新本文，再继续开发。
- 完成一个功能、优化或可验证闭环后，应按项目流程提交到 Git。
- 不要顺手修改 `README.md` 的编码或内容，除非用户明确要求。
- 不要提交 `dist/`、临时 PDF、OCR 输出、本地缓存、服务端 `.data/`、`__pycache__/` 等生成物。

## 项目定位

这是一个前后端协同的轻量 PDF 编辑器实验项目。后续开发不再把 H5 视为完整 PDF 处理引擎，而是按以下职责分工推进：

- `uniapp-h5/`：主编辑器，基于 Vue 3 + Vite。负责文件预览、编辑交互、轻量编辑元数据、任务发起和结果展示。
- `pdf-service/`：FastAPI 后端服务。负责文档上传、草稿、导出、OCR、下载 URL、任务状态和后续重型 PDF 操作。
- `uniapp-mp/`：uni-app 小程序壳。负责选择文件、上传文件、打开 H5、接收轻量状态消息。
- `miniprogram/`：较早期的原生微信小程序壳。当前已改为上传 PDF 后只把 `documentId` 传给 H5。

纯前端方案的边界已经明确：大 PDF 内存压力高、小程序 WebView/Base64 传输容易超时、中文/CJK 字体导出不稳定、OCR 和导出任务过重。后续所有生产级 PDF 处理都应逐步迁移到 `pdf-service`。

## 当前实现状态

### 已完成

- 小程序壳不再通过 Base64/hash/WebView message 传整份 PDF，改为 `POST /documents` 上传后传 `documentId`。
- H5 已拒绝旧的 `pdf_data_chunk` hash 传输。
- H5 的 `currentPdfBytes`、`currentPdfDocument`、tab bytes 已移入 `pdfRuntimeStore.js`，避免进入 Vue 深层响应式状态。
- H5 导出链路已优先走后端：
  - 本地 PDF 导出前会先上传到 `/documents`。
  - 然后调用 `/documents/{id}/export`，轮询 `/jobs/{id}`，再获取下载 URL。
  - 后端 export job 已创建独立导出文档 ID 和下载 URL，并已用 PyMuPDF 应用 `editAreas` 文本绘制。
  - 后端导出已应用画笔/高亮/下划线批注、更新已有 AcroForm 字段值，并绘制新建表单字段。
  - `options.flatten` 已通过 PyMuPDF bake 扁平化 PDF 批注和表单控件；H5 导出会按当前页 viewport 发送 PDF 坐标。
  - `editAreas` 导出已支持通过 `PDF_SERVICE_CJK_FONT` 或常见系统字体自动嵌入中文/CJK 字体。
  - H5 创建、拖拽、缩放、粘贴编辑区/表单字段时，会使用当前页 `viewport.convertToPdfPoint(...)` 生成 PDF 坐标元数据。
  - 编辑文字区会保存 `originalPdfX/originalPdfY/originalPdfW/originalPdfH`，后端白底遮罩按原选区绘制，不随用户后续缩放改变。
  - 前端 `pdf-lib` 导出只作为后端失败时的实验 fallback。
- H5 草稿链路已分流：
  - 有 `documentId` 的文档保存到 `/documents/{id}/draft`，只发送结构化编辑元数据。
  - 后端草稿可通过 `/documents/{id}/drafts` 查询摘要，通过 `/documents/{id}/draft` 删除。
  - `DraftModal.vue` 会展示当前后端文档草稿，并在恢复时只应用结构化 edits。
  - 无 `documentId` 的本地旧草稿仍保留 IndexedDB + bytes fallback。
  - 打开 `?documentId=...` 文档时会尝试读取 `/documents/{id}/draft` 并恢复 edits。
- H5 全文 OCR 和局部 OCR 已优先走后端 `/documents/{id}/ocr` job。
  - 全文 OCR 成功后拉取 OCR 后 PDF 并重新渲染。
  - 局部 OCR 使用 `viewport.convertToPdfPoint(...)` 发送 PDF 坐标矩形。
  - 后端失败或无后端文档时保留前端 Tesseract fallback。
- `renderPdfFromBytes` 已改为页面虚拟渲染：
  - 所有 `.page-wrapper[data-page-num]` 仍作为轻量占位保留。
  - canvas/text/form/annotation 层只在视口附近渲染。
  - 离屏页会取消 render task、清理 canvas 和 DOM。
- `pdf-service/` 已提供本地开发 API 骨架、OpenAPI 契约、草稿摘要/删除接口和 smoke tests。

- StorageBackend 已抽象为 Protocol，本地文件与 S3 兼容存储均支持对象列表；S3 通过 PDF_SERVICE_STORAGE_BACKEND=s3 配置。
- 导出和 OCR job 已使用进程内线程池并持久化 queued、running、succeeded、failed 状态；失败详情保存在 job 的 error 字段。
- 后端 OCR 已接入 OCRmyPDF/Tesseract 命令行引擎选择：全文优先 OCRmyPDF，Tesseract 可作为全文 fallback；局部 OCR 使用 Tesseract 和 PDF 坐标区域。能力响应同时提供 `ocrFull`、`ocrRegion`、`ocrEngines`，缺失引擎不可重试，执行超时可重试。
- 页面结构操作已迁移到后端：插入、删除、旋转、重排、合并、拆分均返回结果文档和页码映射；H5 通过后端 API 执行并映射批注、表单字段和编辑区。
- 页面操作 merge/split 已补充 AcroForm widget 保留和编辑映射回归测试；本地存储写入使用唯一临时文件和 fsync，S3 配置缓存按连接参数隔离，RQ 入队前检查 Redis 可达性，worker 可恢复已有结果文档。
- job 支持可选 stale lease 恢复：配置 `PDF_SERVICE_JOB_STALE_SECONDS` 后，running worker 持续写入 `heartbeatAt`；`GET /jobs/{id}` 会将无心跳的 queued/running 任务幂等标记为 `failed`、`retryable=true`，默认关闭以避免误判正常长 OCR。
- `/documents/{id}/file` 始终通过 API 流式读取 PDF；`/documents/{id}/download` 在 S3 且 `PDF_SERVICE_S3_PRESIGN_SECONDS>0` 时返回短期 presigned URL，签名失败时回退服务 URL。
- H5 的前端 OCR/pdf-lib 仅在 `window.__PDF_OFFLINE_MODE__ === true` 时启用；离线产物会标记为本地实验版本并阻止继续提交后端任务。
- 后端已支持跨文档草稿搜索、分页、单条/批量删除；列表只返回名称、时间和编辑数量等摘要，H5 草稿弹窗可恢复远端文档。

### 仍未完成

- OCR 引擎由系统提供：当前开发环境未安装 Tesseract/OCRmyPDF，缺少引擎时任务会明确进入 failed；部署环境仍需安装引擎及语言数据并执行真实 PDF 集成验证。
- 默认导出/OCR/page-operation worker 使用进程内线程池；可通过 PDF_SERVICE_JOB_BACKEND=rq、PDF_SERVICE_REDIS_URL 和可选 PDF_SERVICE_RQ_QUEUE 切换到 RQ/Redis。页面操作主服务已通过共享 job 异步执行，独立 router 测试模式仍保留同步兼容路径。stale heartbeat 恢复已实现，但生产 RQ/Redis 的断电恢复、重投递和租约参数仍需验证。
- 页面操作的 AcroForm 控件保留、跨文档合并后的表单行为、旋转/CropBox/异尺寸页面等边界仍需补充验证。
- S3 兼容存储、presigned URL 和服务端回退实现已完成，但尚未对真实云端兼容存储验证凭证、生命周期、临时文件、签名过期和故障恢复策略。
- requestId 幂等查找与失败重试已在单进程内串行化；多实例生产部署仍需用 Redis/数据库唯一约束或分布式锁保证 `(documentId, kind, requestId)` 不重复创建。
- stale lease 轮询已通过内部 `leaseToken` CAS 阻止迟到 worker 覆盖 stale 或重试后的状态；每次重试还会生成新的内部 `deliveryToken`，拒绝旧队列投递。多实例生产仍需在共享存储中验证原子 CAS 与唯一约束。
- 文档和草稿还没有用户身份隔离；当前跨文档草稿列表/搜索/批量删除是全局范围，生产环境需先接入身份与授权约束。

## 协同架构原则

1. `uniapp-h5` 是编辑 UI，不是生产级 PDF 引擎。
2. `pdf-service` 是前后端契约中心，API 以 OpenAPI 为准，H5 的 `backendApi.js` 必须兼容该契约。
3. 小程序只作为入口壳，负责选文件、上传、登录、支付、分享、打开 H5 等能力。
4. 大 PDF 不应长期保存在前端响应式状态中。生产环境应使用对象存储或后端临时存储，前端只传递 `documentId`、`fileId` 或签名 URL。
5. 草稿应保存为结构化编辑元数据，而不是重复保存整份 PDF 二进制。
6. 导出、OCR、页面结构性操作应通过 job 模型协同，前端只发起任务、轮询状态、下载结果。

推荐后端技术栈：

- FastAPI：HTTP API 和 OpenAPI 契约
- PyMuPDF：PDF 页面处理、绘制文本、绘制批注、坐标转换辅助。当前已作为后端依赖使用。
- qpdf：PDF 结构修复、优化、线性化
- OCRmyPDF/Tesseract 或云 OCR：OCR 任务
- Redis + Celery/RQ/Arq：长任务队列
- OSS/COS/S3 兼容对象存储：生产文件存储

## 开发命令

在对应子项目目录中执行命令。

### H5 编辑器

```bash
cd uniapp-h5
npm install
npm run dev
npm run build
```

H5 默认连接 `http://localhost:8000`。如需切换后端：

```bash
set VITE_PDF_API_BASE_URL=http://localhost:8000
npm run dev
```

环境变量模板见 `uniapp-h5/.env.example`。

### PDF 后端服务

```bash
cd pdf-service
uv sync --extra dev --extra s3
uv run uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
uv run pytest
```

如需指定中文/CJK 导出字体：

```bash
set PDF_SERVICE_CJK_FONT=C:\Windows\Fonts\NotoSansSC-VF.ttf
```

后端契约入口：

- `GET /health`
- `GET /openapi.json`
- 浏览器打开 `http://localhost:8000/docs`

### 本地前后端联调

从仓库根目录可用 PowerShell 同时启动后端和 H5：

```powershell
.\scripts\dev.ps1
```

默认地址：

- H5: `http://localhost:5173`
- PDF service: `http://localhost:8000`
- OpenAPI docs: `http://localhost:8000/docs`

### uni-app 小程序壳

```bash
cd uniapp-mp
npm install
npm run dev:mp-weixin
npm run build:mp-weixin
```

## 前端边界

修改 `uniapp-h5` 时请遵守：

- `pdf.js` 主要负责预览和渲染，不要把它当完整 PDF 编辑引擎。
- 不要把 `Uint8Array`、`PDFDocumentProxy`、canvas 对象、大型二进制对象放入 Vue 深层响应式状态。
- 大对象优先使用 `shallowRef`、`markRaw`、普通模块级变量或显式缓存。
- 禁止通过 URL hash、query、WebView message、Base64 分片 IPC 传输大 PDF。
- 小程序集成应先上传文件，再把轻量的 `documentId`、`fileId` 或 URL 传给 H5。
- 不要把前端 `pdf-lib` 导出视为生产级中文/复杂 PDF 方案；它只能作为实验 fallback。
- H5 与后端交互必须集中在 `uniapp-h5/src/utils/backendApi.js` 或明确的 API adapter 中。
- 发起后端文档打开、导出、OCR 等强依赖后端的流程前，应先通过 `assertBackendReady()` 或等价逻辑做健康检查并给出明确错误。
- 修改坐标转换、导出、历史记录、文件加载时，应补充小而聚焦的测试或验证脚本。

## 后端边界

修改 `pdf-service` 时请遵守：

- 当前 `.data/` 仅用于本地开发，禁止提交。
- API 响应字段要兼容 `uniapp-h5/src/utils/backendApi.js`：
  - 文档 ID 可返回 `id`、`documentId` 或 `fileId`。
  - 文档读取 URL 优先返回 `readUrl`。
  - 下载 URL 可返回 `downloadUrl`、`url` 或 `signedDownloadUrl`。
  - job ID 可返回 `jobId` 或 `id`。
  - job 成功状态应为 `succeeded`、`success`、`completed` 或 `done` 之一。
- `/documents/{id}/draft` 的 payload 应以结构化 edits 为核心，不应要求前端重复提交 PDF bytes。
- /documents/{id}/export 和 /documents/{id}/ocr 已接入后端处理代码及 job 状态；OCR 运行依赖 Tesseract/OCRmyPDF 系统命令。页面结构操作由后端 /page-operations 路由处理。
- 后续引入 PyMuPDF、qpdf、OCRmyPDF、队列或对象存储时，应先保持 API 兼容，再替换内部实现。
- 修改请求/响应结构时，必须同步更新 OpenAPI response/request models、`pdf-service/tests/test_api.py` 和 H5 API helper。

## 当前后端 API 契约

GET /health
POST /documents：上传 PDF，返回 DocumentMetadata 和 readUrl。
GET /documents/{id}：获取 DocumentMetadata 和 readUrl。
GET /documents/{id}/file：返回 PDF 文件内容，供 H5 fetch bytes。

POST /documents/{id}/draft：保存结构化编辑元数据 JSON。
GET /documents/{id}/draft：读取编辑元数据；未保存时返回 404。
DELETE /documents/{id}/draft：幂等删除该文档草稿。
GET /documents/{id}/drafts：返回该文档的草稿摘要列表，目前最多 1 条。
GET /drafts?q={query}&offset={n}&limit={n}：跨文档搜索并分页返回安全摘要。
DELETE /drafts/{document_id}：删除单个文档草稿。
POST /drafts/bulk-delete：批量删除草稿，payload 为 documentIds。

POST /documents/{id}/export：创建导出任务，worker 更新 queued/running/succeeded/failed 状态。
POST /documents/{id}/ocr：创建全文或局部 OCR 任务。
POST /documents/{id}/page-operations：执行 insert/delete/rotate/reorder/merge/split 并返回结果文档及页码映射。

RQ worker：uv run --extra rq rq worker pdf-service（在 pdf-service 目录执行）。
GET /jobs/{id}：查询导出/OCR/page-operation 任务状态及结果字段。
GET /documents/{id}/download：获取下载 URL JSON；S3 且 `PDF_SERVICE_S3_PRESIGN_SECONDS>0` 时优先返回短期 presigned URL，签名失败回退服务 URL。

导出、OCR 和页面结构操作请求以结构化编辑元数据为核心；前端通过轻量 documentId 发起任务并获取结果。

## 推荐重构顺序

阶段 A/B（入口上传、文档版本字段、后端结果生成唯一入口）和阶段 C 的页面操作异步 job、stale heartbeat 恢复、流式文件读取已完成并通过 H5 build 与后端契约测试；生产队列恢复、OCR 环境、真实 S3 和边界验证仍未完成。后续按以下顺序收尾：

1. 在生产环境启用 RQ/Redis 或其他可恢复队列，并让页面操作任务异步执行；本地开发可继续使用默认 thread 后端。
2. 在装有 OCRmyPDF/Tesseract 的目标环境验证全文/局部 OCR、中文语言包、超时和失败恢复。
3. 补齐导出及页面操作边界测试：旋转/CropBox、异尺寸页面、表单控件、CJK 文本及合并/拆分后的内容映射。
4. 接入用户身份与权限，按用户隔离文档及跨文档草稿的列表、搜索和删除。
5. 主文件职责拆分已完成；后续修改应进入对应 feature/API/service 模块，不再向兼容入口堆积业务实现。
6. 在目标 S3 兼容服务验证存储、生命周期、清理和故障处理策略。

## PDF 坐标注意事项

PDF 坐标通常以页面左下角为原点；浏览器/canvas 坐标通常以左上角为原点。修改元素定位、导出和绘制逻辑时：

- 优先使用 `pdf.js` 的 `viewport.convertToPdfPoint(...)`。
- 编辑区和表单字段的 `pdfX/pdfY/pdfW/pdfH` 应由当前页 viewport 计算，不要重新引入固定 `scale=1.5` 作为主路径。
- 测试旋转页面。
- 测试不同缩放比例。
- 测试同一文档中页面尺寸不一致的情况。
- 不要硬编码固定缩放比例作为长期方案。
- 局部 OCR 已使用 `viewport.convertToPdfPoint(...)` 生成 `rectPdf`，后端实现应按 PDF 坐标解释。

## 小程序原则

小程序不应承担核心编辑流程。它应该只负责：

- 选择或接收 PDF 文件
- 上传文件
- 获取 `documentId`、`fileId` 或签名 URL
- 打开 H5 编辑器
- 必要时接收 H5 的轻量状态消息，例如下载 URL

应避免：

- 传输整份 PDF 的 Base64
- 高频 WebView 消息传递大 payload
- 在小程序运行时内执行 OCR 或 PDF 导出

## 验证清单

PDF 相关改动完成前，至少确认：

- 被修改的前端项目 `npm run build` 通过。
- 被修改的后端服务至少 `python -m compileall pdf-service` 通过；安装依赖后应运行 `pytest`。
- 后端 API 契约变更时，同步检查 `GET /openapi.json`、`uniapp-h5/src/utils/backendApi.js` 和 `pdf-service/tests/test_api.py`。
- 小 PDF 可以正常打开。
- 导出链路没有破坏现有基础功能。
- 虚拟渲染改动后，多页 PDF 不会一次性渲染所有页面内容。
- 中文文本不会在目标导出路径中静默丢失；真实后端导出实现必须覆盖 CJK 测试。
- 大文件没有通过小程序 WebView 消息传输。
- 关闭、切换文档后，render task、canvas 引用和大对象缓存能释放。

## 已知风险点

- `uniapp-h5/src/utils/pdfManager.js` 已改为 controller 装配及兼容导出入口；DOM 交互已迁移至 `src/features/`。页面释放、监听器清理及文档切换仍需沿用既有生命周期约束，不能因拆分而放松。
- `pdf-service` 导出已应用编辑区、批注和表单值并支持扁平化；OCR 已接入 OCRmyPDF/Tesseract 命令行但依赖部署环境；页面操作主服务已迁移到共享异步 job，并具备可选 stale heartbeat 恢复，仍需补齐边界验证。
- 前端 OCR 和前端 `pdf-lib` 导出仍保留为 fallback；按新的协同设计，二者只能用于显式离线实验模式，不应作为后端失败时的静默生产回退。
- 当前 `README.md` 在本地显示存在乱码。除非用户明确要求修复文档编码，否则不要顺手改 README。

## 2026-10-03 协同设计校正

现有代码已经接通上传、草稿、导出、OCR 和页面操作 API，阶段 A/B/C 主链路已完成：正式编辑入口先创建后端文档，任务统一携带版本和幂等字段，页面操作主服务通过共享 job 执行，任务支持可选 stale heartbeat 恢复，文件下载支持流式传输和 S3 presigned URL 回退。因此当前状态可描述为“后端主导的协同主链路”，但生产队列恢复、OCR 环境、身份和真实 S3 存储治理仍未完成。

新的设计基线见 [`docs/backend-collaboration-design.md`](docs/backend-collaboration-design.md)。后续实现必须遵循：正式编辑会话在入口处创建后端 `documentId`；H5 只保留渲染缓存和结构化 edits；生产导出、OCR、页面操作统一由后端 job 生成结果文档；服务失败只能重试或报告错误，不得静默切换另一套 PDF 引擎。阶段 A/B/C 主链路、stale heartbeat 恢复、流式文件读取和 S3 URL 回退已完成；生产 RQ/Redis 恢复、OCR 引擎部署、身份隔离和真实对象存储凭证/生命周期验证仍属于后续阶段。

任务幂等的进程内锁和 stale worker 的竞态边界已记录在设计文档；它们仍需在生产多实例队列中通过共享唯一约束及 lease token/CAS 完成治理。

## 原文文本编辑当前边界

- 后端提供 `/documents/{id}/text-layout`，返回绑定 `contentVersion/layoutVersion` 的文本 run、字符框和稳定 ID；同一视觉行的相邻 run 可额外返回 `editTarget` 行级目标。
- `/documents/{id}/text-edits` 通过 job 执行；严格白名单单 run 可返回 `native-content-stream`，同一视觉行的相邻 run 可在安全条件满足时使用 `fixed-line-visual-replacement` 联合替换。
- 当前编辑路径通过删除旧字形并绘制替换文本生成独立结果文档，不是 PDF 原内容流原位修改，不得宣传为 Adobe 式原生编辑。
- 复杂字体、跨 run/跨行重排及溢出文本明确失败；CJK 仅在服务端 CJK 字体可用且背景安全时走视觉替换；`editAreas` 继续作为添加/遮盖文本 overlay。
- 已接入严格白名单的 pikepdf/QPDF 内容流引擎 MVP：仅支持单页唯一 `Tj`、标准 Type 1 字体、可验证 ASCII、无签名/加密和简单文本状态；服务能力会报告引擎已部署，但每个 run 仍按输入特征决定是否可用。
- 视觉替换不再以 ASCII 作为唯一门槛；当 `PDF_SERVICE_CJK_FONT` 或常见系统 CJK 字体可用且背景安全时，中文/CJK run 可进入 `fixed-line`。缺少字体或页面绘制重叠时仍返回明确拒绝原因。
- H5 原文编辑使用鼠标左键拖拽矩形框选页面区域，按 PDF 坐标匹配后端 text-layout；同一视觉行会显示联合可编辑范围，跨行选择才提示缩小选框，范围高亮后单击进入编辑，不依赖浏览器文字选择或双击文本。
- 原文编辑诊断默认记录浏览器 `[PDF text edit]` 结构化日志，可通过 `window.__PDF_TEXT_EDIT_DEBUG__ = false` 关闭；最近 200 条事件保存在 `window.__PDF_TEXT_EDIT_LOG__`。后端通过 `PDF_SERVICE_TEXT_EDIT_DEBUG=1` 记录文本布局、阻挡区域和编辑任务校验日志。
- 前端编辑态诊断补充捕获阶段与事件派发后的鼠标/焦点/输入事件、延迟聚焦前后快照、元素及祖先可见性、命中元素、DOM 属性变化与整页移除；结束编辑、退出模式或释放页面时清理观察器和监听。已定位多行拒绝后的高亮没有绑定点击入口，后续点击被当作新框选而清除高亮；本轮修复该路径，并保留后端 artwork 等安全拒绝，不开放跨行编辑。
- 排查时刷新 H5、打开控制台（Info/信息级别即可），执行 `window.__PDF_TEXT_EDIT_LOG__ = []` 后复现一次，再执行 `copy(window.dumpPdfTextEditLogs())` 导出日志；重点检查 `page:event:pointerdown` 的实际命中层、`range:edit-rejected`、`edit:detached`、`edit:event:blur`、`edit:dom-change`、`render:release-edit-page` 与 `finish:called`。日志可能包含选中文字，分享前须脱敏。诊断与真实 PDF 框选回归脚本：在 `uniapp-h5` 执行 `node --test test-native-text-edit-diagnostics.cjs test-native-text-selection.cjs`。
- 多行框选仍明确拒绝整体编辑，但绿色高亮 run 可逐个点击编辑；红色范围点击后保留高亮并解释后端拒绝原因。编辑态选中文字不再继承预览文本层的透明选区颜色；预览文本层其余选区行为不变。
- 已复现输入法确认 Enter 被误作提交、候选文字上屏前结束编辑的问题；编辑快捷键需忽略 `isComposing` 或 `keyCode=229` 的事件，普通 Enter 才提交，普通 Esc 才取消。仅凭 `range-indicators:clear` 不能证明修改已提交；日志需记录清理原因，以及无修改/空文本、任务提交和结果文档加载等分支。用户提供的实际日志已确认未进入编辑态、未提交任务：多行选择被拒绝，后续点击遭 artwork 拒绝，最后清理来自退出模式，而非输入法。
- 该实际 PDF 的 artwork 拒绝来自纯白、不透明、无描边的矩形底色。后端视觉安全检查应仅排除能由绘制序号及矩形范围精确对应的单一纯白填充矩形，且不在裁剪、透明组或可选图层内；近白/彩色、透明、描边、复合路径、图像及其他未知内容仍保持拒绝。共享资源、字体与文本重排限制不变。
- 已在隔离临时存储中验证该实际样本的被拒绝 run：修复后 `fixed-line` job 成功，替换文本可提取，编辑矩形外（留 2pt 边缘）所有页面的 2 倍渲染像素差异为 0，原文档 bytes 不变。回归测试使用合成样本，不提交实际 PDF 或 UI 日志。更新此类后端判定后需重启服务并刷新 H5，避免沿用旧 text-layout 缓存。
- ASCII 只表示字符编码可用，不表示替换文字能放入原宽度。视觉替换按实际嵌入/绘制字体测量宽度；`TextEditOperation.allowHorizontalExpansion` 默认为 `false`，H5 仅对 `fixed-line` 显式启用。扩宽仅允许未旋转的水平单行向右侧安全空白延伸，按实际字形边界（含 1pt 余量）、其他文本、绘图、图像、控件、批注及 CropBox/页边界检查；不改字号、不换行、不移动邻近内容，原始遮罩范围保持不变。原生内容流模式仍不支持扩宽。
- H5 高亮范围仅显示底色，不再重复绘制文字；所有编辑入口使用独立实白底 DOM 编辑层，宽度随输入增长且不小于原范围，取消及失败时移除编辑层。job 错误保留 `errorCode`，溢出提示解释安全范围限制。实际失败的 ASCII 单行修改已在临时存储中验证成功，替换文本可检索，六页 PDF 编辑范围外（2pt 余量）2 倍渲染像素差异为 0，源文档未修改；合成回归覆盖扩宽开关、邻近内容、页边界、旋转/CropBox、字形边界与 CJK 字体测量。
- 本轮扩宽验证：后端 compileall 和完整 pytest（104 项）通过；H5 诊断/框选回归（14 项）及 `npm run build` 通过。保留现有依赖弃用、ResizeObserver、构建包大小和 pdf.js eval 警告，未做无关修改。
- 已修复父层透明度造成的编辑重影：pdf.js `.textLayer` 默认 `opacity: 0.25` 会使内部实白底编辑层整体半透明；仅在原文编辑模式设置父层 `opacity: 1`，普通预览保留原值。有/无底层 canvas 的编辑范围截图须完全相同，不能仅检查子元素背景色；截图回归需等待页面选择过渡完成。提交立即移除临时编辑层和高亮范围，成功结果 PDF 已确认替换文本仅出现一次、旧文本已删除。加载乱码已定点改为正确中文，不涉及 README 编码。
- 已优化文字提交布局重算：`TextEditOperation.pageNum` 是可选、最小为 1 的页码提示，H5 发送 run 的页码；worker 仅提取该页的权威布局并校验 ID、文本/hash、版本及安全条件，错误页码明确失败，缺省继续兼容全页查找，签名仍做文档级检查。同一实际六页样本在隔离临时存储、关闭诊断日志的对比中，worker 从约 1.41 秒降至 0.32 秒；两条路径的六页文本与 2 倍渲染像素完全一致，源文件不变。前端 `finish:stage` 记录健康检查、文档、能力、布局、提交、轮询、下载、渲染的分阶段耗时，进度提示和成功消息显示中文及总耗时；总交互时间仍包含网络轮询和前端渲染。
- 父层透明度及页码提示验证：后端 compileall、完整 pytest（111 项）、H5 诊断/框选回归（16 项）及 build 通过，覆盖祖先有效透明度、canvas 遮挡截图、中文等待提示、提交时编辑层清理、分阶段耗时、页码提示契约、缺省兼容、错误页码拒绝及未编辑页面像素保持。仅提交代码/测试/文档，不提交实际 PDF、日志、截图或生成物；更新后需重启后端并刷新 H5。

- 文字任务已使用 150ms 起步、1.5 倍退避且最高 1 秒的轮询；其他 job 默认间隔保持不变。结果 PDF 仍须重新解析并虚拟渲染视口附近页面，不使用本地伪修改。后续按 `finish:stage` 的布局、轮询、下载、渲染耗时定位瓶颈；局部重渲染/未修改页面缓存复用需要单独验证 PDF proxy、字体及 render-task 生命周期后再实施。
- text-layout 已提供 `font/fontSize` 及原文 `baselinePdfX/baselinePdfY`。编辑预览按原 PDF point 字号和 viewport 实际变换缩放，复用 pdf.js 已加载的源字体族/样式；后端优先复用唯一对应的标准 Type 1 或可读嵌入字体，保留 point 字号和基线。嵌入字体不能复用时，可使用静态白名单中与原 PostScript 字体名对应的 Windows Courier New/Arial/Times New Roman 字体文件；其他字体及部署环境不猜测替代字体。子集字体可能保留字符映射但缺失字形轮廓，因此复用需字符覆盖和有界字形渲染检查；扩宽使用验证过的字形墨迹边界，避免自定义字体全局 bbox 导致误拒绝。在 redaction 后注册字体，为新编辑资源独立复制 Type 0 字典并生成替换字符的 ToUnicode 映射，避免共享字形导致空格提取成 NBSP，也不改变未编辑内容的字体映射；发布前验证替换文字可提取。不能安全复用时明确报告默认字体替换，不静默改变字号；混合字号选区拒绝联合替换。job 的 `textStyle` 返回原字体、实际字体、字号、替换标记及原因；前端完成提示展示实际字体/字号及默认替换原因，预览能显示原字体不代表后端可以重新嵌入其子集。
- 本轮实际六页样本在隔离临时存储中已验证原字体为 `CourierNewPSMT`、12 pt，替换保持同名字体和字号，任务提交至成功约 0.42 秒（本机 TestClient，不代表浏览器端到端时间）。替换文本可准确提取，六页编辑范围外（2pt 余量）的 2 倍渲染像素差异为 0，源文档 bytes 不变。后端 compileall、完整 pytest（130 项）、H5 诊断/框选回归（19 项）及 build 通过；原有依赖/构建警告保留。更新后需重启后端并刷新 H5。

- 已修复 H5 原文编辑的 CSS 缩放坐标偏移：鼠标屏幕坐标必须按文本层实际显示尺寸与未变换 CSS 尺寸的比例转换回局部坐标，再用于框选及 PDF viewport 匹配。框选预览、候选范围点击、同文本文本 run/浏览器 Range 的距离匹配均使用同一坐标空间，不直接混合 `clientX/clientY` 与未缩放 viewport 坐标；不读取固定 zoom 值，兼容页面选中缩放和实际显示比例。真实 PDF 浏览器回归覆盖缩放控件 60%/140%/200%、选框边缘与鼠标重合、选框边缘点击编辑，以及缩放并滚动后同文本文本行的匹配和提交。测试夹具生成布局前须等待初始页面布局过渡，并先去除显示缩放，避免把屏幕坐标当成后端 PDF 坐标。

- 缩放坐标修复验证：H5 诊断/框选回归共 23 项及 `npm run build` 通过；保留原有 ResizeObserver、构建包大小和 pdf.js eval 警告。仅修改前端与本文，后端 API 不变，更新后刷新 H5 即可。

- 已修复确认文字后无法再次编辑并误阻挡邻行的问题：PyMuPDF redaction 自动生成纯白填充加 1pt 白色描边（`fs`），其 `stroke-path` 保守 bbox 向外扩大 10pt，被原 artwork 检查正确当作描边阻挡。新视觉替换先以 `fill=False` 删除旧字形，再显式绘制 `color=None` 的纯白填充矩形，不增加描边，遮罩仍限制在原选区；后续布局和编辑不会被自身生成的遮罩阻挡。
- 对已经生成的旧后端结果，只有服务端唯一且成功的 `fixed-line-visual-replacement` job、结果/源文档内容版本、原文及稳定 run ID 和遮罩几何均可验证时，才识别其旧遮罩；每个填充/描边绘制序号、矩形、纯白颜色、透明度、1pt 宽度、线帽/连接和无图层/裁剪作用域仍须精确匹配。首次证明最多追溯 32 层，验证后在服务端文档元数据中保存绑定 `contentVersion` 的内部证明，后续独立文字结果继承证明，避免反复扫描 job 和重提取祖先布局。内部证明不接受前端输入，也不出现在文档、布局或 job 的公开响应中；实际绘制仍逐次校验。外部上传的同样带描边 PDF、来源记录缺失且未证明的旧结果、未知/不透明度异常/彩色/复杂路径仍明确拒绝，不泛化放开描边安全门槛。证明只用于文字编辑结果，不随页面操作、OCR 或导出传播，不修改已有 PDF bytes。

- 再次编辑/邻行回归：后端 compileall 和完整 pytest（151 项）通过，覆盖无背景/白背景连续五次替换、上下邻行、旧任务链与跨页证明继承、公开响应隐藏内部证明、错误版本/文本/重复或缺失任务拒绝、外部白色描边及透明度/图层/几何安全边界。用户实际六页旧结果已在隔离临时存储中连续再次编辑两次并修改邻行，保持原字体及 12 pt；三个步骤中编辑范围外（2pt 余量）的 2 倍渲染像素差异均为 0，用户原始及已确认结果的 PDF bytes 不变。首次旧布局证明约 0.69 秒，证明复用后布局约 0.21–0.24 秒，提交至任务成功约 0.38–0.40 秒（本机 TestClient，不代表浏览器端到端耗时）。本轮前端及公开 API 契约未改动；重启后端并刷新 H5 以清除旧 text-layout 缓存。

## 原文编辑增强计划（待实施）

目标是提供接近 Adobe 的“点击原文并编辑”交互，同时按 PDF 实际可编辑性分级；不承诺任意 PDF 都能无损原位修改。详细阶段、验收门槛和风险见 [`docs/backend-collaboration-design.md`](docs/backend-collaboration-design.md) 的“原文编辑增强路线图”。

实施顺序：

1. 建立脱敏回归语料和自动视觉/文本对比基线，覆盖可搜索文本、嵌入/未嵌入字体、CJK、旋转页、非白底、透明内容、表单及签名文档。
2. 改进当前视觉替换模式：准确呈现可编辑 run、复用可用字体、限制遮罩适用区域、在不确定时阻止提交并解释原因；不能把它标记为原生编辑。
3. 对低层 PDF 内容流编辑库与商业 PDF SDK 做短期技术验证，按文字保真、页面视觉、复杂字体、表单/注释、签名检测、部署成本、许可和维护性作出引擎选择。
4. 已完成首个简单文本算子 native 内容流编辑 MVP；后续只能按输入特征逐类扩展，要求输出可重新打开、文本可检索、未编辑区域视觉差异在阈值内，并验证编辑前后对象/资源作用范围。
5. 逐类扩大支持范围；每新增字体编码、旋转/CropBox、共享资源或多行能力，都必须先加入回归语料和失败边界测试。

启用 `nativeContentStream` 的门槛：至少覆盖代表性真实 PDF 样本；替换文本在 PDF 文本提取中正确；所有未编辑区域通过渲染差异阈值；原字体不可复用、文本重排/溢出、签名、增量更新及资源共享风险均有明确行为；引擎授权和部署要求经项目确认。不能达到门槛时，保留视觉替换或明确拒绝，不静默改变模式。

当前用户可见能力分为 `native-content-stream`（严格白名单）和 `fixed-line-visual-replacement`（受限视觉替换）。路线图完成前不得宣称已经实现通用 Adobe 式原生编辑，也不得自动回退到 H5 本地 PDF 引擎。
## 2026-10-04 主文件职责拆分完成

- 本轮只迁移职责与补充迁移回归，不推进性能优化、即时编辑、PDFium 或其他功能。`pdfManager.js` 从 4095 行缩减至约 285 行，`backendApi.js` 从 331 行缩减至 9 行；`main.py` 从 2601 行缩减至约 555 行，保留现有兼容函数和依赖装配。
- H5 HTTP 交互位于 `src/api/`：基础 client、健康检查、能力检查、文档请求/元数据、草稿、job、文字编辑和 requestId。`src/utils/backendApi.js` 仅重导出原公共接口，其他调用方无需更换导入。
- H5 功能模块位于 `src/features/`：`rendering` 负责加载/虚拟渲染，`documents` 负责会话及后端文档绑定，`pageOperations` 负责页面操作 UI，`annotations` 负责绘制/批注节点，`forms` 负责拖拽、属性、剪贴板及覆盖层刷新，`selection` 负责表单/overlay/OCR 框选，`ocr` 负责 OCR payload、任务编排及原有离线流程，`export` 负责导出 payload、任务/下载编排及原有离线 pdf-lib 引擎，`tools` 负责工具状态。
- 原文编辑内部继续拆为 `textEditController.js`（选择状态/生命周期）、`textSelectionGeometry.js`（匹配坐标/范围）、`inlineTextEditor.js`（编辑 DOM/IME 快捷键）、`textEditSubmission.js`（后端任务/结果加载）和 `textEditTrace.js`（诊断/观察器）。运行时 PDF 大对象及布局缓存仍不进入 Vue 深层响应式状态。
- 后端已分离 schemas、版本/能力/key/repository、文档 HTTP、单文档草稿 HTTP、job HTTP/runtime、基础文字提取、text-layout、安全文字替换、导出几何/绘制及结果文档生成。`app.main` 保持 FastAPI/RQ 入口及测试 monkeypatch 兼容；HTTP/OpenAPI 请求响应、版本校验、幂等、lease、字体/安全判定不变。
- 验证命令：在 `pdf-service` 执行 `uv run python -m compileall -q app` 和 `uv run pytest`；在 `uniapp-h5` 执行 `node --test test-refactor-boundaries.cjs test-native-text-edit-diagnostics.cjs test-native-text-selection.cjs` 和 `npm run build`。新增回归覆盖兼容导出、表单坐标/剪贴板、批注重绘、页面操作 job/拆分映射、导出下载回调、OCR 结果版本绑定、显式离线门槛和源 PDF bytes 保持。
- 最终验证：后端 compileall、全量 pytest（161 项）、H5 回归（36 项）、H5 build 和 `git diff --check` 均通过。完整 OpenAPI 已与拆分前 HEAD 对照一致，并加入规范化 JSON SHA-256 回归；保留原草稿 schema 的限定名称及文本接口/模型描述。20 页 PDF 回归确认仅视口附近页面渲染，teardown 清理 canvas、observer 和渲染状态。既有依赖弃用、ResizeObserver、包大小及 pdf.js eval 警告未做无关修改；临时迁移脚本已删除，未修改 README 或纳入生成物。
- 拆分前 HEAD 已存在的导出问题单独记录，未借迁移改变行为：`exportPdfWithBackend` 向 `createExportJob` 传入异步 `buildExportPayload(tab)` 的 Promise 而未等待；实际 HTTP adapter 不会展开该 Promise，可能丢失 edits。后续须作为独立功能修复并补充真实 HTTP payload 回归，本轮职责拆分测试不代表该既有问题已修复。
- 完成门槛是业务实现实际迁入对应模块、旧重复实现移除、兼容导出/OpenAPI 保持和回归通过，不是机械控制每个文件的行数。后续继续在对应职责模块工作；本轮结束不自动启动延时优化或其他新功能。
