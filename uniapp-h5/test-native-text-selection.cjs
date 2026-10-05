const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { before, after, test } = require('node:test');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const puppeteer = require('puppeteer');

let server;
let browser;
let origin;
let pdfBytes;
const workerSource = readFileSync(require.resolve('pdfjs-dist/build/pdf.worker.min.js'));
const viewerStyles = readFileSync(require.resolve('pdfjs-dist/web/pdf_viewer.css'));
const artworkReason = 'Visual replacement is disabled where artwork overlaps the source text.';

const makePdfBytes = async (firstLine, secondLine = 'Second editable line') => {
  const document = await PDFDocument.create();
  const page = document.addPage([300, 220]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText(firstLine, { x: 40, y: 170, size: 12, font });
  page.drawText(secondLine, { x: 40, y: 130, size: 12, font });
  return Array.from(await document.save());
};

before(async () => {
  const { createServer } = await import('vite');
  server = await createServer({ root: __dirname, server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await puppeteer.launch({ headless: true });
  pdfBytes = await makePdfBytes('First editable line');
});

after(async () => {
  await browser?.close();
  await server?.close();
});

const withPdf = async (blockedIndexes, verify, { submitError = null, jobError = null, beforeSubmissionResponse = null, resultTextStyle = null, repeatText = false } = {}) => {
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000 });
  let layout;
  const submissions = [];
  const jobQueries = [];
  const sourceBytes = repeatText ? await makePdfBytes('First editable line', 'First editable line') : pdfBytes;
  const resultBytes = await makePdfBytes('Changed');
  const resultDocument = {
    id: 'fixture-result', documentId: 'fixture-result', contentVersion: 'fixture-v2', revision: 2,
    readUrl: `${origin}/test-result.pdf`, capabilities: { fixedLineVisualReplacement: true }
  };
  const infoLogs = [];
  page.on('console', entry => {
    if (entry.type() === 'info' && entry.text().includes('[PDF text edit]')) infoLogs.push(entry.text());
  });
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/pdf.worker.min.js')) {
      void request.respond({ status: 200, contentType: 'application/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: workerSource });
    } else if (url.pathname.endsWith('/pdf_viewer.css')) {
      void request.respond({ status: 200, contentType: 'text/css', body: viewerStyles });
    } else if (url.pathname === '/health' || url.pathname.endsWith('/text-layout')) {
      void request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(url.pathname === '/health' ? { status: 'ok' } : layout) });
    } else if (url.pathname.endsWith('/text-edits') && request.method() === 'OPTIONS') {
      void request.respond({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' } });
    } else if (url.pathname.endsWith('/text-edits')) {
      submissions.push(JSON.parse(request.postData()));
      if (beforeSubmissionResponse) await beforeSubmissionResponse(page);
      void request.respond({ status: submitError ? 422 : 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(submitError ? { detail: submitError } : { jobId: 'fixture-job', status: 'queued' }) });
    } else if (url.pathname === '/jobs/fixture-job') {
      jobQueries.push(url.pathname);
      const job = jobError
        ? { jobId: 'fixture-job', status: 'failed', ...jobError }
        : { jobId: 'fixture-job', status: 'succeeded', resultDocumentId: resultDocument.documentId, document: resultDocument, readUrl: resultDocument.readUrl, textStyle: resultTextStyle };
      void request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(job) });
    } else if (url.pathname === '/test-result.pdf') {
      void request.respond({ status: 200, contentType: 'application/pdf', body: Buffer.from(resultBytes) });
    } else if (url.protocol === 'https:' && url.origin !== origin) {
      void request.abort();
    } else {
      void request.continue();
    }
  });
  try {
    await page.goto(origin);
    await page.waitForSelector('#browser-file-input');
    await page.evaluate(async bytes => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      const { createPdfTab } = await import('/src/utils/pdfRuntimeStore.js');
      const { renderPdfFromBytes } = await import('/src/utils/pdfManager.js');
      const tab = createPdfTab({ id: 'fixture-tab', name: 'fixture.pdf', documentId: 'fixture-document', contentVersion: 'fixture-v1', bytesId: 'fixture-v1', capabilities: { fixedLineVisualReplacement: true }, bytes: new Uint8Array(bytes) });
      pdfState.tabs = [tab];
      pdfState.activeTabId = tab.id;
      await renderPdfFromBytes(tab.bytes, tab.bytesId);
    }, sourceBytes);
    await page.waitForFunction(() => document.querySelectorAll('.text-layer span').length === 2);
    await new Promise(resolve => setTimeout(resolve, 350));
    layout = await page.evaluate(blocked => {
      const wrapper = document.querySelector('.page-wrapper');
      const textLayer = wrapper.querySelector('.text-layer');
      const viewport = wrapper.__pdfViewport;
      const layerRect = textLayer.getBoundingClientRect();
      const layerStyle = getComputedStyle(textLayer);
      const displayScaleX = layerRect.width / parseFloat(layerStyle.width);
      const displayScaleY = layerRect.height / parseFloat(layerStyle.height);
      const lines = [...textLayer.querySelectorAll('span')].map((span, index) => {
        const rect = span.getBoundingClientRect();
        const start = viewport.convertToPdfPoint((rect.left - layerRect.left) / displayScaleX, (rect.top - layerRect.top) / displayScaleY);
        const end = viewport.convertToPdfPoint((rect.right - layerRect.left) / displayScaleX, (rect.bottom - layerRect.top) / displayScaleY);
        return { id: `line-${index}`, runs: [{
          id: `run-${index}`, pageNum: 1, text: span.textContent,
          font: 'Helvetica', fontSize: 12,
          pdfX: Math.min(start[0], end[0]), pdfY: Math.min(start[1], end[1]),
          pdfW: Math.abs(end[0] - start[0]), pdfH: Math.abs(end[1] - start[1]),
          editModes: blocked.includes(index) ? [] : ['fixed-line'],
          editReason: blocked.includes(index) ? 'Visual replacement is disabled where artwork overlaps the source text.' : null
        }] };
      });
      return { sourceRevision: 'fixture-v1', contentVersion: 'fixture-v1', layoutVersion: 'fixture-layout', pages: [{ pageNum: 1, blocks: [{ id: 'block', lines }] }] };
    }, blockedIndexes);
    await page.evaluate(async () => {
      const { toggleNativeTextEdit } = await import('/src/utils/pdfManager.js');
      window.toasts = [];
      window.showToast = message => window.toasts.push(message);
      window.__PDF_TEXT_EDIT_LOG__ = [];
      toggleNativeTextEdit();
    });
    await verify(page, infoLogs, { submissions, jobQueries, resultBytes });
  } finally {
    await page.close();
  }
};

