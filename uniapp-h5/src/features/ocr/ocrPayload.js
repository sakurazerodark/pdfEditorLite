export const createOcrPayloadBuilder = ({
  pdfState,
  cloneJson,
  createRequestId
}) => {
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

  return { buildOcrPayload, getOcrText, showOcrResult };
};
