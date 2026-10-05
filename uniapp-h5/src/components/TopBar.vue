<template>
  <transition name="fade-slide-down">
    <div id="header" class="top-bar glass" v-show="pdfState.tabs.length > 0">
      <div class="tabs-container" id="tabs-container">
        
        <!-- Visible Tabs -->
        <div 
          v-for="tab in visibleTabs" 
          :key="tab.id"
          class="tab-item"
          :class="{ active: tab.id === pdfState.activeTabId }"
          @click="switchTab(tab.id)"
        >
          <span class="tab-name">{{ tab.name }}</span>
          <div class="tab-close" @click.stop="closeTab(tab.id)">✕</div>
        </div>

        <!-- Dropdown for hidden tabs -->
        <div class="dropdown-container" v-if="dropdownTabs.length > 0" @click.stop="toggleDropdown">
          <div class="tab-item dropdown-trigger" style="max-width: none; min-width: auto;">
            <span>+ {{ dropdownTabs.length }}</span>
            <span class="arrow">▼</span>
          </div>
          
          <div class="dropdown-menu glass" v-show="isDropdownOpen">
            <div 
              v-for="tab in dropdownTabs" 
              :key="tab.id"
              class="dropdown-item"
              @click.stop="switchTab(tab.id); isDropdownOpen = false"
            >
              <span class="dropdown-item-name">{{ tab.name }}</span>
              <div class="tab-close" @click.stop="closeTab(tab.id)">✕</div>
            </div>
          </div>
        </div>

        <label class="tab-add" for="browser-file-input-add" title="打开新文件">+</label>
      </div>
      
      <div class="header-right">
        <div id="history-controls" style="display: flex; align-items: center; gap: 8px; margin-right: 8px;" v-show="pdfState.activeTabId">
          <button id="btn-undo" class="icon-btn" :disabled="!canUndo" title="撤销" @click="performUndo">↩️</button>
          <button id="btn-redo" class="icon-btn" :disabled="!canRedo" title="重做" @click="performRedo">↪️</button>
        </div>
        <div id="page-indicator" class="page-indicator" v-show="pdfState.numPages > 0">
          <span id="current-page-num">{{ pdfState.currentPage }}</span> / <span id="total-page-num">{{ pdfState.numPages }}</span>
        </div>
        <button class="icon-btn my-btn" @click="showDrafts" title="我的草稿">
          📁
        </button>
        <button id="rerender-btn" @click="rerenderPdf">重新渲染</button>
        <button id="export-btn" @click="exportPdf">导出</button>
      </div>
    </div>
  </transition>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { pdfState } from '../utils/pdfState.js';
import { renderPdfFromBytes, exportPdf, rerenderPdf, teardownPageObserver } from '../utils/pdfManager.js';
import { performUndo, performRedo, canUndo, canRedo } from '../utils/historyManager.js';
import { autoSaveCurrentFile, saveDraftForTab } from '../utils/draftManager.js';
import { clearCurrentPdfRuntime, releaseTabBytes } from '../utils/pdfRuntimeStore.js';

const isDropdownOpen = ref(false);

const toggleDropdown = () => {
  isDropdownOpen.value = !isDropdownOpen.value;
};

// Close dropdown when clicking outside
const closeDropdown = () => {
  isDropdownOpen.value = false;
};

onMounted(() => {
  document.addEventListener('click', closeDropdown);
});

onBeforeUnmount(() => {
  document.removeEventListener('click', closeDropdown);
});

const MAX_VISIBLE_TABS = 1;

const visibleTabs = computed(() => {
  if (pdfState.tabs.length <= MAX_VISIBLE_TABS) {
    return pdfState.tabs;
  }
  
  // Ensure active tab is always visible
  const activeTab = pdfState.tabs.find(t => t.id === pdfState.activeTabId);
  const visible = [];
  
  if (activeTab) {
    visible.push(activeTab);
  }
  
  for (const tab of pdfState.tabs) {
    if (visible.length < MAX_VISIBLE_TABS && tab.id !== pdfState.activeTabId) {
      visible.push(tab);
    }
  }
  
  // Sort back to original order
  return visible.sort((a, b) => pdfState.tabs.indexOf(a) - pdfState.tabs.indexOf(b));
});

const dropdownTabs = computed(() => {
  if (pdfState.tabs.length <= MAX_VISIBLE_TABS) return [];
  return pdfState.tabs.filter(t => !visibleTabs.value.includes(t));
});

