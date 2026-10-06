<template>
  <transition name="fade-slide-up">
    <div class="bottom-area" id="bottom-area" :class="{ collapsed: isCollapsed }" v-show="pdfState.tabs.length > 0">
      
      <div class="panels-wrapper" ref="panelsWrapper">
        <!-- Annotate Panel -->
        <div id="panel-annotate" class="tool-panel glass" :class="{ active: activePanel === 'annotate', 'slide-left': getDirection('annotate') === 'left', 'slide-right': getDirection('annotate') === 'right' }" style="flex-direction: column; pointer-events: auto;">
          <div style="display: flex; gap: 12px; justify-content: center; width: 100%;">
            <button id="tool-pan" :class="{ active: pdfState.currentTool === 'pan' }" @click="setActiveTool('pan')"><span class="icon">✋</span>平移</button>
            <button id="tool-brush" :class="{ active: pdfState.currentTool === 'brush' }" @click="setActiveTool('brush')"><span class="icon">🖌️</span>画笔</button>
            <button id="tool-highlight" :class="{ active: pdfState.currentTool === 'highlight' }" @click="setActiveTool('highlight')"><span class="icon">🖍️</span>高亮</button>
            <button id="tool-underline" :class="{ active: pdfState.currentTool === 'underline' }" @click="setActiveTool('underline')"><span class="icon">U̲</span>下划线</button>
          </div>
          <div id="annot-options" class="annot-options" :class="{ active: ['brush', 'highlight', 'underline'].includes(pdfState.currentTool) }">
            <div class="color-picker" :class="{ active: pdfState.currentColor === '#ff3b30' }" style="background-color: #ff3b30;" @click="pdfState.currentColor = '#ff3b30'"></div>
            <div class="color-picker" :class="{ active: pdfState.currentColor === '#007aff' }" style="background-color: #007aff;" @click="pdfState.currentColor = '#007aff'"></div>
            <div class="color-picker" :class="{ active: pdfState.currentColor === '#34c759' }" style="background-color: #34c759;" @click="pdfState.currentColor = '#34c759'"></div>
            <div class="color-picker" :class="{ active: pdfState.currentColor === '#ffcc00' }" style="background-color: #ffcc00;" @click="pdfState.currentColor = '#ffcc00'"></div>
            <div class="color-picker" :class="{ active: pdfState.currentColor === '#1d1d1f' }" style="background-color: #1d1d1f;" @click="pdfState.currentColor = '#1d1d1f'"></div>
            <div class="size-picker">
              <span style="font-size: 12px;">粗细</span>
              <input type="range" id="brush-size" min="1" max="10" v-model.number="pdfState.currentBrushSize" />
            </div>
          </div>
        </div>

        <!-- Pages Panel -->
        <div id="panel-pages" class="tool-panel glass" :class="{ active: activePanel === 'pages', 'slide-left': getDirection('pages') === 'left', 'slide-right': getDirection('pages') === 'right' }">
          <button id="btn-insert" @click="insertPage"><span class="icon">📄</span>插入</button>
          <button id="btn-delete" @click="deletePage"><span class="icon">🗑️</span>删除</button>
          <button id="btn-rotate" @click="rotatePage"><span class="icon">🔄</span>旋转</button>
          <button id="btn-crop" @click="cropPage"><span class="icon">✂️</span>裁剪</button>
          <button id="btn-reorder" @click="reorderPage"><span class="icon">🔀</span>调序</button>
          <button id="btn-merge" @click="mergeFiles"><span class="icon">🔗</span>合并</button>
          <button id="btn-split" @click="splitPage"><span class="icon">✂️</span>拆分</button>
        </div>

        <!-- Form Panel -->
        <div id="panel-form" class="tool-panel glass" :class="{ active: activePanel === 'form', 'slide-left': getDirection('form') === 'left', 'slide-right': getDirection('form') === 'right' }">
          <button id="add-text-field-btn" @click="addTextField"><span class="icon">📝</span>文本框</button>
          <button id="add-checkbox-btn" @click="addCheckbox"><span class="icon">☑️</span>复选框</button>
          <button id="show-form-list-btn" @click="showFormList"><span class="icon">📋</span>所有表单</button>
        </div>

        <!-- Edit Panel -->
        <div id="panel-edit" class="tool-panel glass" :class="{ active: activePanel === 'edit', 'slide-left': getDirection('edit') === 'left', 'slide-right': getDirection('edit') === 'right' }">
          <button id="btn-native-text-edit" :class="{ active: nativeTextEditEnabled }" :aria-pressed="nativeTextEditEnabled" title="框选原文，后端会按选中的文本范围判断可用编辑模式" @click="onToggleNativeTextEdit"><span class="icon">T</span>{{ nativeTextEditEnabled ? '退出原文替换' : '原文替换（受限）' }}</button>
          <button id="btn-edit-area" @click="toggleEditArea"><span class="icon">🖍️</span>添加/遮盖文本</button>
          <button id="btn-edit-copy" @click="editCopy"><span class="icon">📄</span>复制</button>
          <button id="btn-edit-cut" @click="editCut"><span class="icon">✂️</span>剪切</button>
          <button id="btn-edit-paste" @click="editPaste"><span class="icon">📋</span>粘贴</button>
          <button id="btn-edit-delete" @click="editDelete"><span class="icon">🗑️</span>删除</button>
        </div>

        <!-- OCR Panel -->
        <div id="panel-ocr" class="tool-panel glass" :class="{ active: activePanel === 'ocr', 'slide-left': getDirection('ocr') === 'left', 'slide-right': getDirection('ocr') === 'right' }">
          <button id="ocr-mode-btn" @click="toggleOcrMode"><span class="icon">🎯</span>局部 OCR</button>
          <button id="full-ocr-btn" @click="fullOcr"><span class="icon">📄</span>全文 OCR</button>
        </div>
      <button class="panel-scroll panel-scroll-left" type="button" aria-label="向左查看更多工具" @click.stop="scrollToolPanel(-1)">‹</button>
      <button class="panel-scroll panel-scroll-right" type="button" aria-label="向右查看更多工具" @click.stop="scrollToolPanel(1)">›</button>
      </div>

      <!-- Nav Bar -->
    <div class="nav-bar glass">
      <div class="nav-slider" :style="{ transform: `translateX(${panels.indexOf(activePanel) * 100}%)` }"></div>
      <button class="nav-item" :class="{ active: activePanel === 'annotate' }" @click="switchMenu('annotate')">标注</button>
      <button class="nav-item" :class="{ active: activePanel === 'pages' }" @click="switchMenu('pages')">页面</button>
      <button class="nav-item" :class="{ active: activePanel === 'form' }" @click="switchMenu('form')">表单</button>
      <button class="nav-item" :class="{ active: activePanel === 'edit' }" @click="switchMenu('edit')">编辑</button>
      <button class="nav-item" :class="{ active: activePanel === 'ocr' }" @click="switchMenu('ocr')">OCR</button>
      <button
        class="panel-toggle"
        type="button"
        :aria-expanded="String(!isCollapsed)"
        :aria-label="isCollapsed ? '展开工具' : '收起工具'"
        @click="toggleCollapsed"
      >{{ isCollapsed ? '⌃' : '⌄' }}</button>
    </div>
  </div>
  </transition>
