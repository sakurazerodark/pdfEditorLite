# PDF Editor Lite 前后端协同设计

版本：2026-10-03
状态：设计基线，反映当前代码并规定下一阶段实现边界

## 1. 结论

项目最初只有后端 API 接口，文档生命周期由 H5 本地状态主导。阶段 A/B/C 已完成后，正式入口、版本字段、任务幂等、后端结果生成和页面操作 job 已形成协同主链路。

当前仍存在的边界是：

- H5 bytes 仍作为渲染缓存。
- OCR 真实引擎依赖部署环境。
- 生产队列恢复、身份隔离和对象存储治理尚未完成。
- 页面操作主服务已进入统一 job 生命周期；独立 router 的同步分支仅用于兼容性测试，不是生产入口。
- job 已支持可选的 stale lease 检测：设置 `PDF_SERVICE_JOB_STALE_SECONDS` 后，worker 会持续写入 `heartbeatAt`，轮询发现 queued/running 长时间无心跳时返回 `failed`、`retryable=true`；默认关闭以避免误判正常长 OCR。
- `/documents/{id}/file` 始终通过 API 流式读取 PDF；`/documents/{id}/download` 仅在 S3 且 `PDF_SERVICE_S3_PRESIGN_SECONDS>0` 时返回短期 presigned URL，签名失败时回退服务 URL。真实云端凭证、生命周期和故障恢复仍需验证。
- H5 前端 OCR/pdf-lib 只有在 `window.__PDF_OFFLINE_MODE__ === true` 的显式实验模式下可用；离线结果标记为本地版本，不得继续作为后端文档或任务输入。

## 2. 设计目标

### 2.1 目标

1. 所有进入正式编辑会话的 PDF 都先成为后端文档，并拥有稳定的 `documentId`。
2. H5 只负责预览、交互和结构化编辑元数据；后端负责 PDF 原件、版本、导出、OCR 和页面结构操作。
3. 导出结果必须由后端生成。后端不可用或任务失败时，界面应报告失败原因，而不是静默切换实现。
4. 前端可以缓存 PDF bytes 以支持渲染，但缓存不能成为服务端文档的替代来源。
5. 每个长任务都可查询、可失败、可重试，并且结果能关联到源文档版本。
6. API 契约、H5 adapter 和测试围绕同一个文档版本模型演进。

### 2.2 非目标

- H5 不承担通用 PDF 修改引擎的职责。
- 小程序不传输 PDF Base64，也不执行 OCR 或导出。
- 本地 IndexedDB 不作为生产文档仓库；它只保留为离线草稿迁移和实验回退能力。
- 本阶段不引入多人实时协同编辑；“协同”指前端 UI 与后端文档处理的职责协同。

## 3. 职责边界

| 组件 | 必须负责 | 不应负责 |
| --- | --- | --- |
| `uniapp-h5` | 页面渲染、选区和控件交互、编辑元数据、任务进度、结果展示 | 生产级 PDF 导出、OCR、页面合并/拆分的最终实现、长期文件存储 |
| `pdf-service` | 文档与版本、原始 PDF、草稿、导出/OCR/页面操作、任务状态、下载 URL | 浏览器 UI、DOM 交互、把大 PDF 塞进 WebView 消息 |
| `uniapp-mp` / `miniprogram` | 选择文件、上传、获得 `documentId`、打开 H5 | 编辑 PDF、传 Base64、运行重型任务 |
| 对象存储 | PDF、结果 PDF、任务产物的持久化 | 业务授权和编辑状态判断 |

## 4. 目标架构

### 4.1 文档会话是主链路

打开文件时就建立后端文档会话：

```mermaid
sequenceDiagram
    participant MP as 小程序/文件选择器
    participant H5 as H5 编辑器
    participant API as pdf-service
    participant STORE as 文件存储

    MP->>API: POST /documents (PDF)
    API->>STORE: 保存 source PDF
    API-->>MP: documentId, revision, readUrl, capabilities
    MP->>H5: 只传 documentId
    H5->>API: GET /documents/{id}
    H5->>API: GET /documents/{id}/file
    API-->>H5: PDF bytes/可读 URL
    H5->>API: GET /documents/{id}/draft
    API-->>H5: 结构化 edits（可选）
```

