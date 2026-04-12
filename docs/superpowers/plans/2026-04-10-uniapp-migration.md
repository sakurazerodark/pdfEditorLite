# Uni-app 迁移实施计划 (Vue 3 + Vite)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将现有的 Vanilla JS PDF 画板 (`h5-core`) 和原生小程序 (`miniprogram`) 迁移重构为基于 Vue 3 + Vite 的 uni-app 项目，继续保留 `<web-view>` 架构以确保 `pdf.js` 和 `pdf-lib` 的 100% 兼容性。

**Architecture:** 
采用**双项目结构**或**条件编译结构**。为了职责清晰，我们将创建两个基于 Vite 的 uni-app 工程：
1. **`uniapp-h5` (前端画板)**：编译为 H5 端，部署在服务器上，提供 PDF 渲染、标注、表单、编辑等核心功能。
2. **`uniapp-mp` (小程序壳子)**：编译为微信小程序端，负责系统原生能力（如从聊天记录选文件）和嵌套 `uniapp-h5` 的 WebView。

**Tech Stack:** Uni-app (Vue 3), Vite, pdf.js, pdf-lib, tesseract.js, 微信小程序 API。

---

### Task 1: 初始化 Uni-app H5 项目 (uniapp-h5)

**Files:**
- Create: `/workspace/uniapp-h5` (项目目录)
- Create: `/workspace/uniapp-h5/package.json`

- [ ] **Step 1: 使用 Vue CLI/Vite 创建项目**

```bash
cd /workspace
npx @vue/cli init dcloudio/uni-preset-vue#vite uniapp-h5
# 如果由于网络原因失败，可以直接通过 npm create vite@latest 创建标准的 Vue3 项目，然后再引入 uni-app 插件。
# 考虑到我们的 H5 纯粹是为了 Web 运行，甚至可以直接创建一个标准的 Vue 3 (Vite) 项目来替代原有的 h5-core。
```
*(注：为了最大化发挥 Vue 3 的优势，如果 H5 端不需要编译成小程序，直接创建标准的 Vue 3 Vite 项目即可。这里我们将 `uniapp-h5` 作为一个纯净的 Vue 3 Web App 来实现。)*

```bash
cd /workspace
npm create vite@latest uniapp-h5 -- --template vue
cd uniapp-h5
npm install
npm install pdfjs-dist@3.11.174 pdf-lib tesseract.js
```

- [ ] **Step 2: 验证项目可运行**

```bash
cd /workspace/uniapp-h5
npm run build
```
Expected: PASS，成功生成 dist 目录。

### Task 2: 迁移核心工具类和静态资源

**Files:**
- Create: `/workspace/uniapp-h5/src/utils/pdfManager.js`
- Create: `/workspace/uniapp-h5/src/utils/historyManager.js`

- [ ] **Step 1: 抽离 PDF 状态管理**
将 `h5-core/main.js` 中的全局变量 (`currentPdfBytes`, `annotations`, `formFieldsData` 等) 迁移到 Vue 3 的 `reactive` 或 `ref` 状态管理中，或者封装在一个单例类中。

```javascript
// src/utils/pdfState.js
import { reactive, shallowRef } from 'vue';

export const pdfState = reactive({
  currentPdfBytes: null,
  currentPdfDocument: null,
  annotations: [],
  formFieldsData: [],
  editAreasData: [],
  numPages: 0,
  currentPage: 1,
  isSigned: false,
});

// 使用 shallowRef 避免 Vue 对大型对象进行深度代理，引发性能问题
export const pdfDocRef = shallowRef(null);
```

- [ ] **Step 2: 抽离 PDF 渲染逻辑**
将 `renderPdfFromBytes` 提取为可复用的函数，并确保能通过 `pdfDocRef` 获取页面。

### Task 3: 拆分 Vue 组件 (UI 重构)

**Files:**
- Create: `/workspace/uniapp-h5/src/components/TopBar.vue`
- Create: `/workspace/uniapp-h5/src/components/ToolPanel.vue`
- Create: `/workspace/uniapp-h5/src/components/PdfCanvas.vue`
- Modify: `/workspace/uniapp-h5/src/App.vue`

