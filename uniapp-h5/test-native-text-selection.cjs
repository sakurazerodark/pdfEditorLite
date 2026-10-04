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

test('editor masks the canvas once and grows horizontally without shrinking below the source', async () => {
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
    assert.equal(before.transform, 'none');
    assert.equal(before.tag, 'DIV');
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
      const originalFamily = await page.$eval('.text-layer span', span => getComputedStyle(span).fontFamily);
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
      assert.equal(style.fontSize, 12 * scale);
      assert.equal(style.fontFamily, originalFamily);
      assert.ok(style.title.includes('Helvetica'));
      assert.ok(style.title.includes('12 pt'));
      await page.keyboard.press('Escape');
    });
  }
});

test('job polling starts quickly, backs off to one second, and keeps other jobs at the default interval', async () => {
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
        await waitForJob('poll-fixture', { intervalMs: 150, maxIntervalMs: 1000, backoffFactor: 1.5 });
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
    assert.deepEqual(result.fast, [150, 225, 337.5, 506.25, 759.375, 1000, 1000]);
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

test('IME confirmation and cancellation keys do not finish the PDF edit', async () => {
  for (const key of [
    { key: 'Enter', isComposing: true },
    { key: 'Escape', isComposing: true },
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

test('ordinary Enter submits the replacement, polls the job and renders result PDF bytes', async () => {
  await withPdf([], async (page, infoLogs, { submissions, jobQueries }) => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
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
    await page.waitForFunction(() => Boolean(window.pendingEditSnapshot));
    const pending = await page.evaluate(() => window.pendingEditSnapshot);
    assert.equal(pending.progress, '正在提交文字替换任务...');
    assert.equal(pending.overlays, 0);
    assert.equal(pending.ranges, 0);
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'));
    assert.ok(await page.evaluate(() => window.progressMessages.includes('正在替换 PDF 文本...')));
    assert.ok(await page.evaluate(() => window.toasts.some(message => /文字已替换（耗时 \d+\.\d 秒）/.test(message))));
  }, { beforeSubmissionResponse: page => page.evaluate(() => {
    window.pendingEditSnapshot = {
      progress: document.getElementById('loading').innerText,
      overlays: document.querySelectorAll('[data-native-text-line-overlay]').length,
      ranges: document.querySelectorAll('.text-run-editable-range').length
    };
  }) });
});

test('a replacement reports a default-font substitution and retained point size', async () => {
  await withPdf([], async page => {
    await dragLines(page, [0]);
    await page.click('.text-run-editable-range');
    await page.waitForFunction(() => document.activeElement?.classList.contains('text-run-editing'));
    await page.keyboard.type('Changed');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:done'));
    const toast = await page.evaluate(() => window.toasts.find(message => message.includes('文字已替换')));
    assert.ok(toast.includes('已替换为默认字体 Helvetica'));
    assert.ok(toast.includes('字号保持 12 pt'));
    assert.ok(toast.includes('未嵌入'));
  }, { resultTextStyle: { sourceFont: 'MissingFont', fontName: 'Helvetica', fontSize: 12, fontSubstituted: true, reason: '原字体未嵌入' } });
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
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:error'));
    assert.equal(submissions.length, 1);
    assert.equal(jobQueries.length, 0);
    assert.ok(await page.evaluate(() => window.toasts.some(message => message.includes('Replacement rejected'))));
    const result = await page.evaluate(async () => {
      const { pdfState } = await import('/src/utils/pdfState.js');
      return {
        documentId: pdfState.tabs.find(item => item.id === pdfState.activeTabId).documentId,
        renderedResult: window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:rendered'),
        text: document.querySelector('.text-layer').textContent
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
    await page.waitForFunction(() => window.__PDF_TEXT_EDIT_LOG__.some(entry => entry.event === 'finish:error'));
    const result = await page.evaluate(() => ({
      errorCode: window.__PDF_TEXT_EDIT_LOG__.find(entry => entry.event === 'finish:error').errorCode,
      toast: window.toasts.find(message => message.includes('ASCII')),
      overlays: document.querySelectorAll('[data-native-text-line-overlay]').length
    }));
    assert.equal(jobQueries.length, 1);
    assert.equal(result.errorCode, 'replacement_overflow');
    assert.ok(result.toast.includes('不能覆盖邻近内容或越过页边界'));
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
