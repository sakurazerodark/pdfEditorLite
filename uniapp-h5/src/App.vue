<script setup>
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import TopBar from './components/TopBar.vue'
import ToolPanel from './components/ToolPanel.vue'
import PdfCanvas from './components/PdfCanvas.vue'
import Toast from './components/Toast.vue'
import ConfirmModal from './components/ConfirmModal.vue'
import DraftModal from './components/DraftModal.vue'
import {
  confirmInsertPage, confirmDeletePage, confirmSplitPage, openBackendDocument,
  confirmReorderPage, saveFormProp, saveEditProp
} from './utils/pdfManager.js'
import { pdfState } from './utils/pdfState.js'
import { autoSaveCurrentFile } from './utils/draftManager.js'

let autoSaveTimer = null;
const isDraftModalVisible = ref(false);

watch(() => pdfState.isSigned, (newVal) => {
  if (newVal) {
    document.body.classList.add('is-signed');
  } else {
    document.body.classList.remove('is-signed');
  }
}, { immediate: true });

const handleHashChange = () => {
  if (window.location.hash === '#drafts') {
    isDraftModalVisible.value = true;
    window.location.hash = ''; // reset hash
    return;
  }

  const hash = window.location.hash.substring(1);
  if (!hash) return;
  
  try {
    const message = JSON.parse(decodeURIComponent(hash));
    if (message.type === 'pdf_data_chunk') {
      console.warn('[H5] Ignored PDF data passed through URL hash. Upload the file first and pass a fileId or signed URL instead.');
      if (window.showToast) window.showToast('不支持通过 URL 传输 PDF，请先上传文件后再打开编辑器');
      window.location.hash = '';
    }
  } catch (e) {
    console.error('Failed to parse hash data', e);
  }
};

onMounted(() => {
  window.addEventListener('hashchange', handleHashChange);
  const documentId = new URLSearchParams(window.location.search).get('documentId');
  if (documentId) {
    openBackendDocument(documentId);
  }

  // Start auto-save timer (every 5 minutes = 300,000 ms)
  autoSaveTimer = setInterval(() => {
    autoSaveCurrentFile();
  }, 5 * 60 * 1000);
});

onBeforeUnmount(() => {
  window.removeEventListener('hashchange', handleHashChange);
  if (autoSaveTimer) {
    clearInterval(autoSaveTimer);
  }
});
</script>

