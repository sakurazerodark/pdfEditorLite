const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { PDFDocument } = require('pdf-lib');

const withEnvironment = async (callback) => {
  const names = ['window', 'document', 'alert'];
  const previous = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  const elements = new Map();
  const alerts = [];
  const history = [];
  globalThis.window = { fetch: globalThis.fetch, saveHistoryState: value => history.push(value) };
  globalThis.document = { getElementById: id => elements.get(id) || null };
  globalThis.alert = message => alerts.push(message);
  try {
    await callback({ elements, alerts, history });
  } finally {
    names.forEach((name, index) => {
      if (previous[index]) Object.defineProperty(globalThis, name, previous[index]);
      else delete globalThis[name];
    });
  }
};

const viewport = {
  scale: 2,
  convertToPdfPoint: (pointX, pointY) => [pointX / 2, 100 - pointY / 2]
};

test('compatibility entry points contain wiring rather than PDF engine implementations', () => {
  const manager = readFileSync(path.join(__dirname, 'src/utils/pdfManager.js'), 'utf8');
  const backend = readFileSync(path.join(__dirname, 'src/utils/backendApi.js'), 'utf8');
  assert.doesNotMatch(manager, /PDFDocument\.load|\.getContext\(|\.recognize\(|Legacy\s*=/);
  assert.doesNotMatch(backend, /\bfetch\(|JSON\.stringify|let lastHealthyAt/);
  const inspect = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) inspect(entryPath);
      else if (entry.name.endsWith('.js')) {
        assert.doesNotMatch(readFileSync(entryPath, 'utf8'), /from ['"][^'"]*pdfManager\.js['"]/, entryPath);
      }
    }
  };
  inspect(path.join(__dirname, 'src/features'));
});

test('overlay refresh redraws one page without breaking full redraw compatibility', async () => {
  const { createOverlayRefreshController } = await import('./src/features/forms/overlayRefreshController.js');
  const wrappers = [1, 2].map(pageNum => {
    const formOverlay = { innerHTML: '', pageNum };
    const annotLayer = { width: 200, height: 300 };
    return {
      dataset: { pageNum: String(pageNum) },
      formOverlay,
      annotLayer,
      querySelector(selector) {
        if (selector === '.form-overlay') return formOverlay;
        if (selector === '.annot-layer') return annotLayer;
        return null;
      }
    };
  });

  await withEnvironment(async () => {
    const renderCalls = [];
    document.querySelector = selector => {
      const match = selector.match(/data-page-num="(\d+)"/);
      return match ? wrappers.find(wrapper => wrapper.dataset.pageNum === match[1]) : null;
    };
    document.querySelectorAll = selector => selector === '.page-wrapper' ? wrappers : [];
    window.renderFormField = (overlay, field) => renderCalls.push(`form:${overlay.pageNum}:${field.id}`);
    window.renderEditArea = (overlay, area) => renderCalls.push(`edit:${overlay.pageNum}:${area.id}`);

    const { redrawAllOverlays, redrawPageOverlays } = createOverlayRefreshController({
      pdfState: {
        formFieldsData: [
          { id: 'field-1', pageNum: 1 },
          { id: 'field-2', pageNum: 2 }
        ],
        editAreasData: [
          { id: 'edit-1', pageNum: 1 },
          { id: 'edit-2', pageNum: 2 }
        ],
        annotations: [
          { id: 'annotation-1', pageNum: 1 },
          { id: 'annotation-2', pageNum: 2 }
        ]
      },
      renderSingleAnnotationToDOM: (annotation, overlay) => {
        renderCalls.push(`annotation:${overlay.pageNum}:${annotation.id}`);
      }
    });

    redrawPageOverlays(1);
    assert.deepEqual(renderCalls, [
      'form:1:field-1',
      'edit:1:edit-1',
      'annotation:1:annotation-1'
    ]);
    assert.equal(wrappers[1].formOverlay.innerHTML, '');

    renderCalls.length = 0;
    window.activeFieldId = 'field-1';
    redrawAllOverlays();
    assert.deepEqual(renderCalls, [
      'form:1:field-1',
      'edit:1:edit-1',
      'annotation:1:annotation-1',
      'form:2:field-2',
      'edit:2:edit-2',
      'annotation:2:annotation-2'
    ]);
    assert.equal(window.activeFieldId, null);
  });
});

