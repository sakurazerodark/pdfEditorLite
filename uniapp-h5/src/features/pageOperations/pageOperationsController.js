import { createPageOperationManager, getPageOperationEdits, mapPageEdits } from '../../utils/pageOperationManager.js';

export const createPageOperationsController = ({ pdfState, pdfDocRef, createPdfTab, markRaw, ensureBackendDocument, renderPdfFromBytes, flushPendingTextEdits, uploadDocument, getDocumentId }) => {
  const runCurrentPageOperation = createPageOperationManager({ ensureBackendDocument, renderPdfFromBytes, flushPendingTextEdits });
  
  const insertPage = async () => {
    if (!pdfDocRef.value) {
      if (window.showToast) window.showToast('请先导入 PDF');
      return;
    }
    const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (!file) return;
    if (file.isSigned) {
      if (window.showToast) window.showToast('文档已签名，禁止插入页面');
      return;
    }
    
    if (window.selectedPageIndex === undefined || window.selectedPageIndex === -1) {
      if (window.showToast) window.showToast('请选择需插入新页的位置（当前页之后）');
      return;
    }
    
    const pageCount = pdfDocRef.value.getPageCount();
    const insertAfter = window.selectedPageIndex + 1;
    
    const displayEl = document.getElementById('insert-current-page-display');
    if (displayEl) displayEl.innerText = insertAfter;
    
    const afterInput = document.getElementById('insert-after-input');
    if (afterInput) {
      afterInput.value = insertAfter;
      afterInput.max = pageCount;
    }
    
    const countInput = document.getElementById('insert-count-input');
    if (countInput) countInput.value = 1;
    
    const sizeInput = document.getElementById('insert-size-input');
    if (sizeInput) sizeInput.value = 'auto';
    
    const modal = document.getElementById('insert-page-modal');
    if (modal) modal.style.display = 'block';
  };
  
  const confirmInsertPage = async () => {
    document.getElementById('insert-page-modal').style.display = 'none';
    const afterPage = parseInt(document.getElementById('insert-after-input').value, 10);
    const count = parseInt(document.getElementById('insert-count-input').value, 10);
    const size = document.getElementById('insert-size-input').value;
    if (!Number.isInteger(afterPage) || !Number.isInteger(count) || count < 1) {
      if (window.showToast) window.showToast('无效的插入参数');
      return;
    }
    const loadingEl = document.getElementById('loading');
    if (loadingEl) { loadingEl.innerText = '正在通过后端插入页面...'; loadingEl.style.display = 'block'; }
    try {
      await runCurrentPageOperation('insert', { afterPage, count, size });
      if (window.showToast) window.showToast(`成功插入 ${count} 页`);
    } catch (err) {
      console.error('[Pages] Insert operation failed:', err);
      if (window.showToast) window.showToast(`插入页面失败: ${err.message}`);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
    }
  };
  
  const deletePage = () => {
    const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (!file) return;
    if (file.isSigned) {
      if (window.showToast) window.showToast('文档已签名，禁止删除页面');
      return;
    }
    
    if (window.selectedPageIndex === undefined || window.selectedPageIndex === -1) {
      if (window.showToast) window.showToast('请选择需删除的页面');
      return;
    }
    
    document.getElementById('delete-current-page-display').innerText = window.selectedPageIndex + 1;
    document.getElementById('delete-start-input').value = window.selectedPageIndex + 1;
    document.getElementById('delete-count-input').value = 1;
    document.getElementById('delete-page-modal').style.display = 'block';
  };
  
  const confirmDeletePage = async () => {
    document.getElementById('delete-page-modal').style.display = 'none';
    const startPage = parseInt(document.getElementById('delete-start-input').value, 10);
    const count = parseInt(document.getElementById('delete-count-input').value, 10);
    if (!Number.isInteger(startPage) || !Number.isInteger(count) || startPage < 1 || count < 1) {
      if (window.showToast) window.showToast('无效的页面范围');
      return;
    }
    const loadingEl = document.getElementById('loading');
    if (loadingEl) { loadingEl.innerText = '正在通过后端删除页面...'; loadingEl.style.display = 'block'; }
    try {
      await runCurrentPageOperation('delete', { startPage, count });
      if (window.showToast) window.showToast(`已删除 ${count} 页`);
    } catch (err) {
      console.error('[Pages] Delete operation failed:', err);
      if (window.showToast) window.showToast(`删除页面失败: ${err.message}`);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
    }
  };
  
  const rotatePage = async () => {
    if (!pdfDocRef.value) {
      if (window.showToast) window.showToast('请先导入 PDF');
      return;
    }
    if (window.selectedPageIndex === undefined || window.selectedPageIndex === -1) {
      if (window.showToast) window.showToast('请选择需要旋转的页面');
      return;
    }
    const loadingEl = document.getElementById('loading');
    if (loadingEl) { loadingEl.innerText = '正在通过后端旋转页面...'; loadingEl.style.display = 'block'; }
    try {
      const targetIndex = window.selectedPageIndex;
      await runCurrentPageOperation('rotate', { pageNum: targetIndex + 1, degrees: 90 });
      window.selectedPageIndex = targetIndex;
      document.querySelectorAll('.page-wrapper').forEach(wrapper => {
        if (parseInt(wrapper.dataset.pageNum, 10) - 1 === targetIndex) wrapper.classList.add('selected');
      });
      if (window.showToast) window.showToast('页面已旋转');
    } catch (err) {
      console.error('[Pages] Rotate operation failed:', err);
      if (window.showToast) window.showToast(`旋转页面失败: ${err.message}`);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
    }
  };
  
  const cropPage = async () => {
    if (window.showToast) window.showToast('裁剪功能开发中');
  };
  
  const reorderPage = async () => {
    if (!pdfDocRef.value || !pdfState.currentPdfDocument) {
      if (window.showToast) window.showToast('请先导入 PDF');
      return;
    }
    if (pdfDocRef.value.getPageCount() < 2) {
      if (window.showToast) window.showToast('至少需要 2 页才能调整顺序');
      return;
    }
    
    const modal = document.getElementById('reorder-page-modal');
    const container = document.getElementById('reorder-thumbnails');
    
    container.innerHTML = '<div style="grid-column: 1 / -1; padding: 20px; color: #888; text-align: center;">正在生成缩略图...</div>';
    if (modal) modal.style.display = 'flex';
    
    container.innerHTML = '';
    let draggedItem = null;
  
    try {
      for (let i = 1; i <= pdfState.currentPdfDocument.numPages; i++) {
        const page = await pdfState.currentPdfDocument.getPage(i);
        const viewport = page.getViewport({ scale: 0.25 }); 
        
        const wrapper = document.createElement('div');
        wrapper.className = 'thumbnail-wrapper';
        wrapper.draggable = true;
        wrapper.dataset.originalIndex = i - 1;
        
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        
        await page.render({ canvasContext: context, viewport }).promise;
        
        const label = document.createElement('div');
        label.className = 'thumbnail-label';
        label.innerText = `第 ${i} 页`;
        
        wrapper.appendChild(canvas);
        wrapper.appendChild(label);
        
        wrapper.addEventListener('dragstart', (e) => {
          draggedItem = wrapper;
          setTimeout(() => wrapper.classList.add('dragging'), 0);
          e.dataTransfer.effectAllowed = 'move';
        });
        
        wrapper.addEventListener('dragend', () => {
          if (draggedItem) draggedItem.classList.remove('dragging');
          draggedItem = null;
        });
        
        wrapper.addEventListener('dragover', (e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (draggedItem && draggedItem !== wrapper) {
            const rect = wrapper.getBoundingClientRect();
            const offset = e.clientX - rect.left;
            if (offset > rect.width / 2) {
              container.insertBefore(draggedItem, wrapper.nextSibling);
            } else {
              container.insertBefore(draggedItem, wrapper);
            }
          }
        });
        
        container.appendChild(wrapper);
      }
    } catch (err) {
      console.error('[Pages] Error generating thumbnails:', err);
      if (window.showToast) window.showToast('生成缩略图失败');
    }
  };
  
  const confirmReorderPage = async () => {
    if (!pdfDocRef.value) return;
    const container = document.getElementById('reorder-thumbnails');
    const wrappers = container?.querySelectorAll('.thumbnail-wrapper') || [];
    const order = Array.from(wrappers).map(wrapper => parseInt(wrapper.dataset.originalIndex, 10));
    document.getElementById('reorder-page-modal').style.display = 'none';
    const loadingEl = document.getElementById('loading');
    if (loadingEl) { loadingEl.style.display = 'block'; loadingEl.innerText = '正在通过后端调整页面顺序...'; }
    try {
      await runCurrentPageOperation('reorder', { order });
      if (window.showToast) window.showToast('页面调序成功');
    } catch (err) {
      console.error('[Pages] Reorder operation failed:', err);
      if (window.showToast) window.showToast(`页面调序失败: ${err.message}`);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
    }
  };
  
  const mergeFiles = async () => {
    if (!pdfDocRef.value) {
      if (window.showToast) window.showToast('请先导入 PDF');
      return;
    }
    const mergeInput = document.getElementById('merge-file-input');
    if (mergeInput) mergeInput.click();
  };
  
  const handleMergeFileSelect = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length || !pdfDocRef.value) return;
    const loadingEl = document.getElementById('loading');
    if (loadingEl) { loadingEl.style.display = 'block'; loadingEl.innerText = '正在上传并合并 PDF...'; }
    try {
      const additionalDocumentIds = [];
      for (const file of files) {
        const upload = await uploadDocument(new Uint8Array(await file.arrayBuffer()), file.name || 'document.pdf');
        const documentId = getDocumentId(upload);
        if (!documentId) throw new Error(`上传 ${file.name || 'PDF'} 后未返回 documentId`);
        additionalDocumentIds.push(documentId);
      }
      await runCurrentPageOperation('merge', {}, additionalDocumentIds);
      if (window.showToast) window.showToast(`已合并 ${files.length} 个 PDF 文件`);
    } catch (err) {
      console.error('[Pages] Merge operation failed:', err);
      if (window.showToast) window.showToast(`合并文件失败: ${err.message}`);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
      e.target.value = '';
    }
  };
  
  const splitPage = async () => {
    if (!pdfDocRef.value) {
      if (window.showToast) window.showToast('请先导入 PDF');
      return;
    }
    const file = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (file && file.isSigned) {
      if (window.showToast) window.showToast('文档已签名，禁止拆分页面');
      return;
    }
  
    if (window.selectedPageIndex === undefined || window.selectedPageIndex === -1) {
      if (window.showToast) window.showToast('请选择需拆分的页面');
      return;
    }
  
    const pageCount = pdfDocRef.value.getPageCount();
    const startPage = window.selectedPageIndex + 1;
    
    const displayEl = document.getElementById('split-current-page-display');
    if (displayEl) displayEl.innerText = startPage;
    
    const startInput = document.getElementById('split-start-input');
    if (startInput) {
      startInput.value = startPage;
      startInput.max = pageCount;
    }
    
    const countInput = document.getElementById('split-count-input');
    if (countInput) {
      countInput.value = 1;
      countInput.max = pageCount;
    }
    
    const modal = document.getElementById('split-page-modal');
    if (modal) modal.style.display = 'block';
  };
  
  const confirmSplitPage = async () => {
    document.getElementById('split-page-modal').style.display = 'none';
    const startPage = parseInt(document.getElementById('split-start-input').value, 10);
    const count = parseInt(document.getElementById('split-count-input').value, 10);
    if (!Number.isInteger(startPage) || !Number.isInteger(count) || startPage < 1 || count < 1) {
      if (window.showToast) window.showToast('无效的页面范围');
      return;
    }
    const sourceEdits = getPageOperationEdits();
    const loadingEl = document.getElementById('loading');
    if (loadingEl) { loadingEl.innerText = '正在通过后端拆分页面...'; loadingEl.style.display = 'block'; }
    try {
      const { result } = await runCurrentPageOperation('split', { startPage, count });
      if (!result.splitBytes || !result.splitDocument) throw new Error('拆分任务未返回提取文档');
      const splitMap = result.splitPageMap || [];
      const splitTab = createPdfTab({
        id: `document_${result.splitDocument.documentId || result.splitDocument.id}`,
        name: result.splitDocument.name || `split_${startPage}.pdf`,
        bytes: markRaw(result.splitBytes),
        bytesId: result.splitDocument.bytesId || result.splitDocument.documentId,
        documentId: result.splitDocument.documentId || result.splitDocument.id,
        annotations: mapPageEdits(sourceEdits.annotations, splitMap),
        formFieldsData: mapPageEdits(sourceEdits.formFields, splitMap),
        editAreasData: mapPageEdits(sourceEdits.editAreas, splitMap)
      });
      pdfState.tabs.push(splitTab);
      pdfState.activeTabId = splitTab.id;
      await renderPdfFromBytes(result.splitBytes, splitTab.bytesId);
      if (window.selectedPageIndex !== undefined) window.selectedPageIndex = -1;
      if (window.saveHistoryState) window.saveHistoryState('Split Pages');
      if (window.showToast) window.showToast('页面已拆分并新增文档标签');
    } catch (err) {
      console.error('[Pages] Split operation failed:', err);
      if (window.showToast) window.showToast(`拆分页面失败: ${err.message}`);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
    }
  };

  return { insertPage, confirmInsertPage, deletePage, confirmDeletePage, rotatePage, cropPage, reorderPage, confirmReorderPage, mergeFiles, handleMergeFileSelect, splitPage, confirmSplitPage };
};