H5 直接导入本地文件时也必须执行 `POST /documents`，然后再创建 tab。tab 至少保存：

```text
documentId
sourceRevision
name
bytesId / contentVersion
draftRevision
```

`pdfRuntimeStore.js` 可以保存 bytes 和 `PDFDocumentProxy` 作为渲染缓存，但 UI 状态不能再用“有没有本地 bytes”决定文档是否存在。

### 4.2 编辑、保存和导出分层

编辑动作只更新 H5 的结构化 edits，并触发防抖保存：

```text
用户交互 -> H5 edits -> PUT/POST draft -> draftRevision
                                   |
                                   +-> export/ocr/page-operation 使用同一 draft 快照
```

导出、OCR、页面操作请求必须携带：

- `documentId`
- `sourceRevision` 或 `contentVersion`
- `draftRevision` 或完整结构化 edits 快照
- 客户端生成的 `requestId`（用于幂等）

后端要拒绝明显过期的版本，并返回可识别的冲突错误。H5 不能把过期的本地 bytes 当成新版本继续提交。

### 4.3 结果文档而不是原地覆盖

导出、OCR、页面结构操作默认产生新的结果文档：

```text
source document A / revision 7
        + edits snapshot 12
        -> job J
        -> result document B / revision 1
```

任务成功后 H5 收到 `resultDocumentId`、`readUrl`、`downloadUrl` 和源版本信息。H5 可以把结果作为新 tab，或在用户明确确认后替换当前 tab。后端不得通过覆盖原 PDF 来隐藏版本变化。

## 5. API 设计基线

当前路由可以继续兼容，但需要逐步补齐以下语义。

### 5.1 文档

`POST /documents`

- 创建服务端文档，上传是正式编辑会话的第一步。
- 返回 `documentId`、`revision`、`contentVersion`、`readUrl`、`capabilities`。
- 记录 `sourceDocumentId`、文件名、大小、内容哈希和创建时间。

`GET /documents/{id}`

- 返回当前 metadata、版本和能力，不只返回文件 URL。

`GET /documents/{id}/file`

- 只用于 H5 渲染或服务端内部读取；`/documents/{id}/file` 保持 API 流式读取，生产下载优先通过 `/documents/{id}/download` 返回短期签名 URL。

`GET /documents/{id}/download` 返回下载 URL JSON；仅在配置 S3 且 `PDF_SERVICE_S3_PRESIGN_SECONDS>0` 时优先返回短期 presigned URL，签名失败回退服务 URL。

### 5.2 草稿

保留现有结构化 `edits`，增加版本字段：

```json
{
  "schemaVersion": 1,
  "documentId": "doc-123",
  "sourceRevision": "7",
  "draftRevision": "12",
  "updatedAt": "2026-10-03T00:00:00Z",
  "edits": {
    "annotations": [],
    "formFields": [],
    "editAreas": []
  }
}
```

现有 `POST /documents/{id}/draft` 可以作为兼容入口；新代码应优先使用带 `If-Match` 或显式 `sourceRevision` 的保存语义。

### 5.3 长任务

`POST /documents/{id}/export`、`/ocr`、`/page-operations` 统一返回 job：

```json
{
  "jobId": "job-123",
  "kind": "export",
  "status": "queued",
  "documentId": "doc-123",
  "sourceRevision": "7",
  "draftRevision": "12",
  "requestId": "client-request-123"
}
```

`GET /jobs/{id}` 的成功结果必须明确区分：

- `resultDocumentId`
- `readUrl`
- `downloadUrl`
- `resultText`（OCR 文本，可选）
- `sourceRevision`
- `completedAt`

页面操作也应使用同一 job 模型。开发环境可以由线程池执行，但 HTTP handler 不应同步执行 PDF 处理。

任务可选配置 stale lease 恢复：`PDF_SERVICE_JOB_STALE_SECONDS` 大于 0 时，running worker 通过 `heartbeatAt` 续租；`GET /jobs/{id}` 在 queued/running 超过租约且无新心跳时将任务幂等标记为 `failed`，并返回 `retryable=true` 与可读 `error`。默认值为空（关闭），因为 OCR 和复杂 PDF 操作可能正常运行较长时间。

