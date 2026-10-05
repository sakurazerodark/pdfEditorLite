export const createInlineTextEditor = ({
  nativeTextEditState,
  createNativeLineEditTarget,
  getRunSpan,
  nativeTextEditDebug,
  disconnectNativeTextCandidateObserver,
  startNativeTextEditTrace,
  getNativeTextEditTrace,
  finishNativeTextInlineEdit
}) => {
  const beginNativeTextInlineEdit = (target, run, mode) => {
    const sourceTarget = target;
    const textLayer = target.closest('.text-layer');
    const viewport = target.closest('.page-wrapper')?.__pdfViewport;
    const shouldUseOverlay = target.dataset.nativeTextLineOverlay !== 'true' && (run.spanIds || []).length > 1;
    if (shouldUseOverlay) {
      target = createNativeLineEditTarget([run], textLayer, viewport);
      if (!target) return;
    }
    const isOverlay = target.dataset.nativeTextLineOverlay === 'true';
    const sourceStyle = sourceTarget.tagName === 'SPAN' ? getComputedStyle(sourceTarget) : null;
    const previewFamily = run.fontProfile?.previewFamily || sourceStyle?.fontFamily || 'Arial, Helvetica, sans-serif';
    const sourceTransformScaleX = sourceStyle?.transform && sourceStyle.transform !== 'none'
      ? Math.abs(Number(sourceStyle.transform.match(/^matrix\(([-\d.]+)/)?.[1]) || 1)
      : 1;
    nativeTextEditState.editingSnapshot = {
      element: target,
      style: target.getAttribute('style'),
      title: target.getAttribute('title'),
      sourceVisualWidth: sourceTarget.tagName === 'SPAN'
        ? sourceTarget.getBoundingClientRect().width
        : 0,
      sourceMinWidth: sourceTarget.tagName === 'SPAN'
        ? sourceTarget.getBoundingClientRect().width / sourceTransformScaleX
        : 0
    };
    if (isOverlay) {
      target.textContent = run.text;
      target.style.minWidth = target.style.width;
      target.style.width = 'max-content';
      const originalSpan = sourceTarget.tagName === 'SPAN' ? sourceTarget : getRunSpan(run, textLayer, viewport);
      const originalStyle = originalSpan ? getComputedStyle(originalSpan) : null;
      target.style.fontFamily = run.fontProfile?.previewFamily || originalStyle?.fontFamily || previewFamily;
      target.style.fontWeight = originalStyle?.fontWeight || 'normal';
      target.style.fontStyle = originalStyle?.fontStyle || 'normal';
      if (!Number(run.fontSize) && originalStyle) target.style.fontSize = originalStyle.fontSize;
      target.style.minWidth = `${Math.max(parseFloat(target.style.minWidth) || 0, target.scrollWidth)}px`;
      target.title = `原字体：${run.font || '未知/混合字体'}；字号：${run.fontSize || '未知'} pt。无法复用时后端会明确提示默认字体替换。`;
    } else {
      target.style.fontFamily = previewFamily;
      target.style.minWidth = `${Math.max(target.offsetWidth || target.getBoundingClientRect().width, 1)}px`;
    }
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
      getNativeTextEditTrace()?.snapshot('before-deferred-focus');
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
      getNativeTextEditTrace()?.snapshot('after-deferred-focus');
      nativeTextEditDebug('edit:focused', {
        activeElement: document.activeElement === target,
        targetConnected: Boolean(target.isConnected),
        targetRect: target.getBoundingClientRect().toJSON(),
        text: target.textContent
      });
    });
  };
  
  const handleNativeTextEditKeyDown = (target, event) => {
    const isEscape = event.key === 'Escape' || event.key === 'Esc' || event.code === 'Escape' || event.keyCode === 27;
    if (!isEscape && (event.isComposing || event.keyCode === 229)) {
      if (event.key === 'Enter') {
        nativeTextEditDebug('edit:composition-key-ignored', { key: event.key, isComposing: event.isComposing, keyCode: event.keyCode });
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      void finishNativeTextInlineEdit(target, true, 'enter-key');
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      void finishNativeTextInlineEdit(target, false, 'escape-key');
    }
  };

  return { beginNativeTextInlineEdit };
};