const showDrafts = () => {
  window.location.hash = 'drafts';
};

const switchTab = async (id) => {
  if (pdfState.activeTabId === id) return;

  const previousActiveTabId = pdfState.activeTabId;

  if (pdfState.activeTabId) {
    const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (currentFile && pdfState.currentPdfBytes) {
      currentFile.bytes = new Uint8Array(pdfState.currentPdfBytes);
      currentFile.annotations = JSON.parse(JSON.stringify(pdfState.annotations));
      currentFile.formFieldsData = JSON.parse(JSON.stringify(pdfState.formFieldsData));
      currentFile.editAreasData = JSON.parse(JSON.stringify(pdfState.editAreasData));
    }
  }

  pdfState.activeTabId = id;
  const file = pdfState.tabs.find(f => f.id === id);
  if (file) {
    try {
      await renderPdfFromBytes(file.bytes, file.bytesId);
    } catch (err) {
      console.error('[Tabs] Failed to switch PDF tab:', err);
      pdfState.activeTabId = previousActiveTabId;
    }
  }
};

const closeTab = async (id) => {
  const index = pdfState.tabs.findIndex(t => t.id === id);
  if (index !== -1) {
    const isActive = pdfState.activeTabId === id;
    
    // Ask if user wants to save a draft before closing
    const wantToSave = window.showConfirm ? await window.showConfirm({
      title: '保存草稿',
      message: '是否在关闭前将该文档保存至草稿箱？',
      confirmText: '保存并关闭',
      cancelText: '直接关闭'
    }) : window.confirm('是否在关闭前将该文档保存至草稿箱？');
    
    if (wantToSave) {
      const loadingEl = document.getElementById('loading');
      if (loadingEl) {
        loadingEl.innerText = '正在保存草稿...';
        loadingEl.style.display = 'block';
      }
      
      // If closing the active tab, we can use autoSaveCurrentFile
      // Otherwise we need to build the draft object manually from the tab data
      if (isActive && pdfState.currentPdfBytes) {
        await autoSaveCurrentFile();
      } else {
        const tabToSave = pdfState.tabs[index];
        await saveDraftForTab(tabToSave, {
          bytes: tabToSave.bytes,
          annotations: tabToSave.annotations || [],
          formFieldsData: tabToSave.formFieldsData || [],
          editAreasData: tabToSave.editAreasData || []
        });
      }
      
      if (loadingEl) loadingEl.style.display = 'none';
      if (window.showToast) window.showToast('已保存至草稿箱');
    }
    
    pdfState.tabs.splice(index, 1);
    releaseTabBytes(id);
    if (isActive) {
      if (pdfState.tabs.length > 0) {
        switchTab(pdfState.tabs[pdfState.tabs.length - 1].id);
      } else {
        pdfState.activeTabId = null;
        clearCurrentPdfRuntime();
        teardownPageObserver();
        pdfState.numPages = 0;
        pdfState.isSigned = false;
        const container = document.getElementById('pdf-container');
        if (container) container.innerHTML = '';
      }
    }
  }
};
</script>

