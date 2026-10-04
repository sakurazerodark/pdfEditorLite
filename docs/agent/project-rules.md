# 项目规则

## 项目定位

这是一个前后端协同的轻量 PDF 编辑器实验项目。`uniapp-h5/` 是编辑 UI，`pdf-service/` 是生产级 PDF 处理和 API 契约中心，小程序只负责入口能力。H5 不再被视为完整 PDF 编辑引擎。

## 模块职责

| 模块 | 负责 | 不负责 |
| --- | --- | --- |
| `uniapp-h5/` | 预览、编辑交互、结构化 edits、任务发起、结果展示 | 生产级导出、OCR、页面结构操作、长期文件存储 |
| `pdf-service/` | 文档、版本、草稿、导出、OCR、页面操作、文字编辑、job、下载和存储 | 浏览器 DOM 交互、把大 PDF 塞进 WebView 消息 |
| `uniapp-mp/` | 选文件、上传、打开 H5、接收轻量状态 | PDF 编辑、Base64 传输、OCR、导出 |
| `miniprogram/` | 兼容入口；上传后传 `documentId` | PDF 编辑和大 payload IPC |

## 必须遵守

- 生产级 PDF 处理逐步迁移到 `pdf-service`；前端 `pdf-lib` 和 Tesseract 只在显式 `window.__PDF_OFFLINE_MODE__ === true` 的离线实验模式启用。
- H5 只向后端发送结构化编辑元数据和轻量 `documentId`，不通过 URL hash、query、WebView message 或 Base64 分片传输 PDF。
- `Uint8Array`、`PDFDocumentProxy`、canvas、render task 和其他大对象不得进入 Vue 深层响应式状态；使用 `pdfRuntimeStore.js`、普通模块缓存或 `shallowRef`。
- H5 与后端交互集中在 `uniapp-h5/src/api/`；`src/utils/backendApi.js` 仅作为兼容重导出入口，除非必须，不在其中新增业务实现。
- 生产导出、OCR、页面操作和原文文字编辑必须通过后端 job 生成结果文档；失败只能重试或报告原因，不得静默切换另一套 PDF 引擎。
- 坐标转换优先使用当前页 `viewport.convertToPdfPoint(...)`，禁止重新引入固定 `scale=1.5` 作为主路径。
- 页面释放、文档切换和结果重载必须清理 render task、canvas、observer、监听器、编辑 DOM 和大对象缓存。

## 修改原则

- 修根因，避免无关重构；不借功能修改顺手修复无关问题。
- 修改请求/响应结构时同步更新 OpenAPI、后端测试和 H5 API helper。
- 新增坐标、导出、历史记录、加载或生命周期行为时，补充小而聚焦的回归测试。
- 业务实现应进入对应 feature/API/service 模块，不再向兼容入口堆积实现。
- 不添加未经要求的代码注释、版权头、临时脚本或生成物。

## 开发命令

### H5

```powershell
cd uniapp-h5
npm install
npm run dev
npm run build
```

默认后端为 `http://localhost:8000`；可通过 `VITE_PDF_API_BASE_URL` 覆盖，模板见 `uniapp-h5/.env.example`。

### 后端

```powershell
cd pdf-service
uv sync --extra dev --extra s3
uv run uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
uv run pytest
```

中文导出字体可通过 `PDF_SERVICE_CJK_FONT` 指定。需要 RQ 时使用 `uv run --extra rq rq worker pdf-service`。

### 联调

从仓库根目录运行 `./scripts/dev.ps1`，默认 H5 为 `http://localhost:5173`，后端为 `http://localhost:8000`，OpenAPI 为 `/docs`。
