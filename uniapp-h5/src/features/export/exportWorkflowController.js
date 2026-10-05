import { isOfflineExperimentMode } from './offlineExportController.js';

export const createExportWorkflowController = ({ pdfState, getCurrentTab, flushPendingTextEdits, exportPdfWithBackend, exportPdfOffline }) => {
  const exportPdf = async () => {
    console.log('[Export] Export button clicked');
    
    if (!pdfState.currentPdfBytes) {
      console.warn('[Export] currentPdfBytes is empty, aborting export');
      return;
    }
    
    try {
      console.log('[Export] Starting export process...');
      const exportBtn = document.getElementById('export-btn');
      if (exportBtn) exportBtn.innerText = '导出中...';
      
      // 把 annotations 应用到 pdf-lib
      const currentTab = getCurrentTab();
      // Explicit offline mode bypasses the backend path and uses the local
      // experiment below. Production sessions always take the backend path.
      if (currentTab && !currentTab.offlineExperimentalVersion && !isOfflineExperimentMode()) {
        await flushPendingTextEdits?.(currentTab);
        await exportPdfWithBackend(currentTab);
        if (window.showToast) window.showToast('后端导出任务已完成');
        return;
      }
  
      if (!isOfflineExperimentMode()) {
        throw new Error('Export requires an active backend document session.');
      }
  
      await exportPdfOffline();
  
    } catch (err) {
      console.error('[Export] Export failed:', err);
      alert('导出失败: ' + err.message);
    } finally {
      const exportBtn = document.getElementById('export-btn');
      if (exportBtn) exportBtn.innerText = '导出';
    }
  };

  return { exportPdf };
};
