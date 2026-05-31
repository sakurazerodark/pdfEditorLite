# AGENTS.md

本文件用于指导后续编码代理在本仓库中工作。请优先遵循这里的项目边界、架构方向和验证要求。

## 文档管理原则

- 项目需求、当前状态、检查清单、近期 TODO 统一维护在 `AGENTS.md`。
- `.agent/rules` 只保留编码、API、架构、数据库等专项规范，不再存放项目需求副本。
- 如发现代码与本文冲突，以当前代码和数据库脚本为准，更新本文后再继续开发。
- 如遇到需要改代码才能解决的问题，先确认方案和影响范围。
- 完成实现、优化或功能闭环后，按项目流程提交到 Git；提交前需确认本次变更范围。
- 本文档应随着功能完善同步修改

## 项目背景

这是一个实验性质的轻量 PDF 编辑器。当前仓库主要包含三部分：

- `uniapp-h5/`：主编辑器，基于 Vue 3 + Vite。当前使用 `pdfjs-dist` 渲染 PDF，使用 `pdf-lib` 做前端 PDF 修改/导出，使用 `tesseract.js` 做 OCR 实验。
- `uniapp-mp/`：uni-app 小程序壳，用于承载 H5 编辑器，并提供小程序原生能力。
- `miniprogram/`：较早期的原生微信小程序壳。

当前纯前端方案已经暴露出明显边界：大 PDF 内存压力高、小程序 WebView/Base64 传输容易超时、中文/CJK 字体导出不稳定、OCR 和导出任务过重。

## 目标架构

后续开发优先采用以下方向：

1. `uniapp-h5` 继续作为主编辑界面。
2. 小程序只作为入口壳，负责选文件、上传、登录、支付、分享、打开 H5 等能力。
3. 新增后端 PDF 服务，承接重型 PDF 操作：
   - PDF 导出与合成
   - 中文/CJK 字体嵌入
   - 页面合并、拆分、重排、旋转
   - OCR
   - 批注和表单扁平化
   - 压缩、修复、线性化
4. 大 PDF 不应长期保存在前端响应式状态中。生产环境应使用对象存储或后端临时存储，前端只传递 `fileId` 或签名 URL。
5. 草稿应保存为结构化编辑元数据，而不是重复保存整份 PDF 二进制。

推荐后端技术栈：

- FastAPI：HTTP API
- PyMuPDF：PDF 页面处理、绘制文本、绘制批注、坐标转换辅助
- qpdf：PDF 结构修复、优化、线性化
- OCRmyPDF/Tesseract 或云 OCR：OCR 任务
- Redis + Celery/RQ/Arq：长任务队列
- OSS/COS/S3 兼容对象存储：生产文件存储

## 前端边界

修改 `uniapp-h5` 时请遵守：

- `pdf.js` 主要负责预览和渲染，不要把它当完整 PDF 编辑引擎。
- 不要把 `Uint8Array`、`PDFDocumentProxy`、canvas 对象、大型二进制对象放入 Vue 深层响应式状态。
- 大对象优先使用 `shallowRef`、`markRaw`、普通模块级变量或显式缓存。
- 禁止通过 URL hash、query、WebView message、Base64 分片 IPC 传输大 PDF。
- 小程序集成应先上传文件，再把轻量的 `fileId` 或 URL 传给 H5。
- 不要把前端 `pdf-lib` 导出视为生产级中文/复杂 PDF 方案。

## 推荐重构顺序

除非用户明确要求其他任务，否则优先按以下顺序推进：

1. 分离 PDF 二进制状态和编辑元数据。
2. 将前端导出替换为后端导出 API。
3. 在 `PdfCanvas.vue` 和渲染工具中加入 PDF 页面虚拟渲染。
4. 为离屏页面增加 render task 取消、canvas 清理和缓存释放。
5. 将 OCR 和大文件处理迁移为后端异步任务。
6. 保持小程序壳足够薄，不承载核心编辑流程。

## 开发命令

在对应子项目目录中执行命令。

### H5 编辑器

```bash
cd uniapp-h5
npm install
npm run dev
npm run build
```

### uni-app 小程序壳

```bash
cd uniapp-mp
npm install
npm run dev:mp-weixin
npm run build:mp-weixin
```

## 代码规则

- 遵循 `uniapp-h5` 中已有的 Vue 3/Vite 写法。
- 保持改动范围收敛，不要为小需求做大范围重写。
- PDF 页面、坐标、批注、表单等数据优先用结构化对象表示，避免临时字符串协议。
- 未经明确收益评估，不要为了 PDF 内部处理引入新的大型前端依赖。
- 修改坐标转换、导出、历史记录、文件加载时，应补充小而聚焦的测试或验证脚本。
- 不要提交 `dist/`、临时 PDF、OCR 输出、本地缓存等生成物。

## PDF 坐标注意事项

PDF 坐标通常以页面左下角为原点；浏览器/canvas 坐标通常以左上角为原点。修改元素定位、导出和绘制逻辑时：

- 优先使用 `pdf.js` 的 `viewport.convertToPdfPoint(...)`。
- 测试旋转页面。
- 测试不同缩放比例。
- 测试同一文档中页面尺寸不一致的情况。
- 不要硬编码固定缩放比例作为长期方案。

## 小程序原则

小程序不应承担核心编辑流程。它应该只负责：

- 选择或接收 PDF 文件
- 上传文件
- 获取 `fileId` 或签名 URL
- 打开 H5 编辑器
- 必要时接收 H5 的轻量状态消息

应避免：

- 传输整份 PDF 的 Base64
- 高频 WebView 消息传递大 payload
- 在小程序运行时内执行 OCR 或 PDF 导出

## 后端 API 草案

第一版后端 MVP 可以从以下接口开始：

```text
POST /documents
  上传 PDF，返回文档元数据。

GET /documents/{id}
  获取文档元数据和签名读取 URL。

POST /documents/{id}/draft
  保存编辑元数据 JSON。

GET /documents/{id}/draft
  读取编辑元数据 JSON。

POST /documents/{id}/export
  根据编辑元数据创建导出任务。

GET /jobs/{id}
  查询导出/OCR 任务状态。

GET /documents/{id}/download
  获取导出 PDF 的签名下载 URL。
```

导出请求必须以编辑元数据为核心。前端发送页面操作、批注、表单字段、文本编辑区域、OCR 区域等 JSON，由后端生成最终 PDF。

## 验证清单

PDF 相关改动完成前，至少确认：

- 被修改的前端项目 `npm run build` 通过。
- 小 PDF 可以正常打开。
- 导出链路没有破坏现有基础功能。
- 虚拟渲染改动后，多页 PDF 不会一次性渲染所有页面。
- 中文文本不会在目标导出路径中静默丢失。
- 大文件没有通过小程序 WebView 消息传输。
- 关闭、切换文档后，render task、canvas 引用和大对象缓存能释放。

## 已知风险点

- `uniapp-h5/src/utils/pdfManager.js` 当前职责过多，包含大量 DOM 级操作。修改时要谨慎，优先渐进拆分。
- 当前 `README.md` 在本地显示存在乱码。除非用户明确要求修复文档编码，否则不要顺手改 README。
- 前端 OCR 和前端导出仍属于实验路径，不应作为长期生产方案。

