export const createBackendDocumentSession = ({
  pdfState,
  assertBackendReady,
  uploadDocument,
  getDocumentId,
  getDocumentContentVersion,
  getDocumentRevision,
  getDocumentCapabilities
}) => {
  const ensureBackendDocument = async (tab, onUploadStart = null) => {
    if (!tab) throw new Error('No active document tab');
    if (tab.offlineExperimentalVersion) {
      throw new Error('This tab contains a local offline experiment result. Reopen the backend document before using server operations.');
    }
    await assertBackendReady();
    if (tab.documentId) return tab.documentId;

    if (!pdfState.currentPdfBytes) {
      throw new Error('Current PDF bytes are empty');
    }

    if (onUploadStart) onUploadStart();
    const uploadResult = await uploadDocument(pdfState.currentPdfBytes, tab.name || 'document.pdf');
    const metadata = uploadResult?.document || uploadResult;
    const documentId = getDocumentId(metadata) || getDocumentId(uploadResult);
    if (!documentId) {
      throw new Error('Upload response missing document id');
    }

    tab.documentId = documentId;
    tab.bytesId = getDocumentContentVersion(metadata) || tab.bytesId;
    tab.contentVersion = getDocumentContentVersion(metadata) || tab.contentVersion || tab.bytesId;
    tab.sourceRevision = getDocumentRevision(metadata) ?? tab.sourceRevision ?? null;
    tab.capabilities = getDocumentCapabilities(metadata);
    pdfState.currentPdfBytesId = tab.bytesId || pdfState.currentPdfBytesId;
    return documentId;
  };

  return { ensureBackendDocument };
};
