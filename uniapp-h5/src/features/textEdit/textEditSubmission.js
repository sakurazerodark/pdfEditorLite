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
  getTextLayoutForTab,
  submitDocumentTextEdits,
  createRequestId,
  waitForJob,
  getDocument,
  fetchPdfBytes,
  applyDocumentMetadataToSession,
  renderPdfFromBytes
}) => {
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
          fontProfile: run.fontProfile || undefined,
          mode,
          allowHorizontalExpansion: mode === 'fixed-line'
        }]
      });
      reportStage('submit-job');
      nativeTextEditDebug('finish:job-accepted', { jobId: accepted?.jobId || null, response: accepted });
      if (loading) loading.innerText = '正在等待后端替换文本...';
      const completed = accepted?.jobId ? await waitForJob(accepted.jobId, { intervalMs: 50, maxIntervalMs: 500, backoffFactor: 1.5 }) : accepted;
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
      const fontProfile = completed.fontProfile;
      const warnings = [...(completed.warnings || [])];
      if (fontStyle?.fontSubstituted && !warnings.some(message => message.includes('已替换为默认字体'))) {
        warnings.push(`原字体 ${fontStyle.sourceFont || '未知'} 无法复用，已替换为默认字体 ${fontStyle.fontName}；字号保持 ${fontStyle.fontSize} pt。${fontStyle.reason || ''}`);
      }
      const warning = warnings.join(' ');
      const fontLabel = fontStyle ? `字体：${fontStyle.fontName}，字号：${fontStyle.fontSize} pt。` : '';
      nativeTextEditDebug('finish:font-selected', { textStyle: fontStyle || null, fontProfile: fontProfile || null });
      const modeLabel = mode === 'native-content-stream' ? '原生内容流编辑' : '单行视觉重绘';
      const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      if (window.showToast) window.showToast(`文字已替换（耗时 ${elapsedSeconds} 秒）。实际模式：${modeLabel}。${fontLabel}${mode === 'fixed-line' ? '该模式不会原位改写 PDF 内容流。' : ''}${warning}`, 7000);
    } catch (error) {
      nativeTextEditDebug('finish:error', { message: error?.message || String(error), name: error?.name || null, errorCode: error?.code || null });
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
      restoreEditingElement();
      nativeTextEditState.pending = false;
      nativeTextEditDebug('finish:done', { runId: run.id, elementConnected: Boolean(element?.isConnected), totalMs: Math.round(performance.now() - startedAt) });
      if (loading) loading.style.display = 'none';
    }
  };

  return { finishNativeTextInlineEdit };
};