### 5.4 能力和健康检查

`GET /health` 只说明服务存活；新增或扩展为：

```json
{
  "status": "ok",
  "apiVersion": "1",
  "capabilities": {
    "upload": true,
    "draft": true,
    "export": true,
    "textExtraction": true,
    "textReplacement": false,
    "ocr": false,
    "ocrFull": false,
    "ocrRegion": false,
    "ocrEngines": [],
    "pageOperations": true,
    "queue": "thread"
  }
}
```

H5 在打开文档和显示重型操作入口时使用能力结果。OCR 引擎缺失时，应禁用或明确标记 OCR，不应先让用户等待再回退到本地实现。

## 6. 当前实现与目标的差距

| 领域 | 当前行为 | 目标行为 | 优先级 |
| --- | --- | --- | --- |
| 本地导入 | 先在 H5 建 tab，必要时才上传 | 导入即上传并获得 `documentId` | P0 |
| 编辑事实来源 | 本地 bytes + Vue/模块状态 | 后端文档版本 + H5 edits 快照 | P0 |
| 草稿 | 有 ID 走后端，无 ID 走 IndexedDB + bytes | 正式会话统一走后端，离线草稿单独标记 | P0 |
| 导出 | 后端路径为主，仍保留前端路径 | 后端唯一生产路径，失败可重试 | P0 |
| OCR | 后端失败回退浏览器 Tesseract | 能力检查后只走后端 job | P1 |
| 页面操作 | 主服务通过共享 thread/RQ job 执行，独立 router 保留同步兼容 | 生产队列恢复和取消策略 | P1 |
| 版本控制 | `bytesId`/时间戳混用 | 明确 `revision`、`contentVersion`、`draftRevision` | P0 |
| 任务幂等 | job 有持久化状态和 requestId 约束；单进程内串行化查找、失败任务可复用同一 requestId 重试 | 多实例服务通过 Redis/数据库唯一约束保证相同 requestId 不重复创建结果；stale worker 只能由 lease token/CAS 更新终态 | P1 |
| 权限 | 跨文档草稿全局可见 | 按用户/租户隔离文档和草稿 | P1 |

## 7. 分阶段迁移

### 阶段 A：把后端接到文档入口（P0）

- 本地文件导入后立即调用 `uploadDocument`。
- tab 创建失败时不进入正式编辑态，展示上传错误和重试。
- 将 `documentId`、`revision`、`capabilities` 加入 tab 元数据。
- 保留 IndexedDB 读取旧草稿，但恢复后必须先创建后端文档并标记迁移状态。

验收：刷新 H5、关闭再打开 tab、从小程序打开同一 `documentId` 时，都能读取同一源文档和同一结构化草稿。

### 阶段 B：后端成为结果生成唯一入口（P0）

- 从生产导出按钮移除 `pdf-lib` fallback。
- OCR 入口先检查 capabilities；后端失败只显示失败、重试和诊断信息。
- 所有请求带 source/draft revision 和 requestId。
- H5 轮询 job 直到终态，并把结果文档作为明确版本处理。

验收：关闭 pdf-service 时，导出/OCR/页面操作均显示可理解的后端错误，不会生成另一份浏览器结果；成功结果可通过 `documentId` 再次打开。

### 阶段 C：统一任务和版本（P1）

- 页面操作改为队列任务，thread 只作为开发 worker。
- 增加过期版本检测、幂等键、stale heartbeat、任务取消和清理策略。
- 当前 requestId 查找锁只覆盖单个 API 进程；生产多实例必须把 `(documentId, kind, requestId)` 唯一约束或分布式锁下沉到 Redis/数据库。
- stale lease 目前由轮询幂等标记失败，单进程文件存储已通过内部 `leaseToken` CAS 禁止迟到 worker 写入终态；重试会生成新的内部 `deliveryToken`，旧队列投递会在 claim 前拒绝。多实例生产队列仍需使用共享存储原子 CAS。
- 真实 S3、RQ/Redis、OCRmyPDF/Tesseract 环境完成集成验证。

### 阶段 D：身份和生产治理（P1）

