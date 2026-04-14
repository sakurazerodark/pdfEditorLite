import { pdfState } from './pdfState.js';
import { redrawAllOverlays, renderPdfFromBytes } from './pdfManager.js';
import { markRaw, computed } from 'vue';

const MAX_HISTORY = 5;

export const canUndo = computed(() => {
  if (!pdfState.activeTabId) return false;
  const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  return file && file.history && file.historyIndex > 0;
});

export const canRedo = computed(() => {
  if (!pdfState.activeTabId) return false;
  const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  return file && file.history && file.historyIndex < file.history.length - 1;
});

export const saveHistoryState = (reason = '') => {
  if (!pdfState.activeTabId) return;
  const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  if (!file) return;
  
  console.log(`[History] saveHistoryState called. Reason: ${reason} | Annotations: ${pdfState.annotations.length}`);
  
  if (!file.history) {
    file.history = [];
    file.historyIndex = -1;
  }
  
  // If we are not at the end of the history (i.e., undid some steps and now making a new change)
  if (file.historyIndex > -1 && file.historyIndex < file.history.length - 1) {
    file.history = file.history.slice(0, file.historyIndex + 1);
  }
  
  const state = {
    bytes: markRaw(new Uint8Array(pdfState.currentPdfBytes)),
    bytesId: pdfState.currentPdfBytesId,
    annotations: JSON.parse(JSON.stringify(pdfState.annotations)),
    formFieldsData: JSON.parse(JSON.stringify(pdfState.formFieldsData)),
    editAreasData: JSON.parse(JSON.stringify(pdfState.editAreasData))
  };
  
  file.history.push(state);
  
  if (file.history.length > MAX_HISTORY + 1) {
    file.history.shift(); // +1 because index 0 is the original state
  }
  
  file.historyIndex = file.history.length - 1;
};

// Export to window so it can be called from pdfManager.js without cyclic dependencies
window.saveHistoryState = saveHistoryState;

export const performUndo = async () => {
  if (!pdfState.activeTabId) return;
  const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  if (!file || !file.history || file.historyIndex <= 0) return;
  
  file.historyIndex--;
  await restoreHistoryState(file.history[file.historyIndex]);
  if (window.showToast) window.showToast('已撤销');
};

export const performRedo = async () => {
  if (!pdfState.activeTabId) return;
  const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  if (!file || !file.history || file.historyIndex >= file.history.length - 1) return;
  
  file.historyIndex++;
  await restoreHistoryState(file.history[file.historyIndex]);
  if (window.showToast) window.showToast('已重做');
};

export const restoreHistoryState = async (state) => {
  const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  if (currentFile) {
    currentFile.bytes = markRaw(new Uint8Array(state.bytes));
    currentFile.bytesId = state.bytesId;
    currentFile.annotations = JSON.parse(JSON.stringify(state.annotations));
    currentFile.formFieldsData = JSON.parse(JSON.stringify(state.formFieldsData));
    currentFile.editAreasData = JSON.parse(JSON.stringify(state.editAreasData));
  }
  
  // Update global variables before render
  pdfState.annotations = JSON.parse(JSON.stringify(state.annotations));
  pdfState.formFieldsData = JSON.parse(JSON.stringify(state.formFieldsData));
  pdfState.editAreasData = JSON.parse(JSON.stringify(state.editAreasData));

  if (pdfState.currentPdfBytesId && pdfState.currentPdfBytesId === state.bytesId) {
    // Lightweight UI update (no structural change to PDF bytes)
    redrawAllOverlays();
  } else {
    // Heavy update (structural change to PDF bytes)
    try {
      const loadingEl = document.getElementById('loading');
      if (loadingEl) {
        loadingEl.innerText = '正在恢复状态...';
        loadingEl.style.display = 'block';
      }
      await renderPdfFromBytes(new Uint8Array(state.bytes), state.bytesId);
      if (loadingEl) loadingEl.style.display = 'none';
    } catch (err) {
      console.error('Error restoring state:', err);
    }
  }
};
