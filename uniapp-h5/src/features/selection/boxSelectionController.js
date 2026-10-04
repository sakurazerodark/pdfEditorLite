export const createBoxSelectionController = ({
  pdfState,
  pdfDocRef,
  getBoxEventCoords,
  getBoxPdfRect,
  createOcrWorker,
  getCurrentTab,
  runRegionOcrWithBackend,
  isOfflineExperimentMode,
  showOcrResult
}) => {
  const handleBoxMouseDown = (e) => {
    if (!window.ocrModeEnabled && !window.pendingFormType) return;
    
    if (e.target.closest('.form-field-container')) return;
    
    const wrapper = e.target.closest('.page-wrapper');
    if (!wrapper) return;
    
    window.isBoxDrawing = true;
    const rect = wrapper.getBoundingClientRect();
    const displayScaleX = rect.width / wrapper.offsetWidth;
    const displayScaleY = rect.height / wrapper.offsetHeight;
    const coords = getBoxEventCoords(e);
    window.boxStartX = (coords.x - rect.left) / displayScaleX;
    window.boxStartY = (coords.y - rect.top) / displayScaleY;
    
    window.boxSelectionDiv = document.createElement('div');
    window.boxSelectionDiv.style.position = 'absolute';
    
    if (window.ocrModeEnabled) {
      window.boxSelectionDiv.style.border = '2px dashed blue';
      window.boxSelectionDiv.style.backgroundColor = 'rgba(0, 0, 255, 0.2)';
    } else {
      window.boxSelectionDiv.style.border = '2px dashed #007aff';
      window.boxSelectionDiv.style.backgroundColor = 'rgba(0, 122, 255, 0.1)';
    }
    
    window.boxSelectionDiv.style.left = window.boxStartX + 'px';
    window.boxSelectionDiv.style.top = window.boxStartY + 'px';
    window.boxSelectionDiv.style.width = '0px';
    window.boxSelectionDiv.style.height = '0px';
    window.boxSelectionDiv.style.pointerEvents = 'none';
    window.boxSelectionDiv.style.zIndex = '100';
    wrapper.appendChild(window.boxSelectionDiv);
    
    if (e.type === 'touchstart' && (window.ocrModeEnabled || window.pendingFormType)) {
      e.preventDefault();
    }
  };
  
  const handleBoxMouseMove = (e) => {
    if (!window.isBoxDrawing || !window.boxSelectionDiv) return;
    
    if (e.type === 'touchmove') e.preventDefault();
    
    const wrapper = window.boxSelectionDiv.parentElement;
    const rect = wrapper.getBoundingClientRect();
    const displayScaleX = rect.width / wrapper.offsetWidth;
    const displayScaleY = rect.height / wrapper.offsetHeight;
    const coords = getBoxEventCoords(e);
    const currentX = (coords.x - rect.left) / displayScaleX;
    const currentY = (coords.y - rect.top) / displayScaleY;
    
    const width = Math.abs(currentX - window.boxStartX);
    const height = Math.abs(currentY - window.boxStartY);
    const left = Math.min(currentX, window.boxStartX);
    const top = Math.min(currentY, window.boxStartY);
    
    window.boxSelectionDiv.style.left = left + 'px';
    window.boxSelectionDiv.style.top = top + 'px';
    window.boxSelectionDiv.style.width = width + 'px';
    window.boxSelectionDiv.style.height = height + 'px';
  };
  
  const handleBoxMouseUp = async (e) => {
    if (!window.isBoxDrawing || !window.boxSelectionDiv) return;
    window.isBoxDrawing = false;
    
    const wrapper = window.boxSelectionDiv.parentElement;
    const canvas = wrapper.querySelector('canvas:not(.annot-layer)');
    const pageNum = parseInt(wrapper.dataset.pageNum, 10);
    
    let width = parseInt(window.boxSelectionDiv.style.width, 10);
    let height = parseInt(window.boxSelectionDiv.style.height, 10);
    let left = parseInt(window.boxSelectionDiv.style.left, 10);
    let top = parseInt(window.boxSelectionDiv.style.top, 10);
    
    wrapper.removeChild(window.boxSelectionDiv);
    window.boxSelectionDiv = null;
    
    if (window.pendingFormType && window.pendingFormType !== 'edit_area') {
      if (width < 10 && height < 10) {
        width = window.pendingFormType === 'text' ? 150 : 20;
        height = window.pendingFormType === 'text' ? 30 : 20;
        left = window.boxStartX;
        top = window.boxStartY;
        
        if (left + width > wrapper.clientWidth) left = wrapper.clientWidth - width;
        if (top + height > wrapper.clientHeight) top = wrapper.clientHeight - height;
      }
      
      const id = `new_${window.pendingFormType}_${Date.now()}`;
      const pdfRect = getBoxPdfRect(wrapper, { x: left, y: top, width, height });
      
      const fieldData = {
        id, pageNum, type: window.pendingFormType,
        x: left, y: top, width, height,
        ...pdfRect,
        value: window.pendingFormType === 'checkbox' ? 'Off' : '',
        isNew: true,
        color: '#000000',
        hasBorder: window.pendingFormType === 'checkbox',
        borderColor: '#000000',
        hasBg: false,
        bgColor: '#ffffff'
      };
      
      pdfState.formFieldsData.push(fieldData);
      const formOverlay = wrapper.querySelector('.form-overlay');
      if (formOverlay && window.renderFormField) {
        window.renderFormField(formOverlay, fieldData);
      }
      
      window.pendingFormType = null;
      document.getElementById('add-text-field-btn')?.classList.remove('active');
      document.getElementById('add-checkbox-btn')?.classList.remove('active');
      if (window.updateDrawingModeUI) window.updateDrawingModeUI();
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
      return;
    }
  
    if (window.pendingFormType === 'edit_area') {
      if (width < 10 || height < 10) {
        if (window.showToast) window.showToast('框选区域太小');
        return;
      }
      
      const textLayer = wrapper.querySelector('.text-layer');
      let extractedText = '';
      let extractedFontSize = 14;
      let extractedColor = '#000000';
      let extractedFontFamily = 'sans-serif';
  
      if (textLayer) {
        const spans = textLayer.querySelectorAll('span');
        const boxRect = { left, top, right: left + width, bottom: top + height };
        
        let matchedSpans = [];
        spans.forEach(span => {
          const spanLeft = span.offsetLeft;
          const spanTop = span.offsetTop;
          const spanRight = spanLeft + span.offsetWidth;
          const spanBottom = spanTop + span.offsetHeight;
          if (!(boxRect.right < spanLeft || boxRect.left > spanRight || boxRect.bottom < spanTop || boxRect.top > spanBottom)) {
             matchedSpans.push(span);
          }
        });
        
        if (matchedSpans.length > 0) {
          let minL = Infinity, minT = Infinity, maxR = -Infinity, maxB = -Infinity;
          matchedSpans.forEach(span => {
            const pageWrapper = span.closest('.page-wrapper');
            const wrapperRect = pageWrapper.getBoundingClientRect();
            const spanRect = span.getBoundingClientRect();
            
            const displayScaleX = wrapperRect.width / pageWrapper.offsetWidth;
            const displayScaleY = wrapperRect.height / pageWrapper.offsetHeight;
            
            const sl = (spanRect.left - wrapperRect.left) / displayScaleX;
            const st = (spanRect.top - wrapperRect.top) / displayScaleY;
            const sr = (spanRect.right - wrapperRect.left) / displayScaleX;
            const sb = (spanRect.bottom - wrapperRect.top) / displayScaleY;
            
            if (sl < minL) minL = sl;
            if (st < minT) minT = st;
            if (sr > maxR) maxR = sr;
            if (sb > maxB) maxB = sb;
          });
          
          left = minL - 2;
          top = minT - 4; 
          width = (maxR - minL) + 4;
          height = (maxB - minT) + 8;
        }
        
        matchedSpans.sort((a, b) => {
          const topDiff = a.offsetTop - b.offsetTop;
          if (Math.abs(topDiff) < 8) return a.offsetLeft - b.offsetLeft;
          return topDiff;
        });
  
        let lastTop = null;
        matchedSpans.forEach((span, index) => {
          if (index === 0) {
             const style = window.getComputedStyle(span);
             const pageWrapper = span.closest('.page-wrapper');
             const wrapperRect = pageWrapper.getBoundingClientRect();
             const displayScaleX = wrapperRect.width / pageWrapper.offsetWidth;
             const fs = parseFloat(style.fontSize) / displayScaleX;
             if (!isNaN(fs)) extractedFontSize = Math.round(fs / 1.5);
             const rgbMatch = style.color.match(/\d+/g);
             if (rgbMatch && rgbMatch.length >= 3) {
                 extractedColor = '#' + rgbMatch.slice(0, 3).map(x => parseInt(x).toString(16).padStart(2, '0')).join('');
             }
             extractedFontFamily = style.fontFamily;
          }
          
          if (lastTop !== null && Math.abs(span.offsetTop - lastTop) > 10) {
              extractedText += '\n';
          } else if (lastTop !== null && span.offsetLeft - (matchedSpans[index-1].offsetLeft + matchedSpans[index-1].offsetWidth) > 4) {
              extractedText += ' ';
          }
          extractedText += span.innerText;
          lastTop = span.offsetTop;
        });
      }
  
      const id = `edit_area_${Date.now()}`;
      const pdfRect = getBoxPdfRect(wrapper, { x: left, y: top, width, height });
      
      const areaData = {
        id, pageNum, type: 'edit_area',
        x: left, y: top, width, height,
        ...pdfRect,
        originalX: left, originalY: top,
        originalPdfX: pdfRect.pdfX,
        originalPdfY: pdfRect.pdfY,
        originalPdfW: pdfRect.pdfW,
        originalPdfH: pdfRect.pdfH,
        text: extractedText,
        fontSize: extractedFontSize,
        fontFamily: extractedFontFamily,
        color: extractedColor,
        isNew: true,
        hasBorder: false,
        borderColor: '#000000',
        hasBg: false,
        bgColor: '#ffffff'
      };
      
      pdfState.editAreasData.push(areaData);
      const formOverlay = wrapper.querySelector('.form-overlay');
      if (formOverlay && window.renderEditArea) {
        window.renderEditArea(formOverlay, areaData);
      }
      
      window.pendingFormType = null;
      document.getElementById('btn-edit-area')?.classList.remove('active');
      if (window.updateDrawingModeUI) window.updateDrawingModeUI();
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
      return;
    }
    
    if (window.ocrModeEnabled) {
      if (width < 10 || height < 10) return;
      
      const loadingEl = document.getElementById('loading');
      if (loadingEl) {
        loadingEl.innerText = 'OCR 识别中...';
        loadingEl.style.display = 'block';
      }
      
      try {
        const currentTab = getCurrentTab();
        if (currentTab?.documentId && !currentTab.offlineExperimentalVersion && wrapper.__pdfViewport) {
          try {
            const text = await runRegionOcrWithBackend({ tab: currentTab, pageNum, left, top, width, height, wrapper });
            showOcrResult(text);
            return;
          } catch (backendErr) {
            if (backendErr?.code === 'BACKEND_CAPABILITY_UNAVAILABLE' && !isOfflineExperimentMode()) throw backendErr;
            if (!isOfflineExperimentMode()) {
              throw new Error(`Backend region OCR failed. Retry when pdf-service is available. ${backendErr?.message || ''}`.trim());
            }
          }
        } else if (!isOfflineExperimentMode()) {
          throw new Error('Region OCR requires an active backend document session.');
        }
  
        const tempCanvas = document.createElement('canvas');
        tempCanvas.width = width;
        tempCanvas.height = height;
        const ctx = tempCanvas.getContext('2d');
        ctx.drawImage(canvas, left, top, width, height, 0, 0, width, height);
        
        const pageAnnotations = pdfState.annotations.filter(a => a.pageNum === pageNum);
        pageAnnotations.forEach(ann => {
          if (ann.type === 'brush' && ann.points && ann.points.length > 0) {
            ctx.beginPath();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.strokeStyle = ann.color || 'red';
            ctx.lineWidth = ann.size || 2;
            ctx.moveTo(ann.points[0].x - left, ann.points[0].y - top);
            for (let i = 1; i < ann.points.length; i++) {
              ctx.lineTo(ann.points[i].x - left, ann.points[i].y - top);
            }
            ctx.stroke();
          }
        });
        
        const imageDataUrl = tempCanvas.toDataURL('image/png');
        
        const worker = await createOcrWorker();
        const ret = await worker.recognize(imageDataUrl);
        const text = ret.data.text;
        await worker.terminate();
        
        showOcrResult(text);
      } catch (err) {
        console.error('OCR Error:', err);
        alert('OCR 失败: ' + err.message);
      } finally {
        if (loadingEl) loadingEl.style.display = 'none';
      }
    }
  };

  return { handleBoxMouseDown, handleBoxMouseMove, handleBoxMouseUp };
};
