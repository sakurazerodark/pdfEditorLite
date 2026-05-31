import { markRaw } from 'vue';

let currentPdfBytes = null;
let currentPdfDocument = null;

const tabBytesStore = new Map();

const normalizeBytes = (bytes) => {
  if (!bytes) return null;
  return markRaw(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
};

export const getCurrentPdfBytes = () => currentPdfBytes;

export const setCurrentPdfBytes = (bytes) => {
  currentPdfBytes = normalizeBytes(bytes);
  return currentPdfBytes;
};

export const getCurrentPdfDocument = () => currentPdfDocument;

export const setCurrentPdfDocument = (document) => {
  currentPdfDocument = document ? markRaw(document) : null;
  return currentPdfDocument;
};

export const clearCurrentPdfRuntime = () => {
  currentPdfBytes = null;
  currentPdfDocument = null;
};

export const setTabBytes = (tabId, bytes) => {
  if (!tabId) return null;
  const normalized = normalizeBytes(bytes);
  if (normalized) {
    tabBytesStore.set(tabId, normalized);
  } else {
    tabBytesStore.delete(tabId);
  }
  return normalized;
};

export const getTabBytes = (tabId) => tabBytesStore.get(tabId) || null;

export const releaseTabBytes = (tabId) => {
  tabBytesStore.delete(tabId);
};

export const releaseAllTabBytes = () => {
  tabBytesStore.clear();
};

export const bindTabBytes = (tab, initialBytes = null) => {
  if (!tab || !tab.id) return tab;

  const existingBytes = Object.prototype.hasOwnProperty.call(tab, 'bytes') ? tab.bytes : null;
  const bytesToBind = initialBytes || existingBytes;

  if (Object.prototype.hasOwnProperty.call(tab, 'bytes')) {
    delete tab.bytes;
  }

  Object.defineProperty(tab, 'bytes', {
    configurable: true,
    enumerable: false,
    get() {
      return getTabBytes(tab.id);
    },
    set(bytes) {
      setTabBytes(tab.id, bytes);
    }
  });

  if (bytesToBind) {
    setTabBytes(tab.id, bytesToBind);
  }

  return tab;
};

export const createPdfTab = ({
  id,
  name,
  bytes = null,
  bytesId = null,
  documentId = null,
  annotations = [],
  formFieldsData = [],
  editAreasData = [],
  ...rest
}) => {
  const tab = {
    id,
    name,
    bytesId,
    documentId,
    annotations,
    formFieldsData,
    editAreasData,
    ...rest
  };
  return bindTabBytes(tab, bytes);
};
