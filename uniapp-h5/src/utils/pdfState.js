import { reactive, shallowRef } from 'vue';

export const pdfState = reactive({
  currentPdfBytes: null,
  currentPdfBytesId: null,
  currentPdfDocument: null,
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
});

// 使用 shallowRef 避免 Vue 对大型对象进行深度代理，引发性能问题
export const pdfDocRef = shallowRef(null);
