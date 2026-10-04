const API_BASE_URL = import.meta.env.VITE_PDF_API_BASE_URL || 'http://localhost:8000';
const BACKEND_HEALTH_CACHE_MS = 5000;

let lastHealthyAt = 0;
let lastHealthPayload = null;

const toUrl = (path) => `${API_BASE_URL}${path}`;

const parseJsonResponse = async (response) => {
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const detail = data?.detail;
    const message = data?.message || (typeof detail === 'string' ? detail : detail?.message) || response.statusText;
    const error = new Error(message || `Request failed (${response.status})`);
    if (detail && typeof detail === 'object') error.code = detail.code;
    error.status = response.status;
    throw error;
  }
  return data;
};

export const getApiBaseUrl = () => API_BASE_URL;

export const checkBackendHealth = async () => {
  const response = await fetch(toUrl('/health'));
  const payload = await parseJsonResponse(response);
  lastHealthPayload = payload;
  return payload;
};

export const assertBackendReady = async ({ force = false } = {}) => {
  if (!force && Date.now() - lastHealthyAt < BACKEND_HEALTH_CACHE_MS) {
    return lastHealthPayload || true;
  }

  try {
    const payload = await checkBackendHealth();
    lastHealthyAt = Date.now();
    return payload || true;
  } catch (err) {
    throw new Error(`PDF backend is not reachable at ${API_BASE_URL}. Start pdf-service and check VITE_PDF_API_BASE_URL.`);
  }
};

export const getDocument = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}`));
  return parseJsonResponse(response);
};

/**
 * Read the source PDF text layer for selection and future native text edits.
 * The service currently returns spans for positioning only and explicitly
 * advertises replacementSupported=false; callers must not treat these as
 * editable overlays.
 */
export const getDocumentText = async (documentId, page = null) => {
  const query = Number.isInteger(page) && page > 0 ? `?page=${page}` : '';
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/text${query}`));
  return parseJsonResponse(response);
};

/**
 * Fetch the versioned text layout used by the native text editor. Layout
 * responses are deliberately separate from the legacy text extraction
 * endpoint so callers can validate a snapshot before submitting edits.
 */
export const getDocumentTextLayout = async (documentId, page = null, { mode = 'runs' } = {}) => {
  const params = new URLSearchParams();
  if (Number.isInteger(page) && page > 0) params.set('page', String(page));
  if (mode) params.set('mode', mode);
  const query = params.toString() ? `?${params.toString()}` : '';
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/text-layout${query}`));
  return parseJsonResponse(response);
};

/** Submit native text operations. The backend may return an async job or an
 * immediate result; callers should inspect the returned payload accordingly. */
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

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

/**
 * Keep the mutable tab session in sync with the metadata used for capability
 * negotiation. This also prevents a result document from inheriting stale
 * revisions or capabilities from its source document.
 */
export const applyDocumentMetadataToSession = (session, metadata) => {
  if (!session || !metadata) return session;
  const documentId = getDocumentId(metadata);
  if (documentId) session.documentId = documentId;
  const contentVersion = getDocumentContentVersion(metadata);
  if (contentVersion !== null && contentVersion !== undefined) {
    session.contentVersion = contentVersion;
    session.bytesId = contentVersion;
  }
  const sourceRevision = getDocumentRevision(metadata);
  if (sourceRevision !== null && sourceRevision !== undefined) session.sourceRevision = sourceRevision;
  if (hasOwn(metadata, 'draftRevision')) session.draftRevision = metadata.draftRevision;
  if (hasOwn(metadata, 'capabilities')) session.capabilities = getDocumentCapabilities(metadata);
  if (metadata.name || metadata.fileName) session.name = metadata.name || metadata.fileName;
  return session;
};

const capabilityLabel = (capability, label) => label || ({
  ocr: 'OCR',
  export: 'PDF 导出',
  pageOperations: '页面操作',
  draft: '草稿'
}[capability] || capability);

/**
 * Verify both service health and the active document's advertised capability
 * before submitting a backend task. An explicit false or an omitted value is
 * treated as unavailable so the UI cannot silently switch to another engine.
 */
export const assertBackendCapability = async ({
  document = null,
  documentId = null,
  capability,
  label = null,
  refreshDocument = true
} = {}) => {
  if (!capability) throw new Error('A backend capability name is required');
  const health = await assertBackendReady();
  let metadata = document;
  let documentCapabilities = getDocumentCapabilities(metadata);
  const resolvedDocumentId = documentId || getDocumentId(document);

  // Tabs created by older sessions may not have capabilities. Refresh once so
  // the decision is based on the document contract rather than stale UI state.
  if (refreshDocument && resolvedDocumentId && !hasOwn(documentCapabilities, capability)) {
    metadata = await getDocument(resolvedDocumentId);
    documentCapabilities = getDocumentCapabilities(metadata);
    if (document && metadata) applyDocumentMetadataToSession(document, metadata);
  }

  const healthCapabilities = getDocumentCapabilities(health);
  const advertised = hasOwn(documentCapabilities, capability)
    ? documentCapabilities[capability]
    : healthCapabilities[capability];
  if (advertised !== true) {
    const error = new Error(`${capabilityLabel(capability, label)} is unavailable in the current PDF backend. Please retry later or contact the administrator.`);
    error.code = 'BACKEND_CAPABILITY_UNAVAILABLE';
    error.capability = capability;
    throw error;
  }

  return {
    metadata,
    capabilities: { ...healthCapabilities, ...documentCapabilities }
  };
};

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

export const createExportJob = async (documentId, draft) => {
  const payload = {
    ...(draft || {}),
    requestId: draft?.requestId || createRequestId('export')
  };
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/export`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return parseJsonResponse(response);
};

export const createOcrJob = async (documentId, payload = {}) => {
  const requestPayload = {
    ...payload,
    requestId: payload?.requestId || createRequestId('ocr')
  };
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}/ocr`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestPayload)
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

export const waitForJob = async (jobId, { intervalMs = 1000, timeoutMs = 120000, maxIntervalMs = intervalMs, backoffFactor = 1 } = {}) => {
  const startedAt = Date.now();
  let nextIntervalMs = intervalMs;

  while (Date.now() - startedAt < timeoutMs) {
    const job = await getJob(jobId);
    const status = String(job?.status || '').toLowerCase();

    if (['succeeded', 'success', 'completed', 'done'].includes(status)) {
      return job;
    }
    if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) {
      const error = new Error(job?.message || job?.error || 'Export job failed');
      error.code = job?.errorCode || null;
      throw error;
    }

    const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
    await new Promise(resolve => setTimeout(resolve, Math.min(nextIntervalMs, remainingMs)));
    nextIntervalMs = Math.min(maxIntervalMs, nextIntervalMs * backoffFactor);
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
