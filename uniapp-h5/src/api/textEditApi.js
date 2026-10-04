import { parseJsonResponse, toUrl } from './backendClient.js';
import { createRequestId } from './requestIds.js';

export const getDocumentText = async (documentId, page = null) => {
  const query = Number.isInteger(page) && page > 0 ? `?page=${page}` : '';
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/text${query}`));
  return parseJsonResponse(response);
};

export const getDocumentTextLayout = async (documentId, page = null, { mode = 'runs' } = {}) => {
  const params = new URLSearchParams();
  if (Number.isInteger(page) && page > 0) params.set('page', String(page));
  if (mode) params.set('mode', mode);
  const query = params.toString() ? `?${params.toString()}` : '';
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/text-layout${query}`));
  return parseJsonResponse(response);
};

export const submitDocumentTextEdits = async (documentId, payload = {}) => {
  const requestPayload = {
    ...payload,
    requestId: payload?.requestId || createRequestId('text-edit'),
    operations: (payload.operations || []).map(operation => ({
      ...operation,
      pageNum: operation.pageNum ?? null,
      allowHorizontalExpansion: operation.mode === 'fixed-line' && operation.allowHorizontalExpansion === true
    }))
  };
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/text-edits`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestPayload)
  });
  return parseJsonResponse(response);
};