test('export payload builder retains viewport coordinates and structured edit metadata', async () => {
  const { createExportPayloadBuilder } = await import('./src/features/export/exportPayload.js');
  const pdfState = {
    currentPdfDocument: { getPage: async () => ({ getViewport: () => viewport }) },
    currentPdfBytesId: 'source-bytes',
    numPages: 1,
    annotations: [{ pageNum: 1, type: 'brush', size: 4, points: [{ x: 20, y: 30 }] }],
    formFieldsData: [{ pageNum: 1, x: 20, y: 30, width: 40, height: 20, fontSize: 12 }],
    editAreasData: [{ pageNum: 1, text: '中文 overlay', pdfX: 10, pdfY: 75 }]
  };
  const { buildExportPayload } = createExportPayloadBuilder({
    pdfState,
    cloneJson: value => structuredClone(value),
    createRequestId: kind => `${kind}-request`
  });
  const payload = await buildExportPayload({ documentId: 'source', contentVersion: 'v1', sourceRevision: 3, draftRevision: 2 });
  assert.equal(payload.sourceRevision, 3);
  assert.equal(payload.requestId, 'export-request');
  assert.deepEqual(payload.edits.annotations[0].pointsPdf, [[10, 85]]);
  assert.equal(payload.edits.annotations[0].sizePdf, 2);
  assert.deepEqual([payload.edits.formFields[0].pdfX, payload.edits.formFields[0].pdfY, payload.edits.formFields[0].pdfW, payload.edits.formFields[0].pdfH], [10, 75, 20, 10]);
  assert.equal(payload.edits.editAreas[0].text, '中文 overlay');
  payload.edits.editAreas[0].text = 'Changed';
  assert.equal(pdfState.editAreasData[0].text, '中文 overlay');
});

test('backend document session uploads once and rejects local experimental results', async () => {
  const { createBackendDocumentSession } = await import('./src/features/documents/backendDocumentSession.js');
  let uploads = 0;
  let checks = 0;
  const pdfState = { currentPdfBytes: new Uint8Array([1, 2, 3]), currentPdfBytesId: 'local' };
  const { ensureBackendDocument } = createBackendDocumentSession({
    pdfState,
    assertBackendReady: async () => { checks += 1; },
    uploadDocument: async () => { uploads += 1; return { documentId: 'uploaded', contentVersion: 'v1', sourceRevision: 4, capabilities: { export: true } }; },
    getDocumentId: metadata => metadata.documentId,
    getDocumentContentVersion: metadata => metadata.contentVersion,
    getDocumentRevision: metadata => metadata.sourceRevision,
    getDocumentCapabilities: metadata => metadata.capabilities
  });
  const tab = { name: '中文.pdf' };
  assert.equal(await ensureBackendDocument(tab), 'uploaded');
  assert.equal(await ensureBackendDocument(tab), 'uploaded');
  assert.equal(uploads, 1);
  assert.equal(checks, 2);
  assert.equal(pdfState.currentPdfBytesId, 'v1');
  assert.equal(tab.sourceRevision, 4);
  tab.offlineExperimentalVersion = true;
  await assert.rejects(ensureBackendDocument(tab), /offline experiment/);
  assert.equal(uploads, 1);
});

test('backend export calls injected download delivery after job completion', async () => {
  const { createExportController } = await import('./src/features/export/exportController.js');
  await withEnvironment(async ({ elements }) => {
    elements.set('export-btn', { innerText: '' });
    const downloads = [];
    const messages = [];
    const calls = [];
    const controller = createExportController({
      pdfState: { annotations: [], formFieldsData: [], editAreasData: [], numPages: 1 },
      cloneJson: value => structuredClone(value),
      createRequestId: kind => `${kind}-request`,
      assertBackendCapability: async ({ capability }) => calls.push(capability),
      assertBackendReady: async () => calls.push('health'),
      createExportJob: async documentId => { calls.push(documentId); return { jobId: 'export-job' }; },
      waitForJob: async jobId => { calls.push(jobId); return { documentId: 'result', filename: '结果.pdf' }; },
      getDocumentDownload: async documentId => { calls.push(documentId); return { downloadUrl: '/result.pdf' }; },
      getDownloadUrl: payload => payload.downloadUrl,
      notifyMiniProgramDownload: url => { messages.push(url); return false; },
      triggerDownload: (url, filename) => downloads.push({ url, filename })
    });
    await controller.exportPdfWithBackend({ documentId: 'source', sourceRevision: 1 });
    assert.deepEqual(calls, ['export', 'health', 'source', 'export-job', 'result']);
    assert.deepEqual(messages, ['/result.pdf']);
    assert.deepEqual(downloads, [{ url: '/result.pdf', filename: '结果.pdf' }]);
  });
});

