export const createOverlayRefreshController = ({ pdfState, renderSingleAnnotationToDOM }) => {
  const redrawAllOverlays = () => {
    window.activeFieldId = null; // Clear active selection to avoid orphaned states
    console.log('[Redraw] redrawAllOverlays called. Annotations count:', pdfState.annotations.length);
  
    document.querySelectorAll('.page-wrapper').forEach(wrapper => {
      const pageNum = parseInt(wrapper.dataset.pageNum);
      if (!pageNum) return;
  
      const formOverlay = wrapper.querySelector('.form-overlay');
      if (formOverlay) {
        formOverlay.innerHTML = ''; // clear all
        console.log(`[Redraw] Cleared formOverlay for page ${pageNum}`);
  
        // Forms
        const pageForms = pdfState.formFieldsData.filter(f => f.pageNum === pageNum);
        pageForms.forEach(f => {
          if (window.renderFormField) window.renderFormField(formOverlay, f);
        });
  
        // Edits
        const pageEdits = pdfState.editAreasData.filter(e => e.pageNum === pageNum);
        pageEdits.forEach(e => {
          if (window.renderEditArea) window.renderEditArea(formOverlay, e);
        });
  
        // Annotations
        const pageAnnots = pdfState.annotations.filter(a => a.pageNum === pageNum);
        const annotLayer = wrapper.querySelector('.annot-layer');
        console.log(`[Redraw] Page ${pageNum} has ${pageAnnots.length} annotations. annotLayer found:`, !!annotLayer);
        if (annotLayer) {
          pageAnnots.forEach(ann => {
            console.log(`[Redraw] Rendering annot ${ann.id} with ${ann.points ? ann.points.length : 0} points`);
            renderSingleAnnotationToDOM(ann, formOverlay, annotLayer.width, annotLayer.height);
          });
        }
      }
    });
    
    // Update UI list if open
    const formListBtn = document.getElementById('show-form-list-btn');
    if (formListBtn && document.getElementById('form-list-modal')?.style.display === 'block') {
      formListBtn.click();
    }
  };

  return { redrawAllOverlays };
};
