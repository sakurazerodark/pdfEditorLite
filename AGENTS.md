# AGENTS.md

这是仓库级代理入口。项目说明已按主题拆分到 `docs/agent/`；修改代码前只需阅读与任务相关的文档，不要把专题细节重新堆回本文件。

## 必读规则

- 当前代码是事实来源；发现文档与代码冲突时，先确认代码行为，再更新对应专题文档。
- 需求、架构边界、API 约束、验证清单和近期状态分别维护在专题文档中。
- 完成一个功能或优化闭环后自动提交 Git。
- 不要顺手修改 `README.md` 的编码或内容。
- 不要提交 `dist/`、临时 PDF、OCR 输出、本地缓存、`pdf-service/.data/`、`__pycache__/` 等生成物。
- 所有编辑应遵守适用目录下更深层的 `AGENTS.md`；当前仓库未发现其他层级文件。

## 阅读入口

| 任务 | 文档 |
| --- | --- |
| 通用协作规则、模块职责、文件边界 | `docs/agent/project-rules.md` |
| 前后端协同架构、小程序边界、运行时大对象 | `docs/agent/architecture.md` |
| API、版本、job、存储和幂等契约 | `docs/agent/api-contract.md` |
| 编译、测试、构建和 PDF 回归要求 | `docs/agent/validation.md` |
| 原文文字编辑的能力边界、诊断和安全门槛 | `docs/agent/text-editing.md` |
| 已完成事项、未完成事项和后续路线 | `docs/agent/status.md` |
| 完整设计基线和历史决策 | `docs/backend-collaboration-design.md` |

## 快速验证

```powershell
cd pdf-service
uv run python -m compileall -q app
uv run pytest

cd ..\uniapp-h5
node --test test-refactor-boundaries.cjs test-native-text-edit-diagnostics.cjs test-native-text-selection.cjs
npm run build
```

涉及 PDF、坐标、导出、历史记录、文档加载或生命周期时，必须同时检查 `docs/agent/validation.md` 的专项清单。涉及原文文字编辑时，必须遵守 `docs/agent/text-editing.md`；不得把当前受限能力宣传为通用 Adobe 式原生编辑，也不得静默切换到前端 PDF 引擎。