const dragLines = async (page, indexes) => {
  const box = await page.evaluate(selectedIndexes => {
    const spans = [...document.querySelectorAll('.text-layer span')];
    const rects = selectedIndexes.map(index => spans[index].getBoundingClientRect());
    return {
      left: Math.min(...rects.map(rect => rect.left)) - 2,
      top: Math.min(...rects.map(rect => rect.top)) - 2,
      right: Math.max(...rects.map(rect => rect.right)) + 2,
      bottom: Math.max(...rects.map(rect => rect.bottom)) + 2
    };
  }, indexes);
  await page.mouse.move(box.left, box.top);
  await page.mouse.down();
  await page.mouse.move(box.right, box.bottom, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => ['box:error', 'box:candidate-created'].includes(entry.event)));
};

const flushTextEdits = async page => page.evaluate(async () => {
  const { flushPendingTextEdits } = await import('/src/utils/pdfManager.js');
  const { pdfState } = await import('/src/utils/pdfState.js');
  const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
  try {
    await flushPendingTextEdits(tab);
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error?.message || String(error) };
  }
});

test('legacy editor and backend facades retain their public exports', async () => {
  await withPdf([], async page => {
    const exports = await page.evaluate(async () => {
      const manager = await import('/src/utils/pdfManager.js');
      const backend = await import('/src/utils/backendApi.js');
      const documentApi = await import('/src/api/documentApi.js');
      const jobApi = await import('/src/api/jobApi.js');
      return { manager: Object.keys(manager).sort(), backend: Object.keys(backend).sort(), sharedDocument: backend.getDocument === documentApi.getDocument, sharedJob: backend.waitForJob === jobApi.waitForJob };
    });
    const managerExports = ['toggleNativeTextEdit', 'bringToFront', 'setupDragAndResize', 'clearActiveState', 'setupPageObserver', 'teardownPageObserver', 'handleBoxMouseDown', 'handleBoxMouseMove', 'handleBoxMouseUp', 'redrawAllOverlays', 'setupAnnotationLayer', 'renderSingleAnnotationToDOM', 'renderPdfFromBytes', 'updateAndRender', 'openBackendDocument', 'renderPdfFromBase64', 'setActiveTool', 'insertPage', 'confirmInsertPage', 'deletePage', 'confirmDeletePage', 'rotatePage', 'cropPage', 'reorderPage', 'confirmReorderPage', 'mergeFiles', 'handleMergeFileSelect', 'splitPage', 'confirmSplitPage', 'toggleEditArea', 'addTextField', 'addCheckbox', 'showFormList', 'editCopy', 'editCut', 'editPaste', 'editDelete', 'toggleOcrMode', 'fullOcr', 'saveFormProp', 'saveEditProp', 'hexToPdfRgb', 'exportPdf', 'rerenderPdf', 'flushPendingTextEdits'];
    const backendExports = ['getApiBaseUrl', 'createRequestId', 'checkBackendHealth', 'assertBackendReady', 'getDocument', 'getDocumentId', 'getDocumentRevision', 'getDocumentContentVersion', 'getDocumentCapabilities', 'applyDocumentMetadataToSession', 'assertBackendCapability', 'uploadDocument', 'saveDocumentDraft', 'getDocumentDraft', 'listDocumentDrafts', 'deleteDocumentDraft', 'getReadableUrl', 'getDownloadUrl', 'createExportJob', 'createOcrJob', 'getDocumentDownload', 'getJob', 'waitForJob', 'getDocumentText', 'getDocumentTextLayout', 'submitDocumentTextEdits', 'fetchPdfBytes'];
    assert.deepEqual(exports.manager, managerExports.sort());
    assert.deepEqual(exports.backend, backendExports.sort());
    assert.equal(exports.sharedDocument, true);
    assert.equal(exports.sharedJob, true);
  });
});

test('form box creation, clipboard and deletion still share authoritative page coordinates', async () => {
  await withPdf([], async page => {
    const result = await page.evaluate(async () => {
      const manager = await import('/src/utils/pdfManager.js');
      const { pdfState } = await import('/src/utils/pdfState.js');
      const { getBoxPdfRect } = await import('/src/utils/pdfCoordinates.js');
      const wrapper = document.querySelector('.page-wrapper');
      const rect = wrapper.getBoundingClientRect();
      const scaleX = rect.width / wrapper.offsetWidth;
      const scaleY = rect.height / wrapper.offsetHeight;
      manager.toggleNativeTextEdit();
      manager.addTextField();
      const event = (pointX, pointY) => ({ target: wrapper, type: 'mousedown', clientX: rect.left + pointX * scaleX, clientY: rect.top + pointY * scaleY });
      manager.handleBoxMouseDown(event(40, 140));
      manager.handleBoxMouseMove(event(140, 170));
      await manager.handleBoxMouseUp(event(140, 170));
      const field = pdfState.formFieldsData[0];
      const expected = getBoxPdfRect(wrapper, field);
      window.activeFieldId = field.id;
      window.selectedPageIndex = 0;
      manager.editCopy();
      manager.editPaste();
      const pasted = pdfState.formFieldsData[1];
      const pastedExpected = getBoxPdfRect(wrapper, pasted);
      const snapshot = { original: { ...field }, expected, pasted: { ...pasted }, pastedExpected, countBeforeDelete: pdfState.formFieldsData.length };
      manager.editDelete();
      manager.redrawAllOverlays();
      return { ...snapshot, countAfterDelete: pdfState.formFieldsData.length, rendered: document.querySelectorAll('.form-field-container').length, activeFieldId: window.activeFieldId, pendingType: window.pendingFormType };
    });
    assert.equal(result.original.type, 'text');
    for (const key of ['pdfX', 'pdfY', 'pdfW', 'pdfH']) {
      assert.equal(result.original[key], result.expected[key]);
      assert.equal(result.pasted[key], result.pastedExpected[key]);
      assert.ok(Number.isFinite(result.original[key]));
    }
    assert.equal(result.pasted.x, result.original.x + 20);
    assert.notEqual(result.pasted.id, result.original.id);
    assert.equal(result.countBeforeDelete, 2);
    assert.equal(result.countAfterDelete, 1);
    assert.equal(result.rendered, 1);
    assert.equal(result.activeFieldId, null);
    assert.equal(result.pendingType, null);
  });
});

