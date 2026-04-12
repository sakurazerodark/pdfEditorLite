# 微信小程序 PDF 编辑器 Spec

## Why
开发一款面向 C 端个人的移动端 PDF 编辑器，优先满足微信小程序场景，并为未来扩展至 App 打下基础（采用小程序壳 + H5/WASM 编辑内核方案）。核心目标是要求完全离线可用，同时保障导出的文件对 Adobe Acrobat 和福昕阅读器高度兼容（可编辑性）。

## What Changes
- 初始化小程序壳工程：负责文件导入/缓存/导出分享、任务管理、与 web-view 通信。
- 初始化 H5 编辑内核工程：负责 PDF 渲染、批注、页面编辑、表单、OCR（基于 WASM）。
- 实现 MVP 核心功能：查看 + 批注、页面编辑（插入/删除/旋转/裁剪/排序/合并/拆分等，优先 ≤10 页）。
- 实现 AcroForm 表单制作/填写。
- 实现离线 OCR/扫描功能（生成新的可搜索 PDF，局部快速处理，全局走本地队列）。

## Impact
- Affected specs: 离线文档处理、本地后台任务队列管理、H5 与小程序通信桥接。
- Affected code: 全新项目，涉及小程序原生壳端与 H5 WASM 前端内核。

## ADDED Requirements
### Requirement: 离线 PDF 编辑内核 (H5/WASM)
系统 SHALL 提供完全基于本地浏览器环境（WASM）的 PDF 渲染与编辑能力。
#### Scenario: 离线加载与渲染
- **WHEN** 用户在无网络环境下打开已缓存的 PDF 文件
- **THEN** 文件正常渲染，可进行批注、编辑等操作。

### Requirement: 微信小程序宿主壳
系统 SHALL 提供微信小程序原生的文件管理与 WebView 桥接。
#### Scenario: 文件导入与传递
- **WHEN** 用户在小程序中选择本地 PDF
- **THEN** 小程序将文件缓存并传递给 WebView 内的 H5 编辑器加载。

### Requirement: 页面编辑
系统 SHALL 允许对文档（优先 ≤10 页）进行页面级编辑。
#### Scenario: 删除单页
- **WHEN** 用户选中一页并点击删除
- **THEN** 该页被移除，文档重新渲染。

### Requirement: 表单制作与填写
系统 SHALL 支持 AcroForm 标准表单。
#### Scenario: 跨平台兼容
- **WHEN** 用户导出含有填写表单的 PDF
- **THEN** 优先写回 PDF 标准 Annotation + AP 外观流，保证在 Adobe Acrobat 和福昕阅读器中可继续编辑和填写。

### Requirement: 离线 OCR
系统 SHALL 提供本地运行的 OCR 能力。
#### Scenario: 局部框选 OCR
- **WHEN** 用户框选单页局部区域进行 OCR
- **THEN** 优先在本地快速处理并实时返回识别结果。
#### Scenario: 全文 OCR
- **WHEN** 用户对整个文档进行 OCR
- **THEN** 放入本地队列/后台任务，完成后生成一份新的可搜索 PDF（不覆盖原文件）。
