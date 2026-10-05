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
}) => {
  let virtualScrollContainer = null;
  let virtualScrollHandler = null;
  let virtualSyncFrame = null;
  let priorityPageNums = new Set();

  const syncVirtualPages = (scrollContainer, wrappers, sessionId) => {
    const margin = 900;
    const containerRect = scrollContainer.getBoundingClientRect();
    const viewportTop = containerRect.top;
    const viewportBottom = containerRect.bottom || viewportTop + scrollContainer.clientHeight || window.innerHeight;
    wrappers.forEach(wrapper => {
      const pageNum = Number(wrapper.dataset.pageNum);
      if (!pageNum) return;
      const pageRect = wrapper.getBoundingClientRect();
      const nearViewport = pageRect.bottom >= viewportTop - margin && pageRect.top <= viewportBottom + margin;
      if (nearViewport || priorityPageNums.has(pageNum)) renderPageIntoWrapper(pageNum, sessionId);
      else releasePageRender(pageNum);
    });
  };

  const scheduleVirtualSync = (scrollContainer, wrappers, sessionId) => {
    if (virtualSyncFrame !== null) return;
    const requestFrame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : callback => setTimeout(callback, 0);
    virtualSyncFrame = requestFrame(() => {
      virtualSyncFrame = null;
      syncVirtualPages(scrollContainer, wrappers, sessionId);
    });
  };

  return {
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

    setupVirtual(nextPriorityPageNums = []) {
    if (pdfRenderState.pageVirtualObserver) {
      pdfRenderState.pageVirtualObserver.disconnect();
      pdfRenderState.pageVirtualObserver = null;
    }
    if (virtualScrollContainer && virtualScrollHandler) {
      virtualScrollContainer.removeEventListener('scroll', virtualScrollHandler);
    }
    virtualScrollContainer = null;
    virtualScrollHandler = null;
    priorityPageNums = new Set();
    if (virtualSyncFrame !== null) {
      const cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancelFrame(virtualSyncFrame);
      virtualSyncFrame = null;
    }

    const scrollContainer = document.getElementById('pdf-scroll-container');
    const wrappers = Array.from(document.querySelectorAll('.page-wrapper'));
    if (!scrollContainer || wrappers.length === 0) return;

    priorityPageNums = new Set(nextPriorityPageNums.map(Number).filter(Boolean));
    const sessionId = pdfRenderState.renderSessionId;
    pdfRenderState.pageVirtualObserver = new IntersectionObserver(() => {
      scheduleVirtualSync(scrollContainer, wrappers, sessionId);
    }, {
      root: scrollContainer,
      rootMargin: '900px 0px',
      threshold: 0
    });

    wrappers.forEach(wrapper => pdfRenderState.pageVirtualObserver.observe(wrapper));
    wrappers.slice(0, 2).forEach(wrapper => renderPageIntoWrapper(Number(wrapper.dataset.pageNum), sessionId));
    virtualScrollContainer = scrollContainer;
    virtualScrollHandler = () => scheduleVirtualSync(scrollContainer, wrappers, sessionId);
    scrollContainer.addEventListener('scroll', virtualScrollHandler, { passive: true });
    scheduleVirtualSync(scrollContainer, wrappers, sessionId);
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
    if (virtualScrollContainer && virtualScrollHandler) {
      virtualScrollContainer.removeEventListener('scroll', virtualScrollHandler);
    }
    virtualScrollContainer = null;
    virtualScrollHandler = null;
    priorityPageNums = new Set();
    if (virtualSyncFrame !== null) {
      const cancelFrame = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancelFrame(virtualSyncFrame);
      virtualSyncFrame = null;
    }
    releaseAllPageRenders();
    }
  };
};
