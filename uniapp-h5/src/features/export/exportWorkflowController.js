import { isOfflineExperimentMode } from './offlineExportController.js';

export const createExportWorkflowController = ({ pdfState, getCurrentTab, flushPendingTextEdits, renderPdfFromBytes, exportPdfWithBackend, exportPdfOffline }) => {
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

  const rerenderPdf = async () => {
    const rerenderBtn = document.getElementById('rerender-btn');
    const currentTab = getCurrentTab();
    if (!pdfState.currentPdfBytes || !currentTab) return;
    if (document.querySelector('.text-run-editing')) {
      if (window.showToast) window.showToast('请先按 Enter 确认当前文字编辑，再重新渲染。', 4000);
      return;
    }
    try {
      if (rerenderBtn) rerenderBtn.innerText = '渲染中...';
      const completed = await flushPendingTextEdits?.(currentTab);
      if (!completed) {
        await renderPdfFromBytes(currentTab.bytes || pdfState.currentPdfBytes, currentTab.bytesId || pdfState.currentPdfBytesId);
      }
      if (window.showToast) window.showToast(completed ? '文字修改已写入并重新渲染。' : '当前 PDF 已重新渲染。', 5000);
    } catch (err) {
      console.error('[Render] Re-render failed:', err);
      alert('重新渲染失败: ' + err.message);
    } finally {
      if (rerenderBtn) rerenderBtn.innerText = '重新渲染';
    }
  };

  return { exportPdf, rerenderPdf };
};