- 文档、草稿、job 增加 owner/tenant 过滤。
- 下载 URL 使用短期签名 URL。
- 增加审计、限额、失败重试和过期对象清理。

## 8. 失败和回退策略

回退必须区分两类：

1. **可重试的服务失败**：网络错误、队列暂不可用、任务超时。H5 保留 edits，允许重试同一个 requestId。
2. **明确的能力缺失**：未安装 OCR 引擎、不支持某种表单或字体。H5 显示能力缺失和解决建议，不改变处理引擎。

只有明确标记为“离线实验模式”时，才允许使用本地 `pdf-lib` 或浏览器 OCR。离线结果必须标记为本地版本，不能覆盖或伪装成后端结果。

## 9. 验收和观测

每个协同功能至少验证：

- 上传后得到稳定 `documentId`，重复打开不重复创建文档。
- 草稿保存、刷新恢复、跨页面操作使用同一 `sourceRevision`。
- 导出/OCR/页面操作的 job 能经历 `queued -> running -> succeeded/failed`，失败含可读 `error`。
- 配置 stale lease 时，worker 的 `heartbeatAt` 能避免正常长 OCR 被误判；失联任务会进入 `failed` 且明确标记 `retryable=true`。
- 同一 `requestId` 的 retryable failed job 可原地重新入队；多实例部署仍必须验证共享唯一约束，不能把进程内锁当作跨实例幂等保证。
- stale job 被重新入队或旧 worker 迟到完成时，生产实现必须用 lease token/CAS 保证旧执行者不能覆盖新一轮任务状态。
- 成功任务产生可再次打开的结果文档，不覆盖源文档。
- 大文件读取使用流式响应；`/documents/{id}/download` 在配置 S3 presign 时优先返回短期 URL，签名不可用时仍能通过服务端读取 URL 下载。
- 后端关闭、任务失败、版本过期时，H5 不静默执行另一套引擎。
- 多页、旋转页、不同尺寸页面、CJK 文本、AcroForm 和合并/拆分后的 edits 映射均有验证。
- 日志至少包含 `requestId`、`documentId`、`sourceRevision`、`draftRevision`、`jobId`。

## 10. 后续实现入口

实现顺序应从以下文件开始：

1. `uniapp-h5/src/utils/pdfManager.js`：把本地导入改为先上传，集中处理文档会话和结果文档。
2. `uniapp-h5/src/utils/backendApi.js`：补齐 revision、capabilities、requestId 和统一错误模型。
3. `uniapp-h5/src/utils/draftManager.js`：正式会话只保存结构化远端草稿，离线草稿显式标记。
4. `pdf-service/app/main.py`：补齐版本字段、能力响应、幂等 job 和过期版本检查。
5. `pdf-service/app/page_operations.py`：改为统一异步任务并返回结果文档版本。
6. `pdf-service/tests/`：增加跨请求、失败回退、版本冲突和结果文档集成测试。

阶段 A、B 和 C 已落地：本地入口上传、文档版本字段、请求幂等字段、后端唯一生产结果路径、页面操作共享异步 job、stale heartbeat 恢复、流式文件读取和 S3 presigned URL 回退已接入并验证。生产 RQ/Redis 恢复、OCR 环境、身份隔离和真实对象存储凭证/生命周期验证仍未完成，因此项目状态应描述为“协同主链路已完成，生产治理仍在进行”。

## 11. Source text editing boundary

The current editor stores `editAreas` as structured overlays. Export masks the
selected region and draws replacement text with the backend font resources. This
is useful for adding or redacting text, but it is not in-place editing of the
original PDF content stream.

The backend exposes `GET /documents/{id}/text` and the versioned
`GET /documents/{id}/text-layout` (optionally with `page`) to return source text
runs, character boxes, font metadata, stable IDs, and PDF user-space
coordinates. H5 uses the layout snapshot to select a source run. Snapshot IDs
are bound to the immutable content version and layout version.

