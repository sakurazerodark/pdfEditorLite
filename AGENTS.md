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

### 仍未完成

- `pdf-service` 导出已支持 `editAreas`、批注、已有表单值更新、新建静态表单字段和扁平化；页面操作应用仍未完成。
- `pdf-service` 还没有真实 OCR 引擎集成；当前 OCR job 是联调 stub。
- 后端 job 目前是同步完成，没有 Redis/Celery/RQ/Arq 队列。
- 文件存储已抽象为后端接口，默认使用本地 `.data/`；可通过 `PDF_SERVICE_STORAGE_BACKEND=s3` 切换到 S3 兼容对象存储，生产仍应配置合适的对象存储生命周期和临时文件策略。
- `uniapp-h5/src/utils/pdfManager.js` 仍然职责过重，包含大量 DOM 级操作，后续应渐进拆分。
- 后端草稿目前只有单文档摘要/删除能力，还没有跨文档草稿列表、搜索、批量删除或用户隔离。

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
- `/documents/{id}/export` 和 `/documents/{id}/ocr` 当前可保持 stub，但替换真实实现时不要破坏现有前端契约。
- 后续引入 PyMuPDF、qpdf、OCRmyPDF、队列或对象存储时，应先保持 API 兼容，再替换内部实现。
- 修改请求/响应结构时，必须同步更新 OpenAPI response/request models、`pdf-service/tests/test_api.py` 和 H5 API helper。

## 当前后端 API 契约

```text
GET /health

POST /documents
  上传 PDF，返回 DocumentMetadata 和 readUrl。

GET /documents/{id}
  获取 DocumentMetadata 和 readUrl。

GET /documents/{id}/file
  返回 PDF 文件内容，供 H5 fetch bytes。

POST /documents/{id}/draft
  保存结构化编辑元数据 JSON。

GET /documents/{id}/draft
  读取结构化编辑元数据 JSON；未保存时返回 404。

DELETE /documents/{id}/draft
  删除该文档草稿；当前为幂等删除。

GET /documents/{id}/drafts
  返回该文档的草稿摘要列表；当前最多 1 条。

POST /documents/{id}/export
  根据编辑元数据创建导出任务。

POST /documents/{id}/ocr
  根据 scope=full 或 scope=region 创建 OCR 任务。

GET /jobs/{id}
  查询导出/OCR 任务状态。

GET /documents/{id}/download
  获取下载 URL JSON。
```

导出和 OCR 请求必须以编辑元数据为核心。前端发送页面操作、批注、表单字段、文本编辑区域、OCR 区域等 JSON，由后端生成最终 PDF 或 OCR 结果。

## 推荐重构顺序

当前前端后端协同 MVP 已建立，后续优先继续推进：

1. 扩展 `pdf-service` 后端导出：
   - 已应用 annotations/formFields/editAreas，并支持中文/CJK 字体嵌入和表单扁平化。
   - 后续补齐旋转页面、不同页面尺寸及更多表单控件的边界测试。
2. 将页面插入、删除、重排、旋转、拆分、合并等结构性操作迁移到后端或形成后端任务。
3. 将真实 OCR 接入后端队列，替换当前 stub。
4. 为 `pdf-service` 增加真实 job 状态机和队列。
5. 为后端 API 增加更完整的测试，包括坐标、旋转页面、不同页面尺寸、中文文本。
6. 继续拆分 `pdfManager.js`，把渲染、交互、导出、OCR、表单逻辑拆成更小模块。
7. 为后端草稿增加跨文档列表/删除 API，并让 `DraftModal.vue` 支持跨文档后端草稿列表。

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

- `uniapp-h5/src/utils/pdfManager.js` 当前职责过多，包含大量 DOM 级操作。修改时要谨慎，优先渐进拆分。
- `pdf-service` 导出已应用编辑区、批注和表单值并支持扁平化；OCR 仍为 stub，页面操作也未实现。
- 前端 OCR 和前端 `pdf-lib` 导出仍保留为 fallback，不应作为长期生产路径。
- 当前 `README.md` 在本地显示存在乱码。除非用户明确要求修复文档编码，否则不要顺手改 README。