test('annotation controller preserves brush and rectangle tools through overlay redraw', async () => {
  await withPdf([], async page => {
    const result = await page.evaluate(async () => {
      const manager = await import('/src/utils/pdfManager.js');
      const { pdfState } = await import('/src/utils/pdfState.js');
      const canvas = document.querySelector('.annot-layer');
      const rect = canvas.getBoundingClientRect();
      const coords = (pointX, pointY) => ({ clientX: rect.left + pointX * rect.width / canvas.width, clientY: rect.top + pointY * rect.height / canvas.height, bubbles: true, cancelable: true });
      for (const tool of ['brush', 'highlight', 'underline']) {
        manager.setActiveTool(tool);
        canvas.dispatchEvent(new MouseEvent('mousedown', coords(40, 50)));
        window.dispatchEvent(new MouseEvent('mousemove', coords(90, 80)));
        window.dispatchEvent(new MouseEvent('mouseup', coords(90, 80)));
      }
      manager.redrawAllOverlays();
      manager.redrawAllOverlays();
      return { annotations: JSON.parse(JSON.stringify(pdfState.annotations)), nodeCount: document.querySelectorAll('.annot-node').length };
    });
    assert.deepEqual(result.annotations.map(annotation => annotation.type), ['brush', 'highlight', 'underline']);
    assert.equal(result.nodeCount, 3);
    assert.equal(result.annotations[0].points.length, 2);
    assert.ok(Math.abs(result.annotations[0].points[0].x - 40) < 0.001);
    assert.ok(Math.abs(result.annotations[0].points[1].y - 80) < 0.001);
    for (const annotation of result.annotations.slice(1)) {
      annotation.rect.forEach((value, index) => assert.ok(Math.abs(value - [40, 50, 90, 80][index]) < 0.001));
    }
    assert.equal(new Set(result.annotations.map(annotation => annotation.zIndex)).size, 3);
  });
});

test('page operation controllers preserve job orchestration, edit mapping and split tabs', async () => {
  const inserted = await PDFDocument.create();
  inserted.addPage([300, 220]);
  inserted.addPage([300, 220]);
  const insertedBytes = Array.from(await inserted.save());
  const singlePageBytes = await makePdfBytes('Result document');
  await withPdf([], async page => {
    const result = await page.evaluate(async ({ insertedBytes, singlePageBytes }) => {
      const manager = await import('/src/utils/pdfManager.js');
      const { pdfState } = await import('/src/utils/pdfState.js');
      const { getApiBaseUrl } = await import('/src/utils/backendApi.js');
      const requests = [];
      const originalFetch = window.fetch;
      let operation;
      const metadata = documentId => ({ documentId, name: `${documentId}.pdf`, bytesId: documentId, contentVersion: documentId, sourceRevision: 2, capabilities: { pageOperations: true }, readUrl: `${getApiBaseUrl()}/${documentId}.pdf` });
      window.fetch = async (url, options = {}) => {
        const pathname = new URL(url, window.location.href).pathname;
        const json = payload => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (pathname === '/health') return json({ status: 'ok', capabilities: { pageOperations: true } });
        if (pathname.endsWith('/page-operations')) {
          operation = JSON.parse(options.body).operation;
          requests.push(JSON.parse(options.body));
          return json({ jobId: 'page-fixture', status: 'queued' });
        }
        if (pathname === '/jobs/page-fixture') {
          return json(operation === 'insert'
            ? { status: 'succeeded', document: metadata('insert-result'), pageMap: [2] }
            : { status: 'succeeded', document: metadata('remaining'), pageMap: [1, null], splitDocument: metadata('split-result'), splitPageMap: [null, 1] });
        }
        if (pathname.startsWith('/documents/')) return json(metadata(pathname.split('/')[2]));
        if (pathname.endsWith('.pdf')) return new Response(new Uint8Array(pathname === '/insert-result.pdf' ? insertedBytes : singlePageBytes), { status: 200 });
        return originalFetch(url, options);
      };
      try {
        const source = pdfState.tabs.find(tab => tab.id === pdfState.activeTabId);
        pdfState.annotations = [{ id: 'mapped-brush', pageNum: 1, type: 'brush', points: [{ x: 10, y: 10 }, { x: 20, y: 20 }], size: 2, color: '#000000' }];
        window.selectedPageIndex = 0;
        await manager.insertPage();
        document.getElementById('insert-count-input').value = '1';
        await manager.confirmInsertPage();
        const afterInsert = { documentId: source.documentId, pageCount: pdfState.numPages, editPage: pdfState.annotations[0].pageNum, selectedPage: window.selectedPageIndex, version: source.contentVersion };
        window.selectedPageIndex = 1;
        await manager.splitPage();
        document.getElementById('split-count-input').value = '1';
        await manager.confirmSplitPage();
        const active = pdfState.tabs.find(tab => tab.id === pdfState.activeTabId);
        return { requests, afterInsert, tabCount: pdfState.tabs.length, activeId: active.documentId, splitEditPage: pdfState.annotations[0]?.pageNum, sourceEditCount: source.annotations.length, selectedPage: window.selectedPageIndex };
      } finally {
        window.fetch = originalFetch;
      }
    }, { insertedBytes, singlePageBytes });
    assert.deepEqual(result.requests.map(request => request.operation), ['insert', 'split']);
    assert.equal(result.requests[0].edits.annotations[0].pageNum, 1);
    assert.equal(result.requests[1].edits.annotations[0].pageNum, 2);
    assert.ok(result.requests.every(request => request.requestId));
    assert.deepEqual(result.afterInsert, { documentId: 'insert-result', pageCount: 2, editPage: 2, selectedPage: 1, version: 'insert-result' });
    assert.equal(result.tabCount, 2);
    assert.equal(result.activeId, 'split-result');
    assert.equal(result.splitEditPage, 1);
    assert.equal(result.sourceEditCount, 0);
    assert.equal(result.selectedPage, -1);
  });
});

