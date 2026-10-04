import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, PDFName, degrees, StandardFonts, rgb, BlendMode } from 'pdf-lib';
import { pdfState, pdfDocRef } from './pdfState.js';
import { markRaw } from 'vue';
import { createPdfTab } from './pdfRuntimeStore.js';
import { createPageOperationManager } from './pageOperationManager.js';
import { describeTextEditNode, observeNativeTextEdit } from './nativeTextEditDiagnostics.js';
import {
  assertBackendCapability,
  assertBackendReady,
  applyDocumentMetadataToSession,
  createRequestId,
  createExportJob,
  createOcrJob,
  fetchPdfBytes,
  getDocument,
  getDocumentCapabilities,
  getDocumentContentVersion,
  getDocumentDraft,
  getDocumentDownload,
  getDocumentId,
  getDocumentRevision,
  getDocumentTextLayout,
  getDownloadUrl,
  getReadableUrl,
  uploadDocument,
  waitForJob,
  submitDocumentTextEdits
} from './backendApi.js';

// 使用可靠的 CDN 加载 worker，避免本地路径和构建工具（Vite/Webpack）的解析兼容问题
pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.js`;

let globalZIndexCounter = 100;
let pageObserver = null;
let pageVirtualObserver = null;
let renderSessionId = 0;
const pageRenderStates = new Map();
// Text layout snapshots are keyed by backend document revision. They stay
// outside Vue state because they can be large and are only a render cache.
const textLayoutCache = new Map();
const nativeTextEditState = {
  selectedRun: null,
  selectedMode: null,
  pending: false,
  resolving: false,
  selectionBox: null,
  selectionCandidate: null,
  editingElement: null,
  originalText: null
};

const disconnectNativeTextCandidateObserver = (candidate = nativeTextEditState.selectionCandidate) => {
  candidate?.observer?.disconnect?.();
};

const isNativeTextEditDebugEnabled = () => globalThis.window?.__PDF_TEXT_EDIT_DEBUG__ !== false;
let nativeTextEditTrace = null;
let nativeTextEditLogSequence = 0;
let nativeTextEditPointerTraceCleanup = null;
const nativeTextRangeHandlers = new WeakMap();

const nativeTextEditDebug = (event, details = {}) => {
  if (!isNativeTextEditDebugEnabled()) return;
  const payload = {
    time: new Date().toISOString(),
    sequence: ++nativeTextEditLogSequence,
    elapsedMs: performance.now(),
    event,
    state: {
      resolving: nativeTextEditState.resolving,
      pending: nativeTextEditState.pending,
      selectedRunId: nativeTextEditState.selectedRun?.id || null,
      candidateRunId: nativeTextEditState.selectionCandidate?.run?.id || null,
      candidateTarget: nativeTextEditState.selectionCandidate?.target?.tagName || null,
      candidateConnected: Boolean(nativeTextEditState.selectionCandidate?.target?.isConnected),
      editingElement: describeTextEditNode(nativeTextEditState.editingElement),
      activeElement: describeTextEditNode(document.activeElement),
      activeTabId: pdfState.activeTabId,
      renderSessionId
    },
    ...details
  };
  globalThis.window.__PDF_TEXT_EDIT_LOG__ ||= [];
  globalThis.window.__PDF_TEXT_EDIT_LOG__.push(payload);
  if (globalThis.window.__PDF_TEXT_EDIT_LOG__.length > 200) globalThis.window.__PDF_TEXT_EDIT_LOG__.splice(0, globalThis.window.__PDF_TEXT_EDIT_LOG__.length - 200);
  globalThis.window.dumpPdfTextEditLogs ||= () => JSON.stringify(globalThis.window.__PDF_TEXT_EDIT_LOG__ || [], null, 2);
  console.info('[PDF text edit]', payload);
};

const setupNativeTextEditPointerTrace = () => {
  nativeTextEditPointerTraceCleanup?.();
  const trace = (event) => {
    if (!window.nativeTextEditEnabled || !isNativeTextEditDebugEnabled() || !event.target.closest?.('.page-wrapper')) return;
    nativeTextEditDebug(`page:event:${event.type}`, {
      eventTarget: describeTextEditNode(event.target),
      button: event.button,
      clientX: event.clientX,
      clientY: event.clientY,
      hitStack: document.elementsFromPoint(event.clientX, event.clientY).slice(0, 6).map(describeTextEditNode)
    });
  };
  const types = ['pointerdown', 'pointerup', 'click'];
  types.forEach(type => document.addEventListener(type, trace, { capture: true, passive: true }));
  nativeTextEditPointerTraceCleanup = () => {
    types.forEach(type => document.removeEventListener(type, trace, true));
    nativeTextEditPointerTraceCleanup = null;
  };
};

const stopNativeTextEditTrace = (reason) => {
  nativeTextEditTrace?.stop(reason);
  nativeTextEditTrace = null;
};

const startNativeTextEditTrace = (target) => {
  stopNativeTextEditTrace('new-edit');
  if (isNativeTextEditDebugEnabled()) {
    nativeTextEditTrace = observeNativeTextEdit(target, nativeTextEditDebug, isNativeTextEditDebugEnabled);
  }
};

const cloneJson = (value) => JSON.parse(JSON.stringify(value || []));

const getCurrentTab = () => pdfState.tabs.find(f => f.id === pdfState.activeTabId) || null;

// Client-side PDF engines are reserved for an explicitly enabled offline
// experiment. A truthy string or a missing flag must never enable fallback.
const isOfflineExperimentMode = () => globalThis.window?.__PDF_OFFLINE_MODE__ === true;

const markOfflineExperimentalVersion = (tab) => {
  if (!tab) return;
  tab.offlineExperimentalVersion = true;
  tab.offlineSourceDocumentId = tab.documentId || null;
};

const mapPageEdits = (items, pageMap) => (items || [])
  .map(item => {
    const sourcePage = Number(item?.pageNum);
    const targetPage = Number.isInteger(sourcePage) ? pageMap[sourcePage - 1] : null;
    return Number.isInteger(targetPage) && targetPage > 0 ? { ...item, pageNum: targetPage } : null;
  })
  .filter(Boolean);

const setMappedPageEdits = (tab, pageMap) => {
  const annotations = mapPageEdits(pdfState.annotations, pageMap);
  const formFieldsData = mapPageEdits(pdfState.formFieldsData, pageMap);
  const editAreasData = mapPageEdits(pdfState.editAreasData, pageMap);
  pdfState.annotations = annotations;
  pdfState.formFieldsData = formFieldsData;
  pdfState.editAreasData = editAreasData;
  tab.annotations = cloneJson(annotations);
  tab.formFieldsData = cloneJson(formFieldsData);
  tab.editAreasData = cloneJson(editAreasData);
  return { annotations, formFieldsData, editAreasData };
};

const getPageOperationEdits = () => ({
  annotations: cloneJson(pdfState.annotations),
  formFields: cloneJson(pdfState.formFieldsData),
  editAreas: cloneJson(pdfState.editAreasData)
});

const runCurrentPageOperationLegacy = async (operation, options = {}, additionalDocumentIds = []) => {
  const tab = getCurrentTab();
  if (!tab) throw new Error('No active PDF tab');
  const sourceDocumentId = await ensureBackendDocument(tab, () => {
    const loadingEl = document.getElementById('loading');
    if (loadingEl) loadingEl.innerText = '正在上传 PDF...';
  });
  const result = await runPageOperation(sourceDocumentId, {
    operation,
    options,
    additionalDocumentIds,
    edits: getPageOperationEdits(),
    sourceRevision: tab.sourceRevision ?? null,
    draftRevision: tab.draftRevision ?? null,
    requestId: createRequestId('page-operation')
  });
  const previousSelection = Number.isInteger(window.selectedPageIndex) ? window.selectedPageIndex : -1;
  tab.documentId = result.document?.documentId || result.document?.id || result.resultDocumentId;
  tab.name = result.document?.name || tab.name;
  tab.bytesId = result.document?.bytesId || tab.documentId;
  tab.bytes = markRaw(result.bytes);
  setMappedPageEdits(tab, result.pageMap || []);
  await renderPdfFromBytes(result.bytes, tab.bytesId);
  const mappedSelection = previousSelection >= 0 ? result.pageMap?.[previousSelection] : null;
  window.selectedPageIndex = Number.isInteger(mappedSelection) && mappedSelection > 0
    ? mappedSelection - 1
    : Math.min(Math.max(previousSelection, 0), pdfState.numPages - 1);
  if (window.saveHistoryState) window.saveHistoryState(`Page ${operation}`);
  return { tab, result };
};

// Page-operation state transitions live in pageOperationManager; this wrapper
// preserves the existing internal call sites and public behavior.
const runCurrentPageOperation = (...args) => createPageOperationManager({
  ensureBackendDocument,
  renderPdfFromBytes
})(...args);

const getBoxPdfRect = (wrapper, { x, y, width, height }) => {
  const viewport = wrapper?.__pdfViewport;
  if (viewport?.convertToPdfPoint) {
    const [x1, y1] = viewport.convertToPdfPoint(x, y + height);
    const [x2, y2] = viewport.convertToPdfPoint(x + width, y);
    return {
      pdfX: Math.min(x1, x2),
      pdfY: Math.min(y1, y2),
      pdfW: Math.abs(x2 - x1),
      pdfH: Math.abs(y2 - y1)
    };
  }

  return {
    pdfX: x / 1.5,
    pdfY: ((wrapper?.clientHeight || 0) - y - height) / 1.5,
    pdfW: width / 1.5,
    pdfH: height / 1.5
  };
};

const updatePdfBoxMetrics = (data, wrapper) => {
  if (!data || !wrapper) return data;
  Object.assign(data, getBoxPdfRect(wrapper, data));
  return data;
};

const buildExportPayload = async (tab) => {
  const viewportCache = new Map();
  const getViewport = async (pageNum) => {
    if (!viewportCache.has(pageNum)) {
      const page = await pdfState.currentPdfDocument.getPage(pageNum);
      viewportCache.set(pageNum, page.getViewport({ scale: 1.5 }));
    }
    return viewportCache.get(pageNum);
  };
  const toPdfPoint = (viewport, x, y) => {
    const [pdfX, pdfY] = viewport.convertToPdfPoint(x, y);
    return [pdfX, pdfY];
  };
  const toPdfRect = (viewport, x, y, width, height) => {
    const points = [
      toPdfPoint(viewport, x, y),
      toPdfPoint(viewport, x + width, y),
      toPdfPoint(viewport, x, y + height),
      toPdfPoint(viewport, x + width, y + height)
    ];
    const xs = points.map(([pointX]) => pointX);
    const ys = points.map(([, pointY]) => pointY);
    return {
      points,
      pdfX: Math.min(...xs),
      pdfY: Math.min(...ys),
      pdfW: Math.max(...xs) - Math.min(...xs),
      pdfH: Math.max(...ys) - Math.min(...ys)
    };
  };

  const annotations = await Promise.all(cloneJson(pdfState.annotations).map(async (annotation) => {
    const pageNum = Number(annotation.pageNum);
    if (!Number.isInteger(pageNum) || pageNum < 1) return annotation;
    const viewport = await getViewport(pageNum);
    const size = Math.max(Number(annotation.size) || 1, 0.1);
    const [sizeX1, sizeY1] = toPdfPoint(viewport, 0, 0);
    const [sizeX2, sizeY2] = toPdfPoint(viewport, size, 0);
    const normalized = {
      ...annotation,
      sizePdf: Math.hypot(sizeX2 - sizeX1, sizeY2 - sizeY1)
    };

    if (annotation.type === 'brush' && Array.isArray(annotation.points)) {
      normalized.pointsPdf = annotation.points.map(point => toPdfPoint(viewport, Number(point.x), Number(point.y)));
    } else if (Array.isArray(annotation.rect) && annotation.rect.length === 4) {
      const [left, top, right, bottom] = annotation.rect.map(Number);
      const rectPdf = toPdfRect(viewport, left, top, right - left, bottom - top);
      normalized.rectPdf = rectPdf.points;
      if (annotation.type === 'underline') {
        normalized.pointsPdf = [
          toPdfPoint(viewport, left, bottom),
          toPdfPoint(viewport, right, bottom)
        ];
      }
      if (annotation.type === 'highlight') normalized.opacity = 0.4;
    }
    return normalized;
  }));

  const formFields = await Promise.all(cloneJson(pdfState.formFieldsData).map(async (field) => {
    const pageNum = Number(field.pageNum);
    if (!Number.isInteger(pageNum) || pageNum < 1) return field;
    const viewport = await getViewport(pageNum);
    const rectPdf = toPdfRect(viewport, Number(field.x), Number(field.y), Number(field.width), Number(field.height));
    return {
      ...field,
      pdfX: rectPdf.pdfX,
      pdfY: rectPdf.pdfY,
      pdfW: rectPdf.pdfW,
      pdfH: rectPdf.pdfH,
      fontSizePdf: (Number(field.fontSize) || 12) / (viewport.scale || 1.5)
    };
  }));

  return {
    schemaVersion: 1,
    documentId: tab?.documentId || null,
    sourceBytesId: tab?.contentVersion || pdfState.currentPdfBytesId,
    sourceRevision: tab?.sourceRevision ?? null,
    draftRevision: tab?.draftRevision ?? null,
    requestId: createRequestId('export'),
    pageCount: pdfState.numPages,
    edits: {
      annotations,
      formFields,
      editAreas: cloneJson(pdfState.editAreasData)
    },
    options: {
      flatten: true,
      preserveForms: false
    }
  };
};

const buildOcrPayload = (tab, overrides = {}) => ({
  schemaVersion: 1,
  documentId: tab?.documentId || null,
  sourceBytesId: tab?.contentVersion || pdfState.currentPdfBytesId,
  sourceRevision: tab?.sourceRevision ?? null,
  draftRevision: tab?.draftRevision ?? null,
  requestId: createRequestId('ocr'),
  pageCount: pdfState.numPages,
  scope: overrides.scope || 'full',
  pageNum: overrides.pageNum || null,
  rectPdf: overrides.rectPdf || null,
  rectViewport: overrides.rectViewport || null,
  edits: {
    annotations: cloneJson(pdfState.annotations)
  },
  options: {
    language: 'eng+chi_sim',
    output: 'searchable-pdf'
  }
});

const getOcrText = (payload) => (
  payload?.text ||
  payload?.resultText ||
  payload?.ocrText ||
  payload?.data?.text ||
  payload?.result?.text ||
  ''
);

const showOcrResult = (text) => {
  const resultTextEl = document.getElementById('ocr-result-text');
  if (resultTextEl) resultTextEl.value = text || '';

  const resultModal = document.getElementById('ocr-result-modal');
  if (resultModal) resultModal.style.display = 'block';
};

const normalizeDraftEdits = (draft) => ({
  annotations: draft?.edits?.annotations || draft?.annotations || [],
  formFieldsData: draft?.edits?.formFields || draft?.formFieldsData || [],
  editAreasData: draft?.edits?.editAreas || draft?.editAreasData || []
});

const triggerDownload = (url, filename = 'exported_document.pdf') => {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};

const notifyMiniProgramDownload = (url) => {
  const message = { action: 'download', url };
  if (window.wx?.miniProgram?.postMessage) {
    window.wx.miniProgram.postMessage({ data: message });
    return true;
  }
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, '*');
    return true;
  }
  return false;
};

export const teardownPageObserver = () => {
  if (pageObserver) {
    pageObserver.disconnect();
    pageObserver = null;
  }
  if (pageVirtualObserver) {
    pageVirtualObserver.disconnect();
    pageVirtualObserver = null;
  }
  releaseAllPageRenders();
};

const resetCurrentPageObserver = () => {
  if (pageObserver) {
    pageObserver.disconnect();
    pageObserver = null;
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
    const releasesTrace = wrapper.contains(nativeTextEditTrace?.target || null);
    if (wrapper.contains(nativeTextEditState.editingElement) || wrapper.contains(nativeTextEditState.selectionCandidate?.target || null)) {
      nativeTextEditDebug('render:release-edit-page', {
        pageNum,
        renderStatus: state.status,
        stack: new Error('Page render released during text edit').stack
      });
    }
    wrapper.querySelectorAll('canvas').forEach(canvas => {
      canvas.width = 0;
      canvas.height = 0;
      canvas.remove();
    });
    wrapper.querySelectorAll('.text-layer, .annot-layer, .form-overlay').forEach(node => node.remove());
    wrapper.dataset.rendered = 'false';
    if (releasesTrace) {
      nativeTextEditTrace.snapshot('after-page-release');
      stopNativeTextEditTrace('page-released');
    }
  }

  pageRenderStates.set(pageNum, { ...state, status: 'idle', renderTask: null });
};

const releaseAllPageRenders = () => {
  Array.from(pageRenderStates.keys()).forEach(releasePageRender);
  pageRenderStates.clear();
};

const createOcrWorker = async () => {
  const { createWorker } = await import('tesseract.js');
  return createWorker('eng+chi_sim');
};

export function bringToFront(container, dataObj) {
  globalZIndexCounter++; 
  container.style.zIndex = globalZIndexCounter;
  if (dataObj) dataObj.zIndex = globalZIndexCounter;
}

export function setupDragAndResize(container, resizeHandle, propHandle, el, fieldData) {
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
        fieldData.zIndex = globalZIndexCounter;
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

export const clearActiveState = (e) => {
  if (e && e.target) {
    if (e.target.closest('.form-field-container')) return;
    if (e.target.closest('.tool-panel')) return;
    if (e.target.closest('.modal')) return;
    if (e.target.closest('.annot-options')) return;
  }
  
  window.activeFieldId = null;
  document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
};

export const setupPageObserver = () => {
  resetCurrentPageObserver();

  const scrollContainer = document.getElementById('pdf-scroll-container');
  const pages = Array.from(document.querySelectorAll('.page-wrapper'));
  if (!scrollContainer || pages.length === 0) {
    pdfState.currentPage = 1;
    return;
  }

  pageObserver = new IntersectionObserver((entries) => {
    const visibleEntries = entries
      .filter(entry => entry.isIntersecting)
      .sort((a, b) => {
        if (b.intersectionRatio !== a.intersectionRatio) {
          return b.intersectionRatio - a.intersectionRatio;
        }
        return a.boundingClientRect.top - b.boundingClientRect.top;
      });

    const bestEntry = visibleEntries[0];
    const pageNum = Number(bestEntry?.target?.dataset?.pageNum);
    if (pageNum) {
      pdfState.currentPage = pageNum;
    }
  }, {
    root: scrollContainer,
    threshold: [0.05, 0.25, 0.5, 0.75]
  });

  pages.forEach(page => pageObserver.observe(page));
};

window.setupPageObserver = setupPageObserver;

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

const renderPageIntoWrapper = async (pageNum, sessionId = renderSessionId) => {
  const wrapper = document.querySelector(`.page-wrapper[data-page-num="${pageNum}"]`);
  if (!wrapper || !pdfState.currentPdfDocument) return;

  const currentState = pageRenderStates.get(pageNum);
  if (currentState?.status === 'rendering' || currentState?.status === 'rendered') return;

  pageRenderStates.set(pageNum, { status: 'rendering', renderTask: null });

  try {
    const page = await pdfState.currentPdfDocument.getPage(pageNum);
    if (sessionId !== renderSessionId) return;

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

    if (sessionId !== renderSessionId) return;

    try {
      const textContent = await page.getTextContent();
      const textDivs = [];
      pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport,
        textDivs
      });
      if (window.nativeTextEditEnabled) textLayerDiv.classList.add('native-text-edit');
      textLayerDiv.addEventListener('pointerdown', handleNativeTextPointerDown);
      textLayerDiv.addEventListener('pointermove', handleNativeTextPointerMove);
      textLayerDiv.addEventListener('pointerup', handleNativeTextPointerUp);
      textLayerDiv.addEventListener('pointercancel', handleNativeTextPointerUp);
    } catch (e) {
      console.error('TextLayer render failed:', e);
    }

    wrapper.dataset.rendered = 'true';
    pageRenderStates.set(pageNum, { status: 'rendered', renderTask: null });
    redrawAllOverlays();
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') {
      console.error('[Render] Page render failed:', err);
    }
    pageRenderStates.set(pageNum, { status: 'idle', renderTask: null });
  }
};

const setupVirtualPageRendering = () => {
  if (pageVirtualObserver) {
    pageVirtualObserver.disconnect();
    pageVirtualObserver = null;
  }

  const scrollContainer = document.getElementById('pdf-scroll-container');
  const wrappers = Array.from(document.querySelectorAll('.page-wrapper'));
  if (!scrollContainer || wrappers.length === 0) return;

  const sessionId = renderSessionId;
  pageVirtualObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      const pageNum = Number(entry.target.dataset.pageNum);
      if (!pageNum) return;

      if (entry.isIntersecting) {
        renderPageIntoWrapper(pageNum, sessionId);
      } else {
        releasePageRender(pageNum);
      }
    });
  }, {
    root: scrollContainer,
    rootMargin: '900px 0px',
    threshold: 0
  });

  wrappers.forEach(wrapper => pageVirtualObserver.observe(wrapper));
  wrappers.slice(0, 2).forEach(wrapper => renderPageIntoWrapper(Number(wrapper.dataset.pageNum), sessionId));
};

if (typeof document !== 'undefined') {
  document.addEventListener('mousedown', clearActiveState);
  document.addEventListener('touchstart', clearActiveState, { passive: true });
}

export function renderFormField(overlay, fieldData) {
  const container = document.createElement('div');
  container.className = 'form-field-container draggable';
  container.id = `container_${fieldData.id}`;
  container.style.left = `${fieldData.x}px`;
  container.style.top = `${fieldData.y}px`;
  container.style.width = `${fieldData.width}px`;
  container.style.height = `${fieldData.height}px`;

  globalZIndexCounter++;
  container.style.zIndex = globalZIndexCounter;

  const el = document.createElement('input');
  if (fieldData.type === 'checkbox') {
    el.type = 'checkbox';
    el.classList.add('custom-checkbox');
  } else {
    el.type = 'text';
  }
  
  el.className += ' form-field';
  el.id = fieldData.id;
  el.value = fieldData.value || '';
  if (fieldData.type === 'checkbox') el.checked = fieldData.value === 'Yes';
  if (fieldData.fontSize) el.style.fontSize = `${fieldData.fontSize}px`;
  if (fieldData.description) el.title = fieldData.description;
  if (fieldData.color) el.style.color = fieldData.color;
  
  el.style.backgroundColor = fieldData.hasBg ? fieldData.bgColor : 'transparent';
  el.style.border = fieldData.hasBorder ? `1px solid ${fieldData.borderColor}` : 'none';
  
  // Set a subtle placeholder if no text and no background/border to make it visible
  if (!fieldData.hasBg && !fieldData.hasBorder && fieldData.type === 'text') {
    el.placeholder = "点击输入文字...";
  }
  
  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'resize-handle';
  
  const propHandle = document.createElement('div');
  propHandle.className = 'prop-handle';
  propHandle.innerText = '⚙️';
  propHandle.title = '设置属性';
  
  container.appendChild(el);
  container.appendChild(resizeHandle);
  container.appendChild(propHandle);
  
  propHandle.addEventListener('click', (e) => {
    e.stopPropagation();
    window.currentEditingField = fieldData;
    document.getElementById('prop-id-input').value = fieldData.id || '';
    document.getElementById('prop-value-input').value = fieldData.value || '';
    document.getElementById('prop-fontsize-input').value = fieldData.fontSize || 14;
    document.getElementById('prop-desc-input').value = fieldData.description || '';
    document.getElementById('prop-text-color').value = fieldData.color || '#000000';
    
    document.getElementById('prop-no-bg').checked = !fieldData.hasBg;
    document.getElementById('prop-no-bg').onchange = (e) => {
      document.getElementById('prop-bg-color').style.opacity = e.target.checked ? '0.3' : '1';
    };
    document.getElementById('prop-bg-color').value = fieldData.bgColor || '#ffffff';
    document.getElementById('prop-bg-color').style.opacity = !fieldData.hasBg ? '0.3' : '1';
    
    document.getElementById('prop-bg-color').onchange = () => {
      document.getElementById('prop-no-bg').checked = false;
      document.getElementById('prop-bg-color').style.opacity = '1';
    };
    
    document.getElementById('prop-no-border').checked = !fieldData.hasBorder;
    document.getElementById('prop-no-border').onchange = (e) => {
      document.getElementById('prop-border-color').style.opacity = e.target.checked ? '0.3' : '1';
    };
    document.getElementById('prop-border-color').value = fieldData.borderColor || '#000000';
    document.getElementById('prop-border-color').style.opacity = !fieldData.hasBorder ? '0.3' : '1';
    document.getElementById('prop-border-color').onchange = () => {
      document.getElementById('prop-no-border').checked = false;
      document.getElementById('prop-border-color').style.opacity = '1';
    };

    document.getElementById('form-prop-modal').style.display = 'block';
  });

  el.addEventListener('input', (e) => {
    if (fieldData.type === 'checkbox') fieldData.value = e.target.checked ? 'Yes' : 'Off';
    else fieldData.value = e.target.value;
  });

  el.addEventListener('change', () => {
    if (window.saveHistoryState) {
      window.saveHistoryState();
    }
  });

  setupDragAndResize(container, resizeHandle, propHandle, el, fieldData);
  
  overlay.appendChild(container);
}
window.renderFormField = renderFormField;

export function renderEditArea(overlay, areaData) {
  if (areaData.originalX !== undefined) {
    const mask = document.createElement('div');
    mask.className = 'whiteout-mask';
    mask.id = `mask_${areaData.id}`;
    mask.style.left = `${areaData.originalX}px`;
    mask.style.top = `${areaData.originalY}px`;
    mask.style.width = `${areaData.width}px`;
    mask.style.height = `${areaData.height}px`;
    overlay.appendChild(mask);
  }

  const container = document.createElement('div');
  container.className = 'form-field-container draggable';
  container.id = `container_${areaData.id}`;
  container.style.left = `${areaData.x}px`;
  container.style.top = `${areaData.y}px`;
  container.style.width = `${areaData.width}px`;
  container.style.height = `${areaData.height}px`;
  container.style.backgroundColor = 'transparent';
  
  if (areaData.zIndex) {
    container.style.zIndex = areaData.zIndex;
    globalZIndexCounter = Math.max(globalZIndexCounter, areaData.zIndex);
  } else {
    globalZIndexCounter++;
    container.style.zIndex = globalZIndexCounter;
    areaData.zIndex = globalZIndexCounter;
  }

  const textarea = document.createElement('textarea');
  textarea.className = 'edit-area-textarea';
  textarea.style.fontSize = `${(areaData.fontSize || 14) * 1.5}px`;
  textarea.style.fontFamily = areaData.fontFamily || 'sans-serif';
  textarea.style.color = areaData.color || '#000000';
  textarea.value = areaData.text || '';
  
  textarea.style.backgroundColor = areaData.hasBg ? areaData.bgColor : 'transparent';
  textarea.style.border = areaData.hasBorder ? `1px solid ${areaData.borderColor}` : 'none';
  textarea.style.fontWeight = areaData.isBold ? 'bold' : 'normal';
  textarea.style.fontStyle = areaData.isItalic ? 'italic' : 'normal';
  textarea.style.textDecoration = areaData.isUnderline ? 'underline' : 'none';
  
  // Add placeholder if no content/bg/border to make it easily discoverable
  if (!areaData.hasBg && !areaData.hasBorder) {
    textarea.placeholder = "点击输入文字...";
  }
  
  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'resize-handle';
  
  const propHandle = document.createElement('div');
  propHandle.className = 'prop-handle';
  propHandle.innerText = '⚙️';
  propHandle.title = '设置格式';
  
  container.appendChild(textarea);
  container.appendChild(resizeHandle);
  container.appendChild(propHandle);
  
  propHandle.addEventListener('click', (e) => {
    e.stopPropagation();
    window.currentEditingArea = areaData;
    document.getElementById('edit-fontsize-input').value = areaData.fontSize || 14;
    document.getElementById('edit-color-input').value = areaData.color || '#000000';
    
    document.getElementById('edit-no-bg').checked = !areaData.hasBg;
    document.getElementById('edit-no-bg').onchange = (e) => {
      document.getElementById('edit-bg-color').style.opacity = e.target.checked ? '0.3' : '1';
    };
    document.getElementById('edit-bg-color').value = areaData.bgColor || '#ffffff';
    document.getElementById('edit-bg-color').style.opacity = !areaData.hasBg ? '0.3' : '1';
    
    document.getElementById('edit-bg-color').onchange = () => {
      document.getElementById('edit-no-bg').checked = false;
      document.getElementById('edit-bg-color').style.opacity = '1';
    };
    
    document.getElementById('edit-no-border').checked = !areaData.hasBorder;
    document.getElementById('edit-no-border').onchange = (e) => {
      document.getElementById('edit-border-color').style.opacity = e.target.checked ? '0.3' : '1';
    };
    document.getElementById('edit-border-color').value = areaData.borderColor || '#000000';
    document.getElementById('edit-border-color').style.opacity = !areaData.hasBorder ? '0.3' : '1';
    document.getElementById('edit-border-color').onchange = () => {
      document.getElementById('edit-no-border').checked = false;
      document.getElementById('edit-border-color').style.opacity = '1';
    };

    document.getElementById('edit-is-bold').checked = !!areaData.isBold;
    document.getElementById('edit-is-italic').checked = !!areaData.isItalic;
    document.getElementById('edit-is-underline').checked = !!areaData.isUnderline;

    document.getElementById('edit-prop-modal').style.display = 'block';
  });

  textarea.addEventListener('input', (e) => {
    areaData.text = e.target.value;
  });

  textarea.addEventListener('change', () => {
    if (window.saveHistoryState) {
      window.saveHistoryState();
    }
  });

  setupDragAndResize(container, resizeHandle, propHandle, textarea, areaData);

  overlay.appendChild(container);
}
window.renderEditArea = renderEditArea;

export const getBoxEventCoords = (e) => {
  if (e.touches && e.touches.length > 0) {
    return { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }
  return { x: e.clientX, y: e.clientY };
};

export const handleBoxMouseDown = (e) => {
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

export const handleBoxMouseMove = (e) => {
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

export const handleBoxMouseUp = async (e) => {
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

export const redrawAllOverlays = () => {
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

export const setupAnnotationLayer = (canvas, pageNum, viewport) => {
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
    if (e.type === 'touchend' && e.cancelable) e.preventDefault();
    if (!isDrawing) return;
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

export const renderSingleAnnotationToDOM = (ann, formOverlay, canvasWidth, canvasHeight) => {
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
    if (ann.zIndex > globalZIndexCounter) globalZIndexCounter = ann.zIndex;
  } else {
    globalZIndexCounter++;
    ann.zIndex = globalZIndexCounter;
    annotNode.style.zIndex = globalZIndexCounter;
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

export const renderPdfFromBytes = async (bytes, bytesId = null) => {
  const loadingEl = document.getElementById('loading');
  const previousRuntime = {
    bytes: pdfState.currentPdfBytes,
    bytesId: pdfState.currentPdfBytesId,
    document: pdfState.currentPdfDocument,
    pdfLibDocument: pdfDocRef.value,
    numPages: pdfState.numPages,
    currentPage: pdfState.currentPage,
    isSigned: pdfState.isSigned,
    activeTabId: pdfState.activeTabId,
    annotations: cloneJson(pdfState.annotations),
    formFieldsData: cloneJson(pdfState.formFieldsData),
    editAreasData: cloneJson(pdfState.editAreasData)
  };
  const attemptedTabId = pdfState.activeTabId;
  let loadingTask = null;
  try {
    // 核心修复：必须深拷贝 bytes，防止 pdfjsLib.getDocument 将 ArrayBuffer 转移给 Worker
    // 如果被转移，原数组的 byteLength 会变成 0，导致切换 Tab 时数据丢失！
    const inputBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    if (inputBytes.byteLength === 0) {
      throw new Error('PDF_EMPTY_INPUT');
    }
    pdfState.currentPdfBytes = markRaw(new Uint8Array(inputBytes));
    pdfState.currentPdfBytesId = bytesId || Date.now();
    
    // 初始化 pdf-lib 文档
    pdfDocRef.value = await PDFDocument.load(pdfState.currentPdfBytes, { ignoreEncryption: true });
    
    // Check for digital signature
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
    
    // 传给 pdf.js 一个全新的副本
    const pdfjsData = new Uint8Array(pdfState.currentPdfBytes);
    loadingTask = pdfjsLib.getDocument({ data: pdfjsData });
    pdfState.currentPdfDocument = markRaw(await loadingTask.promise);
    pdfState.numPages = pdfState.currentPdfDocument.numPages;
    
    if (loadingEl) loadingEl.style.display = 'none';
    
    const exportBtn = document.getElementById('export-btn');
    if (exportBtn) exportBtn.style.display = 'block';
    
    const pageIndicator = document.getElementById('page-indicator');
    if (pageIndicator) {
      pageIndicator.style.display = 'block';
      document.getElementById('total-page-num').innerText = pdfState.numPages;
    }
    
    if(document.getElementById('add-text-field-btn')) document.getElementById('add-text-field-btn').style.display = 'block';
    if(document.getElementById('add-checkbox-btn')) document.getElementById('add-checkbox-btn').style.display = 'block';
    const ocrModeBtnEl = document.getElementById('ocr-mode-btn');
    if (ocrModeBtnEl) ocrModeBtnEl.style.display = 'inline-block';
    const fullOcrBtnEl = document.getElementById('full-ocr-btn');
    if (fullOcrBtnEl) fullOcrBtnEl.style.display = 'inline-block';
    const toolbarEl = document.getElementById('toolbar');
    if (toolbarEl) toolbarEl.style.display = 'flex';
    
    const container = document.getElementById('pdf-container');
    if(container) container.innerHTML = '';
    
    setTimeout(() => {
      setActiveTool(pdfState.currentTool || 'pan');
    }, 100);

    const fileForData = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (fileForData && fileForData.formFieldsData && fileForData.formFieldsData.length > 0) {
      pdfState.formFieldsData = JSON.parse(JSON.stringify(fileForData.formFieldsData));
    } else {
      pdfState.formFieldsData = [];
    }
    if (fileForData && fileForData.annotations && fileForData.annotations.length > 0) {
      pdfState.annotations = JSON.parse(JSON.stringify(fileForData.annotations));
    } else {
      pdfState.annotations = [];
    }
    if (fileForData && fileForData.editAreasData && fileForData.editAreasData.length > 0) {
      pdfState.editAreasData = JSON.parse(JSON.stringify(fileForData.editAreasData));
    } else {
      pdfState.editAreasData = [];
    }
    
    releaseAllPageRenders();
    renderSessionId++;
    if (container) {
      for (let pageNum = 1; pageNum <= pdfState.numPages; pageNum++) {
        await createPageShell(pageNum, container);
      }
    }

    setTimeout(() => {
      setActiveTool(pdfState.currentTool || 'pan');
    }, 100);

    if (window.setupPageObserver) window.setupPageObserver();
    setupVirtualPageRendering();
    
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

    // Do not leave a partially parsed document behind. Restore the previous
    // session when switching/updating, or remove a newly-created invalid tab.
    releaseAllPageRenders();
    renderSessionId++;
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
      // A tab that cannot be parsed has no usable editor state. Remove it when
      // it was selected as a different tab, while preserving the current tab.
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

export const updateAndRender = async () => {
  if (!pdfDocRef.value) {
    if (window.showToast) window.showToast('请先导入 PDF');
    return;
  }
  
  console.log('[updateAndRender] Start...');
  
  const loadingEl = document.getElementById('loading');
  if (loadingEl) {
    loadingEl.innerText = '正在处理 PDF...';
    loadingEl.style.display = 'block';
  }
  
  try {
    const savedBytes = await pdfDocRef.value.save();
    console.log('[updateAndRender] PDF saved, new byte length:', savedBytes.byteLength);
    
    const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
    if (currentFile) {
      currentFile.bytes = markRaw(savedBytes);
      currentFile.annotations = JSON.parse(JSON.stringify(pdfState.annotations));
      currentFile.formFieldsData = JSON.parse(JSON.stringify(pdfState.formFieldsData));
      currentFile.editAreasData = JSON.parse(JSON.stringify(pdfState.editAreasData));
      console.log('[updateAndRender] Updated tabs with new bytes and edits for id:', pdfState.activeTabId);
    }
    
    const newBytes = new Uint8Array(savedBytes);
    
    console.log('[updateAndRender] Calling renderPdfFromBytes...');
    await renderPdfFromBytes(newBytes);
    console.log('[updateAndRender] renderPdfFromBytes finished.');
    
    window.selectedPageIndex = -1; // Reset selection unless explicitly restored
  } catch (err) {
    console.error('[updateAndRender] Error during save or render:', err);
    if (window.showToast) window.showToast('处理 PDF 失败，请查看控制台日志');
  } finally {
    if (loadingEl) {
      loadingEl.style.display = 'none';
    }
  }
};

export const openBackendDocument = async (documentId) => {
  if (!documentId) return;

  const loadingEl = document.getElementById('loading');
  try {
    if (loadingEl) {
      loadingEl.innerText = '正在加载后端文档...';
      loadingEl.style.display = 'block';
    }

    await assertBackendReady();
    const documentMeta = await getDocument(documentId);
    const readUrl = getReadableUrl(documentMeta);
    if (!readUrl) {
      throw new Error('Document metadata does not include a readable URL');
    }

    const bytes = await fetchPdfBytes(readUrl);
    let draft = null;
    try {
      draft = await getDocumentDraft(documentId);
    } catch (draftErr) {
      console.warn('[Document] Failed to load backend draft, continuing with original PDF:', draftErr);
    }
    const draftEdits = normalizeDraftEdits(draft);
    const id = `document_${documentId}`;

    const sourceRevision = getDocumentRevision(documentMeta);
    const contentVersion = getDocumentContentVersion(documentMeta) || Date.now();
    pdfState.tabs.push(createPdfTab({
      id,
      name: documentMeta?.name || documentMeta?.fileName || `Document_${documentId}.pdf`,
      bytes,
      bytesId: contentVersion,
      documentId,
      sourceRevision,
      contentVersion,
      capabilities: getDocumentCapabilities(documentMeta),
      annotations: draftEdits.annotations,
      formFieldsData: draftEdits.formFieldsData,
      editAreasData: draftEdits.editAreasData
    }));
    pdfState.activeTabId = id;

    await renderPdfFromBytes(bytes, contentVersion);
  } catch (err) {
    console.error('[Document] Failed to open backend document:', err);
    if (window.showToast) window.showToast('后端文档加载失败: ' + err.message);
  } finally {
    if (loadingEl) loadingEl.style.display = 'none';
  }
};

export const renderPdfFromBase64 = async (base64Data) => {
  const binaryString = window.atob(base64Data);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  await renderPdfFromBytes(bytes);
};





export const setActiveTool = (tool) => {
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

export const insertPage = async () => {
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

export const confirmInsertPage = async () => {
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

export const deletePage = () => {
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

export const confirmDeletePage = async () => {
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

export const rotatePage = async () => {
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

export const cropPage = async () => {
  if (window.showToast) window.showToast('裁剪功能开发中');
};

export const reorderPage = async () => {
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

export const confirmReorderPage = async () => {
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

export const mergeFiles = async () => {
  if (!pdfDocRef.value) {
    if (window.showToast) window.showToast('请先导入 PDF');
    return;
  }
  const mergeInput = document.getElementById('merge-file-input');
  if (mergeInput) mergeInput.click();
};

export const handleMergeFileSelect = async (e) => {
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

export const splitPage = async () => {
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

export const confirmSplitPage = async () => {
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

const flattenTextLayoutRuns = (layout) => (layout?.pages || []).flatMap(page =>
  (page.blocks || []).flatMap(block =>
    (block.lines || []).flatMap(line => (line.runs || []).map(run => ({
      ...run,
      lineId: line.id,
      blockId: block.id,
      lineEditTarget: line.editTarget || null
    })))
  )
);

const normalizedText = (value) => String(value || '').replace(/\s+/g, ' ').trim();

const getPointerPointInLayer = (event, textLayer) => {
  const rect = textLayer.getBoundingClientRect();
  const style = getComputedStyle(textLayer);
  const width = parseFloat(style.width) || textLayer.offsetWidth || rect.width;
  const height = parseFloat(style.height) || textLayer.offsetHeight || rect.height;
  const scaleX = rect.width / width || 1;
  const scaleY = rect.height / height || 1;
  return { x: (event.clientX - rect.left) / scaleX, y: (event.clientY - rect.top) / scaleY };
};

const getRunMatchDistance = (run, target, textLayer, viewport) => {
  if (!viewport || !Number.isFinite(run.pdfX) || !Number.isFinite(run.pdfY)) return Infinity;
  const targetRect = target.getBoundingClientRect();
  const [x0, y0] = viewport.convertToViewportPoint(run.pdfX, run.pdfY + run.pdfH);
  const [x1, y1] = viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY);
  const targetCenter = getPointerPointInLayer({ clientX: targetRect.left + targetRect.width / 2, clientY: targetRect.top + targetRect.height / 2 }, textLayer);
  return Math.hypot((x0 + x1) / 2 - targetCenter.x, (y0 + y1) / 2 - targetCenter.y);
};

const getTextLayoutForTab = async (tab, pageNum) => {
  const cacheKey = `${tab.documentId}:${tab.contentVersion || tab.bytesId || ''}:${pageNum}`;
  if (!textLayoutCache.has(cacheKey)) {
    const layout = await getDocumentTextLayout(tab.documentId, pageNum, { mode: 'chars' });
    textLayoutCache.set(cacheKey, layout);
  }
  return textLayoutCache.get(cacheKey);
};

const finishNativeTextInlineEdit = async (element, commit, reason = 'unspecified') => {
  const run = nativeTextEditState.selectedRun;
  const mode = nativeTextEditState.selectedMode;
  const originalText = nativeTextEditState.originalText;
  nativeTextEditDebug('finish:called', {
    commit,
    reason,
    stack: new Error('Text edit finish requested').stack,
    elementTag: element?.tagName || null,
    elementText: element?.textContent || null,
    elementConnected: Boolean(element?.isConnected),
    runId: run?.id || null,
    mode,
    originalText
  });
  if (!run || nativeTextEditState.editingElement !== element) {
    nativeTextEditDebug('finish:ignored', { reason: 'state-mismatch' });
    return;
  }
  const startedAt = performance.now();
  let stageStartedAt = startedAt;
  const reportStage = (stage) => {
    const completedAt = performance.now();
    nativeTextEditDebug('finish:stage', {
      stage,
      durationMs: Math.round(completedAt - stageStartedAt),
      totalMs: Math.round(completedAt - startedAt)
    });
    stageStartedAt = completedAt;
  };
  stopNativeTextEditTrace(`finish:${reason}`);
  nativeTextEditState.selectedRun = null;
  nativeTextEditState.selectedMode = null;
  nativeTextEditState.editingElement = null;
  nativeTextEditState.originalText = null;
  nativeTextEditState.resolving = false;
  element.contentEditable = 'false';
  element.classList.remove('text-run-editing');
  element.onkeydown = null;
  element.onblur = null;
  element.onpointerdown = null;
  const removeLineOverlay = () => {
    if (element.dataset.nativeTextLineOverlay === 'true' && element.isConnected) {
      nativeTextEditDebug('overlay:remove', { reason: 'finish', runId: run.id, text: element.textContent });
      element.remove();
    }
  };
  if (!commit || !run) {
    nativeTextEditDebug('finish:cancel', { reason: 'explicit-cancel' });
    element.textContent = originalText;
    removeLineOverlay();
    clearTextRangeIndicators(`finish:cancel:${reason}`);
    return;
  }

  const replacementText = element.textContent || '';
  if (!replacementText.trim() || replacementText === run.text) {
    const noChangeReason = !replacementText.trim() ? 'empty-replacement' : 'unchanged-text';
    nativeTextEditDebug('finish:no-change', { reason: noChangeReason, replacementText, sourceText: run.text });
    element.textContent = originalText;
    removeLineOverlay();
    clearTextRangeIndicators(`finish:${noChangeReason}`);
    if (window.showToast) window.showToast(noChangeReason === 'empty-replacement' ? '替换文字为空，未提交修改。' : '文本没有变化，未提交修改。', 4000);
    return;
  }
  const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
  if (!tab) {
    nativeTextEditDebug('finish:abort', { reason: 'active-tab-missing' });
    removeLineOverlay();
    clearTextRangeIndicators('finish:active-tab-missing');
    return;
  }
  removeLineOverlay();
  clearTextRangeIndicators('finish:submit');
  nativeTextEditDebug('finish:submit', {
    documentId: tab.documentId,
    pageNum: run.pageNum,
    runId: run.id,
    lineId: run.lineId,
    spanIds: run.spanIds,
    sourceText: run.text,
    replacementText,
    mode
  });
  nativeTextEditState.pending = true;
  const loading = document.getElementById('loading');
  if (loading) {
    loading.innerText = '正在替换 PDF 文本...';
    loading.style.display = 'block';
  }
  try {
    await assertBackendReady();
    reportStage('backend-ready');
    await ensureBackendDocument(tab);
    reportStage('backend-document');
    await assertBackendCapability({
      document: tab,
      capability: mode === 'native-content-stream' ? 'nativeContentStream' : 'fixedLineVisualReplacement',
      label: '受限文字替换'
    });
    reportStage('backend-capability');
    const cacheKey = `${tab.documentId}:${tab.contentVersion || tab.bytesId || ''}:${run.pageNum}`;
    const layout = textLayoutCache.get(cacheKey) || await getTextLayoutForTab(tab, run.pageNum);
    reportStage('text-layout');
    if (loading) loading.innerText = '正在提交文字替换任务...';
    const accepted = await submitDocumentTextEdits(tab.documentId, {
      sourceRevision: layout.sourceRevision,
      contentVersion: layout.contentVersion,
      layoutVersion: layout.layoutVersion,
      requestId: createRequestId('text-edit'),
      operations: [{
        operationId: createRequestId('text-op'),
        op: 'replace',
        spanId: run.id,
        pageNum: run.pageNum,
        lineId: run.lineId,
        spanIds: run.spanIds,
        expectedText: run.text,
        expectedTextHash: run.textHash,
        replacementText,
        mode,
        allowHorizontalExpansion: mode === 'fixed-line'
      }]
    });
    reportStage('submit-job');
    nativeTextEditDebug('finish:job-accepted', { jobId: accepted?.jobId || null, response: accepted });
    if (loading) loading.innerText = '正在等待后端替换文本...';
    const completed = accepted?.jobId ? await waitForJob(accepted.jobId, { intervalMs: 150, maxIntervalMs: 1000, backoffFactor: 1.5 }) : accepted;
    reportStage('wait-for-job');
    nativeTextEditDebug('finish:job-completed', { jobId: accepted?.jobId || null, response: completed });
    if (!completed?.resultDocumentId) {
      throw new Error(completed?.error || 'The text edit did not return a result document.');
    }
    const resultDocumentId = completed.resultDocumentId;
    if (loading) loading.innerText = '正在读取替换结果...';
    const documentMetadata = completed.document || await getDocument(resultDocumentId);
    const resultBytes = await fetchPdfBytes(completed.readUrl || documentMetadata.readUrl || completed.downloadUrl);
    reportStage('download-result');
    nativeTextEditDebug('finish:result-loaded', {
      sourceDocumentId: tab.documentId,
      resultDocumentId,
      bytesLength: resultBytes.byteLength,
      contentVersion: documentMetadata.contentVersion
    });
    tab.bytes = markRaw(resultBytes);
    applyDocumentMetadataToSession(tab, { ...documentMetadata, documentId: resultDocumentId });
    textLayoutCache.clear();
    element.textContent = replacementText;
    if (loading) loading.innerText = '正在渲染替换后的 PDF...';
    await renderPdfFromBytes(resultBytes, tab.bytesId);
    reportStage('render-result');
    nativeTextEditDebug('finish:rendered', { documentId: tab.documentId, contentVersion: tab.contentVersion, pageCount: pdfState.numPages });
    if (window.saveHistoryState) window.saveHistoryState('Replace PDF text');
    const fontStyle = completed.textStyle;
    const warnings = [...(completed.warnings || [])];
    if (fontStyle?.fontSubstituted && !warnings.some(message => message.includes('已替换为默认字体'))) {
      warnings.push(`原字体 ${fontStyle.sourceFont || '未知'} 无法复用，已替换为默认字体 ${fontStyle.fontName}；字号保持 ${fontStyle.fontSize} pt。${fontStyle.reason || ''}`);
    }
    const warning = warnings.join(' ');
    const fontLabel = fontStyle ? `字体：${fontStyle.fontName}，字号：${fontStyle.fontSize} pt。` : '';
    nativeTextEditDebug('finish:font-selected', { textStyle: fontStyle || null });
    const modeLabel = mode === 'native-content-stream' ? '原生内容流编辑' : '单行视觉重绘';
    const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    if (window.showToast) window.showToast(`文字已替换（耗时 ${elapsedSeconds} 秒）。实际模式：${modeLabel}。${fontLabel}${mode === 'fixed-line' ? '该模式不会原位改写 PDF 内容流。' : ''}${warning}`, 7000);
  } catch (error) {
    nativeTextEditDebug('finish:error', { message: error?.message || String(error), name: error?.name || null, errorCode: error?.code || null });
    element.textContent = originalText;
    removeLineOverlay();
    clearTextRangeIndicators('finish:error');
    console.error('[Text edit] Replacement failed:', error);
    const message = error.code === 'replacement_overflow'
      ? `文字超出可安全编辑的范围；ASCII 字符也有宽度限制。请缩短文字，不能覆盖邻近内容或越过页边界。${error.message || ''}`
      : error.message || '请重新加载文本后重试';
    if (window.showToast) window.showToast(`文字替换失败：${message}`, 7000);
  } finally {
    nativeTextEditState.pending = false;
    nativeTextEditDebug('finish:done', { runId: run.id, elementConnected: Boolean(element?.isConnected), totalMs: Math.round(performance.now() - startedAt) });
    if (loading) loading.style.display = 'none';
  }
};

function legacyNativeTextDoubleClick(event) {
  if (!window.nativeTextEditEnabled || nativeTextEditState.pending || nativeTextEditState.resolving || nativeTextEditState.selectedRun) return;
  const target = event.target.closest('span');
  if (!target || target.isContentEditable) return;
  const pageWrapper = target.closest('.page-wrapper');
  const pageNum = Number(pageWrapper?.dataset.pageNum);
  const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
  if (!tab || !pageNum) return;
  event.preventDefault();
  event.stopPropagation();
  nativeTextEditState.resolving = true;

  void (async () => {
    try {
      await assertBackendReady();
      await ensureBackendDocument(tab);
      const layout = await getTextLayoutForTab(tab, pageNum);
      const targetText = normalizedText(target.textContent);
      const runs = flattenTextLayoutRuns(layout);
      const exact = runs.filter(run => normalizedText(run.text) === targetText);
      if (!exact.length) {
        throw new Error('无法将此 PDF 文字与可编辑文本片段对应。请尝试双击完整的一行文本。');
      }
      const viewport = pageWrapper.__pdfViewport;
      const ranked = exact
        .map(run => ({ run, distance: getRunMatchDistance(run, target, target.closest('.text-layer'), viewport) }))
        .sort((a, b) => a.distance - b.distance);
      if (!Number.isFinite(ranked[0]?.distance) || (ranked[1] && ranked[1].distance - ranked[0].distance < 2)) {
        throw new Error('无法可靠定位这段重复文字。请尝试选择更完整、且只出现一次的文本行。');
      }
      const run = ranked[0].run;
      const editModes = Array.isArray(run.editModes) ? run.editModes : [];
      if (!editModes.length) {
        throw new Error(run.editReason || run.reason || '后端判定此段文本暂不支持编辑。');
      }
      const mode = editModes.includes('native-content-stream')
        ? 'native-content-stream'
        : editModes.includes('fixed-line') ? 'fixed-line' : null;
      if (!mode) throw new Error(run.editReason || `后端返回了暂不支持的编辑模式：${editModes.join(', ')}`);
      beginNativeTextInlineEdit(target, run, mode);
    } catch (error) {
      nativeTextEditState.resolving = false;
      console.error('[Text edit] Could not start source text editing:', error);
      if (window.showToast) window.showToast(error.message || '无法开始编辑该文本。', 5000);
    }
  })();
}

const clearTextRangeIndicators = (reason) => {
  const nodes = [...document.querySelectorAll('.text-run-editable-range, .text-run-unsupported-range')];
  if (nodes.length) nativeTextEditDebug('range-indicators:clear', {
    reason,
    stack: new Error(`Text range indicators cleared: ${reason}`).stack,
    count: nodes.length,
    nodes: nodes.map(node => ({
      tag: node.tagName,
      text: node.textContent,
      className: node.className,
      isEditing: node.classList.contains('text-run-editing'),
      isOverlay: node.dataset.nativeTextLineOverlay === 'true',
      connected: node.isConnected
    }))
  });
  nodes.forEach(node => {
    const handler = nativeTextRangeHandlers.get(node);
    if (node.onpointerdown === handler) node.onpointerdown = null;
    nativeTextRangeHandlers.delete(node);
    node.classList.remove('text-run-editable-range', 'text-run-unsupported-range');
    node.removeAttribute('data-edit-mode');
    node.removeAttribute('title');
  });
};

const rangeTextSpans = (range, textLayer) => [...textLayer.querySelectorAll('span')].filter(span => {
  try { return range.intersectsNode(span); } catch { return false; }
});

const getRunRangeDistance = (run, range, textLayer, viewport) => {
  if (!viewport || !range || !Number.isFinite(run.pdfX) || !Number.isFinite(run.pdfY)) return Infinity;
  const rangeRect = range.getBoundingClientRect();
  const [x0, y0] = viewport.convertToViewportPoint(run.pdfX, run.pdfY + run.pdfH);
  const [x1, y1] = viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY);
  const rangeCenter = getPointerPointInLayer({ clientX: rangeRect.left + rangeRect.width / 2, clientY: rangeRect.top + rangeRect.height / 2 }, textLayer);
  return Math.hypot((x0 + x1) / 2 - rangeCenter.x, (y0 + y1) / 2 - rangeCenter.y);
};

const beginNativeTextInlineEdit = (target, run, mode) => {
  const sourceTarget = target;
  const textLayer = target.closest('.text-layer');
  const viewport = target.closest('.page-wrapper')?.__pdfViewport;
  if (target.dataset.nativeTextLineOverlay !== 'true') {
    target = createNativeLineEditTarget([run], textLayer, viewport);
    if (!target) return;
  }
  target.textContent = run.text;
  target.style.minWidth = target.style.width;
  target.style.width = 'max-content';
  const originalSpan = sourceTarget.tagName === 'SPAN' ? sourceTarget : getRunSpan(run, textLayer, viewport);
  const sourceStyle = originalSpan ? getComputedStyle(originalSpan) : null;
  target.style.fontFamily = sourceStyle?.fontFamily || 'Arial, Helvetica, sans-serif';
  target.style.fontWeight = sourceStyle?.fontWeight || 'normal';
  target.style.fontStyle = sourceStyle?.fontStyle || 'normal';
  if (!Number(run.fontSize) && sourceStyle) target.style.fontSize = sourceStyle.fontSize;
  target.style.minWidth = `${Math.max(parseFloat(target.style.minWidth) || 0, target.scrollWidth)}px`;
  target.title = `原字体：${run.font || '未知/混合字体'}；字号：${run.fontSize || '未知'} pt。无法复用时后端会明确提示默认字体替换。`;
  nativeTextEditDebug('edit:begin', {
    targetTag: target?.tagName || null,
    targetText: target?.textContent || null,
    targetRect: target?.getBoundingClientRect?.().toJSON?.() || null,
    targetConnected: Boolean(target?.isConnected),
    runId: run?.id || null,
    lineId: run?.lineId || null,
    spanIds: run?.spanIds || null,
    sourceFont: run.font || null,
    sourceFontSizePt: run.fontSize || null,
    previewFontFamily: target.style.fontFamily,
    previewFontSizePx: parseFloat(target.style.fontSize),
    mode
  });
  disconnectNativeTextCandidateObserver();
  nativeTextEditState.selectionCandidate = null;
  nativeTextEditState.selectedRun = run;
  nativeTextEditState.selectedMode = mode;
  nativeTextEditState.editingElement = target;
  nativeTextEditState.originalText = target.textContent;
  nativeTextEditState.resolving = false;
  startNativeTextEditTrace(target);
  target.contentEditable = 'true';
  target.spellcheck = false;
  target.classList.remove('text-run-editable-range');
  target.classList.add('text-run-editing');
  target.onkeydown = (keyEvent) => handleNativeTextEditKeyDown(target, keyEvent);
  // The pointerdown that enters edit mode can move focus before the browser
  // finishes dispatching the event. Defer focus and selection until the next
  // frame so that the editable span remains visible and stable.
  requestAnimationFrame(() => {
    nativeTextEditTrace?.snapshot('before-deferred-focus');
    if (nativeTextEditState.editingElement !== target || nativeTextEditState.selectedRun !== run) {
      nativeTextEditDebug('edit:focus-skipped', { reason: 'state-changed', runId: run?.id || null });
      return;
    }
    target.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(target);
    selection.removeAllRanges();
    selection.addRange(range);
    nativeTextEditTrace?.snapshot('after-deferred-focus');
    nativeTextEditDebug('edit:focused', {
      activeElement: document.activeElement === target,
      targetConnected: Boolean(target.isConnected),
      targetRect: target.getBoundingClientRect().toJSON(),
      text: target.textContent
    });
  });
};

const handleNativeTextEditKeyDown = (target, event) => {
  if (event.isComposing || event.keyCode === 229) {
    if (['Enter', 'Escape'].includes(event.key)) {
      nativeTextEditDebug('edit:composition-key-ignored', { key: event.key, isComposing: event.isComposing, keyCode: event.keyCode });
    }
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    void finishNativeTextInlineEdit(target, true, 'enter-key');
  } else if (event.key === 'Escape') {
    event.preventDefault();
    void finishNativeTextInlineEdit(target, false, 'escape-key');
  }
};

function handleNativeTextSelection(event) {
  if (!window.nativeTextEditEnabled || nativeTextEditState.pending || nativeTextEditState.resolving || nativeTextEditState.selectedRun) return;
  const textLayer = event.currentTarget;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!textLayer.contains(range.commonAncestorContainer)) return;
  const selectedText = normalizedText(selection.toString());
  if (!selectedText) return;
  const pageWrapper = textLayer.closest('.page-wrapper');
  const pageNum = Number(pageWrapper?.dataset.pageNum);
  const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
  if (!tab || !pageNum) return;
  const selectedSpans = rangeTextSpans(range, textLayer);
  clearTextRangeIndicators('browser-selection');
  nativeTextEditState.resolving = true;

  void (async () => {
    try {
      await assertBackendReady();
      await ensureBackendDocument(tab);
      const layout = await getTextLayoutForTab(tab, pageNum);
      const runs = flattenTextLayoutRuns(layout);
      const candidates = runs.filter(run => {
        const runText = normalizedText(run.text);
        return runText === selectedText || runText.includes(selectedText) || selectedText.includes(runText);
      });
      const ranked = candidates
        .map(run => ({ run, distance: getRunRangeDistance(run, range, textLayer, pageWrapper.__pdfViewport) }))
        .sort((a, b) => a.distance - b.distance);
      const run = ranked[0]?.run;
      if (!run || !Number.isFinite(ranked[0]?.distance)) {
        throw new Error('无法将当前选区匹配到完整 PDF 文本范围，请框选同一段文本。');
      }
      const runText = normalizedText(run.text);
      const matchingSpans = selectedSpans.filter(span => {
        const spanText = normalizedText(span.textContent);
        return spanText.includes(runText) || runText.includes(spanText);
      });
      const target = matchingSpans[0] || [...textLayer.querySelectorAll('span')]
        .sort((a, b) => getRunMatchDistance(run, a, textLayer, pageWrapper.__pdfViewport) - getRunMatchDistance(run, b, textLayer, pageWrapper.__pdfViewport))[0];
      const editModes = Array.isArray(run.editModes) ? run.editModes : [];
      const mode = editModes.includes('native-content-stream') ? 'native-content-stream' : editModes.includes('fixed-line') ? 'fixed-line' : null;
      (matchingSpans.length ? matchingSpans : [target]).filter(Boolean).forEach(span => {
        span.classList.add(mode ? 'text-run-editable-range' : 'text-run-unsupported-range');
        span.dataset.editMode = mode || 'unsupported';
        span.title = mode ? `可编辑范围：${mode === 'native-content-stream' ? '原生内容流' : '视觉替换'}` : (run.editReason || run.reason || '后端暂不支持此文本范围');
      });
      if (!mode || !target) {
        nativeTextEditState.resolving = false;
        if (window.showToast) window.showToast(run.editReason || run.reason || '后端暂不支持此文本范围', 5000);
        return;
      }
      beginNativeTextInlineEdit(target, run, mode);
    } catch (error) {
      nativeTextEditState.resolving = false;
      console.error('[Text edit] Could not match selected source text:', error);
      if (window.showToast) window.showToast(error.message || '无法匹配当前文本选区。', 5000);
    }
  })();
}

const normalizeSelectionBox = (start, end) => ({
  left: Math.min(start.x, end.x),
  top: Math.min(start.y, end.y),
  right: Math.max(start.x, end.x),
  bottom: Math.max(start.y, end.y),
  width: Math.abs(end.x - start.x),
  height: Math.abs(end.y - start.y)
});

const updateNativeSelectionBoxElement = (state, box) => {
  if (!state?.element) return;
  state.element.style.left = `${box.left}px`;
  state.element.style.top = `${box.top}px`;
  state.element.style.width = `${box.width}px`;
  state.element.style.height = `${box.height}px`;
};

const getRunViewportRect = (run, viewport) => {
  if (!viewport || !Number.isFinite(run.pdfX) || !Number.isFinite(run.pdfY)) return null;
  const points = [
    viewport.convertToViewportPoint(run.pdfX, run.pdfY),
    viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY),
    viewport.convertToViewportPoint(run.pdfX, run.pdfY + run.pdfH),
    viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY + run.pdfH)
  ];
  return {
    left: Math.min(...points.map(point => point[0])),
    top: Math.min(...points.map(point => point[1])),
    right: Math.max(...points.map(point => point[0])),
    bottom: Math.max(...points.map(point => point[1]))
  };
};

const getRunsViewportRect = (runs, viewport) => {
  const rects = runs.map(run => getRunViewportRect(run, viewport)).filter(Boolean);
  if (!rects.length) return null;
  return {
    left: Math.min(...rects.map(rect => rect.left)),
    top: Math.min(...rects.map(rect => rect.top)),
    right: Math.max(...rects.map(rect => rect.right)),
    bottom: Math.max(...rects.map(rect => rect.bottom))
  };
};

const createNativeLineEditTarget = (runs, textLayer, viewport) => {
  const rect = getRunsViewportRect(runs, viewport);
  if (!rect) return null;
  const sourceRun = runs[0] || {};
  const target = document.createElement('div');
  target.className = 'text-run-editable-range text-run-line-editable';
  target.dataset.nativeTextLineOverlay = 'true';
  target.textContent = runs.map(run => run.text || '').join('');
  target.style.left = `${rect.left}px`;
  target.style.top = `${rect.top}px`;
  target.style.width = `${Math.max(rect.right - rect.left, 1)}px`;
  target.style.height = `${Math.max(rect.bottom - rect.top, 1)}px`;
  target.style.position = 'absolute';
  target.style.zIndex = '21';
  target.style.pointerEvents = 'auto';
  target.style.whiteSpace = 'pre';
  const fontSize = Number(sourceRun.fontSize);
  if (fontSize > 0) {
    const fontScale = viewport.transform
      ? Math.hypot(viewport.transform[0], viewport.transform[1])
      : Math.abs(viewport.scale || 1);
    target.style.fontSize = `${fontSize * fontScale}px`;
  }
  target.style.lineHeight = `${Math.max(rect.bottom - rect.top, 1)}px`;
  textLayer.appendChild(target);
  return target;
};

const getRunSpan = (run, textLayer, viewport) => {
  const runText = normalizedText(run.text);
  const spans = [...textLayer.querySelectorAll('span')];
  const matching = spans.filter(span => {
    const spanText = normalizedText(span.textContent);
    return spanText === runText || spanText.includes(runText) || runText.includes(spanText);
  });
  return matching.sort((a, b) => getRunMatchDistance(run, a, textLayer, viewport) - getRunMatchDistance(run, b, textLayer, viewport))[0] || null;
};

const markNativeSelectionRuns = (runs, textLayer, viewport, modeByRun = new Map()) => {
  clearTextRangeIndicators('mark-selection-runs');
  runs.forEach(run => {
    const span = getRunSpan(run, textLayer, viewport);
    if (!span) return;
    const mode = modeByRun.get(run.id) || null;
    span.classList.add(mode ? 'text-run-editable-range' : 'text-run-unsupported-range');
    span.dataset.editMode = mode || 'unsupported';
    span.title = mode
      ? `可编辑范围：${mode === 'native-content-stream' ? '原生内容流' : '视觉替换'}`
      : (run.editReason || run.reason || '后端暂不支持此文本范围');
    bindNativeTextRangeClick(span, run, mode);
  });
};

const bindNativeTextRangeClick = (target, run, mode) => {
  const handler = (event) => {
    nativeTextEditDebug('range:pointerdown', {
      button: event.button,
      runId: run.id,
      mode,
      editReason: run.editReason || run.reason || null,
      target: describeTextEditNode(target)
    });
    if (event.button !== 0 || !window.nativeTextEditEnabled || nativeTextEditState.selectedRun || nativeTextEditState.pending || nativeTextEditState.resolving) return;
    event.preventDefault();
    event.stopPropagation();
    if (!mode) {
      nativeTextEditDebug('range:edit-rejected', { runId: run.id, reason: run.editReason || run.reason || 'unsupported' });
      if (window.showToast) window.showToast(run.editReason || run.reason || '后端暂不支持此文本范围', 5000);
      return;
    }
    nativeTextEditDebug('range:enter-edit', { runId: run.id, mode });
    beginNativeTextInlineEdit(target, run, mode);
  };
  nativeTextRangeHandlers.set(target, handler);
  target.onpointerdown = handler;
};

const resolveNativeSelectionBox = async (state, box) => {
  const { textLayer, pageWrapper, pageNum, tab } = state;
  nativeTextEditDebug('box:resolve-start', {
    documentId: tab?.documentId || null,
    pageNum,
    box,
    textLayerRect: textLayer?.getBoundingClientRect?.().toJSON?.() || null,
    viewport: pageWrapper?.__pdfViewport ? {
      width: pageWrapper.__pdfViewport.width,
      height: pageWrapper.__pdfViewport.height,
      scale: pageWrapper.__pdfViewport.scale,
      rotation: pageWrapper.__pdfViewport.rotation
    } : null
  });
  await assertBackendReady();
  await ensureBackendDocument(tab);
  const layout = await getTextLayoutForTab(tab, pageNum);
  const runs = flattenTextLayoutRuns(layout).filter(run => run.pageNum === pageNum);
  const viewport = pageWrapper.__pdfViewport;
  nativeTextEditDebug('box:layout-loaded', {
    documentId: tab?.documentId || null,
    pageNum,
    layoutVersion: layout?.layoutVersion,
    contentVersion: layout?.contentVersion,
    runCount: runs.length,
    runs: runs.map(run => ({ id: run.id, lineId: run.lineId, text: run.text, pdfX: run.pdfX, pdfY: run.pdfY, pdfW: run.pdfW, pdfH: run.pdfH, editModes: run.editModes, editReason: run.editReason }))
  });
  const selectedRuns = runs.filter(run => {
    const rect = getRunViewportRect(run, viewport);
    if (!rect) return false;
    const overlapWidth = Math.max(0, Math.min(rect.right, box.right) - Math.max(rect.left, box.left));
    const overlapHeight = Math.max(0, Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top));
    const runWidth = Math.max(1, rect.right - rect.left);
    const runHeight = Math.max(1, rect.bottom - rect.top);
    const horizontalCoverage = overlapWidth / runWidth;
    const verticalCoverage = overlapHeight / runHeight;
    return overlapWidth > 0 && horizontalCoverage >= 0.18 && verticalCoverage >= 0.55;
  });
  if (!selectedRuns.length) throw new Error('未框选到 PDF 文本，请在文字范围上按住鼠标左键拖拽。');
  nativeTextEditDebug('box:runs-selected', {
    selectedRuns: selectedRuns.map(run => ({ id: run.id, lineId: run.lineId, text: run.text, editModes: run.editModes, editReason: run.editReason }))
  });

  const modeByRun = new Map();
  selectedRuns.forEach(run => {
    const modes = Array.isArray(run.editModes) ? run.editModes : [];
    modeByRun.set(run.id, modes.includes('native-content-stream') ? 'native-content-stream' : modes.includes('fixed-line') ? 'fixed-line' : null);
  });
  const lineIds = new Set(selectedRuns.map(run => run.lineId).filter(Boolean));
  if (lineIds.size > 1) {
    markNativeSelectionRuns(selectedRuns, textLayer, viewport, modeByRun);
    throw new Error('当前框选包含多行文本，请缩小选框后再编辑。已用颜色标出各文本行的可编辑范围。');
  }
  markNativeSelectionRuns(selectedRuns, textLayer, viewport, modeByRun);
  const orderedRuns = [...selectedRuns].sort((a, b) => a.pdfX - b.pdfX);
  const lineId = orderedRuns[0]?.lineId || null;
  const composite = orderedRuns.length > 1 && lineId;
  const backendLineTarget = composite && orderedRuns[0]?.lineEditTarget
    ? {
        ...orderedRuns[0].lineEditTarget,
        lineId: orderedRuns[0].lineEditTarget.lineId || lineId,
        spanIds: orderedRuns[0].lineEditTarget.spanIds?.length
          ? orderedRuns[0].lineEditTarget.spanIds
          : orderedRuns.map(item => item.id)
      }
    : null;
  const run = backendLineTarget || (composite
    ? (() => {
        const rect = {
          left: Math.min(...orderedRuns.map(item => item.pdfX)),
          top: Math.min(...orderedRuns.map(item => item.pdfY)),
          right: Math.max(...orderedRuns.map(item => item.pdfX + item.pdfW)),
          bottom: Math.max(...orderedRuns.map(item => item.pdfY + item.pdfH))
        };
        return {
          id: `line:${lineId}`,
          lineId,
          spanIds: orderedRuns.map(item => item.id),
          pageNum,
          text: orderedRuns.map(item => item.text || '').join(''),
          pdfX: rect.left,
          pdfY: rect.top,
          pdfW: rect.right - rect.left,
          pdfH: rect.bottom - rect.top,
          fontSize: Math.max(...orderedRuns.map(item => Number(item.fontSize) || 0)),
          color: orderedRuns[0].color,
          editModes: orderedRuns.every(item => (item.editModes || []).includes('fixed-line')) ? ['fixed-line'] : [],
          editable: orderedRuns.every(item => (item.editModes || []).includes('fixed-line'))
        };
      })()
    : orderedRuns[0]);
  const runModes = Array.isArray(run.editModes) ? run.editModes : [];
  const mode = composite
    ? (runModes.includes('native-content-stream')
      ? 'native-content-stream'
      : runModes.includes('fixed-line') ? 'fixed-line' : null)
    : modeByRun.get(run.id);
  const target = composite
    ? createNativeLineEditTarget(backendLineTarget ? [run] : orderedRuns, textLayer, viewport)
    : getRunSpan(run, textLayer, viewport);
  if (!mode || !target) {
    nativeTextEditDebug('box:target-rejected', {
      runId: run?.id || null,
      lineId: run?.lineId || null,
      mode,
      targetCreated: Boolean(target),
      targetRect: target?.getBoundingClientRect?.().toJSON?.() || null,
      editReason: run?.editReason || run?.reason || null
    });
    if (target?.dataset.nativeTextLineOverlay === 'true') target.remove();
    throw new Error(run.editReason || run.reason || '后端暂不支持此文本范围。');
  }
  bindNativeTextRangeClick(target, run, mode);
  const candidate = { target, run, mode, textLayer, selectionBox: box, observer: null };
  if (globalThis.MutationObserver) {
    candidate.observer = new MutationObserver(() => {
      if (!target.isConnected) {
        nativeTextEditDebug('candidate:detached', {
          runId: run.id,
          targetText: target.textContent,
          textLayerConnected: Boolean(textLayer.isConnected)
        });
        candidate.observer?.disconnect?.();
      }
    });
    candidate.observer.observe(textLayer, { childList: true, subtree: true });
  }
  nativeTextEditState.selectionCandidate = candidate;
  nativeTextEditState.resolving = false;
  nativeTextEditDebug('box:candidate-created', {
    runId: run.id,
    lineId: run.lineId || null,
    mode,
    targetTag: target.tagName,
    targetText: target.textContent,
    targetRect: target.getBoundingClientRect().toJSON(),
    selectionBox: box
  });
};

function handleNativeTextPointerDown(event) {
  nativeTextEditDebug('pointer:down', {
    button: event.button,
    clientX: event.clientX,
    clientY: event.clientY,
    targetTag: event.target?.tagName || null,
    targetClass: event.target?.className || null,
    targetText: event.target?.textContent || null
  });
  if (event.button !== 0 || !window.nativeTextEditEnabled || nativeTextEditState.pending || nativeTextEditState.resolving || nativeTextEditState.selectedRun) {
    nativeTextEditDebug('pointer:down-ignored', { reason: 'guard' });
    return;
  }
  const textLayer = event.currentTarget;
  const candidate = nativeTextEditState.selectionCandidate;
  const target = event.target.closest?.('span');
  if (candidate && candidate.textLayer === textLayer) {
    const candidateRect = candidate.target?.getBoundingClientRect?.();
    const pointerInCandidate = candidateRect && event.clientX >= candidateRect.left && event.clientX <= candidateRect.right
      && event.clientY >= candidateRect.top && event.clientY <= candidateRect.bottom;
    const localPoint = getPointerPointInLayer(event, textLayer);
    const box = candidate.selectionBox;
    const pointerInSelectionBox = box && localPoint.x >= box.left && localPoint.x <= box.right && localPoint.y >= box.top && localPoint.y <= box.bottom;
    nativeTextEditDebug('pointer:candidate-hit-test', {
      eventTargetIsCandidate: event.target === candidate.target,
      eventTargetInsideCandidate: candidate.target.contains(event.target),
      spanTargetIsCandidate: target === candidate.target,
      pointerInCandidate: Boolean(pointerInCandidate),
      pointerInSelectionBox: Boolean(pointerInSelectionBox),
      candidateRect: candidateRect?.toJSON?.() || null,
      selectionBox: box || null,
      candidateConnected: Boolean(candidate.target?.isConnected)
    });
    if (event.target === candidate.target || candidate.target.contains(event.target) || target === candidate.target || candidate.target.contains(target) || pointerInCandidate || pointerInSelectionBox) {
      event.preventDefault();
      event.stopPropagation();
      nativeTextEditDebug('pointer:enter-edit', { runId: candidate.run?.id || null });
      beginNativeTextInlineEdit(candidate.target, candidate.run, candidate.mode);
      return;
    }
    nativeTextEditDebug('overlay:remove', { reason: 'candidate-miss', runId: candidate.run?.id || null, targetText: candidate.target?.textContent || null });
    if (candidate.target.dataset.nativeTextLineOverlay === 'true') candidate.target.remove();
    nativeTextEditState.selectionCandidate = null;
  }
  const pageWrapper = textLayer.closest('.page-wrapper');
  const pageNum = Number(pageWrapper?.dataset.pageNum);
  const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
  if (!tab || !pageNum) return;
  event.preventDefault();
  clearTextRangeIndicators('start-selection-box');
  const start = getPointerPointInLayer(event, textLayer);
  const element = document.createElement('div');
  element.className = 'text-selection-box';
  textLayer.appendChild(element);
  nativeTextEditState.selectionBox = { textLayer, pageWrapper, pageNum, tab, start, element, pointerId: event.pointerId };
  nativeTextEditDebug('box:start', { pageNum, start, pointerId: event.pointerId });
  textLayer.setPointerCapture?.(event.pointerId);
  updateNativeSelectionBoxElement(nativeTextEditState.selectionBox, normalizeSelectionBox(start, start));
};

function handleNativeTextPointerMove(event) {
  const state = nativeTextEditState.selectionBox;
  if (!state || state.textLayer !== event.currentTarget) return;
  event.preventDefault();
  updateNativeSelectionBoxElement(state, normalizeSelectionBox(state.start, getPointerPointInLayer(event, state.textLayer)));
};

function handleNativeTextPointerUp(event) {
  const state = nativeTextEditState.selectionBox;
  if (!state || state.textLayer !== event.currentTarget) return;
  event.preventDefault();
  const box = normalizeSelectionBox(state.start, getPointerPointInLayer(event, state.textLayer));
  nativeTextEditDebug('box:end', { pageNum: state.pageNum, box, pointerId: state.pointerId });
  state.textLayer.releasePointerCapture?.(state.pointerId);
  state.element.remove();
  nativeTextEditState.selectionBox = null;
  if (box.width < 4 || box.height < 4) return;
  nativeTextEditState.resolving = true;
  void resolveNativeSelectionBox(state, box).catch(error => {
    nativeTextEditState.resolving = false;
    nativeTextEditDebug('box:error', { pageNum: state.pageNum, box, message: error?.message || String(error), name: error?.name || null });
    console.error('[Text edit] Could not match selected box:', error);
    if (window.showToast) window.showToast(error.message || '无法匹配当前框选范围。', 5000);
  });
}

export const toggleNativeTextEdit = (e) => {
  window.nativeTextEditEnabled = !window.nativeTextEditEnabled;
  nativeTextEditDebug('mode:toggle', { enabled: window.nativeTextEditEnabled });
  if (!window.nativeTextEditEnabled) {
    nativeTextEditPointerTraceCleanup?.();
    stopNativeTextEditTrace('mode-disabled');
    const candidate = nativeTextEditState.selectionCandidate;
    if (candidate?.target?.dataset.nativeTextLineOverlay === 'true') candidate.target.remove();
    nativeTextEditState.selectionCandidate = null;
    clearTextRangeIndicators('mode-disabled');
  }
  const button = e ? e.currentTarget : document.getElementById('btn-native-text-edit');
  button?.classList.toggle('active', window.nativeTextEditEnabled);
  document.querySelectorAll('.text-layer').forEach(layer => {
    layer.classList.toggle('native-text-edit', window.nativeTextEditEnabled);
  });
  if (window.nativeTextEditEnabled) {
    setupNativeTextEditPointerTrace();
    if (window.showToast) window.showToast('受限原文替换已开启。请用鼠标左键拖拽框选文本，范围高亮后单击进入编辑；按 Enter 提交，Esc 取消。实际模式和支持范围会随文本而异。', 7000);
  }
};

export const toggleEditArea = (e) => {
  const btn = e ? e.currentTarget : document.getElementById('btn-edit-area');
  window.pendingFormType = window.pendingFormType === 'edit_area' ? null : 'edit_area';
  window.ocrModeEnabled = false;
  
  if (btn) btn.classList.toggle('active', window.pendingFormType === 'edit_area');
  document.getElementById('add-text-field-btn')?.classList.remove('active');
  document.getElementById('add-checkbox-btn')?.classList.remove('active');
  document.getElementById('ocr-mode-btn')?.classList.remove('active');
  
  if (window.updateDrawingModeUI) window.updateDrawingModeUI();
  if (window.pendingFormType && window.showToast) window.showToast('请在页面上框选要编辑的文本区域');
};

export const addTextField = (e) => {
  const btn = e ? e.currentTarget : document.getElementById('add-text-field-btn');
  window.pendingFormType = window.pendingFormType === 'text' ? null : 'text';
  window.ocrModeEnabled = false;
  
  if (btn) btn.classList.toggle('active', window.pendingFormType === 'text');
  document.getElementById('add-checkbox-btn')?.classList.remove('active');
  document.getElementById('ocr-mode-btn')?.classList.remove('active');
  document.getElementById('btn-edit-area')?.classList.remove('active');
  
  if (window.updateDrawingModeUI) window.updateDrawingModeUI();
  if (window.pendingFormType && window.showToast) window.showToast('请在页面上点击或拖拽以放置文本框');
};

export const addCheckbox = (e) => {
  const btn = e ? e.currentTarget : document.getElementById('add-checkbox-btn');
  window.pendingFormType = window.pendingFormType === 'checkbox' ? null : 'checkbox';
  window.ocrModeEnabled = false;
  
  if (btn) btn.classList.toggle('active', window.pendingFormType === 'checkbox');
  document.getElementById('add-text-field-btn')?.classList.remove('active');
  document.getElementById('ocr-mode-btn')?.classList.remove('active');
  document.getElementById('btn-edit-area')?.classList.remove('active');
  
  if (window.updateDrawingModeUI) window.updateDrawingModeUI();
  if (window.pendingFormType && window.showToast) window.showToast('请在页面上点击或拖拽以放置复选框');
};

export const showFormList = () => {
  const container = document.getElementById('form-list-container');
  if (!container) return;
  container.innerHTML = '';
  
  if (pdfState.formFieldsData.length === 0) {
    container.innerHTML = '<div style="color: #888; text-align: center; padding: 20px;">当前文件没有表单项</div>';
  } else {
    pdfState.formFieldsData.forEach((field, index) => {
      const item = document.createElement('div');
      item.style.padding = '12px';
      item.style.borderBottom = '1px solid #eee';
      item.style.display = 'flex';
      item.style.justifyContent = 'space-between';
      item.style.alignItems = 'center';
      
      const info = document.createElement('div');
      info.innerHTML = `<strong>${field.id}</strong> <span style="color:#888; font-size:12px;">(${field.type}, 第${field.pageNum}页)</span>`;
      
      const actions = document.createElement('div');
      const delBtn = document.createElement('button');
      delBtn.innerText = '删除';
      delBtn.style.padding = '4px 8px';
      delBtn.style.border = 'none';
      delBtn.style.borderRadius = '6px';
      delBtn.style.background = '#ff3b30';
      delBtn.style.color = 'white';
      delBtn.style.cursor = 'pointer';
      delBtn.addEventListener('click', () => {
        pdfState.formFieldsData.splice(index, 1);
        const el = document.getElementById(`container_${field.id}`);
        if (el) el.remove();
        if (window.saveHistoryState) window.saveHistoryState();
        showFormList(); 
      });
      
      actions.appendChild(delBtn);
      item.appendChild(info);
      item.appendChild(actions);
      container.appendChild(item);
    });
  }
  
  const modal = document.getElementById('form-list-modal');
  if (modal) modal.style.display = 'block';
};

export const editCopy = () => {
  if (!window.activeFieldId) return window.showToast && window.showToast('请先选中一个表单或编辑区域');
  let field = pdfState.formFieldsData.find(f => f.id === window.activeFieldId);
  if (!field) field = pdfState.editAreasData.find(f => f.id === window.activeFieldId);
  
  if (field) {
    window.copiedFieldData = JSON.parse(JSON.stringify(field));
    if (window.showToast) window.showToast('已复制');
  }
};

export const editCut = () => {
  if (!window.activeFieldId) return window.showToast && window.showToast('请先选中一个表单或编辑区域');
  editCopy();
  editDelete();
};

export const editPaste = () => {
  if (!window.copiedFieldData) return window.showToast && window.showToast('剪贴板为空');
  if (window.selectedPageIndex === undefined || window.selectedPageIndex === -1) {
    return window.showToast && window.showToast('请先点击选择一个页面，以便确定粘贴位置');
  }
  
  const newField = JSON.parse(JSON.stringify(window.copiedFieldData));
  newField.x += 20;
  newField.y += 20;
  window.copiedFieldData.x += 20;
  window.copiedFieldData.y += 20;
  
  newField.id = `new_${newField.type}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  newField.isNew = true;
  
  const targetPageNum = window.selectedPageIndex + 1;
  newField.pageNum = targetPageNum;
  
  const wrapper = document.querySelector(`.page-wrapper[data-page-num="${targetPageNum}"]`);
  if (wrapper) {
    const formOverlay = wrapper.querySelector('.form-overlay');
    if (formOverlay) {
      updatePdfBoxMetrics(newField, wrapper);
      
      if (newField.type === 'edit_area') {
        newField.originalX = newField.x;
        newField.originalY = newField.y;
        newField.originalPdfX = newField.pdfX;
        newField.originalPdfY = newField.pdfY;
        newField.originalPdfW = newField.pdfW;
        newField.originalPdfH = newField.pdfH;
        pdfState.editAreasData.push(newField);
        if (window.renderEditArea) window.renderEditArea(formOverlay, newField);
      } else {
        pdfState.formFieldsData.push(newField);
        if (window.renderFormField) window.renderFormField(formOverlay, newField);
      }
      
      if (window.showToast) window.showToast('已粘贴');
      if (window.saveHistoryState) {
        window.saveHistoryState();
      }
      
      document.querySelectorAll('.form-field-container').forEach(c => c.classList.remove('active'));
      const newEl = document.getElementById(`container_${newField.id}`);
      if (newEl) newEl.classList.add('active');
      window.activeFieldId = newField.id;
    }
  } else {
    if (window.showToast) window.showToast('无法在当前页面粘贴，请检查页面是否可见');
  }
};

