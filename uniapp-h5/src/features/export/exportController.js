import { createExportPayloadBuilder } from './exportPayload.js';
import { createOcrPayloadBuilder } from '../ocr/ocrPayload.js';
import { createBackendDocumentSession } from '../documents/backendDocumentSession.js';
import { createBackendOcrController } from '../ocr/backendOcrController.js';

/**
 * Backend export and OCR orchestration.
 * PDF state and rendering stay injected from pdfManager.js.
 */
export const createExportController = (deps) => {
  const {
    assertBackendCapability,
    createExportJob,
    getDocumentDownload,
    getDownloadUrl,
    triggerDownload,
    notifyMiniProgramDownload,
    waitForJob
  } = deps;

  const { buildExportPayload } = createExportPayloadBuilder(deps);

  const { buildOcrPayload, getOcrText, showOcrResult } = createOcrPayloadBuilder(deps);

  const { ensureBackendDocument } = createBackendDocumentSession(deps);

  const exportPdfWithBackend = async (tab) => {
    await assertBackendCapability({
      document: tab,
      capability: 'export',
      label: 'PDF export'
    });
    const exportBtn = document.getElementById('export-btn');
    if (exportBtn) exportBtn.innerText = '后端导出中...';

    await ensureBackendDocument(tab, () => {
      if (exportBtn) exportBtn.innerText = '上传中...';
    });

    const payload = await buildExportPayload(tab);
    const jobPayload = await createExportJob(tab.documentId, payload);
    const jobId = jobPayload?.jobId || jobPayload?.id;

    let downloadPayload = jobPayload;
    if (jobId) {
      downloadPayload = await waitForJob(jobId);
    }

    const exportedDocumentId = downloadPayload?.documentId || downloadPayload?.exportedDocumentId || tab.documentId;
    let downloadUrl = getDownloadUrl(downloadPayload);
    if (!downloadUrl && exportedDocumentId) {
      downloadUrl = getDownloadUrl(await getDocumentDownload(exportedDocumentId));
    }
    if (!downloadUrl) {
      throw new Error('Export completed without a download URL');
    }

    if (!notifyMiniProgramDownload(downloadUrl)) {
      triggerDownload(downloadUrl, downloadPayload?.filename || 'exported_document.pdf');
    }
  };

  const { fullOcrWithBackend, runRegionOcrWithBackend } = createBackendOcrController({ ...deps, ensureBackendDocument, buildOcrPayload, getOcrText });


  return {
    buildExportPayload,
    buildOcrPayload,
    getOcrText,
    showOcrResult,
    ensureBackendDocument,
    exportPdfWithBackend,
    fullOcrWithBackend,
    runRegionOcrWithBackend
  };
};
