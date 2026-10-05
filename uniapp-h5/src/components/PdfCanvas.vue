<template>
  <div style="height: 100%; width: 100%; display: flex; flex-direction: column; position: relative;">
    <div id="dynamic-input-container">
      <input type="file" id="browser-file-input" accept="application/pdf" style="display: none;" @change="handleFileSelect" />
      <input type="file" id="browser-file-input-add" accept="application/pdf" style="display: none;" @change="handleFileSelect" />
      <input type="file" id="merge-file-input" accept="application/pdf" multiple style="display: none;" @change="handleMergeFileSelect" />
    </div>

    <!-- Floating Zoom Controls -->
    <transition name="fade-slide">
      <div class="zoom-controls glass" v-show="pdfState.tabs.length > 0">
        <button id="zoom-in-btn" @click="zoomIn">+</button>
        <span id="zoom-val">{{ Math.round(zoom * 100) }}%</span>
        <button id="zoom-out-btn" @click="zoomOut">−</button>
      </div>
    </transition>

    <div id="loading" style="display: none; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); z-index: 1000; background: rgba(0,0,0,0.8); color: white; padding: 12px 24px; border-radius: 20px; font-size: 14px;">正在渲染文件...</div>
    
    <transition name="fade-down">
      <div id="signature-warning" v-show="pdfState.isSigned" style="background: #fff3cd; color: #856404; padding: 10px 16px; text-align: center; font-size: 13px; border-bottom: 1px solid #ffeeba; flex-shrink: 0; z-index: 50; position: absolute; top: 60px; left: 0; right: 0; box-shadow: 0 4px 12px rgba(0,0,0,0.05);">
        ⚠️ 该文档包含数字签名，为保护签名有效性，所有编辑功能已禁用。
      </div>
    </transition>

    <div id="pdf-scroll-container">
      <transition name="fade-scale">
        <div class="upload-overlay" id="upload-overlay" v-show="pdfState.tabs.length === 0"
             @dragover.prevent="handleDragOver"
             @drop.prevent="handleDrop">
          <div class="welcome-title">欢迎使用 PDF Editor</div>
          <div class="upload-actions">
            <label class="upload-label" for="browser-file-input">
              <span style="font-size: 20px;">📄</span>
              <span>打开本地文件</span>
            </label>
            <button class="draft-btn" @click="openDrafts">
              <span style="font-size: 18px;">📁</span>
              <span>从草稿箱恢复</span>
            </button>
          </div>
          <span class="upload-hint">支持拖拽 PDF 文件到此区域</span>
        </div>
      </transition>
      
      <div id="pdf-wrapper" :style="{ width: wrapperWidth ? (wrapperWidth * zoom) + 'px' : 'auto', height: wrapperHeight ? (wrapperHeight * zoom) + 'px' : 'auto', margin: '0 auto', position: 'relative', transition: 'width 0.25s cubic-bezier(0.25, 0.8, 0.25, 1), height 0.25s cubic-bezier(0.25, 0.8, 0.25, 1)' }">
        <div id="pdf-container" :style="{ transform: `scale(${zoom})`, transformOrigin: 'top left', transition: 'transform 0.25s cubic-bezier(0.25, 0.8, 0.25, 1)', position: wrapperWidth ? 'absolute' : 'relative', top: 0, left: 0, minHeight: 'min-content' }">
          <div id="loading-inner" style="display: none;">等待接收小程序传入的文件...</div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { pdfState } from '../utils/pdfState.js';
import { renderPdfFromBytes, handleBoxMouseDown, handleBoxMouseMove, handleBoxMouseUp, handleMergeFileSelect } from '../utils/pdfManager.js';
import { createPdfTab } from '../utils/pdfRuntimeStore.js';
import {
  assertBackendReady,
  getDocumentCapabilities,
  getDocumentContentVersion,
  getDocumentId,
  getDocumentRevision,
  uploadDocument
} from '../utils/backendApi.js';

const zoom = ref(1.0);
const wrapperWidth = ref(0);
const wrapperHeight = ref(0);
let resizeObserver = null;

const zoomIn = () => {
  if (zoom.value < 3.0) {
    zoom.value += 0.2;
  }
};

const zoomOut = () => {
  if (zoom.value > 0.5) {
    zoom.value -= 0.2;
  }
};

const openDrafts = () => {
  window.location.hash = 'drafts';
};

