const assert = require('node:assert/strict');
const { test } = require('node:test');

const createAnnotationHarness = () => {
  const canvasListeners = new Map();
  const windowListeners = new Map();
  const canvas = {
    width: 400,
    height: 600,
    getContext: () => ({ clearRect() {} }),
    closest: () => wrapper,
    addEventListener: (type, handler) => canvasListeners.set(type, handler)
  };
  const formOverlay = {
    querySelectorAll: () => [],
    appendChild() {}
  };
  const wrapper = {
    querySelector: selector => selector === '.form-overlay' ? formOverlay : null
  };

  globalThis.window = {
    addEventListener: (type, handler) => windowListeners.set(type, handler)
  };

  return { canvas, canvasListeners, windowListeners };
};

test('touchend without an active annotation does not cancel mobile clicks', async () => {
  const { createAnnotationController } = await import('./src/features/annotations/annotationController.js');
  const harness = createAnnotationHarness();
  const pdfState = { currentTool: 'pan', annotations: [] };
  const { setupAnnotationLayer } = createAnnotationController({
    pdfState,
    nextZIndex: () => 101,
    ensureZIndex() {}
  });

  try {
    setupAnnotationLayer(harness.canvas, 1, {});
    let prevented = false;
    harness.windowListeners.get('touchend')({
      type: 'touchend',
      cancelable: true,
      preventDefault: () => { prevented = true; }
    });
    assert.equal(prevented, false);
  } finally {
    delete globalThis.window;
  }
});
