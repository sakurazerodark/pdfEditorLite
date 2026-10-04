import { parseJsonResponse, toUrl } from './backendClient.js';

export const getDocument = async (documentId) => {
  const response = await fetch(toUrl(`/documents/${encodeURIComponent(documentId)}`));
  return parseJsonResponse(response);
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
