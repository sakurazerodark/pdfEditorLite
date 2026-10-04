export const createDocumentSessionController = ({
  pdfState,
  pdfDocRef,
  createPdfTab,
  markRaw,
  assertBackendReady,
  getDocument,
  getReadableUrl,
  fetchPdfBytes,
  getDocumentDraft,
  getDocumentRevision,
  getDocumentContentVersion,
  getDocumentCapabilities,
  renderPdfFromBytes
}) => {
  const normalizeDraftEdits = (draft) => ({
    annotations: draft?.edits?.annotations || draft?.annotations || [],
    formFieldsData: draft?.edits?.formFields || draft?.formFieldsData || [],
    editAreasData: draft?.edits?.editAreas || draft?.editAreasData || []
  });

  const updateAndRender = async () => {
    if (!pdfDocRef.value) {
      if (window.showToast) window.showToast('请先导入 PDF');
      return;
    }
    
    console.log('[updateAndRender] Start...');
    
    const loadingEl = document.getElementById('loading');
    if (loadingEl) {
      loadingEl.innerText = '正在处理 PDF...';
      loadingEl.style.display = 'block';
    }
    
    try {
      const savedBytes = await pdfDocRef.value.save();
      console.log('[updateAndRender] PDF saved, new byte length:', savedBytes.byteLength);
      
      const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
      if (currentFile) {
        currentFile.bytes = markRaw(savedBytes);
        currentFile.annotations = JSON.parse(JSON.stringify(pdfState.annotations));
        currentFile.formFieldsData = JSON.parse(JSON.stringify(pdfState.formFieldsData));
        currentFile.editAreasData = JSON.parse(JSON.stringify(pdfState.editAreasData));
        console.log('[updateAndRender] Updated tabs with new bytes and edits for id:', pdfState.activeTabId);
      }
      
      const newBytes = new Uint8Array(savedBytes);
      
      console.log('[updateAndRender] Calling renderPdfFromBytes...');
      await renderPdfFromBytes(newBytes);
      console.log('[updateAndRender] renderPdfFromBytes finished.');
      
      window.selectedPageIndex = -1; // Reset selection unless explicitly restored
    } catch (err) {
      console.error('[updateAndRender] Error during save or render:', err);
      if (window.showToast) window.showToast('处理 PDF 失败，请查看控制台日志');
    } finally {
      if (loadingEl) {
        loadingEl.style.display = 'none';
      }
    }
  };
  
  const openBackendDocument = async (documentId) => {
    if (!documentId) return;
  
    const loadingEl = document.getElementById('loading');
    try {
      if (loadingEl) {
        loadingEl.innerText = '正在加载后端文档...';
        loadingEl.style.display = 'block';
      }
  
      await assertBackendReady();
      const documentMeta = await getDocument(documentId);
      const readUrl = getReadableUrl(documentMeta);
      if (!readUrl) {
        throw new Error('Document metadata does not include a readable URL');
      }
  
      const bytes = await fetchPdfBytes(readUrl);
      let draft = null;
      try {
        draft = await getDocumentDraft(documentId);
      } catch (draftErr) {
        console.warn('[Document] Failed to load backend draft, continuing with original PDF:', draftErr);
      }
      const draftEdits = normalizeDraftEdits(draft);
      const id = `document_${documentId}`;
  
      const sourceRevision = getDocumentRevision(documentMeta);
      const contentVersion = getDocumentContentVersion(documentMeta) || Date.now();
      pdfState.tabs.push(createPdfTab({
        id,
        name: documentMeta?.name || documentMeta?.fileName || `Document_${documentId}.pdf`,
        bytes,
        bytesId: contentVersion,
        documentId,
        sourceRevision,
        contentVersion,
        capabilities: getDocumentCapabilities(documentMeta),
        annotations: draftEdits.annotations,
        formFieldsData: draftEdits.formFieldsData,
        editAreasData: draftEdits.editAreasData
      }));
      pdfState.activeTabId = id;
  
      await renderPdfFromBytes(bytes, contentVersion);
    } catch (err) {
      console.error('[Document] Failed to open backend document:', err);
      if (window.showToast) window.showToast('后端文档加载失败: ' + err.message);
    } finally {
      if (loadingEl) loadingEl.style.display = 'none';
    }
  };
  
  const renderPdfFromBase64 = async (base64Data) => {
    const binaryString = window.atob(base64Data);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    await renderPdfFromBytes(bytes);
  };

  return { updateAndRender, openBackendDocument, renderPdfFromBase64 };
};
