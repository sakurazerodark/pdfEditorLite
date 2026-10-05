# API 与运行契约

API 以 FastAPI OpenAPI 为准；修改请求/响应时必须同步 `pdf-service` models、`uniapp-h5/src/api/` 和 `pdf-service/tests/test_api.py`。

## 核心端点

```text
GET  /health
POST /documents
GET  /documents/{id}
GET  /documents/{id}/file

POST   /documents/{id}/draft
GET    /documents/{id}/draft
DELETE /documents/{id}/draft
GET    /documents/{id}/drafts
GET    /drafts?q=&offset=&limit=
DELETE /drafts/{document_id}
POST   /drafts/bulk-delete

POST /documents/{id}/export
POST /documents/{id}/ocr
POST /documents/{id}/page-operations
GET  /documents/{id}/download
GET  /jobs/{id}

GET  /documents/{id}/capabilities
GET  /documents/{id}/text-layout
POST /documents/{id}/text-edits（单批最多 64 个 operation；同一批绑定同一 content/layout version）
```

文档上传返回 metadata 和 `readUrl`。文件读取始终可通过 `/documents/{id}/file` 流式获得。草稿 payload 以结构化 edits 为核心，不要求重复提交 PDF bytes。

## 兼容字段

H5 adapter 必须兼容以下后端别名：

- 文档 ID：`id`、`documentId` 或 `fileId`。
- 读取 URL：优先 `readUrl`。
- 下载 URL：`downloadUrl`、`url` 或 `signedDownloadUrl`。
- job ID：`jobId` 或 `id`。
- 成功状态：`succeeded`、`success`、`completed` 或 `done`。

## 版本与幂等

导出、OCR、页面操作和文字编辑请求应携带 `documentId`、`sourceRevision`/`contentVersion`、`draftRevision` 或完整 edits 快照，以及客户端 `requestId`。后端拒绝过期版本；相同 `(documentId, kind, requestId)` 在单进程内不得重复创建任务。

当前进程内锁和 stale worker 竞态防护不是多实例最终方案。生产部署仍需 Redis/数据库唯一约束、分布式锁或原子 CAS，确保 requestId、`leaseToken` 和重试 `deliveryToken` 的共享一致性。

## Job 状态

job 至少经历 `queued`、`running`、`succeeded` 或 `failed`，失败详情写入 `error`。失败应提供 `errorCode`、是否 `retryable` 和可读原因。启用 `PDF_SERVICE_JOB_STALE_SECONDS` 后，worker 持续写 `heartbeatAt`；轮询发现无心跳的 queued/running 任务可幂等标记为 `failed`、`retryable=true`。默认关闭，避免误判长 OCR。

默认后端使用进程内线程池；设置 `PDF_SERVICE_JOB_BACKEND=rq`、`PDF_SERVICE_REDIS_URL` 和可选 `PDF_SERVICE_RQ_QUEUE` 后使用 RQ/Redis。RQ 生产环境仍需验证断电恢复、重投递、租约和多实例原子操作。

## 存储与结果

- `StorageBackend` 支持本地文件和 S3 兼容对象存储；对象列表、临时文件和 fsync 逻辑应保持一致。
- `GET /documents/{id}/download` 在 S3 且 `PDF_SERVICE_S3_PRESIGN_SECONDS>0` 时优先返回短期 presigned URL；签名失败回退服务 URL。
- 导出、OCR、页面操作和文字编辑生成结果文档，不修改源 PDF bytes。
- 文档、草稿、跨文档搜索和删除目前没有用户身份隔离；生产接入认证后必须按用户授权过滤。

## 能力与失败

OCR 能力响应同时提供 `ocrFull`、`ocrRegion`、`ocrEngines`。全文优先 OCRmyPDF，Tesseract 可作为全文 fallback；局部 OCR 使用 Tesseract 和 PDF 坐标区域。缺失引擎不可重试，执行超时可重试。后端失败不得静默改用 H5 fallback；只有显式离线实验模式才允许前端 OCR/pdf-lib。
