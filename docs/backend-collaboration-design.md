# PDF Editor Lite 前后端协同设计

版本：2026-10-03
状态：设计基线，反映当前代码并规定下一阶段实现边界

## 1. 结论

当前项目已经有后端 API，也有若干后端处理实现，但还没有形成完整的前后端协同闭环。

准确的判断是：**接口已经接通，文档生命周期仍由 H5 的本地状态主导**。

这会产生几个实际问题：

- H5 导入本地 PDF 后通常不会立即创建后端文档，直到导出、OCR 或页面操作才上传。
- H5 的 `Uint8Array` 和 `pdf.js` 文档对象仍是编辑会话的事实来源，后端只在特定动作时介入。
- 草稿只有在已有 `documentId` 时才保存到后端；无 ID 文档继续使用 IndexedDB，并保存 PDF bytes。
- OCR 失败会自动回退到浏览器端 Tesseract；这使同一操作可能得到两种不同的 PDF 结果。
- `pdf-lib` 导出路径仍存在。它适合作为实验工具，不应与后端导出共享同一个生产按钮语义。
- 页面操作目前在 HTTP 请求中同步执行，和导出/OCR 的 job 语义不一致。

因此，现阶段只能称为“后端增强的前端编辑器”，不能称为“后端主导的协同编辑器”。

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

- 只用于 H5 渲染或服务端内部读取；生产环境优先返回短期签名 URL。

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
    "ocr": false,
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
| 页面操作 | API 路由执行并返回结果，部分仍同步 | 统一异步 job，返回版本和映射 | P1 |
| 版本控制 | `bytesId`/时间戳混用 | 明确 `revision`、`contentVersion`、`draftRevision` | P0 |
| 任务幂等 | job 有持久化状态，缺少客户端 requestId 约束 | 相同 requestId 不重复创建结果 | P1 |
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
- 增加过期版本检测、幂等键、任务取消和清理策略。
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
- 成功任务产生可再次打开的结果文档，不覆盖源文档。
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

阶段 A 和 B 已落地：本地入口上传、文档版本字段、请求幂等字段和后端唯一生产结果路径已经接入并验证。阶段 C（页面操作统一异步 job）及生产环境 OCR、身份隔离、真实对象存储验证仍未完成，因此项目状态应描述为“协同主链路已完成，生产治理和异步化仍在进行”。
