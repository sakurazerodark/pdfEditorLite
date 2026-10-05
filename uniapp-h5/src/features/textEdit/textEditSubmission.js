import { markRaw } from 'vue';

export const createTextEditSubmission = ({
  pdfState,
  nativeTextEditState,
  nativeTextEditDebug,
  stopNativeTextEditTrace,
  clearTextRangeIndicators,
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
}) => {
  let finishingEdit = null;
  let flushingBatch = null;

  const flushPendingTextEditsInternal = async (tab) => {
    const batch = tab ? pendingTextEdits.get(tab.id) : null;
    if (!batch || !batch.operations.length) return null;
    nativeTextEditState.pending = true;
    const sourceDocumentId = tab.documentId;
    const loading = document.getElementById('loading');
    if (loading) {
      loading.innerText = '正在一次性保存文字修改...';
      loading.style.display = 'block';
    }
    try {
      await assertBackendReady();
      await ensureBackendDocument(tab);
      const accepted = await submitDocumentTextEdits(tab.documentId, {
        sourceRevision: batch.sourceRevision,
        contentVersion: batch.contentVersion,
        layoutVersion: batch.layoutVersion,
        requestId: createRequestId('text-edit-batch'),
        operations: batch.operations
      });
      nativeTextEditDebug('finish:stage', { stage: 'submit-job', durationMs: 0, totalMs: 0 });
      const completed = accepted?.jobId
        ? await waitForJob(accepted.jobId, { intervalMs: 50, maxIntervalMs: 500, backoffFactor: 1.5 })
        : accepted;
      nativeTextEditDebug('finish:stage', { stage: 'wait-for-job', durationMs: 0, totalMs: 0 });
      if (!completed?.resultDocumentId) throw new Error(completed?.error || 'The text edit batch did not return a result document.');
      const resultDocumentId = completed.resultDocumentId;
      const documentMetadata = completed.document || await getDocument(resultDocumentId);
      const resultBytes = await fetchPdfBytes(completed.readUrl || documentMetadata.readUrl || completed.downloadUrl);
      nativeTextEditDebug('finish:stage', { stage: 'download-result', durationMs: 0, totalMs: 0 });
      tab.bytes = markRaw(resultBytes);
      applyDocumentMetadataToSession(tab, { ...documentMetadata, documentId: resultDocumentId });
      const priorityPageNums = [...new Set(batch.operations.map(operation => Number(operation.pageNum)).filter(Boolean))];
      textLayoutCache.clear();
      pendingTextEdits.delete(tab.id);
      await renderPdfFromBytes(resultBytes, tab.bytesId, { priorityPageNums });
      nativeTextEditDebug('finish:stage', { stage: 'render-result', durationMs: 0, totalMs: 0 });
      nativeTextEditDebug('finish:rendered', { documentId: tab.documentId, contentVersion: tab.contentVersion, pageCount: pdfState.numPages, operationCount: batch.operations.length });
      const fontStyle = completed.textStyle;
      const warnings = [...(completed.warnings || [])];
      if (fontStyle?.fontSubstituted && !warnings.some(message => message.includes('已替换为默认字体'))) {
        warnings.push(`原字体 ${fontStyle.sourceFont || '未知'} 无法复用，已替换为默认字体 ${fontStyle.fontName}；字号保持 ${fontStyle.fontSize} pt。${fontStyle.reason || ''}`);
      }
      const fontLabel = fontStyle ? `字体：${fontStyle.fontName}，字号：${fontStyle.fontSize} pt。` : '';
      const warning = warnings.join(' ');
      nativeTextEditDebug('finish:font-selected', { textStyle: fontStyle || null, fontProfile: completed.fontProfile || null });
      if (window.showToast) window.showToast(`文字已替换（批量 ${batch.operations.length} 项）。${fontLabel}${warning}`, 7000);
      if (window.saveHistoryState) window.saveHistoryState('Replace PDF text batch');
      nativeTextEditDebug('batch:flushed', {
        sourceDocumentId,
        resultDocumentId,
        operationCount: batch.operations.length,
        bytesLength: resultBytes.byteLength
      });
      return completed;
    } catch (error) {
      clearTimeout(batch.flushTimer);
      for (const preview of batch.previewElements?.values?.() || []) {
        if (preview.element?.isConnected) preview.element.textContent = preview.originalText;
      }
      const message = error?.code === 'replacement_overflow'
        ? `ASCII 字符也有宽度限制。请缩短文字，不能覆盖邻近内容或越过页边界。${error.message || ''}`
        : error?.message || '请重新加载文本后重试';
      if (window.showToast) window.showToast(`文字替换失败：${message}`, 7000);
      nativeTextEditDebug('finish:error', { message: error?.message || String(error), name: error?.name || null, errorCode: error?.code || error?.errorCode || null });
      try {
        await renderPdfFromBytes(tab.bytes, tab.bytesId);
      } catch (renderError) {
        nativeTextEditDebug('batch:rollback-render-failed', { message: renderError?.message || String(renderError) });
      }
      throw error;
    } finally {
      nativeTextEditState.pending = false;
      if (loading) loading.style.display = 'none';
    }
  };

  const finishNativeTextInlineEditInternal = async (element, commit, reason = 'unspecified') => {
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
    const restoreEditingElement = () => {
      const snapshot = nativeTextEditState.editingSnapshot;
      if (!snapshot || snapshot.element !== element || !element.isConnected) {
        nativeTextEditState.editingSnapshot = null;
        return;
      }
      if (snapshot.style === null) element.removeAttribute('style');
      else element.setAttribute('style', snapshot.style);
      if (snapshot.title === null) element.removeAttribute('title');
      else element.setAttribute('title', snapshot.title);
      nativeTextEditState.editingSnapshot = null;
    };
    const pendingSourceMinWidth = nativeTextEditState.editingSnapshot?.sourceMinWidth || 0;
    const applyPendingSourceWidth = () => {
      if (element.isConnected && element.classList.contains('text-run-pending-preview') && pendingSourceMinWidth > 0) {
        element.style.minWidth = `${Math.max(parseFloat(element.style.minWidth) || 0, pendingSourceMinWidth)}px`;
      }
    };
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
      restoreEditingElement();
      removeLineOverlay();
      clearTextRangeIndicators(`finish:cancel:${reason}`);
      return;
    }
  
    const replacementText = element.textContent || '';
    if (!replacementText.trim() || replacementText === run.text) {
      const noChangeReason = !replacementText.trim() ? 'empty-replacement' : 'unchanged-text';
      nativeTextEditDebug('finish:no-change', { reason: noChangeReason, replacementText, sourceText: run.text });
      element.textContent = originalText;
      restoreEditingElement();
      removeLineOverlay();
      clearTextRangeIndicators(`finish:${noChangeReason}`);
      if (window.showToast) window.showToast(noChangeReason === 'empty-replacement' ? '替换文字为空，未提交修改。' : '文本没有变化，未提交修改。', 4000);
      return;
    }
    const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
    if (!tab) {
      nativeTextEditDebug('finish:abort', { reason: 'active-tab-missing' });
      restoreEditingElement();
      removeLineOverlay();
      clearTextRangeIndicators('finish:active-tab-missing');
      return;
    }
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
    let preservePendingPreviewStyle = false;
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
      const operation = {
        operationId: createRequestId('text-op'),
        op: 'replace',
        spanId: run.id,
        pageNum: run.pageNum,
        lineId: run.lineId,
        spanIds: run.spanIds,
        expectedText: run.sourceText || run.text,
        expectedTextHash: run.sourceTextHash || run.textHash,
        replacementText,
        fontProfile: run.fontProfile || undefined,
        mode,
        allowHorizontalExpansion: mode === 'fixed-line'
      };
      element.textContent = replacementText;
      element.classList.add('text-run-pending-preview');
      element.closest('.text-layer')?.classList.add('has-pending-text-preview');
      applyPendingSourceWidth();
      const sourceVisualWidth = nativeTextEditState.editingSnapshot?.sourceVisualWidth || 0;
      const previewVisualWidth = element.getBoundingClientRect().width;
      if (Number.isFinite(run.pdfW) && run.pdfW > 0 && sourceVisualWidth > 0 && previewVisualWidth > 0) {
        operation.previewPdfW = run.pdfW * previewVisualWidth / sourceVisualWidth;
      }
      queuePendingTextEdit(tab, {
        previewElement: element,
        originalText,
        sourceRevision: layout.sourceRevision,
        contentVersion: layout.contentVersion,
        layoutVersion: layout.layoutVersion,
        operation
      });
      nativeTextEditDebug('finish:queued', { documentId: tab.documentId, operation });
      preservePendingPreviewStyle = element.dataset.nativeTextLineOverlay === 'true';
      if (loading) loading.innerText = '已加入待保存文字修改';
      const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      if (window.showToast) window.showToast(`文字修改已加入待保存队列（${elapsedSeconds} 秒后可继续编辑，导出时一次性写入 PDF）。`, 5000);
    } catch (error) {
      nativeTextEditDebug('finish:error', { message: error?.message || String(error), name: error?.name || null, errorCode: error?.code || error?.errorCode || null });
      element.textContent = originalText;
      restoreEditingElement();
      removeLineOverlay();
      clearTextRangeIndicators('finish:error');
      console.error('[Text edit] Replacement failed:', error);
      const message = error.code === 'replacement_overflow'
        ? `文字超出可安全编辑的范围；ASCII 字符也有宽度限制。请缩短文字，不能覆盖邻近内容或越过页边界。${error.message || ''}`
        : error.message || '请重新加载文本后重试';
      if (window.showToast) window.showToast(`文字替换失败：${message}`, 7000);
    } finally {
      if (preservePendingPreviewStyle) nativeTextEditState.editingSnapshot = null;
      else {
        restoreEditingElement();
        applyPendingSourceWidth();
      }
      nativeTextEditState.pending = false;
      nativeTextEditDebug('finish:done', { runId: run.id, elementConnected: Boolean(element?.isConnected), totalMs: Math.round(performance.now() - startedAt) });
      if (loading) loading.style.display = 'none';
    }
  };

  const finishNativeTextInlineEdit = (...args) => {
    if (finishingEdit) return finishingEdit;
    finishingEdit = finishNativeTextInlineEditInternal(...args).finally(() => {
      finishingEdit = null;
    });
    return finishingEdit;
  };

  const flushPendingTextEdits = async (tab) => {
    if (finishingEdit) await finishingEdit;
    if (flushingBatch) return flushingBatch;
    if (nativeTextEditState.editingElement) {
      throw new Error('请先按 Enter 确认当前文字编辑，再执行此操作。');
    }
    flushingBatch = flushPendingTextEditsInternal(tab).finally(() => {
      flushingBatch = null;
    });
    return flushingBatch;
  };

  return { finishNativeTextInlineEdit, flushPendingTextEdits };
};
