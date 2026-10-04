const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, before, test } = require('node:test');
const puppeteer = require('puppeteer');

const source = readFileSync(join(__dirname, 'src/utils/nativeTextEditDiagnostics.js'), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
let browser;

before(async () => {
  browser = await puppeteer.launch({ headless: true });
});

after(async () => {
  await browser?.close();
});

const withTrace = async (verify) => {
  const page = await browser.newPage();
  try {
    await page.setContent('<div id="pdf-container"><div class="page-wrapper"><div class="text-layer"><span id="editor" style="display:inline-block;width:150px;height:30px">Original</span></div></div></div><button id="outside">Outside</button>');
    await page.evaluate(async (url) => {
      const { observeNativeTextEdit } = await import(url);
      window.entries = [];
      window.debugEnabled = true;
      window.trace = observeNativeTextEdit(document.getElementById('editor'), (event, details) => {
        window.entries.push({ event, ...details });
      }, () => window.debugEnabled);
    }, moduleUrl);
    await verify(page);
  } finally {
    await page.close();
  }
};

test('logs focus, blur, input and ancestor visibility without changing editing', async () => {
  await withTrace(async page => {
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = '.text-layer ::selection { color: transparent; }';
      document.head.appendChild(style);
      const editor = document.getElementById('editor');
      editor.contentEditable = 'true';
      editor.focus();
    });
    await page.keyboard.type('Replacement');
    await page.click('#outside');
    await page.evaluate(() => {
      document.querySelector('.text-layer').style.display = 'none';
    });
    await page.waitForFunction(() => window.entries.some(entry => entry.event === 'edit:dom-change' && entry.snapshot.ancestors.some(ancestor => ancestor.display === 'none')));
    const entries = await page.evaluate(() => window.entries);
    for (const event of ['edit:trace-start', 'edit:event:focus', 'edit:event:blur', 'edit:event:beforeinput', 'edit:event:input', 'edit:dom-change']) {
      assert.ok(entries.some(entry => entry.event === event), `Missing ${event}`);
    }
    assert.ok(entries.some(entry => entry.event === 'edit:event:blur' && entry.relatedTarget.id === 'outside'));
    assert.ok(entries.some(entry => entry.event === 'edit:event:input' && entry.snapshot.textLength > 'Original'.length));
    assert.equal(await page.$eval('#editor', editor => editor.contentEditable), 'true');
    assert.ok(entries.some(entry => entry.snapshot.selectionStyles.color === 'rgba(0, 0, 0, 0)'));
  });
});

test('captures event cancellation after dispatch without canceling events itself', async () => {
  await withTrace(async page => {
    await page.evaluate(() => {
      const editor = document.getElementById('editor');
      const untouched = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      editor.dispatchEvent(untouched);
      window.untouchedPrevented = untouched.defaultPrevented;
      editor.addEventListener('click', event => event.preventDefault());
      editor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    const result = await page.evaluate(() => ({ entries: window.entries, untouchedPrevented: window.untouchedPrevented }));
    assert.equal(result.untouchedPrevented, false);
    assert.ok(result.entries.some(entry => entry.event === 'edit:event-complete:click' && entry.defaultPrevented));
  });
});

test('detects removal of the editor or its entire page and stops tracing', async () => {
  for (const selector of ['#editor', '.page-wrapper']) {
    await withTrace(async page => {
      await page.evaluate(targetSelector => document.querySelector(targetSelector).remove(), selector);
      await page.waitForFunction(() => window.entries.some(entry => entry.event === 'edit:detached'));
      const entries = await page.evaluate(() => window.entries);
      const detached = entries.find(entry => entry.event === 'edit:detached');
      assert.equal(detached.snapshot.target.connected, false);
      assert.equal(detached.pageConnected, selector !== '.page-wrapper');
      assert.ok(entries.some(entry => entry.event === 'edit:trace-stop' && entry.reason === 'target-detached'));
      await page.evaluate(() => {
        window.entries = [];
        document.getElementById('outside').click();
      });
      assert.deepEqual(await page.evaluate(() => window.entries), []);
    });
  }
});

test('cleanup and disabling diagnostics leave no further events', async () => {
  for (const disable of [false, true]) {
    await withTrace(async page => {
      await page.evaluate(disableDebug => {
        if (disableDebug) window.debugEnabled = false;
        else window.trace.stop('test-cleanup');
        window.entries = [];
        document.getElementById('editor').dispatchEvent(new MouseEvent('click', { bubbles: true }));
        document.getElementById('editor').style.display = 'none';
      }, disable);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(await page.evaluate(() => window.entries), []);
    });
  }
});
