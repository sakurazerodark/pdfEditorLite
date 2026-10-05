export const createAnnotationController = ({ pdfState, nextZIndex, ensureZIndex }) => {
  const syncCurrentTabAnnotations = () => {
    const currentTab = pdfState.tabs?.find(tab => tab.id === pdfState.activeTabId);
    if (currentTab) currentTab.annotations = JSON.parse(JSON.stringify(pdfState.annotations || []));
  };

  const setupAnnotationLayer = (canvas, pageNum, viewport) => {
    const ctx = canvas.getContext('2d');
    let isDrawing = false;
    let currentPath = [];
    
    // Mouse variables for highlight/underline
    let startX = 0, startY = 0;
    
    const wrapper = canvas.closest('.page-wrapper');
    wrapper.__pdfViewport = viewport;
    const formOverlay = wrapper.querySelector('.form-overlay');
    
    // Re-draw existing annotations for this page by rendering them as DOM nodes
    const redraw = () => {
      // Clear live preview canvas
      ctx.clearRect(0, 0, canvas.width, canvas.height);
  
      // Clear existing DOM nodes for this page to rebuild them cleanly
      const annotLayer = wrapper.querySelector('.annot-layer');
      if (annotLayer) {
         const existingNodes = formOverlay.querySelectorAll('.annot-node');
         existingNodes.forEach(n => n.remove());
      }
  
      const pageAnnots = pdfState.annotations.filter(a => a.pageNum === pageNum);
      pageAnnots.forEach(ann => {
        renderSingleAnnotationToDOM(ann, formOverlay, annotLayer ? annotLayer.width : canvas.width, annotLayer ? annotLayer.height : canvas.height);
      });
    };
    
    redraw();
  
    const handleMouseDown = (e) => {
      if (pdfState.currentTool === 'pan') return;
      
      // Prevent default to stop scrolling/text selection while drawing
      if (e.type === 'touchstart' || e.type === 'mousedown') {
        // Don't prevent default on mousedown directly to allow focusing inputs if needed, 
        // but for drawing we usually prevent it. We'll prevent only if we are drawing.
        // Wait, we need to preventDefault for touch to stop scrolling
        if (e.cancelable) e.preventDefault();
      }
      
      const rect = canvas.getBoundingClientRect();
      const displayScaleX = rect.width / canvas.width;
      const displayScaleY = rect.height / canvas.height;
      const x = ((e.touches ? e.touches[0].clientX : e.clientX) - rect.left) / displayScaleX;
      const y = ((e.touches ? e.touches[0].clientY : e.clientY) - rect.top) / displayScaleY;
      
      isDrawing = true;
      
      if (pdfState.currentTool === 'brush') {
        currentPath = [{ x, y }];
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.strokeStyle = pdfState.currentColor;
        ctx.lineWidth = pdfState.currentBrushSize;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineTo(x, y);
        ctx.stroke();
      } else if (pdfState.currentTool === 'highlight' || pdfState.currentTool === 'underline') {
        startX = x;
        startY = y;
      }
    };
  
    const handleMouseMove = (e) => {
      if (!isDrawing) return;
      if (pdfState.currentTool === 'pan') return;
      
      if (e.cancelable) e.preventDefault();
  
      const rect = canvas.getBoundingClientRect();
      const displayScaleX = rect.width / canvas.width;
      const displayScaleY = rect.height / canvas.height;
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      
      const x = (clientX - rect.left) / displayScaleX;
      const y = (clientY - rect.top) / displayScaleY;
  
      if (pdfState.currentTool === 'brush') {
        currentPath.push({ x, y });
        ctx.strokeStyle = pdfState.currentColor;
        ctx.lineWidth = pdfState.currentBrushSize;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineTo(x, y);
        ctx.stroke();
      } else if (pdfState.currentTool === 'highlight' || pdfState.currentTool === 'underline') {
        // live preview
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (pdfState.currentTool === 'highlight') {
          let r = parseInt(pdfState.currentColor.slice(1,3), 16) || 255;
          let g = parseInt(pdfState.currentColor.slice(3,5), 16) || 255;
          let b = parseInt(pdfState.currentColor.slice(5,7), 16) || 0;
          ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.4)`;
          ctx.fillRect(Math.min(startX, x), Math.min(startY, y), Math.abs(x - startX), Math.abs(y - startY));
        } else if (pdfState.currentTool === 'underline') {
          ctx.strokeStyle = pdfState.currentColor;
          ctx.lineWidth = pdfState.currentBrushSize;
          ctx.beginPath();
          ctx.moveTo(Math.min(startX, x), Math.max(startY, y));
          ctx.lineTo(Math.max(startX, x), Math.max(startY, y));
          ctx.stroke();
        }
      }
    };
  
    const handleMouseUp = (e) => {
      if (!isDrawing) return;
      if (e.type === 'touchend' && e.cancelable) e.preventDefault();
      isDrawing = false;
      if (pdfState.currentTool === 'pan') return;
      
      const rect = canvas.getBoundingClientRect();
      const displayScaleX = rect.width / canvas.width;
      const displayScaleY = rect.height / canvas.height;
      const clientX = e.changedTouches ? e.changedTouches[0].clientX : e.clientX;
      const clientY = e.changedTouches ? e.changedTouches[0].clientY : e.clientY;
      
      const x = (clientX - rect.left) / displayScaleX;
      const y = (clientY - rect.top) / displayScaleY;
      
      if (pdfState.currentTool === 'brush') {
        const ann = {
          id: `annot_${Date.now()}_${Math.floor(Math.random()*1000)}`,
          type: 'brush',
          pageNum,
          points: JSON.parse(JSON.stringify(currentPath)), // deep copy
          color: pdfState.currentColor,
          size: pdfState.currentBrushSize
        };
        pdfState.annotations.push(ann);
        syncCurrentTabAnnotations();
        const annotLayer = wrapper.querySelector('.annot-layer');
        renderSingleAnnotationToDOM(ann, formOverlay, annotLayer ? annotLayer.width : canvas.width, annotLayer ? annotLayer.height : canvas.height);
        ctx.clearRect(0, 0, canvas.width, canvas.height); // clear live preview
        if (window.saveHistoryState) {
          window.saveHistoryState();
        }
        currentPath = [];
      } else if (pdfState.currentTool === 'highlight' || pdfState.currentTool === 'underline') {
        const rx1 = Math.min(startX, x);
        const ry1 = Math.min(startY, y);
        const rx2 = Math.max(startX, x);
        const ry2 = Math.max(startY, y);
        
        // Only save if it's not just a click
        if (rx2 - rx1 > 5 && ry2 - ry1 > 5) {
          const ann = {
            id: `annot_${Date.now()}_${Math.floor(Math.random()*1000)}`,
            type: pdfState.currentTool,
            pageNum,
            rect: [rx1, ry1, rx2, ry2], // stored in canvas coordinates
            color: pdfState.currentColor,
            size: pdfState.currentBrushSize
          };
          pdfState.annotations.push(ann);
          syncCurrentTabAnnotations();
          const annotLayer = wrapper.querySelector('.annot-layer');
          renderSingleAnnotationToDOM(ann, formOverlay, annotLayer ? annotLayer.width : canvas.width, annotLayer ? annotLayer.height : canvas.height);
          ctx.clearRect(0, 0, canvas.width, canvas.height); // clear live preview
          if (window.saveHistoryState) {
            window.saveHistoryState();
          }
        }
      }
    };
  
    // Bind start events to the canvas
    canvas.addEventListener('mousedown', handleMouseDown);
    canvas.addEventListener('touchstart', handleMouseDown, { passive: false });
    
    // Bind move/up events to the window so drawing isn't interrupted if mouse leaves the canvas
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('touchmove', handleMouseMove, { passive: false });
    
    window.addEventListener('mouseup', handleMouseUp);
    window.addEventListener('touchend', handleMouseUp);
  };
  
  const renderSingleAnnotationToDOM = (ann, formOverlay, canvasWidth, canvasHeight) => {
    if (!formOverlay) return;
    
    // Check if node already exists to avoid duplicates
    let annotNode = formOverlay.querySelector(`#annot_${ann.id}`);
    if (annotNode) {
       annotNode.remove();
    }
    
    annotNode = document.createElement('canvas');
    annotNode.id = `annot_${ann.id}`;
    annotNode.className = 'annot-node';
    annotNode.width = canvasWidth;
    annotNode.height = canvasHeight;
    annotNode.style.left = '0';
    annotNode.style.top = '0';
    annotNode.style.width = '100%';
    annotNode.style.height = '100%';
    
    if (ann.zIndex) {
      annotNode.style.zIndex = ann.zIndex;
      ensureZIndex(ann.zIndex);
    } else {
      ann.zIndex = nextZIndex();
      annotNode.style.zIndex = ann.zIndex;
    }
    
    const nodeCtx = annotNode.getContext('2d');
    
    if (ann.type === 'brush' && ann.points && ann.points.length > 0) {
      nodeCtx.beginPath();
      nodeCtx.lineCap = 'round';
      nodeCtx.lineJoin = 'round';
      nodeCtx.strokeStyle = ann.color || 'red';
      nodeCtx.lineWidth = ann.size || 2;
      nodeCtx.moveTo(ann.points[0].x, ann.points[0].y);
      for (let i = 1; i < ann.points.length; i++) {
        nodeCtx.lineTo(ann.points[i].x, ann.points[i].y);
      }
      nodeCtx.stroke();
    } else if (ann.type === 'highlight' && ann.rect) {
      let c = ann.color || '#ffff00';
      let r = parseInt(c.slice(1,3), 16) || 255;
      let g = parseInt(c.slice(3,5), 16) || 255;
      let b = parseInt(c.slice(5,7), 16) || 0;
      nodeCtx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.4)`;
      const [x1, y1, x2, y2] = ann.rect;
      nodeCtx.fillRect(x1, y1, x2 - x1, y2 - y1);
    } else if (ann.type === 'underline' && ann.rect) {
      nodeCtx.strokeStyle = ann.color || 'blue';
      nodeCtx.lineWidth = ann.size || 1.5;
      const [x1, y1, x2, y2] = ann.rect;
      nodeCtx.beginPath();
      nodeCtx.moveTo(x1, y2);
      nodeCtx.lineTo(x2, y2);
      nodeCtx.stroke();
    }
    
    formOverlay.appendChild(annotNode);
  };

  return { setupAnnotationLayer, renderSingleAnnotationToDOM };
};
