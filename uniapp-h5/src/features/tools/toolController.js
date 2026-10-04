export const createToolController = ({
  pdfState
}) => {
  const clearActiveState = (e) => {
    if (e && e.target) {
      if (e.target.closest('.form-field-container')) return;
      if (e.target.closest('.tool-panel')) return;
      if (e.target.closest('.modal')) return;
      if (e.target.closest('.annot-options')) return;
    }
    
    window.activeFieldId = null;
    document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
  };
  
  const setActiveTool = (tool) => {
    pdfState.currentTool = tool;
    
    document.querySelectorAll('.annot-layer').forEach(layer => {
      layer.className = 'annot-layer';
      if (tool === 'brush') layer.classList.add('drawing');
      if (tool === 'highlight' || tool === 'underline') layer.classList.add('text-select');
    });
    
    document.querySelectorAll('.text-layer').forEach(layer => {
      if (tool === 'pan') {
        layer.classList.add('can-select');
      } else {
        layer.classList.remove('can-select');
      }
    });
  };

  return { clearActiveState, setActiveTool };
};
