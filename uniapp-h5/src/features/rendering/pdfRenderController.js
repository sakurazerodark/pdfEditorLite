import * as pdfjsLib from 'pdfjs-dist';
import { createPageObserverController } from '../../utils/pdfPageObserver.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.js`;

export const createPdfRenderController = ({
  pdfState,
  pdfRenderState,
  setupAnnotationLayer,
  redrawAllOverlays,
  redrawPageOverlays = redrawAllOverlays,
  beforePageRelease,
  afterPageRelease,
  restorePendingTextPreviews,
  handleNativeTextPointerDown,
  handleNativeTextPointerMove,
  handleNativeTextPointerUp
}) => {
  const { pageRenderStates } = pdfRenderState;
  const resetCurrentPageObserver = () => {
    if (pdfRenderState.pageObserver) {
      pdfRenderState.pageObserver.disconnect();
      pdfRenderState.pageObserver = null;
    }
  };

  const releasePageRender = (pageNum) => {
    const state = pageRenderStates.get(pageNum);
    if (!state) return;

    if (state.renderTask) {
      try {
        state.renderTask.cancel();
      } catch (err) {
        console.warn('[Render] Failed to cancel render task:', err);
      }
    }

    const wrapper = document.querySelector(`.page-wrapper[data-page-num="${pageNum}"]`);
    if (wrapper) {
      const releasesTrace = beforePageRelease(wrapper, pageNum, state.status);
      wrapper.querySelectorAll('canvas').forEach(canvas => {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      });
      wrapper.querySelectorAll('.text-layer, .annot-layer, .form-overlay').forEach(node => node.remove());
      wrapper.dataset.rendered = 'false';
      afterPageRelease(releasesTrace);
    }

    pageRenderStates.set(pageNum, { ...state, status: 'idle', renderTask: null });
  };

  const releaseAllPageRenders = () => {
    Array.from(pageRenderStates.keys()).forEach(releasePageRender);
    pageRenderStates.clear();
  };

  const createPageShell = async (pageNum, container) => {
    const page = await pdfState.currentPdfDocument.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1.5 });

    const wrapper = document.createElement('div');
    wrapper.className = 'page-wrapper';
    wrapper.style.width = `${viewport.width}px`;
    wrapper.style.height = `${viewport.height}px`;
    wrapper.dataset.pageNum = pageNum;
    wrapper.dataset.rendered = 'false';

    wrapper.addEventListener('click', (e) => {
      if (window.getSelection().toString().length > 0) return;
      document.querySelectorAll('.page-wrapper').forEach(w => w.classList.remove('selected'));
      wrapper.classList.add('selected');
      window.selectedPageIndex = pageNum - 1;
    });

    const pageNumDisplay = document.createElement('div');
    pageNumDisplay.className = 'page-number';
    pageNumDisplay.innerText = `Page ${pageNum}`;
    wrapper.appendChild(pageNumDisplay);

    container.appendChild(wrapper);
  };

  const renderPageIntoWrapper = async (pageNum, sessionId = pdfRenderState.renderSessionId) => {
    const wrapper = document.querySelector(`.page-wrapper[data-page-num="${pageNum}"]`);
    if (!wrapper || !pdfState.currentPdfDocument) return;

    const currentState = pageRenderStates.get(pageNum);
    if (currentState?.status === 'rendering' || currentState?.status === 'rendered') return;

    pageRenderStates.set(pageNum, { status: 'rendering', renderTask: null });

    try {
      const page = await pdfState.currentPdfDocument.getPage(pageNum);
      if (sessionId !== pdfRenderState.renderSessionId) return;

      const viewport = page.getViewport({ scale: 1.5 });
      wrapper.__pdfViewport = viewport;
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      canvas.height = viewport.height;
      canvas.width = viewport.width;

      const textLayerDiv = document.createElement('div');
      textLayerDiv.className = 'text-layer textLayer';

      const annotLayer = document.createElement('canvas');
      annotLayer.className = 'annot-layer';
      annotLayer.width = viewport.width;
      annotLayer.height = viewport.height;
      if (pdfState.currentTool === 'brush') annotLayer.classList.add('drawing');
      if (pdfState.currentTool === 'highlight' || pdfState.currentTool === 'underline') annotLayer.classList.add('text-select');

      const formOverlay = document.createElement('div');
      formOverlay.className = 'form-overlay';

      const pageNumber = wrapper.querySelector('.page-number');
      wrapper.insertBefore(canvas, pageNumber);
      wrapper.insertBefore(textLayerDiv, pageNumber);
      wrapper.insertBefore(annotLayer, pageNumber);
      wrapper.insertBefore(formOverlay, pageNumber);

      setupAnnotationLayer(annotLayer, pageNum, viewport);

      const annots = await page.getAnnotations();
      annots.forEach(annot => {
        if (annot.subtype === 'Widget' && annot.fieldType) {
          const rect = annot.rect;
          const p1 = viewport.convertToViewportPoint(rect[0], rect[1]);
          const p2 = viewport.convertToViewportPoint(rect[2], rect[3]);
          const x = Math.min(p1[0], p2[0]);
          const y = Math.min(p1[1], p2[1]);
          const width = Math.abs(p1[0] - p2[0]);
          const height = Math.abs(p1[1] - p2[1]);

          const fieldData = {
            id: annot.fieldName,
            pageNum,
            type: annot.fieldType === 'Btn' ? 'checkbox' : 'text',
            x, y, width, height,
            value: annot.fieldValue || '',
            isNew: false
          };

          const existing = pdfState.formFieldsData.find(f => f.id === annot.fieldName && f.pageNum === pageNum);
          if (!existing) {
            pdfState.formFieldsData.push(fieldData);
            if (window.renderFormField) window.renderFormField(formOverlay, fieldData);
          } else if (window.renderFormField) {
            window.renderFormField(formOverlay, existing);
          }
        }
      });

      pdfState.editAreasData.filter(a => a.pageNum === pageNum).forEach(area => {
        if (window.renderEditArea) window.renderEditArea(formOverlay, area);
      });

      const renderTask = page.render({ canvasContext: context, viewport });
      pageRenderStates.set(pageNum, { status: 'rendering', renderTask });
      await renderTask.promise;

      if (sessionId !== pdfRenderState.renderSessionId) return;

      try {
        const textContent = await page.getTextContent();
        const textDivs = [];
        const textLayerTask = pdfjsLib.renderTextLayer({
          textContentSource: textContent,
          container: textLayerDiv,
          viewport,
          textDivs
        });
        if (textLayerTask?.promise) await textLayerTask.promise;
        else if (typeof textLayerTask?.then === 'function') await textLayerTask;
        if (window.nativeTextEditEnabled) textLayerDiv.classList.add('native-text-edit');
        textLayerDiv.addEventListener('pointerdown', handleNativeTextPointerDown);
        textLayerDiv.addEventListener('pointermove', handleNativeTextPointerMove);
        textLayerDiv.addEventListener('pointerup', handleNativeTextPointerUp);
        textLayerDiv.addEventListener('pointercancel', handleNativeTextPointerUp);
      } catch (e) {
        console.error('TextLayer render failed:', e);
      }

      await restorePendingTextPreviews?.(pageNum, textLayerDiv, viewport);

      wrapper.dataset.rendered = 'true';
      pageRenderStates.set(pageNum, { status: 'rendered', renderTask: null });
      redrawPageOverlays(pageNum);
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') {
        console.error('[Render] Page render failed:', err);
      }
      pageRenderStates.set(pageNum, { status: 'idle', renderTask: null });
    }
  };

  const pageObserverController = createPageObserverController({
    pdfState,
    pdfRenderState,
    resetCurrentPageObserver,
    releasePageRender,
    releaseAllPageRenders,
    renderPageIntoWrapper
  });

  const setupPageObserver = () => pageObserverController.setup();
  const teardownPageObserver = () => pageObserverController.teardown();

  return {
    setupPageObserver,
    teardownPageObserver,
    createPageShell,
    releaseAllPageRenders,
    renderPageIntoWrapper,
    setupVirtualPageRendering: (priorityPageNums = []) => pageObserverController.setupVirtual(priorityPageNums)
  };
};
