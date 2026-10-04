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