export const editDelete = () => {
  if (window.activeFieldId) {
    const idx = pdfState.formFieldsData.findIndex(f => f.id === window.activeFieldId);
    if (idx !== -1) pdfState.formFieldsData.splice(idx, 1);

    const areaIdx = pdfState.editAreasData.findIndex(a => a.id === window.activeFieldId);
    if (areaIdx !== -1) pdfState.editAreasData.splice(areaIdx, 1);
    const mask = document.getElementById(`mask_${window.activeFieldId}`);
    if (mask) mask.remove();
    
    const container = document.getElementById(`container_${window.activeFieldId}`);
    if (container) container.remove();
    
    window.activeFieldId = null;
    if (window.showToast) window.showToast('已删除');
    if (window.saveHistoryState) {
      window.saveHistoryState();
    }
  } else if (window.currentEditingArea) {
    const idx = pdfState.editAreasData.findIndex(a => a.id === window.currentEditingArea.id);
    if (idx !== -1) pdfState.editAreasData.splice(idx, 1);
    const container = document.getElementById(`container_${window.currentEditingArea.id}`);
    if (container) container.remove();
    const mask = document.getElementById(`mask_${window.currentEditingArea.id}`);
    if (mask) mask.remove();
    
    window.currentEditingArea = null;
    if (window.showToast) window.showToast('已删除');
    if (window.saveHistoryState) {
      window.saveHistoryState();
    }
  }
};

