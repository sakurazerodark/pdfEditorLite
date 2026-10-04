import { parseJsonResponse, toUrl } from './backendClient.js';
import { createRequestId } from './requestIds.js';

const pendingJobPolls = new Map();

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

const waitForJobInternal = async (
  jobId,
  { intervalMs = 1000, timeoutMs = 120000, maxIntervalMs = intervalMs, backoffFactor = 1 } = {}
) => {
  const startedAt = Date.now();
  let nextIntervalMs = intervalMs;

  while (Date.now() - startedAt < timeoutMs) {
    const job = await getJob(jobId);
    const status = String(job?.status || '').toLowerCase();

    if (['succeeded', 'success', 'completed', 'done'].includes(status)) return job;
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

export const waitForJob = (jobId, options = {}) => {
  const key = String(jobId || '');
  if (!key) return waitForJobInternal(jobId, options);

  const pending = pendingJobPolls.get(key);
  if (pending) return pending;

  const request = waitForJobInternal(jobId, options);
  pendingJobPolls.set(key, request);
  const clearPending = () => {
    if (pendingJobPolls.get(key) === request) pendingJobPolls.delete(key);
  };
  request.then(clearPending, clearPending);
  return request;
};
