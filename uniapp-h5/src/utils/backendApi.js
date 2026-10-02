const API_BASE_URL = import.meta.env.VITE_PDF_API_BASE_URL || 'http://localhost:8000';
const BACKEND_HEALTH_CACHE_MS = 5000;

let lastHealthyAt = 0;

const toUrl = (path) => `${API_BASE_URL}${path}`;

const parseJsonResponse = async (response) => {
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const message = data?.message || data?.detail || response.statusText;
    throw new Error(message);
  }
  return data;
};

export const getApiBaseUrl = () => API_BASE_URL;

export const checkBackendHealth = async () => {
  const response = await fetch(toUrl('/health'));
  return parseJsonResponse(response);
};

export const assertBackendReady = async ({ force = false } = {}) => {
  if (!force && Date.now() - lastHealthyAt < BACKEND_HEALTH_CACHE_MS) {
    return true;
  }

  try {
    await checkBackendHealth();
    lastHealthyAt = Date.now();
    return true;
  } catch (err) {
    throw new Error(`PDF backend is not reachable at ${API_BASE_URL}. Start pdf-service and check VITE_PDF_API_BASE_URL.`);
  }
};

export const getDocument = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}`));
  return parseJsonResponse(response);
};

export const fetchPdfBytes = async (url) => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(response.statusText || 'Failed to fetch PDF bytes');
  }
  return new Uint8Array(await response.arrayBuffer());
};

export const getDocumentId = (document) => (
  document?.id ||
  document?.documentId ||
  document?.fileId ||
  null
);

// Normalize aliases returned by older and newer document API responses.
export const getDocumentRevision = (document) => (
  document?.sourceRevision || document?.revision || document?.version || null
);

export const getDocumentContentVersion = (document) => (
  document?.contentVersion || document?.bytesId || document?.revision || document?.version || null
);

export const getDocumentCapabilities = (document) => (
  document?.capabilities && typeof document.capabilities === 'object' ? document.capabilities : {}
);

export const createRequestId = (prefix = 'pdf') => {
  const random = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
  return `${prefix}-${Date.now()}-${random}`;
};

export const uploadDocument = async (bytes, fileName = 'document.pdf') => {
  const formData = new FormData();
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes], { type: 'application/pdf' });
  formData.append('file', blob, fileName);
  formData.append('fileName', fileName);

  const response = await fetch(toUrl('/documents'), {
    method: 'POST',
    body: formData
  });
  return parseJsonResponse(response);
};

export const saveDocumentDraft = async (documentId, draft) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/draft`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft)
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

export const createExportJob = async (documentId, draft) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/export`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft)
  });
  return parseJsonResponse(response);
};

export const createOcrJob = async (documentId, payload = {}) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/ocr`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return parseJsonResponse(response);
};

export const getJob = async (jobId) => {
  const response = await fetch(toUrl(`/jobs/${encodeURIComponent(jobId)}`));
  return parseJsonResponse(response);
};

export const getDocumentDownload = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/download`));
  return parseJsonResponse(response);
};

export const waitForJob = async (jobId, { intervalMs = 1000, timeoutMs = 120000 } = {}) => {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const job = await getJob(jobId);
    const status = String(job?.status || '').toLowerCase();

    if (['succeeded', 'success', 'completed', 'done'].includes(status)) {
      return job;
    }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
      throw new Error(job?.message || job?.error || 'Export job failed');
    }

    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  throw new Error('Export job timed out');
};

export const getReadableUrl = (document) => (
  document?.readUrl ||
  document?.signedReadUrl ||
  document?.url ||
  document?.downloadUrl ||
  document?.fileUrl ||
  null
);

export const getDownloadUrl = (payload) => (
  payload?.downloadUrl ||
  payload?.url ||
  payload?.signedDownloadUrl ||
  null
);
