# 验证清单

## 基础命令

后端：

```powershell
cd pdf-service
uv run python -m compileall -q app
uv run pytest
```

前端：

```powershell
cd uniapp-h5
node --test test-refactor-boundaries.cjs test-native-text-edit-diagnostics.cjs test-native-text-selection.cjs
npm run build
```

修改底部工具菜单时，额外运行 `node --test test-tool-panel-layout.cjs`：覆盖 320/375/480/768/1280px 下隐藏面板零占位、工具条与底部导航间距、单行高度、功能名称、收起/展开、横向滚动和桌面箭头交互。

最后运行 `git diff --check`。已有依赖弃用、ResizeObserver、包大小和 pdf.js eval 警告若未由本次修改引入，可记录但不要顺手修复。

## 每次 PDF 改动

- 小 PDF 可以打开、切换和关闭；源 PDF bytes 不被意外修改。
- 导出链路、草稿恢复、下载 URL 和 job 错误仍兼容现有 API。
- 多页 PDF 只在视口附近创建实际渲染层，离屏页释放 canvas、DOM、render task 和 observer。
- 中文/CJK 文本不静默丢失；后端导出或文字编辑必须明确字体不可用、替换或拒绝原因。
- 不存在通过小程序 WebView 消息传输大文件的路径。
- 文档切换、结果加载、退出编辑态后，大对象和监听器均被清理。

## 契约改动

除基础命令外，还应检查：

- `GET /openapi.json` 与预期契约一致。
- `uniapp-h5/src/api/` 和兼容入口仍能解析字段别名。
- `pdf-service/tests/test_api.py` 覆盖请求、响应、错误和版本行为。
- job 的 queued/running/succeeded/failed、重试、stale lease 和 requestId 幂等行为。
- 结果文档重新打开后可渲染、文本可检索，且源文档版本绑定正确。

## 坐标与页面操作

修改坐标转换、导出绘制、OCR 选区或页面操作时至少覆盖：

- 旋转页面、不同缩放比例、CSS 显示缩放和滚动。
- 同一文档内不同页面尺寸、CropBox 和异尺寸页面。
- 插入、删除、旋转、重排、合并、拆分后的页码映射。
- AcroForm widget 保留、字段映射、批注和编辑区映射。
- 结果 PDF 可重新打开，未编辑区域渲染差异在既定阈值内。

## 原文编辑专项

运行：

```powershell
cd uniapp-h5
node --test test-native-text-edit-diagnostics.cjs test-native-text-selection.cjs
```

后端需覆盖 text-layout、文本/hash/版本校验、错误页码、字体复用与替换、CJK、扩宽、背景安全、重复编辑、旧结果证明、签名/加密和源 bytes 保持。真实 PDF 回归不得提交仓库；只提交脱敏夹具、测试和文档。
