const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const puppeteer = require('puppeteer');

let server;
let browser;
let origin;

before(async () => {
  const { createServer } = await import('vite');
  server = await createServer({ root: __dirname, server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' });
  await server.listen();
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await puppeteer.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

for (const width of [320, 375, 480, 768, 1280]) {
  test(`tool panels stay directly above navigation at ${width}px`, async () => {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width, height: 850 });
      await page.setRequestInterception(true);
      page.on('request', request => {
        if (new URL(request.url()).origin === origin) void request.continue();
        else void request.abort();
      });
      await page.goto(origin);
      await page.waitForSelector('.panel-toggle');
      await page.evaluate(async () => {
        const { pdfState } = await import('/src/utils/pdfState.js');
        pdfState.tabs = [{ id: 'layout-fixture', name: 'layout.pdf' }];
        pdfState.activeTabId = 'layout-fixture';
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await page.waitForFunction(() => document.querySelector('#bottom-area').getBoundingClientRect().height > 0);
      await page.waitForFunction(() => document.querySelector('#bottom-area').getAnimations().length === 0);
      let expectedHeight;
      for (const panelName of ['annotate', 'pages', 'form', 'edit', 'ocr']) {
        await page.evaluate(panelName => {
          const index = ['annotate', 'pages', 'form', 'edit', 'ocr'].indexOf(panelName);
          document.querySelectorAll('.nav-item')[index].click();
        }, panelName);
        const layout = await page.evaluate(() => {
          const panel = document.querySelector('.tool-panel.active');
          const panelRect = panel.getBoundingClientRect();
          const navigationRect = document.querySelector('.nav-bar').getBoundingClientRect();
          const inactive = [...document.querySelectorAll('.tool-panel:not(.active)')];
          return {
            visiblePanels: [...document.querySelectorAll('.tool-panel')].filter(element => getComputedStyle(element).display !== 'none').length,
            inactiveHeights: inactive.map(element => element.getBoundingClientRect().height),
            height: panelRect.height,
            gap: navigationRect.top - panelRect.bottom,
            bottomSpace: innerHeight - navigationRect.bottom,
            labelSize: parseFloat(getComputedStyle(panel.querySelector('button')).fontSize),
            toggleVisible: document.querySelector('.panel-toggle').getBoundingClientRect().height > 0
          };
        });
        assert.equal(layout.visiblePanels, 1, panelName);
        assert.ok(layout.inactiveHeights.every(height => height === 0), panelName);
        assert.ok(layout.gap >= 0 && layout.gap <= 12, `${panelName}: gap ${layout.gap}`);
        assert.ok(layout.height <= 90, `${panelName}: height ${layout.height}`);
        expectedHeight ??= layout.height;
        assert.equal(layout.height, expectedHeight, `${panelName}: single-row height`);
        assert.ok(layout.bottomSpace >= 0 && layout.bottomSpace <= 24, `bottom space ${layout.bottomSpace}`);
        assert.ok(layout.labelSize >= 12);
        assert.ok(layout.toggleVisible);
        await page.click('.panel-toggle');
        assert.equal(await page.$eval('.panels-wrapper', element => element.getBoundingClientRect().height), 0);
        await page.click('.panel-toggle');
      }
      await page.evaluate(() => document.querySelectorAll('.nav-item')[1].click());
      const scrollPanel = () => page.$eval('.tool-panel.active', element => ({ width: element.clientWidth, contentWidth: element.scrollWidth, left: element.scrollLeft }));
      const initialScroll = await scrollPanel();
      assert.ok(initialScroll.contentWidth > initialScroll.width, 'page tools overflow in one row');
      if (width > 480) await page.click('.panel-scroll-right');
      else await page.$eval('.tool-panel.active', element => element.scrollBy({ left: 100 }));
      await page.waitForFunction(() => document.querySelector('.tool-panel.active').scrollLeft > 0);
      await page.evaluate(() => document.querySelectorAll('.nav-item')[0].click());
      await page.click('#tool-brush');
      const brushHeight = await page.$eval('.tool-panel.active', element => element.getBoundingClientRect().height);
      assert.equal(brushHeight, expectedHeight, 'brush options stay in the same row');
    } finally {
      await page.close();
    }
  });
}