<template>
  <div id="main-content" style="height: 100vh; width: 100vw; display: flex; flex-direction: column; overflow: hidden; position: relative; background-color: #f5f5f7;">
    <TopBar />
    <PdfCanvas />
    <ToolPanel />
    <Toast />
    <ConfirmModal />
    <DraftModal :isVisible="isDraftModalVisible" @close="isDraftModalVisible = false" />
    
    <!-- Modals that interact with pdfManager.js directly by id -->
    <div id="ocr-result-modal" class="modal">
      <h3>OCR 识别结果</h3>
      <textarea id="ocr-result-text" rows="5"></textarea>
      <button class="close-btn" onclick="document.getElementById('ocr-result-modal').style.display='none'">关闭</button>
    </div>
    
    <div id="ocr-progress-modal" class="modal">
      <h3>全文 OCR 进度</h3>
      <div id="ocr-progress-text" style="margin-bottom: 20px; font-size: 14px;">初始化中...</div>
    </div>

    <div id="insert-page-modal" class="modal">
      <h3>插入空白页</h3>
      <div style="font-size: 13px; color: var(--text-secondary); margin-bottom: 12px; text-align: left;">
        当前选中了第 <span id="insert-current-page-display" style="color: #007aff; font-weight: bold;">-</span> 页，您可以选择一个合适的位置插入。
      </div>
      <div class="modal-form" style="margin-top: 10px;">
        <label>在第几页之后：<input type="number" id="insert-after-input" min="0" value="1" /></label>
        <label>插入页数：<input type="number" id="insert-count-input" min="1" max="100" value="1" /></label>
        <label>页面尺寸：
          <select id="insert-size-input" style="width: 100px; padding: 8px 6px; border-radius: 8px; border: 1px solid rgba(0,0,0,0.15); background: rgba(255,255,255,0.9); font-size: 14px;">
            <option value="auto">同当前页</option>
            <option value="a4">A4 纸</option>
            <option value="a3">A3 纸</option>
            <option value="a5">A5 纸</option>
            <option value="b5">B5 纸</option>
            <option value="letter">US Letter</option>
          </select>
        </label>
      </div>
      <div class="modal-actions">
        <button class="btn-cancel" onclick="document.getElementById('insert-page-modal').style.display='none'">取消</button>
        <button class="btn-confirm" id="btn-confirm-insert-page" @click="confirmInsertPage">确定</button>
      </div>
    </div>

    <div id="delete-page-modal" class="modal">
      <h3>删除页面</h3>
      <div style="font-size: 13px; color: var(--text-secondary); margin-bottom: 12px; text-align: left;">
        当前选中了第 <span id="delete-current-page-display" style="color: #007aff; font-weight: bold;">-</span> 页，您可以选择删除连续的几页。
      </div>
      <div class="modal-form" style="margin-top: 10px;">
        <label>从第几页开始：<input type="number" id="delete-start-input" min="1" value="1" /></label>
        <label>删除页数：<input type="number" id="delete-count-input" min="1" max="100" value="1" /></label>
      </div>
      <div class="modal-actions">
        <button class="btn-cancel" onclick="document.getElementById('delete-page-modal').style.display='none'">取消</button>
        <button class="btn-confirm" id="btn-confirm-delete-page" @click="confirmDeletePage">确定</button>
      </div>
    </div>

    <div id="split-page-modal" class="modal">
      <h3>拆分页面</h3>
      <div style="font-size: 13px; color: var(--text-secondary); margin-bottom: 12px; text-align: left;">
        当前选中了第 <span id="split-current-page-display" style="color: #007aff; font-weight: bold;">-</span> 页，选中的页面将被提取为新文件，并从当前文档中移除。
      </div>
      <div class="modal-form" style="margin-top: 10px;">
        <label>从第几页开始：<input type="number" id="split-start-input" min="1" value="1" /></label>
        <label>拆分几页：<input type="number" id="split-count-input" min="1" max="100" value="1" /></label>
      </div>
      <div class="modal-actions">
        <button class="btn-cancel" onclick="document.getElementById('split-page-modal').style.display='none'">取消</button>
        <button class="btn-confirm" id="btn-confirm-split-page" @click="confirmSplitPage">确定</button>
      </div>
    </div>

    <div id="reorder-page-modal" class="modal" style="width: 90%; max-width: 600px; display: none; flex-direction: column;">
      <h3>调整页面顺序</h3>
      <div style="font-size: 13px; color: var(--text-secondary); margin-bottom: 12px; text-align: left;">
        长按并拖动下方缩略图，即可调整页面顺序。
      </div>
      <div id="reorder-thumbnails" class="thumbnails-grid">
        <!-- 缩略图将动态渲染在这里 -->
      </div>
      <div class="modal-actions" style="margin-top: 20px;">
        <button class="btn-cancel" onclick="document.getElementById('reorder-page-modal').style.display='none'">取消</button>
        <button class="btn-confirm" id="btn-confirm-reorder-page" @click="confirmReorderPage">确定</button>
      </div>
    </div>

    <div id="form-prop-modal" class="modal">
      <h3>表单属性设置</h3>
      <div class="modal-form" style="margin-top: 10px;">
        <label>唯一名称 (ID)：<input type="text" id="prop-id-input" style="width: 140px; padding: 6px; border: 1px solid #ccc; border-radius: 6px;" /></label>
        <label>默认值：<input type="text" id="prop-value-input" style="width: 140px; padding: 6px; border: 1px solid #ccc; border-radius: 6px;" /></label>
        <label>字号 (px)：<input type="number" id="prop-fontsize-input" min="6" max="72" style="width: 140px; padding: 6px; border: 1px solid #ccc; border-radius: 6px;" /></label>
        <label>提示描述：<input type="text" id="prop-desc-input" style="width: 140px; padding: 6px; border: 1px solid #ccc; border-radius: 6px;" placeholder="悬停提示文字" /></label>
        
        <label>文字颜色：<input type="color" id="prop-text-color" value="#000000" style="width: 140px; height: 32px; padding: 0; border: 1px solid #ccc; border-radius: 6px;" /></label>
        
        <label>背景色：
          <div style="display: flex; align-items: center; gap: 12px; margin-top: 4px;">
            <label style="flex-direction: row; align-items: center; width: auto; font-size: 13px;"><input type="checkbox" id="prop-no-bg" style="margin-right: 4px;" />无色 (透明)</label>
            <input type="color" id="prop-bg-color" value="#ffffff" style="width: 60px; height: 28px; padding: 0; border: 1px solid #ccc; border-radius: 4px; cursor: pointer;" />
          </div>
        </label>
        <label>框线：
          <div style="display: flex; align-items: center; gap: 12px; margin-top: 4px;">
            <label style="flex-direction: row; align-items: center; width: auto; font-size: 13px;"><input type="checkbox" id="prop-no-border" style="margin-right: 4px;" />无色 (透明)</label>
            <input type="color" id="prop-border-color" value="#000000" style="width: 60px; height: 28px; padding: 0; border: 1px solid #ccc; border-radius: 4px; cursor: pointer;" />
          </div>
        </label>
      </div>
      <div class="modal-actions" style="margin-top: 16px;">
        <button class="btn-cancel" onclick="document.getElementById('form-prop-modal').style.display='none'">取消</button>
        <button class="btn-confirm" id="btn-save-form-prop" @click="saveFormProp">保存</button>
      </div>
    </div>

    <div id="edit-prop-modal" class="modal">
      <h3>编辑区格式设置</h3>
      <div class="modal-form" style="margin-top: 10px;">
        <label>字号 (px)：<input type="number" id="edit-fontsize-input" min="6" max="72" style="width: 140px; padding: 6px; border: 1px solid #ccc; border-radius: 6px;" /></label>
        <label>文字颜色：<input type="color" id="edit-color-input" style="width: 140px; height: 32px; padding: 0; border: 1px solid #ccc; border-radius: 6px;" /></label>
        
        <label>背景色：
          <div style="display: flex; align-items: center; gap: 12px; margin-top: 4px;">
            <label style="flex-direction: row; align-items: center; width: auto; font-size: 13px;"><input type="checkbox" id="edit-no-bg" style="margin-right: 4px;" />无色 (透明)</label>
            <input type="color" id="edit-bg-color" value="#ffffff" style="width: 60px; height: 28px; padding: 0; border: 1px solid #ccc; border-radius: 4px; cursor: pointer;" />
          </div>
        </label>
        <label>框线：
          <div style="display: flex; align-items: center; gap: 12px; margin-top: 4px;">
            <label style="flex-direction: row; align-items: center; width: auto; font-size: 13px;"><input type="checkbox" id="edit-no-border" style="margin-right: 4px;" />无色 (透明)</label>
            <input type="color" id="edit-border-color" value="#000000" style="width: 60px; height: 28px; padding: 0; border: 1px solid #ccc; border-radius: 4px; cursor: pointer;" />
          </div>
        </label>
        <div style="display: flex; gap: 12px; margin-top: 6px;">
          <label style="flex-direction: row; align-items: center; justify-content: flex-start; width: auto;"><input type="checkbox" id="edit-is-bold" style="margin-right: 4px;"/> 加粗</label>
          <label style="flex-direction: row; align-items: center; justify-content: flex-start; width: auto;"><input type="checkbox" id="edit-is-italic" style="margin-right: 4px;"/> 倾斜</label>
          <label style="flex-direction: row; align-items: center; justify-content: flex-start; width: auto;"><input type="checkbox" id="edit-is-underline" style="margin-right: 4px;"/> 下划线</label>
        </div>
      </div>
      <div class="modal-actions" style="margin-top: 16px;">
        <button class="btn-cancel" onclick="document.getElementById('edit-prop-modal').style.display='none'">取消</button>
        <button class="btn-confirm" id="btn-save-edit-prop" @click="saveEditProp">保存</button>
      </div>
    </div>

    <div id="form-list-modal" class="modal" style="max-height: 80vh; overflow-y: auto;">
      <h3>当前文件所有表单</h3>
      <div id="form-list-container" style="text-align: left; margin-bottom: 16px;">
        <!-- 表单列表渲染处 -->
      </div>
      <div class="modal-actions">
        <button class="btn-cancel" onclick="document.getElementById('form-list-modal').style.display='none'">关闭</button>
      </div>
    </div>
  </div>