test('virtual rendering keeps distant pages lightweight and teardown clears render resources', async () => {
  const multipage = await PDFDocument.create();
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) multipage.addPage([600, 800]);
  const bytes = Array.from(await multipage.save());
  await withPdf([], async page => {
    await page.evaluate(async bytes => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      const { createPdfTab } = await import('/src/utils/pdfRuntimeStore.js');
      const { renderPdfFromBytes } = await import('/src/utils/pdfManager.js');
      const tab = createPdfTab({ id: 'multipage', bytes: new Uint8Array(bytes), bytesId: 'multipage-v1', name: 'multipage.pdf' });
      pdfState.tabs.push(tab);
      pdfState.activeTabId = tab.id;
      await renderPdfFromBytes(tab.bytes, tab.bytesId);
    }, bytes);
    await page.waitForFunction(() => document.querySelectorAll('.page-wrapper[data-rendered="true"]').length > 0);
    const result = await page.evaluate(async () => {
      const { teardownPageObserver } = await import('/src/utils/pdfManager.js');
      const { pdfRenderState } = await import('/src/utils/pdfRenderState.js');
      const wrappers = document.querySelectorAll('.page-wrapper');
      const canvases = [...document.querySelectorAll('.page-wrapper canvas')];
      const renderedBefore = document.querySelectorAll('.page-wrapper[data-rendered="true"]').length;
      const distantPageHasCanvas = Boolean(wrappers[19].querySelector('canvas'));
      teardownPageObserver();
      return { pageCount: wrappers.length, renderedBefore, distantPageHasCanvas, retainedCanvasSizes: canvases.map(canvas => [canvas.width, canvas.height]), canvasCount: document.querySelectorAll('.page-wrapper canvas').length, stateCount: pdfRenderState.pageRenderStates.size, observersCleared: pdfRenderState.pageObserver === null && pdfRenderState.pageVirtualObserver === null };
    });
    assert.equal(result.pageCount, 20);
    assert.ok(result.renderedBefore > 0 && result.renderedBefore < 20);
    assert.equal(result.distantPageHasCanvas, false);
    assert.ok(result.retainedCanvasSizes.every(([width, height]) => width === 0 && height === 0));
    assert.equal(result.canvasCount, 0);
    assert.equal(result.stateCount, 0);
    assert.equal(result.observersCleared, true);
  });
});

test('a safe highlighted line remains visible and accepts input', async () => {
  await withPdf([], async (page, infoLogs) => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    const editor = await page.$eval('.text-run-editing', element => ({
      editable: element.contentEditable,
      selectionColor: getComputedStyle(element, '::selection').color,
      selectedText: window.getSelection().toString()
    }));
    assert.equal(editor.editable, 'true');
    assert.equal(editor.selectionColor, 'rgb(17, 17, 17)');
    assert.equal(editor.selectedText, 'First editable line');
    await page.keyboard.type('Changed');
    assert.equal(await page.$eval('.text-run-editing', element => element.textContent), 'Changed');
    assert.ok(infoLogs.length > 0);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.text-run-editing'));
  });
});

test('Escape cancels editing even when the browser reports IME composition', async () => {
  for (const compositionState of [
    { isComposing: true, keyCode: 229 },
    { isComposing: false, keyCode: 229 }
  ]) {
    await withPdf([], async page => {
      await dragLines(page, [0]);
      await page.click('.text-run-editable-range');
      await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
      const result = await page.$eval('.text-run-editing', (editor, state) => {
        const event = new KeyboardEvent('keydown', {
          key: 'Escape',
          code: 'Escape',
          bubbles: true,
          cancelable: true,
          isComposing: state.isComposing
        });
        Object.defineProperty(event, 'keyCode', { configurable: true, value: state.keyCode });
        editor.dispatchEvent(event);
        return { defaultPrevented: event.defaultPrevented, keyCode: event.keyCode, isComposing: event.isComposing };
      }, compositionState);
      assert.equal(result.defaultPrevented, true);
      assert.equal(result.keyCode, compositionState.keyCode);
      assert.equal(result.isComposing, compositionState.isComposing);
      await page.waitForFunction(() => !document.querySelector('.text-run-editing'));
      const state = await page.evaluate(() => ({
        text: document.querySelector('.text-layer')?.textContent,
        cancel: window.__PDF_TEXT_EDIT_LOG__.find(entry => entry.event === 'finish:cancel')
      }));
      assert.ok(state.text.includes('First editable line'));
      assert.equal(state.cancel.reason, 'explicit-cancel');
    });
  }
});

test('Escape exits native text edit mode when no inline editor is active', async () => {
  await withPdf([], async page => {
    assert.equal(await page.evaluate(() => window.nativeTextEditEnabled), true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.nativeTextEditEnabled === false);
    const state = await page.evaluate(() => ({
      enabled: window.nativeTextEditEnabled,
      layers: [...document.querySelectorAll('.text-layer')].every(layer => !layer.classList.contains('native-text-edit')),
      logged: window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'mode:escape')
    }));
    assert.deepEqual(state, { enabled: false, layers: true, logged: true });
  });
});

