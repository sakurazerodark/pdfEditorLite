export const createBackendOcrController = ({
  pdfState,
  assertBackendCapability,
  ensureBackendDocument,
  createOcrJob,
  buildOcrPayload,
  waitForJob,
  getReadableUrl,
  getDownloadUrl,
  getDocument,
  fetchPdfBytes,
  applyDocumentMetadataToSession,
  renderPdfFromBytes,
  getOcrText
}) => {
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

  return { fullOcrWithBackend, runRegionOcrWithBackend };
};
