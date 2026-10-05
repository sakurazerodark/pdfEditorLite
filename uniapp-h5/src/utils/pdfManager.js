import { triggerDownload, notifyMiniProgramDownload } from './downloadDelivery.js';
import { createOcrWorker } from '../features/ocr/ocrWorker.js';
import { createToolController } from '../features/tools/toolController.js';
import { createExportWorkflowController } from '../features/export/exportWorkflowController.js';
import { isOfflineExperimentMode, markOfflineExperimentalVersion } from '../features/export/offlineExportController.js';
import { createFormDragController } from '../features/forms/formDragController.js';
import { createFormEditorController } from '../features/forms/formEditorController.js';
import { createFormPropertiesController } from '../features/forms/formPropertiesController.js';
import { createBoxSelectionController } from '../features/selection/boxSelectionController.js';
import { createOcrController } from '../features/ocr/ocrController.js';
import { createDocumentSessionController } from '../features/documents/documentSessionController.js';
import { createOverlayRefreshController } from '../features/forms/overlayRefreshController.js';
import { pdfState, pdfDocRef } from './pdfState.js';
import { markRaw } from 'vue';
import { createPdfTab } from './pdfRuntimeStore.js';
import { createTextEditController } from '../features/textEdit/textEditController.js';
import { nextRenderSessionId, pdfRenderState } from './pdfRenderState.js';
import { createOverlayRenderer } from './pdfOverlayRenderer.js';
import { createPdfRenderController } from '../features/rendering/pdfRenderController.js';
import { createPdfDocumentLoader } from '../features/rendering/pdfDocumentLoader.js';
import { createExportController } from '../features/export/exportController.js';
import { createPageOperationsController } from '../features/pageOperations/pageOperationsController.js';
import { createAnnotationController } from '../features/annotations/annotationController.js';
import { createOfflineExportController } from '../features/export/offlineExportController.js';
import {
  getBoxEventCoords,
  getBoxPdfRect
} from './pdfCoordinates.js';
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

let globalZIndexCounter = 100;
const annotationController = createAnnotationController({
  pdfState,
  nextZIndex: () => ++globalZIndexCounter,
  ensureZIndex: (value) => {
    globalZIndexCounter = Math.max(globalZIndexCounter, value);
  }
});
const nativeTextEditController = createTextEditController({
  pdfState,
  pdfRenderState,
  ensureBackendDocument: (...args) => ensureBackendDocument(...args),
  renderPdfFromBytes: (...args) => renderPdfFromBytes(...args),
  assertBackendCapability,
  assertBackendReady,
  applyDocumentMetadataToSession,
  createRequestId,
  fetchPdfBytes,
  getDocument,
  getDocumentTextLayout,
  submitDocumentTextEdits,
  waitForJob
});
const {
  beforePageRelease,
  afterPageRelease,
  restorePendingTextPreviews,
  flushPendingTextEdits,
  handleNativeTextPointerDown,
  handleNativeTextPointerMove,
  handleNativeTextPointerUp
} = nativeTextEditController;
export const toggleNativeTextEdit = (e) => nativeTextEditController.toggleNativeTextEdit(e);

const cloneJson = (value) => JSON.parse(JSON.stringify(value || []));

const getCurrentTab = () => pdfState.tabs.find(f => f.id === pdfState.activeTabId) || null;

const offlineExportController = createOfflineExportController({
  pdfState,
  getCurrentTab
});

const exportController = createExportController({
  pdfState,
  cloneJson,
  createRequestId,
  assertBackendCapability,
  assertBackendReady,
  applyDocumentMetadataToSession,
  createExportJob,
  createOcrJob,
  fetchPdfBytes,
  getDocument,
  getDocumentCapabilities,
  getDocumentContentVersion,
  getDocumentDownload,
  getDocumentId,
  getDocumentRevision,
  getDownloadUrl,
  getReadableUrl,
  triggerDownload,
  notifyMiniProgramDownload,
  renderPdfFromBytes: (...args) => renderPdfFromBytes(...args),
  uploadDocument,
  waitForJob
});

const {
  showOcrResult,
  ensureBackendDocument,
  exportPdfWithBackend,
  fullOcrWithBackend,
  runRegionOcrWithBackend
} = exportController;

const pageOperationsController = createPageOperationsController({
  pdfState,
  pdfDocRef,
  createPdfTab,
  markRaw,
  ensureBackendDocument,
  renderPdfFromBytes: (...args) => renderPdfFromBytes(...args),
  flushPendingTextEdits,
  uploadDocument,
  getDocumentId
});

const updatePdfBoxMetrics = (data, wrapper) => {
  if (!data || !wrapper) return data;
  Object.assign(data, getBoxPdfRect(wrapper, data));
  return data;
};