const processFile = async (file) => {
  if (!file) return;

  const previousActiveTabId = pdfState.activeTabId;
  let createdTabId = null;

  const loadingEl = document.getElementById('loading');
  if (loadingEl) {
    loadingEl.style.display = 'block';
    loadingEl.innerText = 'Preparing PDF upload...';
  }

  try {
    // A local file becomes a formal editing session only after the backend has
    // accepted it. Do not create a pseudo-tab while the service is unavailable.
    await assertBackendReady();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (loadingEl) loadingEl.innerText = 'Uploading PDF...';
    const upload = await uploadDocument(bytes, file.name || 'document.pdf');
    const metadata = upload?.document || upload;
    const documentId = getDocumentId(metadata) || getDocumentId(upload);
    if (!documentId) throw new Error('Upload succeeded but the backend did not return documentId.');

    if (pdfState.activeTabId) {
      const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
      if (currentFile && pdfState.currentPdfBytes) {
        currentFile.bytes = new Uint8Array(pdfState.currentPdfBytes);
        currentFile.annotations = JSON.parse(JSON.stringify(pdfState.annotations));
        currentFile.formFieldsData = JSON.parse(JSON.stringify(pdfState.formFieldsData));
        currentFile.editAreasData = JSON.parse(JSON.stringify(pdfState.editAreasData));
      }
    }

    const sourceRevision = getDocumentRevision(metadata) || getDocumentRevision(upload);
    const contentVersion = getDocumentContentVersion(metadata) || getDocumentContentVersion(upload) || Date.now();
    const id = `document_${documentId}`;
    createdTabId = id;
    pdfState.tabs.push(createPdfTab({
      id,
      name: metadata?.name || metadata?.fileName || file.name || 'document.pdf',
      bytes,
      bytesId: contentVersion,
      documentId,
      sourceRevision,
      contentVersion,
      capabilities: getDocumentCapabilities(metadata),
      annotations: [],
      formFieldsData: [],
      editAreasData: []
    }));
    pdfState.activeTabId = id;

    await renderPdfFromBytes(bytes, contentVersion);
  } catch (err) {
    console.error('Failed to create backend document session:', err);
    if (createdTabId) {
      const failedIndex = pdfState.tabs.findIndex(tab => tab.id === createdTabId);
      if (failedIndex >= 0) pdfState.tabs.splice(failedIndex, 1);
      pdfState.activeTabId = previousActiveTabId;
    }
    if (window.showToast) {
      // renderPdfFromBytes already provides a precise parse error toast. Keep
      // upload/network failures readable without exposing a raw stack trace.
      if (err?.code !== 'PDF_RENDER_FAILED') {
        window.showToast(`无法打开 PDF：${err?.message || '后端上传失败'}`);
      }
    }
  } finally {
    if (loadingEl) loadingEl.style.display = 'none';
  }
};

const handleFileSelect = (e) => {
  processFile(e.target.files[0]);
  e.target.value = '';
};

const handleDragOver = (e) => {
  e.dataTransfer.dropEffect = 'copy';
};

const handleDrop = (e) => {
  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    processFile(e.dataTransfer.files[0]);
  }
};

onMounted(() => {
  const pdfContainer = document.getElementById('pdf-container');
  if (pdfContainer) {
    pdfContainer.addEventListener('mousedown', handleBoxMouseDown);
    pdfContainer.addEventListener('touchstart', handleBoxMouseDown, { passive: false });
    
    resizeObserver = new ResizeObserver((entries) => {
      for (let entry of entries) {
        const el = entry.target;
        if (el.offsetWidth > 0 && el.offsetHeight > 0) {
          wrapperWidth.value = el.offsetWidth;
          wrapperHeight.value = el.offsetHeight;
        }
      }
    });
    resizeObserver.observe(pdfContainer);
  }
  window.addEventListener('mousemove', handleBoxMouseMove);
  window.addEventListener('touchmove', handleBoxMouseMove, { passive: false });
  window.addEventListener('mouseup', handleBoxMouseUp);
  window.addEventListener('touchend', handleBoxMouseUp);
});