for (const zoomPercent of [60, 140, 200]) {
  test(`pointer selection, PDF matching and candidate clicks stay aligned at ${zoomPercent}% UI zoom`, async () => {
    await withPdf([], async page => {
      const button = zoomPercent < 100 ? '#zoom-out-btn' : '#zoom-in-btn';
      for (let step = 0; step < Math.abs(zoomPercent - 100) / 20; step++) await page.click(button);
      await page.waitForFunction(expected => document.querySelector('#zoom-val').textContent === `${expected}%`, {}, zoomPercent);
      await new Promise(resolve => setTimeout(resolve, 350));
      const box = await page.$eval('.text-layer span', span => {
        const rect = span.getBoundingClientRect();
        return { left: rect.left - 2, top: rect.top - 2, right: rect.right + 2, bottom: rect.bottom + 2 };
      });
      await page.mouse.move(box.left, box.top);
      await page.mouse.down();
      await page.mouse.move(box.right, box.bottom, { steps: 6 });
      const drawn = await page.$eval('.text-selection-box', element => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      });
      for (const edge of ['left', 'top', 'right', 'bottom']) {
        assert.ok(Math.abs(drawn[edge] - box[edge]) < 1, `${edge}: pointer ${box[edge]}, selection ${drawn[edge]}`);
      }
      await page.mouse.up();
      await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => ['box:error', 'box:candidate-created'].includes(entry.event)));
      const candidate = await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.find(entry => entry.event === 'box:candidate-created'));
      assert.equal(candidate?.runId, 'run-0');
      await page.mouse.click(box.left + 0.5, box.top + 0.5);
      await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
      const hit = await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.find(entry => entry.event === 'pointer:candidate-hit-test'));
      assert.equal(hit.pointerInSelectionBox, true);
      assert.equal(await page.$eval('.text-run-editing', element => element.textContent), 'First editable line');
      await page.keyboard.type('Aligned');
      assert.equal(await page.$eval('.text-run-editing', element => element.textContent), 'Aligned');
      await page.keyboard.press('Escape');
    });
  });
}

test('identical text runs still match the clicked row after zoom and scrolling', async () => {
  await withPdf([], async page => {
    await page.click('#zoom-in-btn');
    await page.click('#zoom-in-btn');
    await new Promise(resolve => setTimeout(resolve, 350));
    const scrollTop = await page.$eval('#pdf-scroll-container', element => {
      element.style.maxHeight = '200px';
      element.scrollTop = 80;
      return element.scrollTop;
    });
    assert.ok(scrollTop > 0);
    await dragLines(page, [1]);
    const matching = await page.evaluate(() => [...document.querySelectorAll('.text-layer span')].map(span => span.classList.contains('text-run-editable-range')));
    assert.deepEqual(matching, [false, true]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    const editing = await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.find(entry => entry.event === 'edit:begin'));
    assert.equal(editing.runId, 'run-1');
    await page.keyboard.type('Second row changed');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:done'));
  }, { repeatText: true });
});

test('original text span masks the canvas once and grows horizontally without shrinking below the source', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    const highlightColor = await page.$eval('.text-run-editable-range', element => getComputedStyle(element).color);
    assert.equal(highlightColor, 'rgba(0, 0, 0, 0)');
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    const before = await page.$eval('.text-run-editing', element => ({
      width: element.getBoundingClientRect().width,
      background: getComputedStyle(element).backgroundColor,
      overflow: getComputedStyle(element).overflow,
      transform: getComputedStyle(element).transform,
      tag: element.tagName
    }));
    assert.equal(before.background, 'rgb(255, 255, 255)');
    assert.equal(before.overflow, 'visible');
    assert.notEqual(before.transform, 'none');
    assert.equal(before.tag, 'SPAN');
    await page.keyboard.type('This is a much longer ASCII replacement than the original line');
    const longer = await page.$eval('.text-run-editing', element => element.getBoundingClientRect().width);
    assert.ok(longer > before.width + 50, `${longer} should grow beyond ${before.width}`);
    await page.keyboard.down('Control');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Control');
    await page.keyboard.type('Hi');
    const shorter = await page.$eval('.text-run-editing', element => element.getBoundingClientRect().width);
    assert.ok(shorter >= before.width - 1);
    await page.keyboard.press('Escape');
    assert.equal(await page.$$eval('[data-native-text-line-overlay]', elements => elements.length), 0);
  });
});

test('editing has an opaque ancestor layer and completely masks underlying canvas glyphs', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    const opacity = await page.$eval('.text-run-editing', element => {
      let effective = 1;
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
        effective *= Number(getComputedStyle(ancestor).opacity);
      }
      return effective;
    });
    assert.equal(opacity, 1);
    await page.evaluate(async () => {
      await Promise.all(document.querySelector('.page-wrapper').getAnimations().map(animation => animation.finished));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const clip = await page.$eval('.text-run-editing', element => {
      element.textContent = ' ';
      element.style.caretColor = 'transparent';
      window.getSelection().removeAllRanges();
      const rect = element.getBoundingClientRect();
      return { x: Math.ceil(rect.left + 2), y: Math.ceil(rect.top + 2), width: Math.floor(rect.width - 4), height: Math.floor(rect.height - 4) };
    });
    const withCanvas = await page.screenshot({ clip });
    await page.$eval('.page-wrapper canvas', canvas => { canvas.style.visibility = 'hidden'; });
    const withoutCanvas = await page.screenshot({ clip });
    assert.ok(withCanvas.equals(withoutCanvas), 'Canvas glyphs must not show through the editing background');
    await page.$eval('.page-wrapper canvas', canvas => { canvas.style.visibility = ''; });
    await page.keyboard.press('Escape');
    const previewOpacity = await page.evaluate(async () => {
      const { toggleNativeTextEdit } = await import('/src/utils/pdfManager.js');
      toggleNativeTextEdit();
      return getComputedStyle(document.querySelector('.text-layer')).opacity;
    });
    assert.equal(previewOpacity, '0.25');
  });
});

test('editing preserves the loaded preview font and PDF point size at different viewport scales', async () => {
  for (const scale of [0.75, 1.5, 2]) {
    await withPdf([], async page => {
      await dragLines(page, [0]);
      const originalStyle = await page.$eval('.text-layer span', span => {
        const style = getComputedStyle(span);
        return { fontFamily: style.fontFamily, fontSize: parseFloat(style.fontSize) };
      });
      await page.evaluate(value => {
        const wrapper = document.querySelector('.page-wrapper');
        wrapper.__pdfViewport = wrapper.__pdfViewport.clone({ scale: value });
      }, scale);
      await page.click('.text-run-editable-range');
      await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
      const style = await page.$eval('.text-run-editing', element => ({
        fontSize: parseFloat(getComputedStyle(element).fontSize),
        fontFamily: getComputedStyle(element).fontFamily,
        title: element.title
      }));
      assert.equal(style.fontSize, originalStyle.fontSize);
      assert.equal(style.fontFamily, originalStyle.fontFamily);
      await page.keyboard.press('Escape');
    });
  }
});