</template>

<script setup>
import { ref, computed } from 'vue';
import { pdfState } from '../utils/pdfState.js';
import {
  setActiveTool, insertPage, deletePage, rotatePage, cropPage,
  reorderPage, mergeFiles, splitPage, toggleEditArea, toggleNativeTextEdit,
  addTextField, addCheckbox, showFormList, editCopy,
  editCut, editPaste, editDelete, toggleOcrMode, fullOcr
} from '../utils/pdfManager.js';

const panels = ['annotate', 'pages', 'form', 'edit', 'ocr'];
const activePanel = ref('annotate');
const previousPanelIndex = ref(0);
const nativeTextEditEnabled = ref(false);
const panelsWrapper = ref(null);
const isCollapsed = ref(typeof window !== 'undefined' && window.matchMedia('(max-width: 480px)').matches);

const toggleCollapsed = () => {
  isCollapsed.value = !isCollapsed.value;
};

const scrollToolPanel = (direction) => {
  const activePanel = panelsWrapper.value?.querySelector('.tool-panel.active');
  activePanel?.scrollBy({ left: direction * 180, behavior: 'smooth' });
};

const onToggleNativeTextEdit = (event) => {
  toggleNativeTextEdit(event);
  nativeTextEditEnabled.value = window.nativeTextEditEnabled === true;
};