</template>

<style>
/* Global CSS needed for dynamically generated PDF canvas elements */
:root {
  --primary: #007aff;
  --bg-color: #f5f5f7;
  --glass-bg: rgba(255, 255, 255, 0.75);
  --glass-border: rgba(255, 255, 255, 0.3);
  --text-main: #1d1d1f;
  --text-secondary: #86868b;
  --shadow: 0 8px 32px rgba(0, 0, 0, 0.12);
  --blur: blur(16px);
}

body {
  margin: 0;
  padding: 0;
  background-color: var(--bg-color);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  height: 100vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  color: var(--text-main);
  -webkit-font-smoothing: antialiased;
}

.page-wrapper {
  position: relative;
  margin-bottom: 24px;
  box-shadow: 0 4px 16px rgba(0,0,0,0.06);
  background: white;
  border-radius: 12px;
  overflow: hidden;
  transition: box-shadow 0.2s, transform 0.2s;
  flex-shrink: 0;
}
.page-wrapper.selected {
  box-shadow: 0 0 0 3px var(--primary), 0 8px 24px rgba(0,0,0,0.12);
  transform: scale(1.01);
}
.page-wrapper canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.text-layer {
  position: absolute;
  top: 0; left: 0; right: 0; bottom: 0;
  overflow: hidden;
  line-height: 1.0;
  color: transparent;
  pointer-events: none;
  z-index: 5;
  --scale-factor: 1.5;
}
.text-layer.can-select {
  pointer-events: auto;
}
.text-layer.has-pending-text-preview {
  opacity: 1 !important;
}
.text-layer.native-text-edit {
  opacity: 1;
  pointer-events: auto;
}
.text-layer.native-text-edit span {
  pointer-events: auto;
}
.text-layer .text-run-editing {
  color: #111 !important;
  background: #fff;
  outline: 2px solid #16835d;
  min-width: 1ch;
  white-space: pre;
  cursor: text;
}
.text-layer .text-run-pending-preview {
  color: #111 !important;
  background: #fff;
  white-space: pre;
  pointer-events: auto;
  z-index: 22;
}
.text-layer .text-run-pending-preview.text-run-editable-range,
.text-layer .text-run-pending-preview.text-run-unsupported-range {
  color: #111 !important;
  background: #fff !important;
  outline: 1px solid rgba(22, 131, 93, 0.75);
}
.text-layer .text-run-editable-range {
  color: transparent !important;
  background: rgba(22, 131, 93, 0.16);
  outline: 1px solid rgba(22, 131, 93, 0.75);
  border-radius: 2px;
}
.text-layer .text-run-line-editable {
  display: block;
  overflow: hidden;
  cursor: text;
  box-sizing: border-box;
}
.text-layer .text-run-line-editable.text-run-editing {
  overflow: visible;
}
.text-layer .text-run-unsupported-range {
  color: transparent !important;
  background: rgba(180, 72, 54, 0.12);
  outline: 1px dashed rgba(180, 72, 54, 0.75);
  border-radius: 2px;
}
.text-layer .text-selection-box {
  position: absolute;
  z-index: 20;
  pointer-events: none;
  border: 1px solid #16835d;
  background: rgba(22, 131, 93, 0.12);
  box-sizing: border-box;
}
.text-layer span {
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0% 0%;
}
.text-layer ::selection {
  background: rgba(0, 122, 255, 0.3);
  color: transparent;
}
.text-layer .text-run-editing::selection,
.text-layer .text-run-editing ::selection {
  color: #111;
  background: rgba(0, 122, 255, 0.3);
}
.page-number {
  position: absolute;
  bottom: 12px;
  right: 12px;
  background: rgba(0,0,0,0.4);
  backdrop-filter: blur(4px);
  color: white;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 8px;
  border-radius: 12px;
  pointer-events: none;
}