test('text-edit polling starts quickly, backs off to 500ms, and keeps other jobs at the default interval', async () => {
  await withPdf([], async page => {
    const result = await page.evaluate(async () => {
      const { waitForJob } = await import('/src/utils/backendApi.js');
      const originalFetch = window.fetch;
      const originalTimeout = window.setTimeout;
      let calls = 0;
      let queuedCount = 7;
      const delays = [];
      window.fetch = async () => new Response(JSON.stringify({ jobId: 'poll-fixture', status: ++calls > queuedCount ? 'succeeded' : 'running' }), { status: 200 });
      window.setTimeout = (callback, delay) => { delays.push(delay); return originalTimeout(callback, 0); };
      try {
        await waitForJob('poll-fixture', { intervalMs: 50, maxIntervalMs: 500, backoffFactor: 1.5 });
        const fast = [...delays];
        calls = 0;
        queuedCount = 2;
        delays.length = 0;
        await waitForJob('poll-fixture');
        return { fast, normal: delays };
      } finally {
        window.fetch = originalFetch;
        window.setTimeout = originalTimeout;
      }
    });
    assert.deepEqual(result.fast, [50, 75, 112.5, 168.75, 253.125, 379.6875, 500]);
    assert.deepEqual(result.normal, [1000, 1000]);
  });
});

test('after multiline rejection each safe highlighted run is still clickable', async () => {
  await withPdf([1], async page => {
    await dragLines(page, [0, 1]);
    assert.ok(await page.evaluate(() => window.toasts.some(message => message.includes('\u591a\u884c'))));
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    assert.ok(await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'range:enter-edit')));
    assert.equal(await page.$eval('.text-run-editing', element => element.textContent), 'First editable line');
    assert.equal(await page.$$eval('.text-run-unsupported-range', elements => elements.length), 1);
    assert.equal(await page.$$eval('.text-selection-box', elements => elements.length), 0);
  });
});

test('IME confirmation keys do not finish the PDF edit', async () => {
  for (const key of [
    { key: 'Enter', isComposing: true },
    { key: 'Enter', keyCode: 229 }
  ]) {
    await withPdf([], async page => {
      await dragLines(page, [0]);
      await page.click('.text-run-editable-range');
      await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
      const result = await page.evaluate(keyOptions => {
        const editor = document.querySelector('.text-run-editing');
        const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...keyOptions });
        editor.dispatchEvent(event);
        return {
          defaultPrevented: event.defaultPrevented,
          editable: editor.contentEditable,
          editing: editor.classList.contains('text-run-editing'),
          finished: window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:called')
        };
      }, key);
      assert.equal(result.defaultPrevented, false);
      assert.equal(result.editable, 'true');
      assert.equal(result.editing, true);
      assert.equal(result.finished, false);
    });
  }
});

test('pending previews stay opaque and editable after confirmation', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    const originalWidth = await page.$eval('.text-run-editing', element => element.getBoundingClientRect().width);
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.text-run-pending-preview')?.textContent === 'Changed');
    const preview = await page.$eval('.text-run-pending-preview', element => ({
      width: element.getBoundingClientRect().width,
      color: getComputedStyle(element).color,
      background: getComputedStyle(element).backgroundColor
    }));
    assert.ok(preview.width >= originalWidth);
    assert.equal(preview.color, 'rgb(17, 17, 17)');
    assert.equal(preview.background, 'rgb(255, 255, 255)');

    await dragLines(page, [0]);
    await page.waitForFunction(() => document.querySelector('.text-run-pending-preview.text-run-editable-range'));
    const selectedPreview = await page.$eval('.text-run-pending-preview.text-run-editable-range', element => ({
      text: element.textContent,
      color: getComputedStyle(element).color,
      background: getComputedStyle(element).backgroundColor
    }));
    assert.deepEqual(selectedPreview, { text: 'Changed', color: 'rgb(17, 17, 17)', background: 'rgb(255, 255, 255)' });
    await page.keyboard.press('Escape');
  });
});

test('confirmed pending previews stay opaque after leaving edit mode', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Hi');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.text-run-pending-preview')?.textContent === 'Hi');
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:done'));
    await page.evaluate(async () => {
      const { toggleNativeTextEdit } = await import('/src/utils/pdfManager.js');
      toggleNativeTextEdit();
      await Promise.all(document.querySelector('.page-wrapper').getAnimations().map(animation => animation.finished));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const opacity = await page.$eval('.text-run-pending-preview', element => getComputedStyle(element.parentElement).opacity);
    assert.equal(opacity, '1');
    const previewStyle = await page.$eval('.text-run-pending-preview', element => ({
      parentOpacity: getComputedStyle(element.parentElement).opacity,
      color: getComputedStyle(element).color,
      background: getComputedStyle(element).backgroundColor,
      text: element.textContent
    }));
    assert.deepEqual(previewStyle, {
      parentOpacity: '1',
      color: 'rgb(17, 17, 17)',
      background: 'rgb(255, 255, 255)',
      text: 'Hi'
    });
  });
});

test('rerender preserves runtime annotations created after tab load', async () => {
  await withPdf([], async page => {
    const result = await page.evaluate(async () => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      const { renderPdfFromBytes } = await import('/src/utils/pdfManager.js');
      const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
      pdfState.annotations = [{ id: 'runtime-annotation', type: 'highlight', pageNum: 1, rect: [12, 18, 80, 30], color: '#ffff00', size: 2 }];
      await renderPdfFromBytes(tab.bytes, tab.bytesId);
      return {
        annotations: pdfState.annotations.map(annotation => annotation.id),
        tabAnnotations: tab.annotations.map(annotation => annotation.id),
        rendered: document.querySelectorAll('.annot-node').length
      };
    });
    assert.deepEqual(result.annotations, ['runtime-annotation']);
    assert.deepEqual(result.tabAnnotations, ['runtime-annotation']);
    assert.equal(result.rendered, 1);
  });
});