const switchMenu = (panelName) => {
  previousPanelIndex.value = panels.indexOf(activePanel.value);
  activePanel.value = panelName;
  isCollapsed.value = false;
  
  // Clean up states when switching away from certain menus
  if (panelName !== 'annotate') {
    // If we leave the annotate menu, switch tool to 'pan' so drawing stops
    setActiveTool('pan');
  }
  
  if (panelName !== 'form') {
    // If we leave the form menu, cancel pending form additions
    if (window.pendingFormType) {
      window.pendingFormType = null;
      document.getElementById('add-text-field-btn')?.classList.remove('active');
      document.getElementById('add-checkbox-btn')?.classList.remove('active');
      if (window.updateDrawingModeUI) window.updateDrawingModeUI();
    }
  }
  
  if (panelName !== 'edit') {
    // Clean up edit area toggle
    document.getElementById('btn-edit-area')?.classList.remove('active');
    if (window.nativeTextEditEnabled) {
      toggleNativeTextEdit();
      nativeTextEditEnabled.value = false;
    }
  }
  
  if (panelName !== 'ocr') {
    // Cancel OCR mode
    if (window.ocrModeEnabled) {
      toggleOcrMode();
    }
  }
};

const getDirection = (panelName) => {
  if (activePanel.value === panelName) {
    // Current panel sliding in
    const targetIndex = panels.indexOf(panelName);
    return targetIndex > previousPanelIndex.value ? 'right' : 'left';
  } else {
    // Panel sliding out
    const targetIndex = panels.indexOf(panelName);
    return targetIndex > panels.indexOf(activePanel.value) ? 'right' : 'left';
  }
};
</script>

<style scoped>
.bottom-area {
  position: absolute;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  width: 90%;
  max-width: 500px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  z-index: 100;
  pointer-events: none;
}
.bottom-area.collapsed {
  gap: 0;
}
.bottom-area.collapsed .panels-wrapper {
  display: none;
}
.bottom-area.collapsed .panel-scroll {
  display: none;
}
.panels-wrapper {
  position: relative;
  display: block;
  flex: 0 0 auto;
  width: 100%;
  min-width: 0;
}
.tool-panel {
  display: none;
  width: 100%;
  height: 80px;
  box-sizing: border-box;
  align-items: center;
  flex-wrap: nowrap;
  gap: 8px;
  padding: 10px 44px;
  border-radius: 20px;
  justify-content: flex-start;
  pointer-events: none;
  opacity: 0;
  visibility: hidden;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
  transition: opacity 0.2s ease, transform 0.2s ease, visibility 0.2s;
}
.panel-scroll {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  width: 28px;
  height: 44px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.9);
  color: #1d1d1f;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
  font-size: 26px;
  line-height: 1;
  cursor: pointer;
  pointer-events: auto;
  z-index: 20;
}
.panel-scroll-left {
  left: 4px;
}
.panel-scroll-right {
  right: 4px;
}
.tool-panel.slide-left {
  transform: translateX(-40px);
}
.tool-panel.slide-right {
  transform: translateX(40px);
}
.tool-panel.active {
  display: flex;
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateX(0);
  z-index: 10;
}
.nav-bar {
  display: flex;
  justify-content: space-between;
  padding: 8px 44px 8px 8px;
  border-radius: 24px;
  pointer-events: auto;
  position: relative;
}
.panel-toggle {
  display: flex;
  position: absolute;
  top: 8px;
  right: 8px;
  width: 32px;
  height: 32px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.06);
  color: #1d1d1f;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  z-index: 3;
}
.nav-slider {
  position: absolute;
  top: 8px;
  bottom: 8px;
  left: 8px;
  width: calc((100% - 52px) / 5);
  background: white;
  border-radius: 18px;
  box-shadow: 0 2px 12px rgba(0,0,0,0.08);
  transition: transform 1s cubic-bezier(0.25, 0.8, 0.25, 1);
  z-index: 1;
}
.nav-item {
  flex: 1; background: transparent; border: none; color: #86868b; font-size: 13px; font-weight: 600; padding: 10px 0; border-radius: 18px; cursor: pointer; transition: color 1s cubic-bezier(0.25, 0.8, 0.25, 1); pointer-events: auto; position: relative; z-index: 2;
}
.nav-item.active { color: #007aff; }
.glass { background: rgba(255, 255, 255, 0.75); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); border: 1px solid rgba(255, 255, 255, 0.3); box-shadow: 0 8px 32px rgba(0, 0, 0, 0.12); }
.tool-panel button { flex: 0 0 auto; min-width: 64px; white-space: nowrap; background: transparent; border: none; color: #1d1d1f; display: flex; flex-direction: column; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; cursor: pointer; padding: 8px 12px; border-radius: 12px; transition: all 0.2s; pointer-events: auto; }
.tool-panel button.active { background: rgba(0, 122, 255, 0.1); color: #007aff; }
.tool-panel button .icon { font-size: 22px; }
#panel-annotate {
  flex-direction: row !important;
}
#panel-annotate > div:first-child {
  width: auto !important;
  flex: 0 0 auto;
}
#panel-annotate .annot-options.active {
  width: auto;
  margin-top: 0;
  padding-top: 0;
  padding-left: 12px;
  border-top: 0;
  border-left: 1px solid rgba(0, 0, 0, 0.05);
  flex-wrap: nowrap;
}

