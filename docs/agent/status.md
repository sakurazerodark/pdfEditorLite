# 当前状态与路线

## 已完成基线

- 小程序和 H5 正式入口先上传到 `/documents`，通过 `documentId` 协同，不再传 PDF Base64/hash 分片。
- H5 bytes、PDF proxy、tab bytes 和布局缓存已移出 Vue 深层响应式状态；多页渲染已虚拟化并释放离屏资源。
- 草稿、导出、OCR、页面操作和文字编辑均已接入后端文档/job 主链路；前端实现只保留显式离线实验 fallback。
- 导出支持 editAreas、批注、表单字段、flatten 和 CJK 字体；页面操作支持插入、删除、旋转、重排、合并、拆分及页码映射。
- 后端支持本地/S3 存储、流式文件读取、presigned URL 回退、线程池或可选 RQ/Redis、stale heartbeat、requestId 幂等和结果文档恢复。
- 原文编辑已支持 text-layout、单 run native 白名单、fixed-line 视觉替换、CJK 字体判定、扩宽安全检查、连续再次编辑和内部旧遮罩证明。
- 2026-10-04 主文件职责拆分已完成：H5 HTTP 交互在 `src/api/`，功能在 `src/features/`；后端 schemas、repository、HTTP、job、文字和导出服务已拆分，兼容入口保留。
- 2026-10-04 H5 页面渲染完成后的 overlay 重绘已改为按页执行；全量重绘仍保留给草稿恢复等全局场景，避免多页文档在每个页面完成渲染时重复重绘全部页面。
- 2026-10-04 原文编辑性能与交互已优化：结果 PDF 的 pdf-lib/pdf.js 解析并行，文字任务轮询起步间隔降至 50ms（上限 500ms），重复编辑结果统一保持单一 -edited.pdf 后缀；Escape 可取消编辑并退出原文替换模式。

- 2026-10-04 文本编辑请求与结果文档优化：并发健康检查和同一 job 轮询合并，避免重复请求；字体资源优先复用，ASCII 的 Courier/Arial/Times 家族在缺少嵌入字体时优先使用 PDF 标准字体，避免完整系统字体造成首轮体积膨胀；连续编辑结果通过 pikepdf/PyMuPDF 回归，文件大小稳定且文本可提取。
- 2026-10-05 原文编辑后端首轮性能优化：runs 布局使用轻量 `dict` 提取并关闭字符明细；fixed-line 结果优先使用 PyMuPDF 增量保存，检测大体积嵌入字体时保留压缩保存路径；替换文本校验改为局部裁剪区域，后端全量 pytest（162 项）通过。
- 2026-10-05 修复嵌入字体编码差异导致的整段字体降级：字形覆盖验证通过但原资源不是 `Identity-H` 时改为重新嵌入原字体，仅在覆盖或安全校验失败时 fallback；新增非直接 CMap 回归，后端全量 pytest（164 项）通过。
- 2026-10-05 修复 pending 文字修改在虚拟分页释放后丢失：页面 text layer 重建时恢复 pending DOM 预览；导出旁新增“重新渲染”，先 flush 后端结果并在界面内加载，不触发下载；H5 相关回归通过。
- 2026-10-05 修复重渲染时 text layer 尚未完成导致页面仍显示旧文字：等待 pdf.js text layer 任务完成后再恢复 pending 预览，并主动渲染当前页；H5 三组回归（43 项）通过。
- 2026-10-05 修复快速滚动时虚拟分页依赖 IntersectionObserver 延迟回调导致页面显示旧内容：滚动帧按页面真实可视几何位置同步渲染/释放，观察器仅负责唤醒同步，并清理滚动监听生命周期。
- 2026-10-05 补充后端文字结果的页级刷新：批次涉及的 pageNum 作为优先页传入文档重载，仅后台预渲染改动页并保留其最新 canvas/text layer，避免必须先激活页面才能看到结果。
- 2026-10-05 修复 pending 原文预览的视觉层：确认后保留源文本宽度作为不透明遮罩，避免替换文字变短时与 canvas 原字重叠；再次框选 pending 文本时保持黑字和白底，不再透明显示旧字。
- 2026-10-05 修复长文本替换后的选区宽度：将 pending 预览的可视宽度比例同步到临时 text-layout 的 `pdfW`，避免二次框选仍按原文字范围命中。
- 2026-10-05 修复文字编辑与重渲染/页面操作协同：pending 预览所在 text layer 保持不透明，重渲染保留当前运行时标注，页面操作前等待文字批次完成，避免旧 layout 触发版本冲突。
## 尚未完成

- 目标环境尚未完成真实 Tesseract/OCRmyPDF、语言包、超时和失败恢复验证。
- RQ/Redis 的生产断电恢复、重投递、租约、共享 CAS 和多实例唯一约束仍需验证；默认线程池仅适合本地开发。
- 旋转/CropBox、异尺寸页面、AcroForm、跨文档合并、S3 凭证/生命周期/故障恢复仍需真实环境验证。
- 文档和草稿尚无用户身份隔离；跨文档搜索、列表和删除当前是全局范围。
- requestId 幂等目前只在单进程内串行化，多实例需要共享唯一约束或分布式锁。
- 原文编辑仍不是通用原生编辑；回归语料、商业/低层引擎评估和 native 支持范围扩展按 `text-editing.md` 路线执行。
- DOM 编辑意图复刻方案已部分落地：单 run 使用原始 textLayer span 作为交互宿主，text-layout 和任务结果均返回稳定字体 profile；前端编辑时应用 profile 的 `previewFamily`，提交只回传结构化提示。复合行原位宿主和断电可恢复的 chunked manifest 仍未实现；当前已支持内存 pending 队列、有限多操作 text-edit batch、批量结果一次写出以及导出前 flush。HTML/CSS 不作为后端输入，后端继续依据稳定 run、PDF 坐标和版本复刻操作。

## 已知独立问题

主文件拆分前已存在一个导出问题：`exportPdfWithBackend` 传给 `createExportJob` 的 `buildExportPayload(tab)` Promise 未等待，真实 HTTP adapter 可能因此丢失 edits。该问题应作为独立功能修复，并补充真实 HTTP payload 回归，不要把职责拆分验证误认为已修复。

## 当前验证基线

2026-10-04 的职责拆分闭环已记录为：后端 compileall、全量 pytest（161 项）、H5 回归（36 项）、H5 build 和 `git diff --check` 通过；OpenAPI 与拆分前 HEAD 对照一致，20 页 PDF 回归确认仅视口附近页面渲染。后续改动应重新运行与改动相关的专项验证，不能直接沿用该基线。

## 设计基线

完整协同决策、版本模型、任务竞态边界和后续设计见 `docs/backend-collaboration-design.md`。该文档保留设计细节；本目录文档只维护代理执行所需的规则、边界和当前状态。