`POST /documents/{id}/text-edits` supports a deliberately limited fixed-line
visual replacement job for simple text. A request may target one source run or
several adjacent runs from the same visual line using `lineId` and `spanIds`;
the backend validates the snapshot and replaces the union of those runs as one
line-level region. Native content-stream replacement remains single-run only.
The backend checks source revision, content version, layout version, source IDs,
and expected text, then creates a separate result document. It reports the
engine and mode explicitly. This path removes the old glyphs and redraws new
text; it is not native content-stream replacement. CJK runs can use the
fixed-line visual path when a configured/system CJK font is available; missing
fonts and unsupported runs fail, and digitally signed PDFs are rejected.
ASCII encodability does not imply that replacement text fits the source width.
Width is measured with the actual insertion font, including the configured CJK
font. `allowHorizontalExpansion` defaults to `false`; H5 explicitly enables it
only for visual replacement. Longer text may extend rightward into verified
empty space on an unrotated horizontal line. The backend checks actual glyph
bounds with a 1pt safety margin, other text, artwork, images, widgets,
annotations, and the page/CropBox boundary. Unsafe expansion fails; no font
shrinking, multiline reflow, or movement of neighboring content occurs. The
redaction remains restricted to the original selection. Native content-stream
replacement does not accept expansion. Only exactly verified opaque white
rectangle backgrounds are excluded from artwork blockers; ambiguous or
non-white backgrounds remain unsupported.

Visual replacement removes source glyphs with redaction background filling
disabled, then draws a separate opaque white rectangle with no stroke. The
automatic redaction background formerly emitted a white fill-and-stroke path;
the stroke's conservative bbox blocked both the edited line and nearby lines
on subsequent layout requests. New masks remain confined to the original
selection and permit repeated edits without relaxing general artwork checks.

Legacy server-generated masks have a narrow provenance exception. A unique
successful visual-replacement job, source/result content versions, authoritative
source text/run IDs and original mask geometry must agree. Matching drawing
sequence IDs, opaque white fill/stroke, 1pt width, line settings and unscoped
rectangle geometry are checked before excluding either bbox event. Initial
verification walks at most 32 text-result ancestors; a server-only proof bound
to the result content version is then stored internally and carried into new
text results to avoid repeated history scans. It is not a client-controlled or
public API field, and does not propagate through export/OCR/page operations.
Every drawing is still checked against the proof. An uploaded identical PDF or
an unproved result with missing/ambiguous history keeps its stroke blockers.
No source or previously confirmed PDF bytes are changed.

### DOM-derived edit intent

The H5 text layer is the interaction surface and the source of the user's
edit intent, not a replacement PDF model. H5 must not serialize HTML, CSS,
browser ranges, or arbitrary DOM geometry. It sends structured intent bound to
the immutable source snapshot: stable `runId`/`spanIds`, expected text/hash,
replacement text, PDF-space source geometry and baseline, and an optional
versioned font-profile hint. The backend revalidates the run IDs, text, source
revision, content version, layout version, geometry and font capability against
the source PDF before applying the edit.

The planned H5 editor uses the original pdf.js text span as the in-place edit
host. For a composite line, the first selected source span may temporarily
host the merged text while the other selected spans are hidden and restorable;
this is not a floating editor overlay. The canvas still contains the original
glyphs, so the host must be paired with a source-range mask/repaint strategy.
This strategy remains subject to the existing background, artwork, overflow
and font safety checks.

One-to-one replication means that the backend applies the same selected runs,
replacement text, source range, baseline, point size, color, expansion policy
and font profile. It does not mean converting browser pixels into PDF. A
browser fallback font is exact only when its versioned font profile maps to the
same backend PDF resource and glyph metrics; otherwise the preview is marked
approximate or the edit is rejected.

Large edit sessions use a chunked manifest. Chunks are bounded by operation
count, page range or UTF-8 request size and can be retried idempotently against
one source content version. They are validation and transport units, not
independent final PDFs. After all chunks are accepted, one backend writer
applies the manifest and publishes one result document, preserving the source
document and the existing result/version contract.

The H5 preview uses one opaque white editable overlay aligned through the
current page viewport, not a transformed PDF text-layer span. Highlighted
source spans remain transparent to avoid duplicating canvas glyphs. The
overlay grows with input and retains the original minimum width to mask old
text when shortened. Preview growth does not bypass backend safety checks;
cancelled and failed edits remove the overlay and leave source bytes unchanged.
The original-text editing mode also overrides pdf.js's default 25% opacity on
the parent text layer; an opaque child background alone cannot mask canvas
glyphs under a translucent ancestor. Normal preview retains pdf.js opacity.
Submitting removes the temporary editor and range markers immediately rather
than leaving an editable-looking overlay while the job runs. Progress messages
and `finish:stage` timings distinguish submission, job execution, download,
and rendering.