test('pending preview selection follows a longer replacement width', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    const sourcePdfWidth = await page.evaluate(() => {
      const entry = [...window.__PDF_TEXT_EDIT_LOG__].reverse().find(item => item.event === 'box:layout-loaded');
      return entry?.runs?.[0]?.pdfW || 0;
    });
    await page.keyboard.type('outboundTag: proxy14465');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('.text-run-pending-preview')?.textContent === 'outboundTag: proxy14465');
    const beforeSelection = await page.$eval('.text-run-pending-preview', element => ({
      text: element.textContent,
      width: element.getBoundingClientRect().width,
      scrollWidth: element.scrollWidth,
      minWidth: parseFloat(element.style.minWidth) || 0
    }));
    await dragLines(page, [0]);
    const afterSelection = await page.$eval('.text-run-pending-preview.text-run-editable-range', element => ({
      text: element.textContent,
      width: element.getBoundingClientRect().width,
      scrollWidth: element.scrollWidth,
      minWidth: parseFloat(element.style.minWidth) || 0
    }));
    const selectedPdfWidth = await page.evaluate(() => {
      const entry = [...window.__PDF_TEXT_EDIT_LOG__].reverse().find(item => item.event === 'box:layout-loaded');
      return entry?.runs?.[0]?.pdfW || 0;
    });
    assert.equal(afterSelection.text, beforeSelection.text);
    assert.ok(afterSelection.width >= beforeSelection.width);
    assert.ok(selectedPdfWidth > sourcePdfWidth);
    await page.keyboard.press('Escape');
  });
});

test('ordinary Enter survives page rerender and export flushes result PDF bytes', async () => {
  await withPdf([], async (page, infoLogs, { submissions, jobQueries }) => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.text-layer span')].some(span => span.textContent === 'Changed' && span.classList.contains('text-run-pending-preview')));
    await page.evaluate(async () => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      const { renderPdfFromBytes } = await import('/src/utils/pdfManager.js');
      const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
      await renderPdfFromBytes(tab.bytes, tab.bytesId);
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.text-layer span')].some(span => span.textContent === 'Changed' && span.classList.contains('text-run-pending-preview')));
    assert.equal(submissions.length, 0);
    assert.equal(jobQueries.length, 0);
    await flushTextEdits(page);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'));
    await page.waitForFunction(() => [...document.querySelectorAll('.text-layer span')].some(span => span.textContent === 'Changed'));
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].operations[0].replacementText, 'Changed');
    assert.equal(submissions[0].operations[0].pageNum, 1);
    assert.equal(submissions[0].operations[0].allowHorizontalExpansion, true);
    assert.equal(submissions[0].operations[0].expectedText, 'First editable line');
    assert.equal(submissions[0].contentVersion, 'fixture-v1');
    assert.equal(submissions[0].layoutVersion, 'fixture-layout');
    const timings = await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.filter(entry => entry.event === 'finish:stage'));
    assert.deepEqual(timings.map(entry => entry.stage), ['backend-ready', 'backend-document', 'backend-capability', 'text-layout', 'submit-job', 'wait-for-job', 'download-result', 'render-result']);
    assert.ok(timings.every(entry => entry.durationMs >= 0 && entry.totalMs >= entry.durationMs));
    assert.equal(jobQueries.length, 1);
    const result = await page.evaluate(async () => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      const tab = pdfState.tabs.find(item => item.id === pdfState.activeTabId);
      const pdfPage = await pdfState.currentPdfDocument.getPage(1);
      const text = (await pdfPage.getTextContent()).items.map(item => item.str).join(' ');
      return { documentId: tab.documentId, contentVersion: tab.contentVersion, text };
    });
    assert.equal(result.documentId, 'fixture-result');
    assert.equal(result.contentVersion, 'fixture-v2');
    assert.ok(result.text.includes('Changed'));
    assert.ok(!result.text.includes('First editable line'));
    assert.ok(result.text.includes('Second editable line'));
  });
});

test('multiple Enter edits are batched into one PDF result fetch', async () => {
  await withPdf([], async (page, infoLogs, { submissions, jobQueries }) => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed one');
    await page.keyboard.press('Enter');
    await dragLines(page, [1]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed two');
    await page.keyboard.press('Enter');
    assert.equal(submissions.length, 0);
    await flushTextEdits(page);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'));
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].operations.length, 2);
    assert.equal(jobQueries.length, 1);
  });
});
test('concurrent health checks share one request', async () => {
  await withPdf([], async page => {
    const result = await page.evaluate(async () => {
      const { assertBackendReady } = await import('/src/api/backendHealth.js');
      const originalFetch = window.fetch;
      let calls = 0;
      window.fetch = async url => {
        if (new URL(url, window.location.href).pathname !== '/health') return originalFetch(url);
        calls += 1;
        await new Promise(resolve => setTimeout(resolve, 10));
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
      try {
        const [first, second] = await Promise.all([
          assertBackendReady({ force: true }),
          assertBackendReady({ force: true })
        ]);
        return { calls, sameStatus: first.status === second.status };
      } finally {
        window.fetch = originalFetch;
      }
    });
    assert.deepEqual(result, { calls: 1, sameStatus: true });
  });
});

test('concurrent waits for one job share a single polling stream', async () => {
  await withPdf([], async page => {
    const result = await page.evaluate(async () => {
      const { waitForJob } = await import('/src/api/jobApi.js');
      const originalFetch = window.fetch;
      const requests = [];
      let statusCalls = 0;
      window.fetch = async url => {
        const parsed = new URL(url, window.location.href);
        requests.push(`${parsed.pathname}${parsed.search}`);
        statusCalls += 1;
        const payload = statusCalls === 1
          ? { jobId: 'shared-job', status: 'running' }
          : { jobId: 'shared-job', status: 'succeeded', resultDocumentId: 'result' };
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
      try {
        const [first, second] = await Promise.all([
          waitForJob('shared-job', { intervalMs: 1, maxIntervalMs: 2 }),
          waitForJob('shared-job', { intervalMs: 1, maxIntervalMs: 2 })
        ]);
        return { requests, sameResult: first === second, resultDocumentId: first.resultDocumentId };
      } finally {
        window.fetch = originalFetch;
      }
    });
    assert.deepEqual(result, {
      requests: ['/jobs/shared-job', '/jobs/shared-job'],
      sameResult: true,
      resultDocumentId: 'result'
    });
  });
});

test('pending submission uses readable progress text and removes the old editing overlay', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.evaluate(() => {
      window.progressMessages = [];
      new MutationObserver(() => window.progressMessages.push(document.getElementById('loading').innerText))
        .observe(document.getElementById('loading'), { childList: true, subtree: true, characterData: true });
    });
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
    await page.evaluate(() => {
      window.pendingEditSnapshot = {
        progress: document.getElementById('loading').innerText,
        overlays: document.querySelectorAll('[data-native-text-line-overlay]').length,
        ranges: document.querySelectorAll('.text-run-editable-range').length
      };
    });
    const pending = await page.evaluate(() => window.pendingEditSnapshot);
    assert.ok(pending.progress);
    assert.equal(pending.overlays, 0);
    assert.equal(pending.ranges, 0);
    await flushTextEdits(page);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'));
    assert.ok(await page.evaluate(() => window.progressMessages.length > 0));
    assert.ok(await page.evaluate(() => window.toasts.length > 0));
  });
});

