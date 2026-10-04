import { describeTextEditNode, observeNativeTextEdit } from '../../utils/nativeTextEditDiagnostics.js';

export const createTextEditTrace = ({
  pdfState,
  pdfRenderState,
  nativeTextEditState
}) => {
  const isNativeTextEditDebugEnabled = () => globalThis.window?.__PDF_TEXT_EDIT_DEBUG__ !== false;
  let nativeTextEditTrace = null;
  let nativeTextEditLogSequence = 0;
  let nativeTextEditPointerTraceCleanup = null;
  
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
        renderSessionId: pdfRenderState.renderSessionId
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
  
  const getNativeTextEditTrace = () => nativeTextEditTrace;
  const cleanupNativeTextPointerTrace = () => nativeTextEditPointerTraceCleanup?.();

  return { nativeTextEditDebug, setupNativeTextEditPointerTrace, stopNativeTextEditTrace, startNativeTextEditTrace, getNativeTextEditTrace, cleanupNativeTextPointerTrace };
};