Text operations accept an optional validated `pageNum` hint. H5 sends the
selected run's page, and the worker re-extracts that page's authoritative layout
instead of all pages. IDs, expected text/hash, content/layout versions, source
revision, signature and expansion checks remain enforced. A wrong page hint
fails rather than searching another page or accepting client geometry; absent
hints retain legacy all-page lookup. Document-wide signature checks are not
restricted to the hinted page.

Text layout exposes the source `font`, point `fontSize`, and optional
`baselinePdfX/baselinePdfY`. Visual replacement preserves the point size and
source baseline. It first attempts an unambiguous standard Type 1 font or a
readable embedded font. If embedding cannot be reused, a static whitelist maps
known original PostScript family/style names to installed Windows Courier New,
Arial, or Times New Roman font files; other names/platforms are not guessed.
Embedded and installed fonts require character coverage and bounded
glyph-render validation: a subset can retain character mappings while omitting
glyph outlines. Verified ink bounds, rather than a custom font's possibly global
glyph bbox, are used for safe horizontal expansion. Font registration happens
after redaction, which may discard unused resources. New Type 0 editing resources
receive their own font dictionary and replacement-specific ToUnicode mapping,
so shared glyph IDs do not cause spaces to extract as NBSP or mutate mappings
used by unchanged text. Ambiguous glyph-to-character mappings are not reused.
Replacement extraction is validated before publishing the
result. Unsupported/missing/ambiguous fonts fall back explicitly through the
existing default Latin/CJK font policy, never silently. `JobResponse.textStyle`
reports `sourceFont`, actual `fontName`, retained `fontSize`, `fontSubstituted`
and `reason`; warnings and the H5 success message explain default substitution.
Mixed point sizes cannot be normalized silently by a combined line edit.

H5 previews reuse the loaded pdf.js source span's font family/style and scale
the original point size through the actual viewport transform, not an estimated
bounding-box-height ratio or a fixed Arial family. The editor title shows the
parsed font/size; its minimum width covers both the source range and original
preview text. Browser preview font availability does not guarantee that the
server can re-embed a PDF subset; the job's actual font metadata is authoritative.
Only text jobs poll initially at 150ms with a 1.5x backoff capped at 1 second;
other jobs retain the default interval. Results still require a new PDF parse
and viewport-local rendering; incremental reuse of unchanged canvases/fonts is
deferred until the document/render-task lifecycle has dedicated coverage.

General Adobe-style native replacement remains unsupported. It requires rewriting
content-stream text operators, retaining or subsetting font and encoding
resources, preserving ligatures and line metrics, and handling rotated pages
and shared resources. A dedicated SDK or a much larger low-level engine plus a
regression corpus is required before advertising `nativeContentStream=true`.
The separate `editAreas` tool remains an overlay for adding or masking text.

## 12. External configuration

The service loads `pdf-service/.env` for local development through
`python-dotenv`; process environment variables always take precedence. A
deploy-specific file can be selected with `PDF_SERVICE_ENV_FILE`. The tracked
`pdf-service/.env.example` is the template for storage, S3, queue, OCR, CJK
font, and reserved database settings. Real `.env` files and credentials are
ignored by Git. The current service has no database adapter: metadata and job
state still use the configured local/object storage implementation, so the
database entries are placeholders for the future identity and authorization
phase.

When pdf.js or PyMuPDF cannot parse an uploaded file, H5 restores the previous
document session, removes an unusable newly selected tab, and shows an explicit
user-facing error. The failure is not routed to a second PDF engine silently.

For temporary source-text editing diagnostics, set
`PDF_SERVICE_TEXT_EDIT_DEBUG=1` in the service environment. The backend logs
layout runs, visual blockers, line targets, selection IDs, and edit validation
to the service log. H5 source-text diagnostics are enabled by default while the
feature is active; set `window.__PDF_TEXT_EDIT_DEBUG__ = false` to suppress
them. Browser console entries use the `[PDF text edit]` prefix and the latest
200 structured events remain in `window.__PDF_TEXT_EDIT_LOG__` for copying into
a bug report.

