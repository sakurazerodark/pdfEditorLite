import { parseJsonResponse, toUrl } from './backendClient.js';
import { createRequestId } from './requestIds.js';

export const saveDocumentDraft = async (documentId, draft) => {
  const payload = {
    ...(draft || {}),
    requestId: draft?.requestId || createRequestId('draft')
  };
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/draft`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return parseJsonResponse(response);
};

export const getDocumentDraft = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/draft`));
  if (response.status === 404 || response.status === 204) {
    return null;
  }
  return parseJsonResponse(response);
};

export const listDocumentDrafts = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/drafts`));
  if (response.status === 404 || response.status === 204) {
    return { documentId, drafts: [], hasDraft: false };
  }
  return parseJsonResponse(response);
};

export const deleteDocumentDraft = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/draft`), {
    method: 'DELETE'
  });
  if (response.status === 404 || response.status === 204) {
    return null;
  }
  return parseJsonResponse(response);
};
