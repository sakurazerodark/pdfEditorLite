import { PDFDocument } from 'pdf-lib';
import { markRaw } from 'vue';

export const createOcrController = ({
  pdfState,
  getCurrentTab,
  fullOcrWithBackend,
  isOfflineExperimentMode,
  markOfflineExperimentalVersion,
  createOcrWorker,
  renderPdfFromBytes
}) => {
  const toggleOcrMode = (e) => {
    const btn = e ? e.currentTarget : document.getElementById('ocr-mode-btn');
    window.ocrModeEnabled = !window.ocrModeEnabled;
    window.pendingFormType = null;
    
    if (btn) btn.classList.toggle('active', window.ocrModeEnabled);
    document.getElementById('add-text-field-btn')?.classList.remove('active');
    document.getElementById('add-checkbox-btn')?.classList.remove('active');
    document.getElementById('btn-edit-area')?.classList.remove('active');
    
    if (window.updateDrawingModeUI) window.updateDrawingModeUI();
    if (window.ocrModeEnabled && window.showToast) window.showToast('请在页面上框选要识别的区域');
  };
  
  const fullOcr = async () => {
    if (!pdfState.currentPdfBytes || !pdfState.currentPdfDocument) {
      alert('请先加载 PDF');
      return;
    }
    
    const progressModal = document.getElementById('ocr-progress-modal');
    const progressText = document.getElementById('ocr-progress-text');
    if (progressModal) progressModal.style.display = 'block';
    
    try {
      const currentTab = getCurrentTab();
      if (currentTab && window.fetch && !currentTab.offlineExperimentalVersion) {
        try {
          await fullOcrWithBackend(currentTab, progressText);
          if (progressModal) progressModal.style.display = 'none';
          alert('后端全文 OCR 完成，PDF 已更新。');
          return;
        } catch (backendErr) {
          if (backendErr?.code === 'BACKEND_CAPABILITY_UNAVAILABLE' && !isOfflineExperimentMode()) throw backendErr;
          if (!isOfflineExperimentMode()) {
            throw new Error(`Backend OCR failed. Retry when pdf-service is available. ${backendErr?.message || ''}`.trim());
          }
          if (progressText) progressText.innerText = 'Backend OCR failed; offline OCR mode is enabled.';
        }
      } else if (!isOfflineExperimentMode()) {
        throw new Error('Full OCR requires an active backend document session.');
      }
  
      const worker = await createOcrWorker();
      const pdfDoc = await PDFDocument.load(pdfState.currentPdfBytes, { ignoreEncryption: true });
      const pages = pdfDoc.getPages();
      
      for (let pageNum = 1; pageNum <= pdfState.currentPdfDocument.numPages; pageNum++) {
        if (progressText) progressText.innerText = `正在处理第 ${pageNum} / ${pdfState.currentPdfDocument.numPages} 页...`;
        
        const page = await pdfState.currentPdfDocument.getPage(pageNum);
        const viewport = page.getViewport({ scale: 2.0 });
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        canvas.height = viewport.height;
        canvas.width = viewport.width;
        await page.render({ canvasContext: context, viewport }).promise;
  
        // Draw annotations on the OCR canvas so brush text can be read
        const pageAnnotations = pdfState.annotations.filter(a => a.pageNum === pageNum);
        pageAnnotations.forEach(ann => {
          if (ann.type === 'brush' && ann.points && ann.points.length > 0) {
            context.beginPath();
            context.lineCap = 'round';
            context.lineJoin = 'round';
            context.strokeStyle = ann.color || 'red';
            context.lineWidth = ann.size * 2 || 4; // scale up by 2.0 to match viewport
            context.moveTo(ann.points[0].x * 2, ann.points[0].y * 2);
            for (let i = 1; i < ann.points.length; i++) {
              context.lineTo(ann.points[i].x * 2, ann.points[i].y * 2);
            }
            context.stroke();
          }
        });
        
        const imageDataUrl = canvas.toDataURL('image/png');
        const ret = await worker.recognize(imageDataUrl);
        
        const pdfPage = pages[pageNum - 1];
        const { width: pdfWidth, height: pdfHeight } = pdfPage.getSize();
        const scaleX = pdfWidth / viewport.width;
        const scaleY = pdfHeight / viewport.height;
        
        if (ret && ret.data && Array.isArray(ret.data.words)) {
          for (const word of ret.data.words) {
            const { bbox, text } = word;
            const x = bbox.x0 * scaleX;
            const y = pdfHeight - (bbox.y1 * scaleY);
            const h = (bbox.y1 - bbox.y0) * scaleY;
            
            try {
              pdfPage.drawText(text, { x, y, size: h, opacity: 0 });
            } catch (e) {
              const asciiText = text.replace(/[^\x00-\x7F]/g, '');
              if (asciiText) {
                try {
                  pdfPage.drawText(asciiText, { x, y, size: h, opacity: 0 });
                } catch (e2) {}
              }
            }
          }
        }
      }
      
      await worker.terminate();
      if (progressText) progressText.innerText = 'OCR 完成，正在生成新 PDF...';
      
      const newPdfBytes = await pdfDoc.save();
      const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
      if (currentFile) {
        currentFile.bytes = markRaw(newPdfBytes);
        markOfflineExperimentalVersion(currentFile);
      }
      await renderPdfFromBytes(newPdfBytes);
      if (window.saveHistoryState) window.saveHistoryState('Full OCR');
      
      if (progressModal) progressModal.style.display = 'none';
      if (isOfflineExperimentMode() && window.showToast) {
        window.showToast('离线实验 OCR 已完成：当前结果仅为本地版本，不能作为后端文档结果。');
      }
      alert(isOfflineExperimentMode()
        ? '离线实验 OCR 完成。结果仅为本地实验版本，不能作为后端文档结果。'
        : '全文 OCR 完成，PDF 现在可搜索了。');
    } catch (err) {
      console.error('Full OCR Error:', err);
      alert('全文 OCR 失败: ' + err.message);
      if (progressModal) progressModal.style.display = 'none';
    }
  };

  return { toggleOcrMode, fullOcr };
};