onBeforeUnmount(() => {
  if (resizeObserver) {
    resizeObserver.disconnect();
  }
  const pdfContainer = document.getElementById('pdf-container');
  if (pdfContainer) {
    pdfContainer.removeEventListener('mousedown', handleBoxMouseDown);
    pdfContainer.removeEventListener('touchstart', handleBoxMouseDown);
  }
  window.removeEventListener('mousemove', handleBoxMouseMove);
  window.removeEventListener('touchmove', handleBoxMouseMove);
  window.removeEventListener('mouseup', handleBoxMouseUp);
  window.removeEventListener('touchend', handleBoxMouseUp);
});
</script>

<style scoped>
.upload-overlay { position: absolute; top: 45%; left: 50%; transform: translate(-50%, -50%); z-index: 50; display: flex; flex-direction: column; align-items: center; gap: 24px; background: rgba(255, 255, 255, 0.6); padding: 40px 60px; border-radius: 32px; backdrop-filter: blur(20px); border: 1px solid rgba(255, 255, 255, 0.5); box-shadow: 0 20px 60px rgba(0, 0, 0, 0.08); width: 80%; max-width: 500px; text-align: center; }
.welcome-title { font-size: 24px; font-weight: 600; color: #1d1d1f; margin-bottom: 8px; }
.upload-actions { display: flex; gap: 16px; width: 100%; flex-wrap: wrap; justify-content: center; }
.upload-label { background: #007aff; color: white; padding: 14px 28px; border-radius: 20px; font-size: 15px; font-weight: 600; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; box-shadow: 0 8px 24px rgba(0, 122, 255, 0.3); transition: transform 0.2s, box-shadow 0.2s; flex: 1; min-width: 160px; }
.upload-label:active { transform: scale(0.96); box-shadow: 0 4px 12px rgba(0, 122, 255, 0.2); }
.draft-btn { background: rgba(0, 0, 0, 0.05); color: #1d1d1f; border: none; padding: 14px 28px; border-radius: 20px; font-size: 15px; font-weight: 600; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; transition: transform 0.2s, background 0.2s; flex: 1; min-width: 160px; }
.draft-btn:active { transform: scale(0.96); background: rgba(0, 0, 0, 0.08); }
.upload-hint { color: #86868b; font-size: 13px; font-weight: 500; margin-top: 8px; }
.zoom-controls { position: absolute; right: 16px; top: 50%; transform: translateY(-50%); display: flex; flex-direction: column; align-items: center; border-radius: 24px; padding: 12px 6px; z-index: 100; gap: 16px; }
.zoom-controls button { background: transparent; border: none; font-size: 20px; color: #1d1d1f; width: 32px; height: 32px; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: background 0.2s; }
.zoom-controls button:active { background: rgba(0,0,0,0.08); }
#zoom-val { font-size: 13px; font-weight: 600; writing-mode: vertical-rl; transform: rotate(180deg); color: #86868b; }
#pdf-scroll-container { flex: 1; overflow: auto; position: relative; background: #f5f5f7; display: block; padding-top: 70px; padding-bottom: 160px; height: 100vh; }
@media (max-width: 480px) {
  #pdf-scroll-container { padding-top: 108px; padding-bottom: 140px; }
}
#pdf-container { display: flex; flex-direction: column; align-items: center; padding: 20px; margin: 0 auto; min-height: min-content; }
.glass { background: rgba(255, 255, 255, 0.75); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); border: 1px solid rgba(255, 255, 255, 0.3); box-shadow: 0 8px 32px rgba(0, 0, 0, 0.12); }

/* Vue Transitions */
.fade-scale-enter-active, .fade-scale-leave-active { transition: all 0.4s cubic-bezier(0.25, 0.8, 0.25, 1); }
.fade-scale-enter-from, .fade-scale-leave-to { opacity: 0; transform: translate(-50%, -50%) scale(0.9); }
.fade-scale-enter-to, .fade-scale-leave-from { opacity: 1; transform: translate(-50%, -50%) scale(1); }

.fade-slide-enter-active, .fade-slide-leave-active { transition: all 0.4s cubic-bezier(0.25, 0.8, 0.25, 1); }
.fade-slide-enter-from, .fade-slide-leave-to { opacity: 0; transform: translate(20px, -50%); }
.fade-slide-enter-to, .fade-slide-leave-from { opacity: 1; transform: translate(0, -50%); }

.fade-down-enter-active, .fade-down-leave-active { transition: all 0.3s ease; }
.fade-down-enter-from, .fade-down-leave-to { opacity: 0; transform: translateY(-10px); }
.fade-down-enter-to, .fade-down-leave-from { opacity: 1; transform: translateY(0); }
</style>