- [ ] **Step 1: 重构顶部导航和操作栏 (TopBar.vue)**
将 `index.html` 中的 `#header` 和相关的导出按钮、标签页管理迁移到此组件。

- [ ] **Step 2: 重构底部工具面板 (ToolPanel.vue)**
将 `panel-annotate`, `panel-pages`, `panel-form` 等面板迁移到此组件，使用 Vue 的 `v-if` 或 `v-show` 进行条件渲染，取代原有的 `class="active"` 切换逻辑。

- [ ] **Step 3: 重构画板核心 (PdfCanvas.vue)**
这是最核心的组件。将 `h5-core/main.js` 中的鼠标事件 (`mousedown`, `mousemove`, `mouseup` 以及触摸事件) 绑定到该组件内的容器上。
确保 Vue 的模板中包含 `#pdf-container` 和多页循环渲染的逻辑：
```vue
<template>
  <div id="pdf-scroll-container">
    <div id="pdf-container">
      <div v-for="page in pages" :key="page.num" class="page-wrapper" :data-page-num="page.num">
        <canvas :id="'canvas-page-' + page.num"></canvas>
        <div class="annot-layer"></div>
        <div class="form-overlay"></div>
      </div>
    </div>
  </div>
</template>
```

### Task 4: 重构小程序端 (uniapp-mp)

**Files:**
- Create: `/workspace/uniapp-mp`

- [ ] **Step 1: 初始化 Uni-app 项目**
通过 HBuilderX 或 CLI 创建标准的 uni-app 默认模板。
```bash
npx @dcloudio/uni-cli init uniapp-mp
```

- [ ] **Step 2: 编写 WebView 页面**
在 `uniapp-mp/pages/index/index.vue` 中，实现与原本 `miniprogram/pages/index` 相同的逻辑：
```vue
<template>
  <view class="container">
    <!-- 未选择文件时显示上传按钮 -->
    <button v-if="!pdfUrl" @click="chooseMessageFile">从微信聊天选择 PDF</button>
    <!-- 选择后嵌套 H5 -->
    <web-view v-if="pdfUrl" :src="h5Url" @message="onPostMessage"></web-view>
  </view>
</template>

<script setup>
import { ref } from 'vue';

const pdfUrl = ref('');
const h5Url = ref('http://localhost:5173/'); // 部署后的 H5 地址

const chooseMessageFile = () => {
  uni.chooseMessageFile({
    count: 1,
    type: 'file',
    extension: ['.pdf'],
    success: (res) => {
      const tempFilePath = res.tempFiles[0].path;
      // 读取文件并转换为 base64 传递给 H5
      uni.getFileSystemManager().readFile({
        filePath: tempFilePath,
        encoding: 'base64',
        success: (readRes) => {
          // 这里可以利用 web-view 的 URL 传参或直接传递
          // 由于 base64 可能很大，最佳实践是在 H5 内直接暴露上传按钮，或通过服务端中转
        }
      });
    }
  });
};

const onPostMessage = (e) => {
  console.log('Received message from H5:', e.detail.data);
};
</script>
```

### Task 5: 联调与测试

- [ ] **Step 1: 启动双端服务**
运行 H5 开发服务器：`cd uniapp-h5 && npm run dev`
运行小程序开发服务器：`cd uniapp-mp && npm run dev:mp-weixin`

- [ ] **Step 2: 测试核心交互**
验证画笔、标注、PDF拆分等功能在 Vue 3 的响应式体系下是否会引发异常的重新渲染。
*(注意：操作 `pdf-lib` 的二进制数据时，务必使用 `shallowRef` 或 `markRaw`，否则 Vue 的深度 Proxy 会导致浏览器卡死)*。

- [ ] **Step 3: 提交修改**
```bash
git add .
git commit -m "feat: migrate vanilla JS architecture to Vue 3 (uni-app) mono-repo structure"
```
