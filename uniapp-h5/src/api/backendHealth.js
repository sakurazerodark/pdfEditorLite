import { parseJsonResponse, toUrl, getApiBaseUrl } from './backendClient.js';

const BACKEND_HEALTH_CACHE_MS = 5000;

let lastHealthyAt = 0;
let lastHealthPayload = null;
let pendingHealthCheck = null;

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

  if (pendingHealthCheck) return pendingHealthCheck;

  pendingHealthCheck = (async () => {
    try {
      const payload = await checkBackendHealth();
      lastHealthyAt = Date.now();
      return payload || true;
    } catch (err) {
      throw new Error(`PDF backend is not reachable at ${getApiBaseUrl()}. Start pdf-service and check VITE_PDF_API_BASE_URL.`);
    }
  })();

  try {
    return await pendingHealthCheck;
  } finally {
    pendingHealthCheck = null;
  }
};
