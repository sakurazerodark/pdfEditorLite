import { pdfState } from './pdfState.js';
import {
  deleteDocumentDraft,
  createRequestId,
  getDocumentDraft,
  listDocumentDrafts,
  saveDocumentDraft
} from './backendApi.js';

const DB_NAME = 'PdfDraftDB';
const DB_VERSION = 1;
const STORE_NAME = 'drafts';

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export const saveDraft = async (draft) => {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    
    // Check and maintain the 15 items limit
    const getAllRequest = store.getAll();
    getAllRequest.onsuccess = () => {
      let drafts = getAllRequest.result;
      
      // If we're adding a new draft and already at or over limit (excluding updates to existing)
      const existingIndex = drafts.findIndex(d => d.id === draft.id);
      if (existingIndex === -1 && drafts.length >= 15) {
        // Sort by timestamp descending (newest first)
        drafts.sort((a, b) => b.timestamp - a.timestamp);
        // Keep the newest 14, delete the rest
        const toDelete = drafts.slice(14);
        toDelete.forEach(d => store.delete(d.id));
      }
      
      // Save the new/updated draft
      const putRequest = store.put(draft);
      putRequest.onsuccess = () => resolve();
      putRequest.onerror = () => reject(putRequest.error);
    };
    
    getAllRequest.onerror = () => reject(getAllRequest.error);
  });
};

export const getDraftsList = async () => {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.getAll();
    request.onsuccess = () => {
      const drafts = request.result.map(d => ({
        id: d.id,
        name: d.name,
        timestamp: d.timestamp,
        size: d.bytes ? d.bytes.byteLength : 0
      }));
      drafts.sort((a, b) => b.timestamp - a.timestamp);
      resolve(drafts);
    };
    request.onerror = () => reject(request.error);
  });
};

export const getDraft = async (id) => {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readonly');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
};

export const deleteDraft = async (id) => {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE_NAME], 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.delete(id);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
};

const getActiveDocumentTab = () => {
  if (!pdfState.activeTabId) return null;
  const tab = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  return tab?.documentId ? tab : null;
};

const normalizeDraftTimestamp = (draft) => {
  if (typeof draft?.timestamp === 'number') return draft.timestamp;
  const parsed = Date.parse(draft?.updatedAt || '');
  return Number.isNaN(parsed) ? Date.now() : parsed;
};

export const getActiveBackendDraft = async () => {
  const tab = getActiveDocumentTab();
  if (!tab) return null;

  const payload = await listDocumentDrafts(tab.documentId);
  const draft = Array.isArray(payload?.drafts) ? payload.drafts[0] : null;
  if (!payload?.hasDraft || !draft) return null;

  return {
    id: `backend:${tab.documentId}`,
    name: draft.name || tab.name || 'Backend draft',
    timestamp: normalizeDraftTimestamp(draft),
    size: 0,
    source: 'backend',
    documentId: tab.documentId
  };
};

export const getDraftByListItem = async (listItemOrId) => {
  const id = typeof listItemOrId === 'string' ? listItemOrId : listItemOrId?.id;
  if (id?.startsWith('backend:')) {
    const documentId = id.slice('backend:'.length);
    const draft = await getDocumentDraft(documentId);
    return draft ? { ...draft, source: 'backend', documentId } : null;
  }
  return getDraft(id);
};

export const deleteDraftByListItem = async (listItemOrId) => {
  const id = typeof listItemOrId === 'string' ? listItemOrId : listItemOrId?.id;
  if (id?.startsWith('backend:')) {
    await deleteDocumentDraft(id.slice('backend:'.length));
    return;
  }
  await deleteDraft(id);
};

const cloneJson = (value) => JSON.parse(JSON.stringify(value || []));

const buildStructuredDraft = ({
  id,
  name,
  documentId = null,
  bytesId = null,
  sourceRevision = null,
  draftRevision = null,
  annotations = [],
  formFieldsData = [],
  editAreasData = []
}) => ({
  schemaVersion: 1,
  id,
  name,
  documentId,
  sourceBytesId: bytesId,
  sourceRevision,
  draftRevision,
  requestId: createRequestId('draft'),
  timestamp: Date.now(),
  edits: {
    annotations: cloneJson(annotations),
    formFields: cloneJson(formFieldsData),
    editAreas: cloneJson(editAreasData)
  }
});

export const saveDraftForTab = async (tab, {
  bytes = null,
  annotations = [],
  formFieldsData = [],
  editAreasData = []
} = {}) => {
  if (!tab) return;

  const structuredDraft = buildStructuredDraft({
    id: tab.id,
    name: tab.name,
    documentId: tab.documentId,
    bytesId: tab.bytesId,
    sourceRevision: tab.sourceRevision,
    draftRevision: tab.draftRevision,
    annotations,
    formFieldsData,
    editAreasData
  });

  if (tab.documentId) {
    const response = await saveDocumentDraft(tab.documentId, structuredDraft);
    if (response?.draftRevision !== undefined) tab.draftRevision = response.draftRevision;
    if (response?.sourceRevision !== undefined) tab.sourceRevision = response.sourceRevision;
    return response;
  }

  await saveDraft({
    id: tab.id,
    name: tab.name,
    timestamp: structuredDraft.timestamp,
    bytes: bytes ? new Uint8Array(bytes) : null,
    annotations: structuredDraft.edits.annotations,
    formFieldsData: structuredDraft.edits.formFields,
    editAreasData: structuredDraft.edits.editAreas
  });
};

export const autoSaveCurrentFile = async () => {
  if (!pdfState.activeTabId || !pdfState.currentPdfBytes) return;
  const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  if (!currentFile) return;

  try {
    await saveDraftForTab(currentFile, {
      bytes: pdfState.currentPdfBytes,
      annotations: pdfState.annotations,
      formFieldsData: pdfState.formFieldsData,
      editAreasData: pdfState.editAreasData
    });
    console.log(`[DraftManager] Auto-saved draft for ${currentFile.name} at ${new Date().toLocaleTimeString()}`);
  } catch (err) {
    console.error('[DraftManager] Failed to auto-save draft:', err);
  }
};