test('a replacement reports a default-font substitution and retained point size', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
    await flushTextEdits(page);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'));
    const toast = await page.evaluate(() => window.toasts.at(-1));
    assert.ok(toast);
    assert.ok(toast.includes('Helvetica'));
    assert.ok(toast.includes('12'));
  }, { resultTextStyle: { sourceFont: 'MissingFont', fontName: 'Helvetica', fontSize: 12, fontSubstituted: true, reason: 'missing-embedded-font' } });
});
test('unchanged text reports no submission and explains why ranges are cleared', async () => {
  await withPdf([], async (page, infoLogs, { submissions }) => {
    await dragLines(page, [0, 1]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.press('Enter');
    const logs = await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__);
    assert.ok(logs.some(entry => entry.event === 'finish:no-change' && entry.reason === 'unchanged-text'));
    assert.ok(logs.some(entry => entry.event === 'range-indicators:clear' && entry.reason === 'finish:unchanged-text'));
    assert.equal(submissions.length, 0);
    assert.equal(await page.$$eval('.text-run-editing', elements => elements.length), 0);
  });
});

test('a rejected submission reports failure and leaves source PDF unchanged', async () => {
  await withPdf([], async (page, infoLogs, { submissions, jobQueries }) => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
    await flushTextEdits(page);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:error'));
    assert.equal(submissions.length, 1);
    assert.equal(jobQueries.length, 0);
    assert.ok(await page.evaluate(() => window.toasts.some(message => message.includes('Replacement rejected'))));
    const result = await page.evaluate(async () => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      return {
        documentId: pdfState.tabs.find(item => item.id === pdfState.activeTabId).documentId,
        renderedResult: window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'),
        text: (await (await pdfState.currentPdfDocument.getPage(1)).getTextContent()).items.map(item => item.str).join(' ')
      };
    });
    assert.equal(result.documentId, 'fixture-document');
    assert.equal(result.renderedResult, false);
    assert.ok(result.text.includes('First editable line'));
    assert.equal(await page.$$eval('[data-native-text-line-overlay]', elements => elements.length), 0);
  }, { submitError: 'Replacement rejected' });
});

test('a failed overflow job preserves the error code, explains limits and removes the overlay', async () => {
  await withPdf([], async (page, infoLogs, { jobQueries }) => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Replacement that reaches neighboring content');
    await page.keyboard.press('Enter');
    await flushTextEdits(page);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:error'));
    const result = await page.evaluate(() => ({
      errorCode: window.__PDF_TEXT_EDIT_LOG__.find(entry => entry.event === 'finish:error')?.errorCode,
      errors: window.__PDF_TEXT_EDIT_LOG__.filter(entry => entry.event === 'finish:error'),
      toast: window.toasts.find(message => message.includes('ASCII')),
      overlays: document.querySelectorAll('[data-native-text-line-overlay]').length
    }));
    assert.equal(jobQueries.length, 1);
    assert.equal(result.errorCode, 'replacement_overflow');
    assert.ok(result.toast.includes('ASCII'));
    assert.equal(result.overlays, 0);
  }, { jobError: { errorCode: 'replacement_overflow', error: 'Replacement overlaps neighboring content.' } });
});

test('artwork rejection stays blocked and clicking retains the range and reason', async () => {
  await withPdf([0], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-unsupported-range');
    assert.equal(await page.$$eval('.text-run-unsupported-range', elements => elements.length), 1);
    assert.equal(await page.$$eval('.text-run-editing', elements => elements.length), 0);
    assert.equal(await page.$$eval('.text-selection-box', elements => elements.length), 0);
    assert.ok(await page.evaluate(reason => window.toasts.includes(reason) && window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'range:edit-rejected' && entry.reason === reason), artworkReason));
  });
});

test('capture logs show the actual hit even when another layer consumes the click', async () => {
  await withPdf([], async page => {
    await page.evaluate(() => {
      const overlay = document.createElement('div');
      overlay.id = 'intercepting-overlay';
      overlay.style.cssText = 'position:absolute;inset:0;z-index:100;pointer-events:auto';
      overlay.onpointerdown = event => event.stopPropagation();
      document.querySelector('.page-wrapper').appendChild(overlay);
    });
    await page.click('#intercepting-overlay');
    assert.ok(await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'page:event:pointerdown' && entry.eventTarget.id === 'intercepting-overlay' && entry.hitStack[0].id === 'intercepting-overlay')));
    await page.evaluate(async () => {
      const { toggleNativeTextEdit } = await import('/src/utils/pdfManager.js');
      toggleNativeTextEdit();
      window.__PDF_TEXT_EDIT_LOG__ = [];
    });
    await page.click('#intercepting-overlay');
    assert.equal(await page.evaluate(() => window.__PDF_TEXT_EDIT_LOG__.length), 0);
  });
});
