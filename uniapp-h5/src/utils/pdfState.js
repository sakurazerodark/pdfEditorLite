import { reactive, shallowRef } from 'vue';
import {
  getCurrentPdfBytes,
  setCurrentPdfBytes,
  getCurrentPdfDocument,
  setCurrentPdfDocument
} from './pdfRuntimeStore.js';

const state = {
  currentPdfBytesId: null,
  annotations: [],
  formFieldsData: [],
  editAreasData: [],
  numPages: 0,
  currentPage: 1,
  isSigned: false,
  tabs: [],
  activeTabId: null,
  currentTool: 'pan',
  currentColor: '#ff3b30',
  currentBrushSize: 2
};

Object.defineProperties(state, {
  currentPdfBytes: {
    enumerable: false,
    get: getCurrentPdfBytes,
    set: setCurrentPdfBytes
  },
  currentPdfDocument: {
    enumerable: false,
    get: getCurrentPdfDocument,
    set: setCurrentPdfDocument
  }
});

export const pdfState = reactive(state);

// Keep pdf-lib document outside deep Vue state.
export const pdfDocRef = shallowRef(null);
