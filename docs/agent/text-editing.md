# 原文文字编辑边界

## 对外能力

当前用户可见能力只有两类：

- `native-content-stream`：严格白名单的简单内容流编辑 MVP。
- `fixed-line-visual-replacement`：受限视觉替换；删除旧字形并绘制替换文本，生成独立结果文档。

当前路径不是 PDF 原内容流的通用原位修改，不得宣传为 Adobe 式原生编辑。路线图完成前不能承诺任意 PDF 无损编辑，也不能自动回退到 H5 本地 PDF 引擎。

## text-layout 契约

`GET /documents/{id}/text-layout` 返回绑定 `contentVersion/layoutVersion` 的文本 run、字符框和稳定 ID；同一视觉行的相邻 run 可返回行级 `editTarget`。响应可包含原字体、实际字体、字号、`baselinePdfX/baselinePdfY` 和替换说明。

H5 使用鼠标左键拖拽矩形框选页面区域，按 PDF 坐标匹配后端 run。绿色范围可点击编辑；跨行或红色拒绝范围保留提示并拒绝整体编辑。不得依赖浏览器双击或原生文字选择作为唯一入口。

## DOM 编辑意图与后端复刻

H5 的 textLayer DOM 是用户编辑的交互来源，但不是 PDF 的权威模型。单 run 已直接把与后端 layout run 对应的原始 text span 作为编辑宿主；多 span 行编辑目前仍使用兼容 overlay，后续再迁移为第一个原始 span 承载合并文本并隐藏其余选中 span。任何模式都不得把 HTML/CSS 当作后端 PDF 输入。

DOM 编辑提交的是结构化编辑意图，不提交 HTML、CSS、浏览器 Range 或未经验证的 DOM 几何。最小契约包含 `contentVersion`、`layoutVersion`、稳定 `runId/spanIds`、`expectedTextHash`、`replacementText`、原始 PDF 坐标/基线以及可选的字体 profile 提示。`text-layout` 会为可识别字体返回 `fontProfile.previewFamily`，前端编辑时用它作为浏览器预览或 fallback；提交的 profile 仅用于协商和诊断，后端必须重新从源 PDF 和版本化 text-layout 验证所有权威字段。

“1:1 复刻”表示后端复刻同一个 run 集合、替换文本、原始范围、基线、字号、颜色、扩宽策略和字体 profile，不表示把 DOM 像素或 CSS 排版转换成 PDF。单次 Enter 只更新本地预览并进入 pending manifest；页面虚拟释放或文档重载后，前端必须从 pending manifest 恢复对应页的 DOM 预览，不能回退到源文本；批量 flush 时后端一次校验操作集合并发布一个结果文档，导出前必须完成 flush。canvas 中的旧字形仍然存在，原位 DOM 编辑必须绑定原选择范围的遮挡/重绘策略；非安全背景、邻近绘制或字体不一致时应拒绝或明确标记为近似预览。用户可点击“重新渲染”主动完成 flush 并加载后端返回的最终 PDF，导出按钮仍只负责下载。

字体必须通过版本化 profile 协商。profile 至少绑定前端 CSS/WebFont、后端 PDF 字体资源、字体版本和字形覆盖；前端系统同名字体不能直接视为后端可复用字体。后端无法提供同一 profile 时，编辑宿主使用 profile 的 CSS fallback，最终结果以服务端实际字体为准，并通过 `textStyle`、`fontProfile` 和 warnings 返回差异说明。

大量修改使用 `pending edits` 和分块 manifest。分块按操作数、涉及页数或 UTF-8 报文大小限制，使用同一源 `contentVersion` 并支持幂等重试；分块不各自生成完整 PDF，最终提交由后端一次打开源文档、应用已验证编辑并发布一个结果文档。

## 安全门槛

