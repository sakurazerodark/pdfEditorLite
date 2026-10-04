export const createFormDragController = ({ updatePdfBoxMetrics, nextZIndex, currentZIndex }) => {
  function bringToFront(container, dataObj) {
    const zIndex = nextZIndex();
    container.style.zIndex = zIndex;
    if (dataObj) dataObj.zIndex = zIndex;
  }
  
  function setupDragAndResize(container, resizeHandle, propHandle, el, fieldData) {
    const getTouchCoords = (e) => {
      if (e.touches && e.touches.length > 0) {
        return { x: e.touches[0].clientX, y: e.touches[0].clientY };
      }
      return { x: e.clientX, y: e.clientY };
    };
  
    let isDragging = false;
    let isResizing = false;
    let hasChanged = false;
    let startX, startY;
    let startW, startH;
  
    const getDisplayScale = () => {
      const wrapper = container.closest('.page-wrapper');
      if (!wrapper || wrapper.offsetWidth === 0) return { x: 1, y: 1 };
      const rect = wrapper.getBoundingClientRect();
      return {
        x: rect.width / wrapper.offsetWidth || 1,
        y: rect.height / wrapper.offsetHeight || 1
      };
    };
  
    const handleDragStart = (e) => {
      if (e.target === el || e.target === resizeHandle || e.target === propHandle) return;
      isDragging = true;
      const coords = getTouchCoords(e);
      const scale = getDisplayScale();
      startX = coords.x / scale.x - fieldData.x;
      startY = coords.y / scale.y - fieldData.y;
      document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
      container.classList.add('active');
      bringToFront(container, fieldData);
      window.activeFieldId = fieldData.id;
      e.stopPropagation();
    };
  
    const handleResizeStart = (e) => {
      isResizing = true;
      const coords = getTouchCoords(e);
      const scale = getDisplayScale();
      startX = coords.x / scale.x;
      startY = coords.y / scale.y;
      startW = fieldData.width;
      startH = fieldData.height;
      document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
      container.classList.add('active');
      bringToFront(container, fieldData);
      window.activeFieldId = fieldData.id;
      e.stopPropagation();
    };
  
    container.addEventListener('mousedown', handleDragStart);
    container.addEventListener('touchstart', handleDragStart, { passive: false });
    
    resizeHandle.addEventListener('mousedown', handleResizeStart);
    resizeHandle.addEventListener('touchstart', handleResizeStart, { passive: false });
    
    el.addEventListener('focus', () => {
      document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
      container.classList.add('active');
      bringToFront(container, fieldData);
      window.activeFieldId = fieldData.id;
    });
  
    const mouseMoveHandler = (e) => {
      if (!isResizing && !isDragging) return;
      if (e.type === 'touchmove') e.preventDefault();
      
      hasChanged = true;
      const coords = getTouchCoords(e);
      const scale = getDisplayScale();
      
      if (isResizing) {
        const dx = coords.x / scale.x - startX;
        const dy = coords.y / scale.y - startY;
        fieldData.width = Math.max(20, startW + dx);
        fieldData.height = Math.max(20, startH + dy);
        container.style.width = `${fieldData.width}px`;
        container.style.height = `${fieldData.height}px`;
        
        const wrapper = container.closest('.page-wrapper');
        if (wrapper) {
          updatePdfBoxMetrics(fieldData, wrapper);
        }
      } else if (isDragging) {
        fieldData.x = coords.x / scale.x - startX;
        fieldData.y = coords.y / scale.y - startY;
        container.style.left = `${fieldData.x}px`;
        container.style.top = `${fieldData.y}px`;
        
        const wrapper = container.closest('.page-wrapper');
        if (wrapper) {
          updatePdfBoxMetrics(fieldData, wrapper);
        }
      }
    };
    
    const mouseUpHandler = () => {
      if (hasChanged) {
        if (fieldData) {
          fieldData.zIndex = currentZIndex();
        }
        if (window.saveHistoryState) {
          window.saveHistoryState();
        }
        hasChanged = false;
      }
      isDragging = false;
      isResizing = false;
    };
    
    window.addEventListener('mousemove', mouseMoveHandler);
    window.addEventListener('mouseup', mouseUpHandler);
    window.addEventListener('touchmove', mouseMoveHandler, { passive: false });
    window.addEventListener('touchend', mouseUpHandler);
    
    const observer = new MutationObserver((mutations) => {
      if (!document.body.contains(container)) {
        window.removeEventListener('mousemove', mouseMoveHandler);
        window.removeEventListener('mouseup', mouseUpHandler);
        window.removeEventListener('touchmove', mouseMoveHandler);
        window.removeEventListener('touchend', mouseUpHandler);
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  return { bringToFront, setupDragAndResize };
};