<style scoped>
.top-bar {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  padding: 10px 16px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  z-index: 200;
  border-bottom-left-radius: 20px;
  border-bottom-right-radius: 20px;
  gap: 12px;
  pointer-events: auto;
}
.header-right { display: flex; align-items: center; gap: 12px; flex-shrink: 0; }
.tabs-container { display: flex; flex: 1; gap: 6px; overflow: visible; padding: 0 4px; min-width: 0; align-items: center; }
.tab-item { background: rgba(0,0,0,0.05); color: #86868b; border: 1px solid rgba(0,0,0,0.05); padding: 6px 10px 6px 12px; border-radius: 16px; font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; transition: all 0.2s; max-width: calc(100vw - 280px); flex-shrink: 1; min-width: 80px; }
.tab-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tab-item.active { background: #007aff; color: white; border-color: #007aff; }
.tab-close { width: 18px; height: 18px; border-radius: 50%; background: rgba(0,0,0,0.1); display: flex; align-items: center; justify-content: center; font-size: 10px; margin-left: 4px; cursor: pointer; flex-shrink: 0; }
.tab-item.active .tab-close { background: rgba(255,255,255,0.2); }
.tab-add { background: rgba(0,0,0,0.05); color: #86868b; border: 1px dashed rgba(0,0,0,0.15); width: 32px; height: 32px; border-radius: 16px; font-size: 16px; font-weight: 600; display: flex; align-items: center; justify-content: center; cursor: pointer; flex-shrink: 0; padding: 0; }

.dropdown-container { position: relative; display: flex; align-items: center; }
.dropdown-trigger { padding: 6px 12px; gap: 4px; border-radius: 16px; flex-shrink: 0; min-width: auto; justify-content: center; }
.dropdown-trigger .arrow { font-size: 10px; opacity: 0.6; transition: transform 0.2s; }
.dropdown-menu { position: absolute; top: calc(100% + 8px); left: 0; background: rgba(255,255,255,0.9); border-radius: 12px; padding: 6px; display: flex; flex-direction: column; gap: 4px; box-shadow: 0 4px 20px rgba(0,0,0,0.1); z-index: 300; min-width: 180px; max-width: 240px; }
.dropdown-item { display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; border-radius: 8px; font-size: 13px; font-weight: 600; color: #1d1d1f; cursor: pointer; transition: background 0.2s; gap: 12px; }
.dropdown-item:hover { background: rgba(0,0,0,0.05); }
.dropdown-item-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.dropdown-item .tab-close { background: rgba(0,0,0,0.05); }
.dropdown-item:hover .tab-close { background: rgba(0,0,0,0.1); }
.page-indicator { background: rgba(0, 0, 0, 0.05); padding: 6px 12px; border-radius: 14px; font-size: 13px; font-weight: 600; color: #86868b; border: 1px solid rgba(0, 0, 0, 0.05); }
#current-page-num { color: #007aff; }
#export-btn { background: #007aff; color: white; border: none; border-radius: 20px; padding: 6px 16px; font-size: 14px; font-weight: 500; cursor: pointer; box-shadow: 0 2px 8px rgba(0, 122, 255, 0.3); pointer-events: auto; }
#rerender-btn { background: rgba(0,0,0,0.05); color: #1d1d1f; border: 1px solid rgba(0,0,0,0.08); border-radius: 20px; padding: 6px 14px; font-size: 14px; font-weight: 500; cursor: pointer; pointer-events: auto; }
.icon-btn { background: rgba(0,0,0,0.05); border: none; width: 32px; height: 32px; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.2s; font-size: 16px; flex-shrink: 0; }
.my-btn { font-size: 18px; margin-left: 4px; }
.icon-btn:disabled { cursor: not-allowed; opacity: 0.4; filter: grayscale(100%); }
.glass { background: rgba(255, 255, 255, 0.75); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); border: 1px solid rgba(255, 255, 255, 0.3); box-shadow: 0 8px 32px rgba(0, 0, 0, 0.12); }

/* Transitions */
.fade-slide-down-enter-active, .fade-slide-down-leave-active { transition: all 0.4s cubic-bezier(0.25, 0.8, 0.25, 1); }
.fade-slide-down-enter-from, .fade-slide-down-leave-to { opacity: 0; transform: translateY(-100%); }
.fade-slide-down-enter-to, .fade-slide-down-leave-from { opacity: 1; transform: translateY(0); }

/* Mobile Responsiveness */
@media (max-width: 480px) {
  .top-bar {
    display: grid;
    grid-template-columns: 1fr;
    padding: 6px 8px 7px;
    gap: 6px;
    border-bottom-left-radius: 16px;
    border-bottom-right-radius: 16px;
  }
  .header-right {
    width: 100%;
    justify-content: flex-end;
    gap: 4px;
  }
  .tabs-container {
    width: 100%;
    gap: 4px;
    padding: 0;
  }
  .tab-item {
    padding: 4px 8px;
    font-size: 12px;
    max-width: 140px;
    min-width: 40px;
  }
  .tab-add {
    width: 28px;
    height: 28px;
    font-size: 14px;
  }
  .dropdown-trigger {
    padding: 4px 8px;
  }
  .page-indicator {
    display: none;
  }
  .icon-btn {
    width: 28px;
    height: 28px;
    font-size: 14px;
  }
  .my-btn {
    font-size: 16px;
    margin-left: 0;
  }
  #export-btn {
    padding: 4px 10px;
    font-size: 12px;
  }
  #rerender-btn {
    padding: 4px 8px;
    font-size: 12px;
  }
  #history-controls {
    gap: 2px !important;
    margin-right: auto !important;
  }
}
</style>