/* Annotations & Form Layers */
.annot-layer {
  position: absolute;
  top: 0; left: 0;
  width: 100%; height: 100%;
  pointer-events: none;
  z-index: 30;
}
.annot-layer.drawing { pointer-events: auto; cursor: crosshair; }
.annot-layer.text-select { pointer-events: auto; cursor: text; }

.annot-node {
  position: absolute;
  pointer-events: none;
}

.form-overlay {
  position: absolute;
  top: 0; left: 0;
  width: 100%; height: 100%;
  pointer-events: none;
  z-index: 20;
}
.form-field-container {
  position: absolute;
  pointer-events: auto;
  box-sizing: border-box;
  border: 1px dashed rgba(0, 122, 255, 0.4);
  background-color: rgba(0, 122, 255, 0.05);
  border-radius: 4px;
  transition: border-color 0.2s, background-color 0.2s;
}
.form-field-container:hover, .form-field-container.active {
  border: 1px dashed var(--primary);
  background-color: rgba(0, 122, 255, 0.1);
}
.form-field-container.draggable {
  cursor: move;
}
.form-field, .edit-area-textarea {
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  font-family: inherit;
  padding: 4px;
  font-size: 14px;
  outline: none;
  background-color: transparent;
  border: none;
}
/* Style the placeholder specifically to make it a hint */
.form-field::placeholder, .edit-area-textarea::placeholder {
  color: rgba(0, 0, 0, 0.3);
  font-style: italic;
}
.form-field[type="checkbox"] {
  appearance: none;
  -webkit-appearance: none;
  margin: 0;
  cursor: pointer;
}
.form-field[type="checkbox"]:checked {
  background-image: url('data:image/svg+xml;utf8,<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z" fill="%23000"/></svg>');
  background-repeat: no-repeat;
  background-position: center;
  background-size: 80%;
}
.form-field:focus, .edit-area-textarea:focus {
  border-radius: 4px;
  box-shadow: inset 0 0 0 2px var(--primary);
  background-color: rgba(0, 122, 255, 0.05) !important;
}
.resize-handle {
  position: absolute;
  right: -5px;
  bottom: -5px;
  width: 16px;
  height: 16px;
  background: var(--primary);
  border-radius: 50%;
  cursor: nwse-resize;
  display: none;
  z-index: 10;
  padding: 4px;
  background-clip: content-box;
  box-sizing: content-box;
  transform: translate(4px, 4px);
}
.prop-handle {
  position: absolute;
  right: -25px;
  top: -10px;
  width: 24px;
  height: 24px;
  background: white;
  border-radius: 50%;
  box-shadow: 0 2px 8px rgba(0,0,0,0.25);
  cursor: pointer;
  display: none;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  z-index: 10;
  padding: 6px;
  background-clip: content-box;
  box-sizing: content-box;
  transform: translate(6px, -6px);
}
.prop-handle::before {
  content: '';
  position: absolute;
  top: 0; left: -10px; bottom: -10px; right: 0;
  z-index: -1;
}
.form-field-container:hover .prop-handle,
.form-field-container.active .prop-handle,
.form-field-container:hover .resize-handle,
.form-field-container.active .resize-handle {
  display: flex;
}
.resize-handle {
  display: none;
}
.form-field-container:hover .resize-handle {
  display: block;
}

