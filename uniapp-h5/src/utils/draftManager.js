import { pdfState } from './pdfState.js';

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

export const autoSaveCurrentFile = async () => {
  if (!pdfState.activeTabId || !pdfState.currentPdfBytes) return;
  const currentFile = pdfState.tabs.find(f => f.id === pdfState.activeTabId);
  if (!currentFile) return;

  const draft = {
    id: currentFile.id,
    name: currentFile.name,
    timestamp: Date.now(),
    bytes: new Uint8Array(pdfState.currentPdfBytes),
    annotations: JSON.parse(JSON.stringify(pdfState.annotations || [])),
    formFieldsData: JSON.parse(JSON.stringify(pdfState.formFieldsData || [])),
    editAreasData: JSON.parse(JSON.stringify(pdfState.editAreasData || []))
  };

  try {
    await saveDraft(draft);
    console.log(`[DraftManager] Auto-saved draft for ${currentFile.name} at ${new Date().toLocaleTimeString()}`);
  } catch (err) {
    console.error('[DraftManager] Failed to auto-save draft:', err);
  }
};
