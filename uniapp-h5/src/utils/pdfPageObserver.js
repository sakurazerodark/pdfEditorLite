/**
 * Viewport-aware page observer coordination.
 * Page rendering and resource cleanup are injected by the rendering controller.
 */
export const createPageObserverController = ({
  pdfState,
  pdfRenderState,
  resetCurrentPageObserver,
  releasePageRender,
  releaseAllPageRenders,
  renderPageIntoWrapper
}) => ({
  setup() {
    resetCurrentPageObserver();

    const scrollContainer = document.getElementById('pdf-scroll-container');
    const pages = Array.from(document.querySelectorAll('.page-wrapper'));
    if (!scrollContainer || pages.length === 0) {
      pdfState.currentPage = 1;
      return;
    }

    pdfRenderState.pageObserver = new IntersectionObserver((entries) => {
      const visibleEntries = entries
        .filter(entry => entry.isIntersecting)
        .sort((a, b) => {
          if (b.intersectionRatio !== a.intersectionRatio) {
            return b.intersectionRatio - a.intersectionRatio;
          }
          return a.boundingClientRect.top - b.boundingClientRect.top;
        });

      const bestEntry = visibleEntries[0];
      const pageNum = Number(bestEntry?.target?.dataset?.pageNum);
      if (pageNum) {
        pdfState.currentPage = pageNum;
      }
    }, {
      root: scrollContainer,
      threshold: [0.05, 0.25, 0.5, 0.75]
    });

    pages.forEach(page => pdfRenderState.pageObserver.observe(page));
  },

  setupVirtual() {
    if (pdfRenderState.pageVirtualObserver) {
      pdfRenderState.pageVirtualObserver.disconnect();
      pdfRenderState.pageVirtualObserver = null;
    }

    const scrollContainer = document.getElementById('pdf-scroll-container');
    const wrappers = Array.from(document.querySelectorAll('.page-wrapper'));
    if (!scrollContainer || wrappers.length === 0) return;

    const sessionId = pdfRenderState.renderSessionId;
    pdfRenderState.pageVirtualObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const pageNum = Number(entry.target.dataset.pageNum);
        if (!pageNum) return;

        if (entry.isIntersecting) {
          renderPageIntoWrapper(pageNum, sessionId);
        } else {
          releasePageRender(pageNum);
        }
      });
    }, {
      root: scrollContainer,
      rootMargin: '900px 0px',
      threshold: 0
    });

    wrappers.forEach(wrapper => pdfRenderState.pageVirtualObserver.observe(wrapper));
    wrappers.slice(0, 2).forEach(wrapper => renderPageIntoWrapper(Number(wrapper.dataset.pageNum), sessionId));
  },

  teardown() {
    if (pdfRenderState.pageObserver) {
      pdfRenderState.pageObserver.disconnect();
      pdfRenderState.pageObserver = null;
    }
    if (pdfRenderState.pageVirtualObserver) {
      pdfRenderState.pageVirtualObserver.disconnect();
      pdfRenderState.pageVirtualObserver = null;
    }
    releaseAllPageRenders();
  }
});
