const API_BASE_URL = import.meta.env.VITE_PDF_API_BASE_URL || 'http://localhost:8000';

export const toUrl = (path) => `${API_BASE_URL}${path}`;

export const getApiBaseUrl = () => API_BASE_URL;

export const parseJsonResponse = async (response) => {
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

export const fetchPdfBytes = async (url) => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(response.statusText || 'Failed to fetch PDF bytes');
  }
  return new Uint8Array(await response.arrayBuffer());
};
