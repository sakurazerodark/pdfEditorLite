export const pdfRenderState = {
  pageObserver: null,
  pageVirtualObserver: null,
  renderSessionId: 0,
  pageRenderStates: new Map()
};

export const nextRenderSessionId = () => {
  pdfRenderState.renderSessionId += 1;
  return pdfRenderState.renderSessionId;
};