test('backend export awaits the structured edits payload before submitting', async () => {
  const { createExportController } = await import('./src/features/export/exportController.js');
  await withEnvironment(async ({ elements }) => {
    elements.set('export-btn', { innerText: '' });
    const submitted = [];
    const exportDocument = {
      documentId: 'source',
      sourceRevision: 1,
      contentVersion: 'source-v1'
    };
    const controller = createExportController({
      pdfState: {
        annotations: [{ id: 'annotation-1', pageNum: 1, type: 'highlight', rect: [10, 20, 40, 30], color: '#ffff00', size: 2 }],
        formFieldsData: [],
        editAreasData: [],
        numPages: 1,
        currentPdfDocument: { getPage: async () => ({ getViewport: () => viewport }) }
      },
      cloneJson: value => structuredClone(value),
      createRequestId: kind => `${kind}-request`,
      assertBackendCapability: async () => {},
      assertBackendReady: async () => {},
      createExportJob: async (documentId, payload) => {
        submitted.push({ documentId, payload });
        return { downloadUrl: '/result.pdf' };
      },
      waitForJob: async payload => payload,
      getDocumentDownload: async () => ({ downloadUrl: '/result.pdf' }),
      getDownloadUrl: payload => payload.downloadUrl,
      notifyMiniProgramDownload: () => true,
      triggerDownload: () => {}
    });
    await controller.exportPdfWithBackend(exportDocument);
    assert.equal(submitted[0].documentId, 'source');
    assert.equal(submitted[0].payload.edits.annotations[0].id, 'annotation-1');
    assert.equal(submitted[0].payload.sourceBytesId, 'source-v1');
  });
});

test('export failures do not activate a second engine outside explicit offline mode', async () => {
  const { createExportWorkflowController } = await import('./src/features/export/exportWorkflowController.js');
  await withEnvironment(async ({ elements, alerts }) => {
    elements.set('export-btn', { innerText: '导出' });
    let offlineCalls = 0;
    const { exportPdf } = createExportWorkflowController({
      pdfState: { currentPdfBytes: new Uint8Array([1]) },
      getCurrentTab: () => ({ documentId: 'source' }),
      exportPdfWithBackend: async () => { throw new Error('backend unavailable'); },
      exportPdfOffline: async () => { offlineCalls += 1; }
    });
    await exportPdf();
    assert.equal(offlineCalls, 0);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /backend unavailable/);
    assert.equal(elements.get('export-btn').innerText, '导出');
    window.__PDF_OFFLINE_MODE__ = true;
    await exportPdf();
    assert.equal(offlineCalls, 1);
  });
});

test('re-render flushes pending edits and reloads the current PDF without downloading', async () => {
  const { createExportWorkflowController } = await import('./src/features/export/exportWorkflowController.js');
  await withEnvironment(async ({ elements }) => {
    elements.set('rerender-btn', { innerText: '重新渲染' });
    document.querySelector = () => null;
    const calls = [];
    const tab = { documentId: 'source', bytes: new Uint8Array([1, 2]), bytesId: 'source-v1' };
    const { rerenderPdf } = createExportWorkflowController({
      pdfState: { currentPdfBytes: tab.bytes, currentPdfBytesId: tab.bytesId },
      getCurrentTab: () => tab,
      flushPendingTextEdits: async () => { calls.push('flush'); return null; },
      renderPdfFromBytes: async (bytes, bytesId) => calls.push({ bytes: Array.from(bytes), bytesId }),
      exportPdfWithBackend: async () => calls.push('export'),
      exportPdfOffline: async () => calls.push('offline')
    });
    await rerenderPdf();
    assert.deepEqual(calls, ['flush', { bytes: [1, 2], bytesId: 'source-v1' }]);
    assert.equal(elements.get('rerender-btn').innerText, '重新渲染');
  });
});