## 13. 原文编辑增强路线图

### 目标与产品边界

目标交互是用户在页面上选中原有文字、直接进入编辑、输入替换内容、预览并撤销，体验接近 Adobe Acrobat 的常见文本编辑流程。实现按 PDF 文档特征分级：可编辑性取决于原始内容流、字体程序与编码、字形映射、文本矩阵、裁剪/透明状态、共享资源和签名状态。项目不承诺所有 PDF 都能无损原位编辑。

“原生内容流编辑”表示重写 PDF 页面内容流中的文本操作符和相关资源，并输出一份新 PDF；它不表示改写原文件，也不保证编辑后的文字长度、换行或字体视觉效果与原排版完全一致。扫描件没有可编辑文本时应走 OCR 文本层或遮盖重写的独立流程，不能伪装成原文编辑。

当前 `/documents/{id}/text-layout` 和 `/text-edits` 是此路线的基础。H5 通过鼠标左键拖拽矩形框选页面区域，使用 PDF 坐标自动匹配 layout run，并显示后端返回的可编辑范围和拒绝原因。产品必须区分以下模式：

| 模式 | 行为 | 适用情况 |
| --- | --- | --- |
| `fixed-line-visual-replacement` | 遮盖旧字形并在相近位置绘制替换文本 | 受限视觉替换；背景及字体条件满足时可用 |
| `native-content-stream` | 改写原内容流文本操作符及资源，生成新 PDF | 仅用于通过引擎能力检查的文本 run |
| `ocr-overlay` | 在扫描图像上新增 OCR/替换文字层 | 扫描件流程，不能称为原文编辑 |

能力检查应返回支持模式、拒绝原因和限制，不得只返回一个宽泛的布尔值。当前服务在安装 `pikepdf` 时会广告引擎可用，但每个文本 run 仍必须通过白名单检查；不符合条件的文档和 run 不会获得 `native-content-stream` 模式。

### 阶段 0：回归语料与基线

- 建立可在仓库或受控 CI 环境中运行的脱敏 PDF 语料，记录来源授权、特征标签和预期行为；禁止提交用户私有文档。
- 覆盖标准字体、嵌入子集字体、无嵌入字体、常见 CJK 字体、Type 0/CID、连字、单 run/跨 run/多行、不同文本矩阵、旋转页、CropBox、彩色/图片/透明背景、表单/注释、加密和数字签名。
- 为每个样本保存源文本布局、页面渲染参考图和特征说明；用 PyMuPDF/pdf.js 可重复渲染，计算未编辑区域的像素差异，并检查替换结果的文本提取。
- 产出可自动运行的后端 fixture 与视觉回归脚本，先记录现状，不因建立基线而改变用户能力。

验收：样本全部有明确标签；重复渲染结果稳定；页面尺寸、旋转和文本坐标的映射可比较；签名/加密样本有明确的预期拒绝行为。

### 阶段 1：改进受限视觉替换

- H5 以鼠标左键拖拽出的矩形框匹配字符框和 run 边界，显示字体、字号、颜色、旋转和该 run 是否可替换。支持、限制和拒绝原因来自后端能力检查；不依赖浏览器文字选择或双击某个 text span。
- 后端优先复用可访问的原字体资源；视觉替换对 CJK 使用 `PDF_SERVICE_CJK_FONT` 或常见系统字体。当字体无法安全使用或目标字形缺失时，明确报告近似字体或拒绝，不静默换用不兼容字体。
- 不再对任意背景直接白色遮罩。先限定白色/近似纯色且目标区域无其他绘制内容的可证明场景；复杂底图应拒绝视觉替换，或在后续独立评估背景修复方案。遮罩不能覆盖邻近图像、线条或重叠文字。
- 检查替换文本的字宽、字符支持和行框溢出；不满足时返回结构化错误并保留草稿。结果继续通过后端 job 创建独立文档，并由 H5 重新打开结果以供后续编辑。
- 历史记录以源文档版本、目标 run、旧/新文本和结果文档 ID 为依据；撤销应恢复会话状态或生成新结果，不得修改源文档。