.modal {
  display: none; 
  position: fixed; 
  top: 50%; left: 50%; 
  transform: translate(-50%, -50%); 
  border-radius: 20px;
  padding: 24px; 
  width: 85%;
  max-width: 340px;
  z-index: 1000;
  text-align: center;
  background: var(--glass-bg);
  backdrop-filter: var(--blur);
  -webkit-backdrop-filter: var(--blur);
  border: 1px solid var(--glass-border);
  box-shadow: 0 16px 48px rgba(0,0,0,0.2);
}
.modal h3 {
  margin-top: 0;
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 16px;
}
.modal textarea {
  width: 100%;
  box-sizing: border-box;
  border-radius: 12px;
  border: 1px solid rgba(0,0,0,0.1);
  padding: 12px;
  margin-bottom: 20px;
  font-family: inherit;
  font-size: 14px;
  resize: vertical;
  background: rgba(255,255,255,0.8);
}
.modal textarea:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(0,122,255,0.2);
}
.modal button.close-btn {
  background: var(--primary);
  color: white;
  border: none;
  padding: 10px 28px;
  border-radius: 20px;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  transition: opacity 0.2s;
}
.modal button.close-btn:active {
  opacity: 0.8;
}

.modal-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin: 20px 0;
  text-align: left;
}
.modal-form label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 15px;
  font-weight: 500;
  color: var(--text-main);
}
.modal-form input[type="number"], .modal-form input[type="text"] {
  width: 70px;
  padding: 8px 12px;
  border: 1px solid rgba(0,0,0,0.15);
  border-radius: 8px;
  text-align: center;
  font-size: 15px;
  background: rgba(255,255,255,0.9);
  transition: all 0.2s;
}
.modal-form input[type="number"]:focus, .modal-form input[type="text"]:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(0,122,255,0.2);
}
.modal-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
  margin-top: 24px;
}
.modal-actions button {
  flex: 1;
  padding: 10px 0;
  border-radius: 12px;
  border: none;
  cursor: pointer;
  font-size: 15px;
  font-weight: 600;
  transition: all 0.2s;
}
.modal-actions .btn-cancel {
  background: rgba(0,0,0,0.06);
  color: var(--text-secondary);
}
.modal-actions .btn-cancel:active {
  background: rgba(0,0,0,0.1);
}
.modal-actions .btn-confirm {
  background: var(--primary);
  color: white;
}
.modal-actions .btn-confirm:active {
  opacity: 0.8;
}

