import { pdfState } from './pdfState.js';
import { runPageOperation } from './pageOperationsApi.js';
import { createRequestId } from './backendApi.js';

const cloneJson = (value) => JSON.parse(JSON.stringify(value || []));

export const mapPageEdits = (items, pageMap) => (items || [])
  .map((item) => {
    const sourcePage = Number(item?.pageNum);
    const targetPage = Number.isInteger(sourcePage) ? pageMap[sourcePage - 1] : null;
    return Number.isInteger(targetPage) && targetPage > 0 ? { ...item, pageNum: targetPage } : null;
  })
  .filter(Boolean);

export const getPageOperationEdits = () => ({
  annotations: cloneJson(pdfState.annotations),
  formFields: cloneJson(pdfState.formFieldsData),
  editAreas: cloneJson(pdfState.editAreasData)
});

export const createPageOperationManager = ({ ensureBackendDocument, renderPdfFromBytes, flushPendingTextEdits }) => async (
  operation, options = {}, additionalDocumentIds = []
) => {
  const tab = pdfState.tabs.find((item) => item.id === pdfState.activeTabId) || null;
  if (!tab) throw new Error('No active PDF tab');
  await flushPendingTextEdits?.(tab);
  const sourceDocumentId = await ensureBackendDocument(tab, () => {
    const loadingEl = document.getElementById('loading');
    if (loadingEl) loadingEl.innerText = '正在上传 PDF...';
  });
  const result = await runPageOperation(sourceDocumentId, {
    operation,
    options,
    additionalDocumentIds,
    edits: getPageOperationEdits(),
    sourceRevision: tab.sourceRevision ?? null,
    draftRevision: tab.draftRevision ?? null,
    requestId: createRequestId('page-operation')
  });
  const previousSelection = Number.isInteger(window.selectedPageIndex) ? window.selectedPageIndex : -1;
  tab.documentId = result.document?.documentId || result.document?.id || result.resultDocumentId;
  tab.name = result.document?.name || tab.name;
  tab.bytesId = result.document?.bytesId || tab.documentId;
  tab.contentVersion = result.document?.contentVersion || tab.bytesId;
  tab.sourceRevision = result.document?.sourceRevision ?? result.document?.revision ?? tab.sourceRevision ?? null;
  tab.draftRevision = result.document?.draftRevision ?? tab.draftRevision ?? null;
  tab.capabilities = result.document?.capabilities || tab.capabilities || {};
  tab.bytes = result.bytes;
  const mapEdits = (items) => mapPageEdits(items, result.pageMap || []);
  pdfState.annotations = mapEdits(pdfState.annotations);
  pdfState.formFieldsData = mapEdits(pdfState.formFieldsData);
  pdfState.editAreasData = mapEdits(pdfState.editAreasData);
  tab.annotations = cloneJson(pdfState.annotations);
  tab.formFieldsData = cloneJson(pdfState.formFieldsData);
  tab.editAreasData = cloneJson(pdfState.editAreasData);
  await renderPdfFromBytes(result.bytes, tab.bytesId);
  const mappedSelection = previousSelection >= 0 ? result.pageMap?.[previousSelection] : null;
  window.selectedPageIndex = Number.isInteger(mappedSelection) && mappedSelection > 0
    ? mappedSelection - 1
    : Math.min(Math.max(previousSelection, 0), pdfState.numPages - 1);
  if (window.saveHistoryState) window.saveHistoryState(`Page ${operation}`);
  return { tab, result };
};
