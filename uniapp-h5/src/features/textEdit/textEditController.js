import { createTextEditTrace } from './textEditTrace.js';
import { createTextEditSubmission } from './textEditSubmission.js';
import { createInlineTextEditor } from './inlineTextEditor.js';
import { flattenTextLayoutRuns, normalizedText, getPointerPointInLayer, getRunMatchDistance, rangeTextSpans, getRunRangeDistance, updateNativeSelectionBoxElement, createNativeLineEditTarget, getRunSpan } from './textSelectionGeometry.js';
import { describeTextEditNode } from '../../utils/nativeTextEditDiagnostics.js';
import { getRunViewportRect, getRunsViewportRect, normalizeSelectionBox } from '../../utils/pdfCoordinates.js';

export const createTextEditController = ({
  pdfState,
  pdfRenderState,
  ensureBackendDocument,
  renderPdfFromBytes,
  assertBackendCapability,
  assertBackendReady,
  applyDocumentMetadataToSession,
  createRequestId,
  fetchPdfBytes,
  getDocument,
  getDocumentTextLayout,
  submitDocumentTextEdits,
  waitForJob
}) => {
  const MAX_PENDING_TEXT_OPERATIONS = 64;
  // Text layout snapshots are keyed by backend document revision. They stay
  // outside Vue state because they can be large and are only a render cache.
  const textLayoutCache = new Map();
  const pendingTextEdits = new Map();
  const nativeTextEditState = {
    selectedRun: null,
    selectedMode: null,
    pending: false,
    resolving: false,
    selectionBox: null,
    selectionCandidate: null,
    editingElement: null,
    originalText: null,
    editingSnapshot: null
  };

  const disconnectNativeTextCandidateObserver = (candidate = nativeTextEditState.selectionCandidate) => {
    candidate?.observer?.disconnect?.();
  };

  const nativeTextRangeHandlers = new WeakMap();
  const { nativeTextEditDebug, setupNativeTextEditPointerTrace, stopNativeTextEditTrace, startNativeTextEditTrace, getNativeTextEditTrace, cleanupNativeTextPointerTrace } = createTextEditTrace({
    pdfState,
    pdfRenderState,
    nativeTextEditState
  });

  const decoratePendingLayout = (layout, tab) => {
    const batch = pendingTextEdits.get(tab.id);
    if (!batch?.operations.length) return layout;
    const operations = new Map(batch.operations.map(operation => [operation.spanId, operation]));
    const decorateRun = (run) => {
      const operation = operations.get(run.id);
      if (!operation) return;
      run.sourceText = operation.expectedText;
      run.sourceTextHash = operation.expectedTextHash;
      run.text = operation.replacementText;
      if (Number.isFinite(operation.previewPdfW) && operation.previewPdfW > 0) {
        run.pdfW = operation.previewPdfW;
      }
    };
    (layout.pages || []).forEach(page => {
      (page.blocks || []).forEach(block => {
        (block.lines || []).forEach(line => {
          (line.runs || []).forEach(decorateRun);
          if (line.editTarget) decorateRun(line.editTarget);
        });
      });
    });
    return layout;
  };

  const getTextLayoutForTab = async (tab, pageNum) => {
    const cacheKey = `${tab.documentId}:${tab.contentVersion || tab.bytesId || ''}:${pageNum}`;
    if (!textLayoutCache.has(cacheKey)) {
      const layout = await getDocumentTextLayout(tab.documentId, pageNum, { mode: 'chars' });
      textLayoutCache.set(cacheKey, layout);
    }
    return decoratePendingLayout(textLayoutCache.get(cacheKey), tab);
  };

  const copyPendingPreviewStyle = (target, source, previewElement) => {
    const sourceStyle = source ? getComputedStyle(source) : null;
    const previewStyle = previewElement?.style;
    for (const property of ['fontFamily', 'fontWeight', 'fontStyle', 'fontSize', 'lineHeight', 'color', 'letterSpacing']) {
      const value = previewStyle?.[property] || sourceStyle?.[property];
      if (value) target.style[property] = value;
    }
  };

  const restorePendingTextPreviews = async (pageNum, textLayer, viewport) => {
    const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
    const batch = tab ? pendingTextEdits.get(tab.id) : null;
    const operations = batch?.operations.filter(operation => operation.pageNum === pageNum) || [];
    if (!operations.length) return 0;

    try {
      const layout = await getTextLayoutForTab(tab, pageNum);
      const pageLayout = (layout.pages || []).find(page => page.pageNum === pageNum);
      const lines = (pageLayout?.blocks || []).flatMap(block => block.lines || []);
      const runs = flattenTextLayoutRuns({ pages: pageLayout ? [pageLayout] : [] });
      let restored = 0;
      for (const operation of operations) {
        const preview = batch.previewElements.get(operation.spanId);
        const directRun = runs.find(run => run.id === operation.spanId);
        if (directRun) {
          const sourceRun = { ...directRun, text: operation.expectedText };
          const span = getRunSpan(sourceRun, textLayer, viewport);
          if (!span) continue;
          const sourceRect = span.getBoundingClientRect();
          const sourceTransform = getComputedStyle(span).transform;
          const sourceScaleX = sourceTransform && sourceTransform !== 'none'
            ? Math.abs(Number(sourceTransform.match(/^matrix\(([-\d.]+)/)?.[1]) || 1)
            : 1;
          const sourceMinWidth = sourceRect.width / sourceScaleX;
          span.textContent = operation.replacementText;
          span.classList.add('text-run-pending-preview');
          span.dataset.pendingTextEdit = 'true';
          textLayer.classList.add('has-pending-text-preview');
          if (sourceMinWidth > 0) span.style.minWidth = `${Math.max(parseFloat(span.style.minWidth) || 0, sourceMinWidth)}px`;
          copyPendingPreviewStyle(span, span, preview?.element);
          restored += 1;
          continue;
        }

        const line = lines.find(item => item.id === operation.lineId);
        if (!line?.runs?.length) continue;
        const sourceRuns = line.runs.map(run => ({ ...run }));
        const sourceSpan = getRunSpan(sourceRuns[0], textLayer, viewport);
        const overlay = createNativeLineEditTarget(sourceRuns, textLayer, viewport);
        if (!overlay) continue;
        overlay.textContent = operation.replacementText;
        overlay.classList.add('text-run-pending-preview');
        overlay.dataset.pendingTextEdit = 'true';
        textLayer.classList.add('has-pending-text-preview');
        overlay.style.minWidth = overlay.style.width;
        overlay.style.width = 'max-content';
        copyPendingPreviewStyle(overlay, sourceSpan, preview?.element);
        restored += 1;
      }
      if (restored) nativeTextEditDebug('pending:previews-restored', { pageNum, count: restored });
      return restored;
    } catch (error) {
      nativeTextEditDebug('pending:previews-restore-failed', { pageNum, message: error?.message || String(error) });
      return 0;
    }
  };

  let flushPendingTextEdits = null;

  const queuePendingTextEdit = (tab, { previewElement, originalText, sourceRevision, contentVersion, layoutVersion, operation }) => {
    const batch = pendingTextEdits.get(tab.id) || {
      sourceRevision,
      contentVersion,
      layoutVersion,
      operations: [],
      previewElements: new Map()
    };
    const existing = batch.operations.find(item => item.spanId === operation.spanId);
    batch.previewElements.set(operation.spanId, { element: previewElement, originalText });
    if (existing) {
      if (operation.replacementText === existing.expectedText) {
        batch.operations = batch.operations.filter(item => item !== existing);
      } else {
        existing.replacementText = operation.replacementText;
        existing.previewPdfW = operation.previewPdfW;
      }
    } else if (operation.replacementText !== operation.expectedText) {
      batch.operations.push(operation);
    }
    if (!batch.operations.length) {
      clearTimeout(batch.flushTimer);
      pendingTextEdits.delete(tab.id);
      textLayoutCache.clear();
      return;
    }
    pendingTextEdits.set(tab.id, batch);
    if (batch.operations.length >= MAX_PENDING_TEXT_OPERATIONS) {
      clearTimeout(batch.flushTimer);
      queueMicrotask(() => flushPendingTextEdits?.(tab).catch(error => {
        console.error(`[Text edit] Pending batch flush failed: ${error?.message || error}`);
        if (window.showToast) window.showToast(`Text batch save failed: ${error?.message || error}`, 7000);
      }));
    }
  };

  const textEditSubmission = createTextEditSubmission({
    pdfState,
    nativeTextEditState,
    nativeTextEditDebug,
    stopNativeTextEditTrace,
    clearTextRangeIndicators: (...args) => clearTextRangeIndicators(...args),
    assertBackendReady,
    ensureBackendDocument,
    assertBackendCapability,
    textLayoutCache,
    pendingTextEdits,
    queuePendingTextEdit,
    getTextLayoutForTab,
    submitDocumentTextEdits,
    createRequestId,
    waitForJob,
    getDocument,
    fetchPdfBytes,
    applyDocumentMetadataToSession,
    renderPdfFromBytes
  });
  const { finishNativeTextInlineEdit } = textEditSubmission;
  flushPendingTextEdits = textEditSubmission.flushPendingTextEdits;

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

  const { beginNativeTextInlineEdit } = createInlineTextEditor({
    nativeTextEditState,
    createNativeLineEditTarget: (...args) => createNativeLineEditTarget(...args),
    getRunSpan: (...args) => getRunSpan(...args),
    nativeTextEditDebug,
    disconnectNativeTextCandidateObserver,
    startNativeTextEditTrace,
    getNativeTextEditTrace,
    finishNativeTextInlineEdit
  });

  const disableNativeTextEditMode = (reason = 'mode-disabled') => {
    const editingElement = nativeTextEditState.editingElement;
    if (editingElement) void finishNativeTextInlineEdit(editingElement, false, reason);
    const selectionBox = nativeTextEditState.selectionBox;
    selectionBox?.textLayer?.releasePointerCapture?.(selectionBox.pointerId);
    selectionBox?.element?.remove?.();
    nativeTextEditState.selectionBox = null;
    const candidate = nativeTextEditState.selectionCandidate;
    if (candidate?.target?.dataset.nativeTextLineOverlay === 'true') candidate.target.remove();
    disconnectNativeTextCandidateObserver(candidate);
    nativeTextEditState.selectionCandidate = null;
    nativeTextEditState.resolving = false;
    cleanupNativeTextPointerTrace();
    stopNativeTextEditTrace(reason);
    clearTextRangeIndicators(reason);
    window.nativeTextEditEnabled = false;
    document.querySelectorAll('.text-layer').forEach(layer => {
      layer.classList.remove('native-text-edit');
    });
  };

  const handleNativeTextEditModeKeyDown = (event) => {
    const isEscape = event.key === 'Escape' || event.key === 'Esc' || event.code === 'Escape' || event.keyCode === 27;
    if (!isEscape || !window.nativeTextEditEnabled || nativeTextEditState.pending || nativeTextEditState.editingElement) return;
    event.preventDefault();
    event.stopPropagation();
    nativeTextEditDebug('mode:escape', { isComposing: event.isComposing, keyCode: event.keyCode });
    disableNativeTextEditMode('escape-mode');
    const button = document.getElementById('btn-native-text-edit');
    button?.classList.remove('active');
  };

  if (typeof document !== 'undefined') document.addEventListener('keydown', handleNativeTextEditModeKeyDown);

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

  const toggleNativeTextEdit = (e) => {
    window.nativeTextEditEnabled = !window.nativeTextEditEnabled;
    nativeTextEditDebug('mode:toggle', { enabled: window.nativeTextEditEnabled });
    if (!window.nativeTextEditEnabled) {
      disableNativeTextEditMode('mode-disabled');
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

  const beforePageRelease = (wrapper, pageNum, renderStatus) => {
    const releasesTrace = wrapper.contains(getNativeTextEditTrace()?.target || null);
    if (wrapper.contains(nativeTextEditState.editingElement) || wrapper.contains(nativeTextEditState.selectionCandidate?.target || null)) {
      nativeTextEditDebug('render:release-edit-page', {
        pageNum,
        renderStatus,
        stack: new Error('Page render released during text edit').stack
      });
    }
    return releasesTrace;
  };

  const afterPageRelease = (releasesTrace) => {
    if (releasesTrace) {
      getNativeTextEditTrace().snapshot('after-page-release');
      stopNativeTextEditTrace('page-released');
    }
  };

  return { beforePageRelease, afterPageRelease, handleNativeTextPointerDown, handleNativeTextPointerMove, handleNativeTextPointerUp, toggleNativeTextEdit, flushPendingTextEdits, restorePendingTextPreviews };
};
