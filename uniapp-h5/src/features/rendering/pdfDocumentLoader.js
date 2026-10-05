import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, PDFName } from 'pdf-lib';
import { markRaw } from 'vue';

export const createPdfDocumentLoader = ({
  pdfState,
  pdfDocRef,
  releaseAllPageRenders,
  nextRenderSessionId,
  createPageShell,
  setupVirtualPageRendering,
  renderPageIntoWrapper,
  setActiveTool
}) => {
  let renderedTabId = null;
  return async (bytes, bytesId = null, renderOptions = {}) => {
  const loadingEl = document.getElementById('loading');
  const cloneJson = (value) => JSON.parse(JSON.stringify(value || []));
  const previousRuntime = {
    bytes: pdfState.currentPdfBytes,
    bytesId: pdfState.currentPdfBytesId,
    document: pdfState.currentPdfDocument,
    pdfLibDocument: pdfDocRef.value,
    numPages: pdfState.numPages,
    currentPage: pdfState.currentPage,
    isSigned: pdfState.isSigned,
    activeTabId: renderedTabId || pdfState.activeTabId,
    annotations: cloneJson(pdfState.annotations),
    formFieldsData: cloneJson(pdfState.formFieldsData),
    editAreasData: cloneJson(pdfState.editAreasData)
  };
  const attemptedTabId = pdfState.activeTabId;
  let loadingTask = null;
  try {
    const inputBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (inputBytes.byteLength === 0) {
      throw new Error('PDF_EMPTY_INPUT');
    }
    pdfState.currentPdfBytes = markRaw(new Uint8Array(inputBytes));
    pdfState.currentPdfBytesId = bytesId || Date.now();

    const pdfLibLoad = PDFDocument.load(pdfState.currentPdfBytes, { ignoreEncryption: true });
    loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(pdfState.currentPdfBytes) });
    const [pdfLibDocument, pdfJsDocument] = await Promise.all([
      pdfLibLoad,
      loadingTask.promise
    ]);
    pdfDocRef.value = pdfLibDocument;

    let isSigned = false;
    try {
      console.log('[Signature] Checking document for AcroForm and signatures...');
      const acroForm = pdfDocRef.value.catalog.lookup(PDFName.of('AcroForm'));

      if (acroForm) {
        console.log('[Signature] AcroForm found:', acroForm);
        const sigFlags = acroForm.lookup(PDFName.of('SigFlags'));
        console.log('[Signature] SigFlags found:', sigFlags);

        if (sigFlags) {
          let flagsValue = 0;
          if (typeof sigFlags.value === 'number') {
            flagsValue = sigFlags.value;
          } else if (typeof sigFlags.asNumber === 'function') {
            flagsValue = sigFlags.asNumber();
          }

          console.log('[Signature] Parsed SigFlags value:', flagsValue);
          if ((flagsValue & 1) === 1) {
            console.log('[Signature] Document IS digitally signed (Bit 1 is set).');
            isSigned = true;
          }
        }
      }
    } catch (e) {
      console.error('[Signature] Error checking signature:', e);
    }

    pdfState.isSigned = isSigned;
    const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (currentFile) {
      currentFile.isSigned = isSigned;
      currentFile.bytesId = pdfState.currentPdfBytesId;
    }

    pdfState.currentPdfDocument = markRaw(pdfJsDocument);
    pdfState.numPages = pdfState.currentPdfDocument.numPages;

    if (loadingEl) loadingEl.style.display = 'none';

    const exportBtn = document.getElementById('export-btn');
    if (exportBtn) exportBtn.style.display = 'block';

    const pageIndicator = document.getElementById('page-indicator');
    if (pageIndicator) {
      pageIndicator.style.display = 'block';
      document.getElementById('total-page-num').innerText = pdfState.numPages;
    }

    if (document.getElementById('add-text-field-btn')) document.getElementById('add-text-field-btn').style.display = 'block';
    if (document.getElementById('add-checkbox-btn')) document.getElementById('add-checkbox-btn').style.display = 'block';
    const ocrModeBtnEl = document.getElementById('ocr-mode-btn');
    if (ocrModeBtnEl) ocrModeBtnEl.style.display = 'inline-block';
    const fullOcrBtnEl = document.getElementById('full-ocr-btn');
    if (fullOcrBtnEl) fullOcrBtnEl.style.display = 'inline-block';
    const toolbarEl = document.getElementById('toolbar');
    if (toolbarEl) toolbarEl.style.display = 'flex';

    const container = document.getElementById('pdf-container');
    if (container) container.innerHTML = '';

    setTimeout(() => {
      setActiveTool(pdfState.currentTool || 'pan');
    }, 100);

    const fileForData = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    const isActiveTabRerender = Boolean(previousRuntime.document && attemptedTabId === renderedTabId);
    const runtimeData = isActiveTabRerender ? previousRuntime : fileForData;
    if (runtimeData && runtimeData.formFieldsData && runtimeData.formFieldsData.length > 0) {
      pdfState.formFieldsData = JSON.parse(JSON.stringify(runtimeData.formFieldsData));
    } else {
      pdfState.formFieldsData = [];
    }
    if (runtimeData && runtimeData.annotations && runtimeData.annotations.length > 0) {
      pdfState.annotations = JSON.parse(JSON.stringify(runtimeData.annotations));
    } else {
      pdfState.annotations = [];
    }
    if (runtimeData && runtimeData.editAreasData && runtimeData.editAreasData.length > 0) {
      pdfState.editAreasData = JSON.parse(JSON.stringify(runtimeData.editAreasData));
    } else {
      pdfState.editAreasData = [];
    }
    if (fileForData && isActiveTabRerender) {
      fileForData.annotations = JSON.parse(JSON.stringify(pdfState.annotations));
      fileForData.formFieldsData = JSON.parse(JSON.stringify(pdfState.formFieldsData));
      fileForData.editAreasData = JSON.parse(JSON.stringify(pdfState.editAreasData));
    }

    releaseAllPageRenders();
    nextRenderSessionId();
    if (container) {
      for (let pageNum = 1; pageNum <= pdfState.numPages; pageNum++) {
        await createPageShell(pageNum, container);
      }
    }

    setTimeout(() => {
      setActiveTool(pdfState.currentTool || 'pan');
    }, 100);

    if (window.setupPageObserver) window.setupPageObserver();
    setupVirtualPageRendering(renderOptions.priorityPageNums || []);
    await renderPageIntoWrapper?.(pdfState.currentPage);
    renderedTabId = attemptedTabId;

    const finalFileCheck = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (finalFileCheck && (!finalFileCheck.history || finalFileCheck.history.length === 0)) {
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
    }
  } catch (error) {
    try {
      if (loadingTask) await loadingTask.destroy();
    } catch (destroyError) {
      console.warn('[Render] Failed to destroy PDF loading task:', destroyError);
    }

    releaseAllPageRenders();
    nextRenderSessionId();
    pdfState.currentPdfBytes = previousRuntime.bytes;
    pdfState.currentPdfBytesId = previousRuntime.bytesId;
    pdfState.currentPdfDocument = previousRuntime.document;
    pdfDocRef.value = previousRuntime.pdfLibDocument;
    pdfState.numPages = previousRuntime.numPages;
    pdfState.currentPage = previousRuntime.currentPage;
    pdfState.isSigned = previousRuntime.isSigned;
    pdfState.annotations = previousRuntime.annotations;
    pdfState.formFieldsData = previousRuntime.formFieldsData;
    pdfState.editAreasData = previousRuntime.editAreasData;
    pdfState.activeTabId = previousRuntime.activeTabId;

    const previousTab = previousRuntime.bytes
      ? pdfState.tabs.find(tab => tab.bytes === previousRuntime.bytes)
      : null;
    const switchedToAnotherTab = attemptedTabId && attemptedTabId !== previousRuntime.activeTabId;
    if (switchedToAnotherTab) {
      const failedIndex = pdfState.tabs.findIndex(tab => tab.id === attemptedTabId);
      if (failedIndex >= 0) pdfState.tabs.splice(failedIndex, 1);
    }
    if (!previousRuntime.document) {
      const failedIndex = pdfState.tabs.findIndex(tab => tab.id === attemptedTabId);
      if (failedIndex >= 0) pdfState.tabs.splice(failedIndex, 1);
      pdfState.activeTabId = null;
    } else if (previousTab && previousTab.id !== attemptedTabId) {
      pdfState.activeTabId = previousTab.id;
    }

    const rawMessage = String(error?.message || error || '');
    const isInvalidPdf = /no pdf header|failed to parse pdf|invalid pdf|missing pdf|pdf_empty_input/i.test(rawMessage);
    const userMessage = isInvalidPdf
      ? '无法打开 PDF：文件格式无效或文件已损坏，请选择有效的 PDF 文件。'
      : '无法打开 PDF：文件解析失败，请稍后重试或更换文件。';
    console.error('[Render] PDF failed to load:', error);
    if (loadingEl) loadingEl.innerText = userMessage;
    if (window.showToast) window.showToast(userMessage, 4000);

    const renderError = new Error(userMessage, { cause: error });
    renderError.code = 'PDF_RENDER_FAILED';
    renderError.cause = error;
    throw renderError;
  }
  };
};