test('full backend OCR binds the result revision before rendering and retains history', async () => {
  const { createBackendOcrController } = await import('./src/features/ocr/backendOcrController.js');
  await withEnvironment(async ({ history }) => {
    const tab = { documentId: 'source', contentVersion: 'v1' };
    const bytes = new Uint8Array([9, 8, 7]);
    const calls = [];
    const { fullOcrWithBackend } = createBackendOcrController({
      assertBackendCapability: async ({ capability }) => calls.push(capability),
      ensureBackendDocument: async () => {},
      createOcrJob: async () => ({ jobId: 'ocr-job' }),
      buildOcrPayload: () => ({ scope: 'full' }),
      waitForJob: async () => ({ resultDocumentId: 'ocr-result', readUrl: '/ocr.pdf' }),
      getReadableUrl: metadata => metadata.readUrl,
      getDownloadUrl: metadata => metadata.downloadUrl,
      getDocument: async documentId => ({ documentId, contentVersion: 'v2', bytesId: 'v2', readUrl: '/ocr.pdf' }),
      fetchPdfBytes: async () => bytes,
      applyDocumentMetadataToSession: (session, metadata) => Object.assign(session, metadata),
      renderPdfFromBytes: async (resultBytes, version) => calls.push({ bytes: Array.from(resultBytes), version, documentId: tab.documentId })
    });
    await fullOcrWithBackend(tab, { innerText: '' });
    assert.equal(tab.bytes, bytes);
    assert.equal(tab.contentVersion, 'v2');
    assert.deepEqual(calls, ['ocrFull', { bytes: [9, 8, 7], version: 'v2', documentId: 'ocr-result' }]);
    assert.deepEqual(history, ['Backend OCR']);
  });
});

test('region OCR preserves viewport-to-PDF coordinate conversion and job options', async () => {
  const { createBackendOcrController } = await import('./src/features/ocr/backendOcrController.js');
  let request;
  let polling;
  const { runRegionOcrWithBackend } = createBackendOcrController({
    assertBackendCapability: async () => {},
    ensureBackendDocument: async () => {},
    buildOcrPayload: (tab, payload) => payload,
    createOcrJob: async (documentId, payload) => { request = { documentId, payload }; return { jobId: 'region-job' }; },
    waitForJob: async (jobId, options) => { polling = { jobId, options }; return { text: '区域中文' }; },
    getOcrText: payload => payload.text
  });
  const text = await runRegionOcrWithBackend({ tab: { documentId: 'source' }, pageNum: 2, left: 20, top: 30, width: 40, height: 20, wrapper: { __pdfViewport: viewport, clientWidth: 200, clientHeight: 200 } });
  assert.equal(text, '区域中文');
  assert.equal(request.documentId, 'source');
  assert.deepEqual(request.payload.rectPdf, { x1: 10, y1: 75, x2: 30, y2: 85 });
  assert.deepEqual(polling, { jobId: 'region-job', options: { intervalMs: 1000, timeoutMs: 120000 } });
});

test('offline export produces a separate PDF without changing source bytes', async () => {
  const { createOfflineExportController } = await import('./src/features/export/offlineExportController.js');
  const source = await PDFDocument.create();
  source.addPage([300, 200]);
  const sourceBytes = await source.save();
  const originalBytes = new Uint8Array(sourceBytes);
  await withEnvironment(async () => {
    let resultBytes;
    let savedName;
    window.showSaveFilePicker = async options => {
      savedName = options.suggestedName;
      return { createWritable: async () => ({ write: async bytes => { resultBytes = bytes; }, close: async () => {} }) };
    };
    const tab = { documentId: 'source' };
    const { exportPdfOffline } = createOfflineExportController({
      pdfState: { currentPdfBytes: sourceBytes, annotations: [], formFieldsData: [], editAreasData: [] },
      getCurrentTab: () => tab
    });
    await exportPdfOffline();
    assert.equal(savedName, 'offline-experimental-export.pdf');
    assert.equal((await PDFDocument.load(resultBytes)).getPageCount(), 1);
    assert.deepEqual(sourceBytes, originalBytes);
    assert.equal(tab.offlineExperimentalVersion, true);
    assert.equal(tab.offlineSourceDocumentId, 'source');
  });
});