验收：普通白底及经明确验证的纯色底样本可完成替换；非纯色/有重叠绘制样本明确拒绝；未编辑区域像素差异满足回归阈值；中文或不支持字形不能静默丢失；结果文本可检索；重复提交受版本和幂等约束保护。

### 阶段 2：编辑引擎技术验证与选型

短期建立独立 spike，不直接扩大正式 UI 支持范围。至少验证两条路线：

1. 开源低层路线：评估 PyMuPDF 暴露的内容流读取/重写能力及必要的 PDF 对象层工具，确认文本操作符、资源字典、字体编码、字宽、ToUnicode、共享资源和增量保存能否被可靠保留。
2. 商业 SDK 路线：选择有 PDF 页面内容编辑能力的候选 SDK，以同一回归语料验证其文本替换、CJK/子集字体、旋转页、签名检测、输出检索性与服务端部署限制。

按正确性、支持输入范围、视觉保真、可诊断失败、性能、部署平台、许可/服务端授权成本和维护能力形成决策记录。通用 PDF 规范复杂，若两条路线均无法提供可审计的安全边界，则保留受限视觉替换并停止原生编辑扩展。

验收：提交带样本结果和限制的引擎选型记录；候选实现能解释每个样本的接受/拒绝原因；不通过验证的实现不进入正式能力响应。当前已选择 pikepdf/QPDF 结构化路线作为严格白名单 MVP。

### 阶段 3：原生内容流 MVP

当前已实现并接入一个严格白名单 MVP：单页直接内容流、唯一 `Tj` 文本显示操作符、标准 Type 1 Helvetica/Times/Courier、WinAnsi/可验证 printable ASCII、无签名/加密、无复杂文本状态或旋转矩阵。API 继续采用 versioned text layout 和 job 模型，使用明确的 `native-content-stream` 模式标识和结构化拒绝码。该白名单不是通用 PDF 原生编辑能力。

执行流程必须：验证源 content/layout version 与目标文本 hash；从原始内容流定位算子，不以页面提取文本坐标猜测替换范围；保留原字体、文本矩阵、字符间距、颜色、透明度及图形状态；对新增字符确认字体映射/字形存在；写出新文档而不覆盖源文件；重新解析并渲染结果；对未编辑区域做差异检查；结果校验失败时将 job 标记为失败并清理未发布临时对象。

验收门槛：支持子集中的所有回归样本通过文本抽取及视觉阈值；不支持样本拒绝且错误可操作；结果在 pdf.js 和后端解析器中均可打开；签名文档不会被误报为签名有效；源文档保持不变。当前实现已覆盖这些门槛对应的单元/API 回归样本，能力响应仍按每个 run 的检查结果开放对应模式。

### 阶段 4：按输入特征扩展

每次只扩展一类复杂能力，例如 CJK 编码、嵌入子集字体、旋转/CropBox、多文本算子或换行。每类都必须先增加语料、定义风险与拒绝规则，再实现并跑全量回归。跨 run 重排、任意字体替换、共享资源重写、签名保留和复杂透明/裁剪状态不作为 MVP 的隐含承诺。

### 上线闸门与风险

- `nativeContentStream` 表示服务端原生引擎已部署，不代表任意文本都支持；请求级文档特征检查和 run 白名单是强制门槛。复杂输入仍必须拒绝。
- 页面可编辑不等于任意替换内容都可排版。超宽文本、缺少字形、无法解析的编码、共享资源歧义及签名文件应提供明确拒绝原因。
- 数字签名在任何内容改写后都会失效或改变验证语义；MVP 应拒绝已签名文档，不能承诺保留有效签名。
- 视觉遮盖可能损坏底图；内容流修改可能改变共用资源影响的其他位置。两条路径都必须使用结果文档、保留源文件并做回归验证。
- H5 编辑器只呈现后端给出的模式和能力，不应在后端失败时切换到 pdf-lib 或本地编辑引擎。
- 对外能力名称应描述实际模式；当前只能称“受限原文编辑”，不能称为通用 Adobe 式原生文本编辑。后续扩大范围前必须新增语料和回归测试。
