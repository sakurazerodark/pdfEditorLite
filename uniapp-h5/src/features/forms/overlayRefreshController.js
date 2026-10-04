export const createOverlayRefreshController = ({ pdfState, renderSingleAnnotationToDOM }) => {
  const redrawPageOverlays = (pageNum, { clearSelection = false } = {}) => {
    const targetPageNum = Number(pageNum);
    if (!Number.isInteger(targetPageNum) || targetPageNum < 1) return false;

    const wrapper = document.querySelector(`.page-wrapper[data-page-num="${targetPageNum}"]`);
    const formOverlay = wrapper?.querySelector('.form-overlay');
    if (!wrapper || !formOverlay) return false;

    formOverlay.innerHTML = '';

    pdfState.formFieldsData
      .filter(field => field.pageNum === targetPageNum)
      .forEach(field => window.renderFormField?.(formOverlay, field));

    pdfState.editAreasData
      .filter(area => area.pageNum === targetPageNum)
      .forEach(area => window.renderEditArea?.(formOverlay, area));

    const annotLayer = wrapper.querySelector('.annot-layer');
    if (annotLayer) {
      pdfState.annotations
        .filter(annotation => annotation.pageNum === targetPageNum)
        .forEach(annotation => renderSingleAnnotationToDOM(
          annotation,
          formOverlay,
          annotLayer.width,
          annotLayer.height
        ));
    }

    if (clearSelection) window.activeFieldId = null;
    return true;
  };

  const redrawAllOverlays = () => {
    window.activeFieldId = null;
    document.querySelectorAll('.page-wrapper').forEach(wrapper => {
      redrawPageOverlays(Number(wrapper.dataset.pageNum));
    });

    // Update UI list if open
    const formListBtn = document.getElementById('show-form-list-btn');
    if (formListBtn && document.getElementById('form-list-modal')?.style.display === 'block') {
      formListBtn.click();
    }
  };

  return { redrawAllOverlays, redrawPageOverlays };
};
