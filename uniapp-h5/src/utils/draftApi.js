const API_BASE_URL = import.meta.env.VITE_PDF_API_BASE_URL || 'http://localhost:8000';

const parseResponse = async (response) => {
  const text = await response.text();
  const payload = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(payload?.detail || payload?.message || response.statusText || 'Draft request failed');
  }
  return payload;
};

const draftUrl = (path) => `${API_BASE_URL}${path}`;

export const listBackendDrafts = async ({ query = '', offset = 0, limit = 50 } = {}) => {
  const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
  if (query.trim()) params.set('q', query.trim());
  const response = await fetch(draftUrl(`/drafts?${params.toString()}`));
  return parseResponse(response);
};

export const getBackendDraft = async (documentId) => {
  const response = await fetch(draftUrl(`/documents/${encodeURIComponent(documentId)}/draft`));
  if (response.status === 404 || response.status === 204) return null;
  return parseResponse(response);
};

export const deleteBackendDraft = async (documentId) => {
  const response = await fetch(draftUrl(`/drafts/${encodeURIComponent(documentId)}`), { method: 'DELETE' });
  return parseResponse(response);
};

export const deleteBackendDrafts = async (documentIds) => {
  const response = await fetch(draftUrl('/drafts/bulk-delete'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ documentIds })
  });
  return parseResponse(response);
};

export const fetchBackendDocumentForDraft = async (documentId) => {
  const metadataResponse = await fetch(draftUrl(`/documents/${encodeURIComponent(documentId)}`));
  const metadata = await parseResponse(metadataResponse);
  const fileResponse = await fetch(draftUrl(`/documents/${encodeURIComponent(documentId)}/file`));
  if (!fileResponse.ok) throw new Error(fileResponse.statusText || 'Failed to download source PDF');
  return { metadata, bytes: new Uint8Array(await fileResponse.arrayBuffer()) };
};
