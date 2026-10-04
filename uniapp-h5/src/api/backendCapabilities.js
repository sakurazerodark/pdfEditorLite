import { assertBackendReady } from './backendHealth.js';
import { getDocument } from './documentApi.js';
import { getDocumentCapabilities, getDocumentId, applyDocumentMetadataToSession } from './documentMetadata.js';

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);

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