.thumbnails-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(80px, 1fr));
  gap: 12px;
  overflow-y: auto;
  max-height: 50vh;
  padding: 10px;
  background: rgba(0,0,0,0.02);
  border-radius: 12px;
  border: 1px solid rgba(0,0,0,0.05);
}
.thumbnail-wrapper {
  background: white;
  border: 2px solid transparent;
  border-radius: 8px;
  padding: 6px;
  cursor: grab;
  box-shadow: 0 2px 8px rgba(0,0,0,0.1);
  transition: transform 0.2s, box-shadow 0.2s, border-color 0.2s;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.thumbnail-wrapper:active {
  cursor: grabbing;
}
.thumbnail-wrapper.dragging {
  opacity: 0.6;
  transform: scale(1.05);
  box-shadow: 0 8px 24px rgba(0,0,0,0.2);
  border-color: var(--primary);
}
.thumbnail-wrapper canvas {
  max-width: 100%;
  height: auto;
  border: 1px solid #eee;
  pointer-events: none;
}
.thumbnail-label {
  font-size: 12px;
  color: var(--text-secondary);
  font-weight: 500;
  pointer-events: none;
}
.edit-area-textarea {
  width: 100%;
  height: 100%;
  border: 1px solid transparent;
  background: transparent;
  resize: none;
  font-family: sans-serif;
  padding: 2px;
  box-sizing: border-box;
  outline: none;
  overflow: hidden;
  line-height: 1.2;
}
.form-field-container.active .edit-area-textarea,
.edit-area-textarea:focus {
  border: 1px dashed var(--primary);
}
.whiteout-mask {
  position: absolute;
  background-color: white;
  pointer-events: none;
  z-index: 10;
}
body.is-signed .tool-panel,
body.is-signed .nav-bar,
body.is-signed .annot-options,
body.is-signed #export-btn,
body.is-signed #history-controls {
  display: none !important;
}
body.is-signed .form-overlay,
body.is-signed .annot-layer {
  pointer-events: none !important;
}
body.is-signed .form-field-container,
body.is-signed .annot-node,
body.is-signed textarea,
body.is-signed input {
  pointer-events: none !important;
}
</style>