const formDragController = createFormDragController({
  updatePdfBoxMetrics,
  nextZIndex: () => ++globalZIndexCounter,
  currentZIndex: () => globalZIndexCounter
});
export const { bringToFront, setupDragAndResize } = formDragController;
export const {
  handleBoxMouseDown,
  handleBoxMouseMove,
  handleBoxMouseUp
} = createBoxSelectionController({
  pdfState,
  pdfDocRef,
  getBoxEventCoords,
  getBoxPdfRect,
  createOcrWorker,
  getCurrentTab,
  runRegionOcrWithBackend,
  isOfflineExperimentMode,
  showOcrResult
});
export const {
  toggleEditArea,
  addTextField,
  addCheckbox,
  showFormList,
  editCopy,
  editCut,
  editPaste,
  editDelete
} = createFormEditorController({
  pdfState,
  updatePdfBoxMetrics
});
export const { saveFormProp, saveEditProp } = createFormPropertiesController({});
export const {
  toggleOcrMode,
  fullOcr
} = createOcrController({
  pdfState,
  getCurrentTab,
  fullOcrWithBackend,
  isOfflineExperimentMode,
  markOfflineExperimentalVersion,
  createOcrWorker,
  renderPdfFromBytes: (...args) => renderPdfFromBytes(...args)
});
export const {
  updateAndRender,
  openBackendDocument,
  renderPdfFromBase64
} = createDocumentSessionController({
  pdfState,
  pdfDocRef,
  createPdfTab,
  markRaw,
  assertBackendReady,
  getDocument,
  getReadableUrl,
  fetchPdfBytes,
  getDocumentDraft,
  getDocumentRevision,
  getDocumentContentVersion,
  getDocumentCapabilities,
  renderPdfFromBytes: (...args) => renderPdfFromBytes(...args)
});
const overlayRefreshController = createOverlayRefreshController({
  pdfState,
  renderSingleAnnotationToDOM: (...args) => renderSingleAnnotationToDOM(...args)
});
const {
  redrawAllOverlays,
  redrawPageOverlays
} = overlayRefreshController;
export { redrawAllOverlays };

createOverlayRenderer({
  nextZIndex: () => ++globalZIndexCounter,
  ensureZIndex: (value) => {
    globalZIndexCounter = Math.max(globalZIndexCounter, value);
  },
  setupDragAndResize
});

export const { clearActiveState, setActiveTool } = createToolController({ pdfState });

const pageRenderController = createPdfRenderController({
  pdfState,
  pdfRenderState,
  setupAnnotationLayer: (...args) => setupAnnotationLayer(...args),
  redrawAllOverlays: (...args) => redrawAllOverlays(...args),
  redrawPageOverlays: (...args) => redrawPageOverlays(...args),
  beforePageRelease,
  afterPageRelease,
  restorePendingTextPreviews,
  flushPendingTextEdits,
  handleNativeTextPointerDown,
  handleNativeTextPointerMove,
  handleNativeTextPointerUp
});

export const setupPageObserver = (...args) => pageRenderController.setupPageObserver(...args);
export const teardownPageObserver = (...args) => pageRenderController.teardownPageObserver(...args);
window.setupPageObserver = setupPageObserver;

if (typeof document !== 'undefined') {
  document.addEventListener('mousedown', clearActiveState);
  document.addEventListener('touchstart', clearActiveState, { passive: true });
}

export const setupAnnotationLayer = (...args) => annotationController.setupAnnotationLayer(...args);
export const renderSingleAnnotationToDOM = (...args) => annotationController.renderSingleAnnotationToDOM(...args);

const renderDocument = createPdfDocumentLoader({
  pdfState,
  pdfDocRef,
  releaseAllPageRenders: pageRenderController.releaseAllPageRenders,
  nextRenderSessionId,
  createPageShell: pageRenderController.createPageShell,
  setupVirtualPageRendering: pageRenderController.setupVirtualPageRendering,
  renderPageIntoWrapper: pageRenderController.renderPageIntoWrapper,
  setActiveTool: (...args) => setActiveTool(...args)
});
export const renderPdfFromBytes = (...args) => renderDocument(...args);

export const {
  insertPage,
  confirmInsertPage,
  deletePage,
  confirmDeletePage,
  rotatePage,
  cropPage,
  reorderPage,
  confirmReorderPage,
  mergeFiles,
  handleMergeFileSelect,
  splitPage,
  confirmSplitPage
} = pageOperationsController;

export { hexToPdfRgb } from '../features/export/offlineExportController.js';

export const {
  exportPdf,
  rerenderPdf
} = createExportWorkflowController({
  pdfState,
  getCurrentTab,
  flushPendingTextEdits,
  renderPdfFromBytes: (...args) => renderPdfFromBytes(...args),
  exportPdfWithBackend,
  exportPdfOffline: offlineExportController.exportPdfOffline
});

export { flushPendingTextEdits };