- 严格白名单 native MVP 仅支持单页唯一 `Tj`、标准 Type 1 字体、可验证 ASCII、无签名/加密和简单文本状态。
- fixed-line 可在具备安全背景和可用 CJK 字体时处理 CJK；复杂字体、跨行重排、混合字号、签名、未知字体、溢出或不安全背景必须明确拒绝。
- 视觉替换只排除能由绘制序号、矩形范围和作用域精确对应的单一纯白、不透明、无描边填充矩形；近白/彩色、透明、描边、复合路径、图像、裁剪、透明组、可选图层或未知内容均视为阻挡。
- 旧结果的描边遮罩只有在服务端能验证唯一成功的 `fixed-line-visual-replacement` job、源/结果版本、原文、稳定 run ID 和遮罩几何时才能识别；证明绑定内部 `contentVersion`，不接受前端输入，不出现在公开响应中，也不传播到页面操作/OCR/导出。
- `allowHorizontalExpansion` 默认关闭；H5 仅对 fixed-line 显式启用。扩宽仅允许未旋转的水平单行向右延伸到安全空白，须检查实际字形边界、其他文字/绘图/图像/控件/批注、CropBox 和页边界；不改字号、不换行、不移动邻近内容。

## 字体规则

后端优先复用唯一对应的标准 Type 1 或可读嵌入字体，保持原 point 字号和基线。嵌入字体必须通过字符覆盖和有界字形渲染检查；原资源编码不适合直接复用但字形验证通过时，必须以新字体资源重新嵌入原字体，不能因此整段 fallback；只有字形覆盖或安全校验失败时，才能使用静态白名单中的 Courier New、Arial、Times New Roman 等已确认文件，并公开报告默认替换及原因，不静默猜测字体。

redaction 后注册字体时，为新编辑资源独立复制 Type 0 字典并生成替换字符的 ToUnicode 映射，避免共享字形或空格提取错误。发布前必须验证替换文本可提取。

## H5 交互与诊断

- 选区、候选范围、浏览器 Range 匹配统一使用文本层实际显示尺寸与未变换 CSS 尺寸的比例转换回局部坐标；不得混用 `clientX/clientY` 与未缩放 viewport 坐标，不读取固定 zoom。
- 高亮只显示底色，不重复绘制文字；单 run 编辑入口直接使用原始 text span，复合行仍使用独立实白底 DOM 层，宽度随输入增长且不小于原范围。原始 span 宿主和 overlay 都必须保留等价的旧字形遮挡能力。取消、失败、提交和释放页面时恢复原始 span 和范围指示。
- `.textLayer` 默认透明度可能导致编辑层重影；原文编辑模式临时将父层透明度设为 1，普通预览保留原值。
- 输入法组合期间忽略 Enter/Esc 快捷键（`isComposing` 或 `keyCode=229`）；普通 Enter 提交，普通 Esc 取消。日志必须区分无修改/空文本、清理、任务提交、轮询、下载和结果加载。
- 文字编辑在 pending 阶段不创建 job、不下载 PDF；Enter 只更新 DOM 并进入 pending manifest，达到 64 个操作上限或导出前才提交有限批次，批次只下载一次结果 PDF。任务轮询使用 150ms 起步、1.5 倍退避、最高 1 秒；结果 PDF 必须重新解析并虚拟渲染，不使用本地伪修改。

诊断默认记录浏览器 `[PDF text edit]` 结构化日志，最近 200 条保存在 `window.__PDF_TEXT_EDIT_LOG__`；设置 `window.__PDF_TEXT_EDIT_DEBUG__ = false` 可关闭。复现时清空日志后检查 `page:event:pointerdown`、`range:edit-rejected`、`edit:detached`、`edit:event:blur`、`edit:dom-change`、`render:release-edit-page` 和 `finish:called`。日志可能含用户文本，分享前必须脱敏。

## 原文编辑路线

后续按以下顺序推进，不跨越验收门槛：

1. 建立脱敏回归语料和自动视觉/文本差异基线，覆盖嵌入/未嵌入字体、CJK、旋转页、非白底、透明内容、表单和签名。
2. 改进 fixed-line 的 run 呈现、字体复用、遮罩安全判定和失败解释。
3. 对低层内容流库与商业 SDK 做短期验证，比较保真、复杂字体、表单/批注、签名、部署、许可和维护成本。
4. 按输入特征逐类扩大 native 支持；每新增字体编码、旋转/CropBox、共享资源或多行能力，先加入回归语料和失败边界测试。

启用 native 新能力前，必须证明结果可重新打开、文本可检索、未编辑区域通过视觉阈值，且原字体不可复用、文本溢出、签名、增量更新、资源共享和部署授权均有明确行为。
