# 协同架构

## 基线

正式编辑会话在入口处创建后端 `documentId`。H5 保留渲染缓存和结构化 edits；后端持有源 PDF、版本、草稿、任务和结果文档。小程序先上传 PDF，再传递 `documentId` 或签名 URL。

生产链路如下：

```text
小程序/本地文件
        -> POST /documents
        -> documentId + revision + readUrl
        -> H5 读取文档、草稿和 PDF
        -> H5 保存结构化 edits
        -> export / ocr / page-operations / text-edits job
        -> 结果 documentId + downloadUrl
```

## 数据边界

- `pdfRuntimeStore.js` 可以保存当前 PDF bytes、`PDFDocumentProxy`、页级布局和渲染缓存，但这些对象不进入 Vue 深层响应式状态。
- 草稿只保存结构化编辑元数据，不重复保存 PDF 二进制。
- 正式入口、导出、OCR、页面操作和文字编辑都绑定文档版本；过期版本必须被后端拒绝并返回可识别冲突。
- H5 的 textLayer DOM 只作为编辑交互表面和编辑意图来源；不得把 HTML、CSS 或 DOM 树序列化为后端输入。文字编辑请求只发送稳定 `runId/spanIds`、原文/hash、PDF 坐标、字体 profile 提示和替换文本，后端仍以源 PDF、`contentVersion` 和 `layoutVersion` 为权威。
- 原文编辑可以在 H5 积累 `pending edits` 并按页面范围或报文大小分块上传；分块只划分请求、校验和重试边界，最终 PDF 仍由后端统一合并写出，不为每个 chunk 生成完整结果文档。
- 任务输出默认是独立结果文档，不覆盖源文档；结果必须能重新打开、下载并继续按允许的链路编辑。

## 前端职责

`uniapp-h5/src/features/` 按职责组织：

- `rendering`：PDF 加载、页面虚拟渲染、render task 生命周期。
- `documents`：文档会话和后端文档绑定。
- `pageOperations`：插入、删除、旋转、重排、合并、拆分 UI。
- `annotations`：画笔、高亮、下划线等批注节点。
- `forms`：表单字段拖拽、属性、剪贴板和覆盖层。
- `selection`：表单、overlay、OCR 选区。
- `ocr` / `export`：请求 payload、job 编排和显式离线实验路径。
- `tools`：工具状态。
- 原文编辑：`textEditController.js`、`textSelectionGeometry.js`、`inlineTextEditor.js`、`textEditSubmission.js`、`textEditTrace.js`。

页面虚拟渲染应保留所有 `.page-wrapper[data-page-num]` 轻量占位，只为视口附近页面创建 canvas、text、form 和 annotation 层；离屏页面取消 render task 并释放 DOM。

## 后端职责

后端负责文档/版本/草稿、PyMuPDF 页面处理、导出、OCR、页面操作、文字布局与文字替换、下载 URL、任务状态、存储和队列。`app.main` 保持 FastAPI/RQ 入口与测试 monkeypatch 兼容，业务实现放在拆分后的 API/service 模块。

默认 worker 使用进程内线程池；生产可切换 RQ/Redis。S3 兼容存储通过 `PDF_SERVICE_STORAGE_BACKEND=s3` 配置。本地 `pdf-service/.data/` 仅供开发，禁止提交。

## 坐标规则

PDF 坐标通常以左下角为原点，浏览器/canvas 坐标以左上角为原点。创建、拖拽、缩放、粘贴编辑区或表单字段时，应由当前页 viewport 计算 `pdfX/pdfY/pdfW/pdfH`；局部 OCR 也必须发送 `rectPdf`。验证需覆盖旋转页、不同缩放比例、异尺寸页面和 CropBox。

## 小程序边界

小程序只负责选择/接收文件、上传、获取 `documentId`、打开 H5 和接收轻量状态消息。禁止传整份 PDF Base64、高频大 payload WebView 消息，以及在小程序运行时执行 OCR 或导出。