.annot-options { display: none; width: 100%; justify-content: center; gap: 16px; margin-top: 12px; padding-top: 12px; border-top: 1px solid rgba(0,0,0,0.05); position: relative; z-index: 100; pointer-events: auto; flex-wrap: wrap; }
.annot-options.active { display: flex; }
.color-picker { width: 24px; height: 24px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; transition: transform 0.2s; z-index: 100; pointer-events: auto; }
.color-picker.active { transform: scale(1.2); border-color: #1d1d1f; }
.size-picker { display: flex; align-items: center; gap: 8px; z-index: 100; pointer-events: auto; }

/* Transitions */
.fade-slide-up-enter-active, .fade-slide-up-leave-active { transition: all 0.4s cubic-bezier(0.25, 0.8, 0.25, 1); }
.fade-slide-up-enter-from, .fade-slide-up-leave-to { opacity: 0; transform: translate(-50%, 100%); }
.fade-slide-up-enter-to, .fade-slide-up-leave-from { opacity: 1; transform: translate(-50%, 0); }

/* Mobile Responsiveness */
@media (max-width: 480px) {
  .bottom-area {
    bottom: max(10px, env(safe-area-inset-bottom));
    width: calc(100% - 20px);
    max-width: none;
    gap: 6px;
  }
  .tool-panel {
    height: 76px;
    align-items: center;
    flex-wrap: nowrap;
    gap: 6px;
    padding: 8px 10px;
    border-radius: 16px;
  }
  .tool-panel button {
    min-width: 64px;
    min-height: 52px;
    padding: 5px 3px;
    gap: 3px;
    font-size: 12px;
    line-height: 1.15;
    justify-content: center;
    white-space: nowrap;
  }
  .tool-panel button .icon {
    font-size: 19px;
    line-height: 22px;
  }
  #panel-annotate > div:first-child {
    gap: 6px !important;
    flex-wrap: nowrap;
  }
  #panel-annotate > div:first-child button {
    flex: 0 0 64px;
    min-width: 64px;
  }
  .annot-options {
    gap: 10px;
    margin-top: 8px;
    padding-top: 8px;
  }
  .color-picker {
    width: 20px;
    height: 20px;
  }
  .size-picker {
    gap: 4px;
  }
  .size-picker span {
    font-size: 11px !important;
  }
  .size-picker input[type="range"] {
    width: 80px;
  }
  .nav-bar {
    padding: 4px 38px 4px 4px;
    min-height: 34px;
    border-radius: 18px;
  }
  .nav-slider {
    top: 4px;
    bottom: 4px;
    left: 4px;
    width: calc((100% - 46px) / 5);
  }
  .nav-item {
    min-width: 0;
    font-size: 12px;
    padding: 7px 0;
    line-height: 18px;
  }
  .nav-item::before {
    display: none;
  }
  .panel-scroll {
    display: none;
  }
  .panel-toggle {
    top: 4px;
    right: 4px;
    width: 32px;
    height: 32px;
  }
}
</style>