export const toggleOcrMode = (e) => {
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

export const fullOcr = async () => {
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

export const saveFormProp = () => {
  if (!window.currentEditingField) return;
  const newId = document.getElementById('prop-id-input').value.trim();
  if (newId) window.currentEditingField.id = newId;
  
  window.currentEditingField.value = document.getElementById('prop-value-input').value;
  window.currentEditingField.fontSize = parseInt(document.getElementById('prop-fontsize-input').value, 10) || 14;
  window.currentEditingField.description = document.getElementById('prop-desc-input').value;
  window.currentEditingField.color = document.getElementById('prop-text-color').value || '#000000';
  
  window.currentEditingField.hasBg = !document.getElementById('prop-no-bg').checked;
  window.currentEditingField.bgColor = document.getElementById('prop-bg-color').value;
  window.currentEditingField.hasBorder = !document.getElementById('prop-no-border').checked;
  window.currentEditingField.borderColor = document.getElementById('prop-border-color').value;
  
  const container = document.getElementById(`container_${window.currentEditingField.id}`);
  if (container) {
    const input = container.querySelector('.form-field');
    if (input) {
      input.id = window.currentEditingField.id;
      input.style.fontSize = `${window.currentEditingField.fontSize}px`;
      input.title = window.currentEditingField.description || '';
      input.style.color = window.currentEditingField.color;
      
      input.style.backgroundColor = window.currentEditingField.hasBg ? window.currentEditingField.bgColor : 'transparent';
      input.style.border = window.currentEditingField.hasBorder ? `1px solid ${window.currentEditingField.borderColor}` : 'none';

      if (window.currentEditingField.type === 'checkbox') {
        input.checked = window.currentEditingField.value === 'Yes';
      } else {
        input.value = window.currentEditingField.value;
      }
    }
  }
  
  document.getElementById('form-prop-modal').style.display = 'none';
  if (window.showToast) {
    window.showToast('属性已保存');
  }
  if (window.saveHistoryState) {
    window.saveHistoryState();
  }
};

export const saveEditProp = () => {
  if (!window.currentEditingArea) return;
  window.currentEditingArea.fontSize = parseInt(document.getElementById('edit-fontsize-input').value, 10) || 14;
  window.currentEditingArea.color = document.getElementById('edit-color-input').value || '#000000';
  
  window.currentEditingArea.hasBg = !document.getElementById('edit-no-bg').checked;
  window.currentEditingArea.bgColor = document.getElementById('edit-bg-color').value;
  window.currentEditingArea.hasBorder = !document.getElementById('edit-no-border').checked;
  window.currentEditingArea.borderColor = document.getElementById('edit-border-color').value;
  window.currentEditingArea.isBold = document.getElementById('edit-is-bold').checked;
  window.currentEditingArea.isItalic = document.getElementById('edit-is-italic').checked;
  window.currentEditingArea.isUnderline = document.getElementById('edit-is-underline').checked;
  
  const container = document.getElementById(`container_${window.currentEditingArea.id}`);
   if (container) {
     const textarea = container.querySelector('.edit-area-textarea');
     if (textarea) {
       textarea.style.fontSize = `${window.currentEditingArea.fontSize * 1.5}px`;
       textarea.style.color = window.currentEditingArea.color;
       textarea.style.backgroundColor = window.currentEditingArea.hasBg ? window.currentEditingArea.bgColor : 'transparent';
       textarea.style.border = window.currentEditingArea.hasBorder ? `1px solid ${window.currentEditingArea.borderColor}` : 'none';
       textarea.style.fontWeight = window.currentEditingArea.isBold ? 'bold' : 'normal';
       textarea.style.fontStyle = window.currentEditingArea.isItalic ? 'italic' : 'normal';
       textarea.style.textDecoration = window.currentEditingArea.isUnderline ? 'underline' : 'none';
     }
   }
  
  document.getElementById('edit-prop-modal').style.display = 'none';
  if (window.showToast) {
    window.showToast('格式已保存');
  }
  if (window.saveHistoryState) {
    window.saveHistoryState();
  }
};

export const hexToPdfRgb = (hex) => {
  if (!hex) return undefined;
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? rgb(
    parseInt(result[1], 16) / 255,
    parseInt(result[2], 16) / 255,
    parseInt(result[3], 16) / 255
  ) : undefined;
};

const ensureBackendDocument = async (tab, onUploadStart = null) => {
  if (!tab) throw new Error('No active document tab');
  if (tab.offlineExperimentalVersion) {
    throw new Error('This tab contains a local offline experiment result. Reopen the backend document before using server operations.');
  }
  await assertBackendReady();
  if (tab.documentId) return tab.documentId;

  if (!pdfState.currentPdfBytes) {
    throw new Error('Current PDF bytes are empty');
  }

  if (onUploadStart) onUploadStart();
  const uploadResult = await uploadDocument(pdfState.currentPdfBytes, tab.name || 'document.pdf');
  const metadata = uploadResult?.document || uploadResult;
  const documentId = getDocumentId(metadata) || getDocumentId(uploadResult);
  if (!documentId) {
    throw new Error('Upload response missing document id');
  }

  tab.documentId = documentId;
  tab.bytesId = getDocumentContentVersion(metadata) || tab.bytesId;
  tab.contentVersion = getDocumentContentVersion(metadata) || tab.contentVersion || tab.bytesId;
  tab.sourceRevision = getDocumentRevision(metadata) ?? tab.sourceRevision ?? null;
  tab.capabilities = getDocumentCapabilities(metadata);
  pdfState.currentPdfBytesId = tab.bytesId || pdfState.currentPdfBytesId;
  return documentId;
};

const exportPdfWithBackend = async (tab) => {
  await assertBackendCapability({
    document: tab,
    capability: 'export',
    label: 'PDF export'
  });
  const exportBtn = document.getElementById('export-btn');
  if (exportBtn) exportBtn.innerText = '后端导出中...';

  await ensureBackendDocument(tab, () => {
    if (exportBtn) exportBtn.innerText = '上传中...';
  });

  const jobPayload = await createExportJob(tab.documentId, buildExportPayload(tab));
  const jobId = jobPayload?.jobId || jobPayload?.id;

  let downloadPayload = jobPayload;
  if (jobId) {
    downloadPayload = await waitForJob(jobId);
  }

  const exportedDocumentId = downloadPayload?.documentId || downloadPayload?.exportedDocumentId || tab.documentId;
  let downloadUrl = getDownloadUrl(downloadPayload);
  if (!downloadUrl && exportedDocumentId) {
    downloadUrl = getDownloadUrl(await getDocumentDownload(exportedDocumentId));
  }
  if (!downloadUrl) {
    throw new Error('Export completed without a download URL');
  }

  if (!notifyMiniProgramDownload(downloadUrl)) {
    triggerDownload(downloadUrl, downloadPayload?.filename || 'exported_document.pdf');
  }
};

const fullOcrWithBackend = async (tab, progressText) => {
  await assertBackendCapability({
    document: tab,
    capability: 'ocrFull',
    label: 'Full OCR'
  });
  await ensureBackendDocument(tab, () => {
    if (progressText) progressText.innerText = '正在上传 PDF...';
  });

  if (progressText) progressText.innerText = '正在创建后端 OCR 任务...';
  const jobPayload = await createOcrJob(tab.documentId, buildOcrPayload(tab));
  const jobId = jobPayload?.jobId || jobPayload?.id;

  let resultPayload = jobPayload;
  if (jobId) {
    if (progressText) progressText.innerText = '后端 OCR 处理中...';
    resultPayload = await waitForJob(jobId, { intervalMs: 1500, timeoutMs: 600000 });
  }

  const resultDocument = resultPayload?.document || {};
  const ocrDocumentId = resultDocument?.documentId ||
    resultDocument?.id ||
    resultPayload?.resultDocumentId ||
    resultPayload?.ocrDocumentId ||
    resultPayload?.exportedDocumentId ||
    resultPayload?.documentId ||
    tab.documentId;
  let readUrl = getReadableUrl(resultPayload) || getDownloadUrl(resultPayload);
  if (!readUrl && ocrDocumentId) {
    readUrl = getReadableUrl(await getDocument(ocrDocumentId));
  }
  if (!readUrl) {
    throw new Error('OCR completed without a readable PDF URL');
  }

  if (progressText) progressText.innerText = '正在加载 OCR 结果...';
  let resolvedResultMetadata = { ...resultPayload, ...resultDocument };
  if (ocrDocumentId) {
    try {
      resolvedResultMetadata = {
        ...resolvedResultMetadata,
        ...(await getDocument(ocrDocumentId))
      };
    } catch (metadataErr) {
      if (ocrDocumentId !== tab.documentId) throw metadataErr;
      console.warn('[OCR] Failed to refresh current document metadata:', metadataErr);
    }
  }
  const newPdfBytes = await fetchPdfBytes(readUrl);
  tab.bytes = newPdfBytes;
  const resultContentVersion = resolvedResultMetadata?.contentVersion || resolvedResultMetadata?.bytesId;
  if (!resultContentVersion) {
    throw new Error('OCR result metadata is missing contentVersion; refusing to bind result bytes to a stale document revision.');
  }
  applyDocumentMetadataToSession(tab, { ...resolvedResultMetadata, documentId: ocrDocumentId });
  await renderPdfFromBytes(newPdfBytes, tab.bytesId);
  if (window.saveHistoryState) window.saveHistoryState('Backend OCR');
};

const runRegionOcrWithBackend = async ({ tab, pageNum, left, top, width, height, wrapper }) => {
  await assertBackendCapability({
    document: tab,
    capability: 'ocrRegion',
    label: 'Region OCR'
  });
  await ensureBackendDocument(tab);

  const viewport = wrapper.__pdfViewport || (await pdfState.currentPdfDocument.getPage(pageNum)).getViewport({ scale: 1.5 });
  const [pdfX1, pdfY1] = viewport.convertToPdfPoint(left, top);
  const [pdfX2, pdfY2] = viewport.convertToPdfPoint(left + width, top + height);
  const rectPdf = {
    x1: Math.min(pdfX1, pdfX2),
    y1: Math.min(pdfY1, pdfY2),
    x2: Math.max(pdfX1, pdfX2),
    y2: Math.max(pdfY1, pdfY2)
  };

  const jobPayload = await createOcrJob(tab.documentId, buildOcrPayload(tab, {
    scope: 'region',
    pageNum,
    rectPdf,
    rectViewport: {
      x: left,
      y: top,
      width,
      height,
      viewportWidth: wrapper.clientWidth,
      viewportHeight: wrapper.clientHeight,
      scale: viewport.scale
    }
  }));
  const jobId = jobPayload?.jobId || jobPayload?.id;
  const resultPayload = jobId ? await waitForJob(jobId, { intervalMs: 1000, timeoutMs: 120000 }) : jobPayload;
  const text = getOcrText(resultPayload);
  if (!text) {
    throw new Error('OCR completed without recognized text');
  }
  return text;
};

export const exportPdf = async () => {
  console.log('[Export] Export button clicked');
  
  if (!pdfState.currentPdfBytes) {
    console.warn('[Export] currentPdfBytes is empty, aborting export');
    return;
  }
  
  try {
    console.log('[Export] Starting export process...');
    const exportBtn = document.getElementById('export-btn');
    if (exportBtn) exportBtn.innerText = '导出中...';
    
    // 把 annotations 应用到 pdf-lib
    const currentTab = getCurrentTab();
    // Explicit offline mode bypasses the backend path and uses the local
    // experiment below. Production sessions always take the backend path.
    if (currentTab && !currentTab.offlineExperimentalVersion && !isOfflineExperimentMode()) {
      await exportPdfWithBackend(currentTab);
      if (window.showToast) window.showToast('后端导出任务已完成');
      return;
    }

    if (!isOfflineExperimentMode()) {
      throw new Error('Export requires an active backend document session.');
    }

    console.log('[Export] Loading PDF into pdf-lib...');
    const pdfDoc = await PDFDocument.load(pdfState.currentPdfBytes, { ignoreEncryption: true });
    const pages = pdfDoc.getPages();
    
    console.log(`[Export] Applying ${pdfState.annotations.length} annotations...`);
    for (const ann of pdfState.annotations) {
      const page = pages[ann.pageNum - 1];
      const pdfjsPage = await pdfState.currentPdfDocument.getPage(ann.pageNum);
      const viewport = pdfjsPage.getViewport({ scale: 1.5 }); // Matches canvas scale
      
      if (ann.type === 'brush') {
        if (!ann.points || ann.points.length === 0) continue;
        
        const color = hexToPdfRgb(ann.color) || rgb(1, 0, 0);
        // Transform the thickness scale (approximate by horizontal scale)
        const thickness = (ann.size || 2) * (page.getSize().width / viewport.width);
        
        for (let i = 1; i < ann.points.length; i++) {
          const [x1, y1] = viewport.convertToPdfPoint(ann.points[i-1].x, ann.points[i-1].y);
          const [x2, y2] = viewport.convertToPdfPoint(ann.points[i].x, ann.points[i].y);
          page.drawLine({
            start: { x: x1, y: y1 },
            end: { x: x2, y: y2 },
            thickness: thickness,
            color: color,
          });
        }
        
      } else if (ann.type === 'highlight') {
        if (!ann.rect || ann.rect.length < 4) continue;
        const [x1, y1, x2, y2] = ann.rect;
        const color = hexToPdfRgb(ann.color) || rgb(1, 1, 0);
        
        const [pdfX1, pdfY1] = viewport.convertToPdfPoint(x1, y1); // top-left
        const [pdfX2, pdfY2] = viewport.convertToPdfPoint(x2, y2); // bottom-right
        
        page.drawRectangle({
          x: Math.min(pdfX1, pdfX2),
          y: Math.min(pdfY1, pdfY2), // pdfY starts from bottom
          width: Math.abs(pdfX2 - pdfX1),
          height: Math.abs(pdfY1 - pdfY2),
          color: color,
          opacity: 0.4,
          blendMode: BlendMode.Multiply, // Standard blending
        });
        
      } else if (ann.type === 'underline') {
        if (!ann.rect || ann.rect.length < 4) continue;
        const [x1, y1, x2, y2] = ann.rect;
        const color = hexToPdfRgb(ann.color) || rgb(0, 0, 1);
        
        const [pdfX1, pdfY] = viewport.convertToPdfPoint(x1, y2 + 2); // underline is slightly below the rect bottom
        const [pdfX2] = viewport.convertToPdfPoint(x2, y2 + 2);
        const thickness = (ann.size || 1.5) * (page.getSize().width / viewport.width);
        
        page.drawLine({
          start: { x: pdfX1, y: pdfY },
          end: { x: pdfX2, y: pdfY },
          thickness: thickness,
          color: color,
        });
      }
    }
    
    const form = pdfDoc.getForm();
    
    // Embed fonts for bold/italic support
    const fontNormal = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontItalic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
    const fontBoldItalic = await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique);
    
    for (const field of pdfState.formFieldsData) {
      let tf, cb;
      
      const applyFieldStyles = (fObj) => {
        try {
          const widgets = fObj.acroField.getWidgets();
          widgets.forEach(w => {
            const mk = w.getOrCreateAppearanceCharacteristics();
            if (field.hasBg && field.bgColor) {
              const c = hexToPdfRgb(field.bgColor);
              mk.setBackgroundColor([c.red, c.green, c.blue]);
            } else {
              mk.dict.delete(PDFName.of('BG'));
            }
            
            if (field.hasBorder && field.borderColor) {
              const c = hexToPdfRgb(field.borderColor);
              mk.setBorderColor([c.red, c.green, c.blue]);
              const bs = w.getOrCreateBorderStyle();
              bs.setWidth(1);
            } else {
              mk.dict.delete(PDFName.of('BC'));
              const bs = w.getBorderStyle();
              if (bs) bs.setWidth(0);
            }
          });
          
          if (field.type === 'text') {
            fObj.updateAppearances(fontNormal);
          } else if (field.type === 'checkbox') {
            fObj.updateAppearances();
          }
        } catch(e) {
          console.warn('[Export] Could not apply some styles to form field:', e);
        }
      };

      if (field.isNew) {
        if (field.type === 'text') {
          tf = form.createTextField(field.id);
          const textColor = field.color ? hexToPdfRgb(field.color) : rgb(0,0,0);
          
          const pdfjsPage = await pdfState.currentPdfDocument.getPage(field.pageNum);
          const viewport = pdfjsPage.getViewport({ scale: 1.5 });
          const [pdfX, pdfY] = viewport.convertToPdfPoint(field.x, field.y + field.height);
          const [pdfX2, pdfY2] = viewport.convertToPdfPoint(field.x + field.width, field.y);
          
          tf.addToPage(pages[field.pageNum - 1], {
            x: Math.min(pdfX, pdfX2),
            y: Math.min(pdfY, pdfY2),
            width: Math.abs(pdfX2 - pdfX),
            height: Math.abs(pdfY2 - pdfY),
            textColor: textColor
          });
          
          try {
            tf.setText(field.value);
          } catch (e) {
            // Filter non-WinAnsi characters if setting text fails
            const asciiText = field.value.replace(/[^\x00-\x7F]/g, '');
            if (asciiText) {
              tf.setText(asciiText);
            }
          }
          
          if (field.fontSize) tf.setFontSize(field.fontSize);
          try {
             if (field.description && tf.acroField) {
                 tf.acroField.setAlternativeText(field.description);
             }
          } catch(e) {}
          applyFieldStyles(tf);
        } else if (field.type === 'checkbox') {
          cb = form.createCheckBox(field.id);
          
          const pdfjsPage = await pdfState.currentPdfDocument.getPage(field.pageNum);
          const viewport = pdfjsPage.getViewport({ scale: 1.5 });
          const [pdfX, pdfY] = viewport.convertToPdfPoint(field.x, field.y + field.height);
          const [pdfX2, pdfY2] = viewport.convertToPdfPoint(field.x + field.width, field.y);
          
          cb.addToPage(pages[field.pageNum - 1], {
            x: Math.min(pdfX, pdfX2),
            y: Math.min(pdfY, pdfY2),
            width: Math.abs(pdfX2 - pdfX),
            height: Math.abs(pdfY2 - pdfY)
          });
          if (field.value === 'Yes') cb.check();
          applyFieldStyles(cb);
        }
      } else {
        if (field.type === 'text') {
          try {
            tf = form.getTextField(field.id);
            try {
              tf.setText(field.value);
            } catch (e) {
              const asciiText = field.value.replace(/[^\x00-\x7F]/g, '');
              if (asciiText) {
                tf.setText(asciiText);
              }
            }
            if (field.fontSize) tf.setFontSize(field.fontSize);
            if (field.color) {
              const c = hexToPdfRgb(field.color);
              if (c) {
                const da = tf.acroField.getDefaultAppearance() || '';
                const newDa = da.replace(/[\d.]+(?:\s+[\d.]+){0,3}\s+(rg|g|k|RG|G|K)\b/g, '').trim();
                tf.acroField.setDefaultAppearance(`${newDa} ${c.red} ${c.green} ${c.blue} rg`);
              }
            }
            applyFieldStyles(tf);
          } catch(e){}
        } else if (field.type === 'checkbox') {
          try {
            cb = form.getCheckBox(field.id);
            if (field.value === 'Yes') cb.check(); else cb.uncheck();
            applyFieldStyles(cb);
          } catch(e){}
        }
      }
    }

    // Write Edit Areas to PDF
    for (const area of pdfState.editAreasData) {
      const page = pages[area.pageNum - 1];
      
      // 1. Draw whiteout mask if it was created from OCR/Edit
      if (area.originalPdfX !== undefined) {
        // Calculate correctly scaled bounds using viewport transform
        const pdfjsPage = await pdfState.currentPdfDocument.getPage(area.pageNum);
        const viewport = pdfjsPage.getViewport({ scale: 1.5 });
        
        // originalX/Y are coordinates on the 1.5x scaled DOM canvas, starting from top-left
        // We need to convert them to PDF coordinates starting from bottom-left
        const [maskX, maskY] = viewport.convertToPdfPoint(area.originalX, area.originalY + area.height);
        const [maskX2, maskY2] = viewport.convertToPdfPoint(area.originalX + area.width, area.originalY);
        
        page.drawRectangle({
          x: Math.min(maskX, maskX2),
          y: Math.min(maskY, maskY2),
          width: Math.abs(maskX2 - maskX), 
          height: Math.abs(maskY2 - maskY),
          color: rgb(1, 1, 1), 
        });
      }
      
      const pdfjsPage = await pdfState.currentPdfDocument.getPage(area.pageNum);
      const viewport = pdfjsPage.getViewport({ scale: 1.5 });
      
      const [pdfX, pdfY] = viewport.convertToPdfPoint(area.x, area.y + area.height);
      const [pdfX2, pdfY2] = viewport.convertToPdfPoint(area.x + area.width, area.y);
      const exactPdfW = Math.abs(pdfX2 - pdfX);
      const exactPdfH = Math.abs(pdfY2 - pdfY);

      // 2. Draw background and border
      if (area.hasBg || area.hasBorder) {
        const rectOptions = {
          x: Math.min(pdfX, pdfX2),
          y: Math.min(pdfY, pdfY2),
          width: exactPdfW,
          height: exactPdfH,
        };
        if (area.hasBg && area.bgColor) rectOptions.color = hexToPdfRgb(area.bgColor);
        if (area.hasBorder && area.borderColor) {
          rectOptions.borderColor = hexToPdfRgb(area.borderColor);
          rectOptions.borderWidth = 1;
        }
        page.drawRectangle(rectOptions);
      }

      if (!area.text) continue;

      let r = 0, g = 0, b = 0;
      if (area.color) {
        r = parseInt(area.color.slice(1,3), 16) / 255 || 0;
        g = parseInt(area.color.slice(3,5), 16) / 255 || 0;
        b = parseInt(area.color.slice(5,7), 16) / 255 || 0;
      }
      
      let chosenFont = fontNormal;
      if (area.isBold && area.isItalic) chosenFont = fontBoldItalic;
      else if (area.isBold) chosenFont = fontBold;
      else if (area.isItalic) chosenFont = fontItalic;
      
      let maxWidth = exactPdfW - 2.66;
      if (maxWidth < 1) maxWidth = undefined; // Avoid invalid or negative maxWidth

      const textOptions = {
        x: Math.min(pdfX, pdfX2) + 1.33, 
        y: Math.min(pdfY, pdfY2) + exactPdfH - area.fontSize - 1.33, 
        size: area.fontSize || 14,
        font: chosenFont,
        color: rgb(r, g, b),
        lineHeight: (area.fontSize || 14) * 1.2,
      };
      if (maxWidth) textOptions.maxWidth = maxWidth;

      try {
        page.drawText(area.text, textOptions);
      } catch (e) {
        const asciiText = area.text.replace(/[^\x00-\x7F]/g, '');
        if (asciiText) {
          page.drawText(asciiText, textOptions);
        }
      }
      
      // Draw underline if needed
      if (area.isUnderline) {
        let textWidth = exactPdfW - 2.66; // Fallback width
        try {
          textWidth = chosenFont.widthOfTextAtSize(area.text || '', area.fontSize || 14);
        } catch(e) {
          // If font doesn't support the characters, fallback to full width or estimated width
          textWidth = (area.text || '').length * (area.fontSize || 14) * 0.8;
        }
        
        const underlineY = textOptions.y - 2;
        page.drawLine({
          start: { x: textOptions.x, y: underlineY },
          end: { x: textOptions.x + Math.min(textWidth, exactPdfW - 2.66), y: underlineY },
          thickness: 1,
          color: rgb(r, g, b)
        });
      }
    }
    
    console.log('[Export] All annotations and forms applied, saving PDF bytes...');
    const pdfBytes = await pdfDoc.save();
    if (currentTab) markOfflineExperimentalVersion(currentTab);
    if (window.showToast) {
      window.showToast('离线实验导出已生成：结果仅为本地版本，不能作为后端文档结果。');
    }
    const localExportFilename = 'offline-experimental-export.pdf';
    
    console.log('[Export] PDF saved. Checking environment...');
    
    try {
      if (window.showSaveFilePicker) {
        console.log('[Export] Using showSaveFilePicker API...');
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: localExportFilename,
            types: [{
              description: 'PDF Document',
              accept: {'application/pdf': ['.pdf']},
            }],
          });
          const writable = await handle.createWritable();
          await writable.write(pdfBytes);
          await writable.close();
          console.log('[Export] File saved successfully via File System Access API.');
        } catch (savePickerErr) {
          if (savePickerErr.name === 'AbortError') {
            console.log('[Export] User aborted the save file picker.');
            throw savePickerErr; // Abort export cleanly
          } else if (savePickerErr.name === 'SecurityError' || savePickerErr.message.includes('Cross origin')) {
            console.warn('[Export] showSaveFilePicker blocked by iframe/sandbox policy. Falling back to direct download...');
            // Fallback immediately
            const blob = new Blob([pdfBytes], { type: 'application/pdf' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = localExportFilename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          } else {
            throw savePickerErr;
          }
        }
      } else {
        console.log('[Export] showSaveFilePicker not supported. Initiating direct download fallback...');
        const blob = new Blob([pdfBytes], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = localExportFilename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (saveErr) {
      if (saveErr.name === 'AbortError') {
        console.log('[Export] Export process was aborted.');
      } else {
        console.error('[Export] Save operation failed:', saveErr);
        throw saveErr;
      }
    }
    
    console.log('[Export] Export process finished successfully.');
  } catch (err) {
    console.error('[Export] Export failed:', err);
    alert('导出失败: ' + err.message);
  } finally {
    const exportBtn = document.getElementById('export-btn');
    if (exportBtn) exportBtn.innerText = '导出';
  }
};
