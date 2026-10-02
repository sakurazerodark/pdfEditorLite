import {
  assertBackendCapability,
  createRequestId,
  fetchPdfBytes,
  getApiBaseUrl,
  getReadableUrl,
  waitForJob
} from './backendApi.js';

const readOperationResponse = async (response) => {
  const raw = await response.text();
  const payload = raw ? JSON.parse(raw) : null;
  if (!response.ok) {
    throw new Error(payload?.detail || payload?.message || response.statusText || 'Page operation failed');
  }
  return payload;
};

const getResultDocumentBytes = async (document) => {
  const url = getReadableUrl(document);
  if (!url) throw new Error('Page operation result is missing a readable URL');
  return fetchPdfBytes(url);
};

export const runPageOperation = async (documentId, payload) => {
  if (!documentId) throw new Error('A backend document is required for page operations');
  await assertBackendCapability({
    documentId,
    capability: 'pageOperations',
    label: 'Page operations'
  });

  const requestPayload = {
    ...(payload || {}),
    requestId: payload?.requestId || createRequestId('page-operation')
  };

  const response = await fetch(
    `${getApiBaseUrl()}/documents/${encodeURIComponent(documentId)}/page-operations`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestPayload)
    }
  );
  const accepted = await readOperationResponse(response);
  const jobId = accepted?.jobId || accepted?.id;
  const result = jobId ? await waitForJob(jobId) : accepted;

  const document = result?.document || (result?.documentId ? {
    documentId: result.documentId,
    readUrl: result.readUrl,
    downloadUrl: result.downloadUrl
  } : null);
  if (!document) throw new Error('Page operation completed without a result document');

  const bytes = await getResultDocumentBytes(document);
  let splitBytes = null;
  if (result?.splitDocument) {
    splitBytes = await getResultDocumentBytes(result.splitDocument);
  } else if (result?.splitDocumentId && result?.splitReadUrl) {
    splitBytes = await getResultDocumentBytes({
      documentId: result.splitDocumentId,
      readUrl: result.splitReadUrl,
      downloadUrl: result.splitDownloadUrl
    });
  }

  return { ...result, document, bytes, splitBytes };
};
