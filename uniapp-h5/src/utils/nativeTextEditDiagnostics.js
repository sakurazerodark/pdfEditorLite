export const describeTextEditNode = (node) => node ? {
  tag: node.tagName || node.nodeName || null,
  id: node.id || null,
  className: typeof node.className === 'string' ? node.className : null,
  connected: Boolean(node.isConnected),
  contentEditable: node.contentEditable || null
} : null;

export const observeNativeTextEdit = (target, log, isEnabled) => {
  const ownerDocument = target.ownerDocument;
  const browserWindow = ownerDocument.defaultView;
  const textLayer = target.closest('.text-layer');
  const pageWrapper = target.closest('.page-wrapper');
  const ancestors = [];
  for (let ancestor = target; ancestor; ancestor = ancestor.parentElement) {
    ancestors.push(ancestor);
  }
  const listeners = [];
  const frames = new Set();
  let stopped = false;

  const snapshot = () => {
    const rect = target.getBoundingClientRect();
    const styles = browserWindow.getComputedStyle(target);
    const selectionStyles = browserWindow.getComputedStyle(target, '::selection');
    const selection = ownerDocument.getSelection();
    return {
      target: describeTextEditNode(target),
      activeElement: describeTextEditNode(ownerDocument.activeElement),
      focused: ownerDocument.activeElement === target,
      textLength: target.textContent?.length || 0,
      rect: rect.toJSON(),
      styles: Object.fromEntries(['display', 'visibility', 'opacity', 'color', 'backgroundColor', 'pointerEvents', 'zIndex', 'overflow', 'transform'].map(key => [key, styles[key]])),
      selectionStyles: { color: selectionStyles.color, backgroundColor: selectionStyles.backgroundColor },
      centerHit: describeTextEditNode(ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
      selection: selection ? {
        collapsed: selection.isCollapsed,
        rangeCount: selection.rangeCount,
        anchor: describeTextEditNode(selection.anchorNode?.parentElement),
        focus: describeTextEditNode(selection.focusNode?.parentElement),
        anchorOffset: selection.anchorOffset,
        focusOffset: selection.focusOffset
      } : null,
      ancestors: ancestors.map(ancestor => {
        const ancestorStyles = browserWindow.getComputedStyle(ancestor);
        return {
          ...describeTextEditNode(ancestor),
          display: ancestorStyles.display,
          visibility: ancestorStyles.visibility,
          opacity: ancestorStyles.opacity,
          pointerEvents: ancestorStyles.pointerEvents,
          overflow: ancestorStyles.overflow
        };
      })
    };
  };

  const emit = (event, details = {}) => {
    if (!stopped && isEnabled()) log(event, { ...details, snapshot: snapshot() });
  };
  const listen = (node, type, handler) => {
    node.addEventListener(type, handler, { capture: true, passive: true });
    listeners.push(() => node.removeEventListener(type, handler, true));
  };
  const scheduleSnapshot = (reason) => {
    const frame = browserWindow.requestAnimationFrame(() => {
      frames.delete(frame);
      emit('edit:frame', { reason });
    });
    frames.add(frame);
  };

  for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click', 'focus', 'blur', 'focusin', 'focusout', 'beforeinput', 'input', 'keydown', 'compositionstart', 'compositionend']) {
    listen(ownerDocument, type, event => {
      if (!isEnabled()) {
        stop('debug-disabled');
        return;
      }
      if (type === 'keydown' && !['Enter', 'Escape', 'Tab'].includes(event.key)) return;
      const withinTarget = event.target === target || target.contains(event.target);
      if (!withinTarget && !['pointerdown', 'mousedown', 'click', 'focus', 'focusin'].includes(type)) return;
      const details = {
        eventTarget: describeTextEditNode(event.target),
        relatedTarget: describeTextEditNode(event.relatedTarget),
        withinTarget,
        eventPhase: event.eventPhase,
        defaultPrevented: event.defaultPrevented,
        trusted: event.isTrusted,
        button: event.button ?? null,
        pointerId: event.pointerId ?? null,
        clientX: event.clientX ?? null,
        clientY: event.clientY ?? null,
        key: type === 'keydown' ? event.key : null,
        inputType: event.inputType || null,
        isComposing: event.isComposing || false
      };
      emit(`edit:event:${type}`, details);
      browserWindow.queueMicrotask(() => emit(`edit:event-complete:${type}`, {
        ...details,
        defaultPrevented: event.defaultPrevented
      }));
      if (['pointerup', 'click', 'blur', 'input'].includes(type)) scheduleSnapshot(type);
    });
  }
  listen(ownerDocument, 'selectionchange', () => emit('edit:selectionchange'));
  listen(browserWindow, 'blur', () => emit('edit:window-blur'));

  const stop = (reason = 'cleanup') => {
    if (stopped) return;
    emit('edit:trace-stop', { reason });
    stopped = true;
    observer.disconnect();
    listeners.forEach(remove => remove());
    frames.forEach(frame => browserWindow.cancelAnimationFrame(frame));
    frames.clear();
  };
  const observer = new browserWindow.MutationObserver(records => {
    if (!isEnabled()) {
      stop('debug-disabled');
      return;
    }
    const relevant = records.filter(record => record.type === 'attributes'
      ? ancestors.includes(record.target)
      : record.target === target || target.contains(record.target)
        || [...record.removedNodes].some(node => node === target || node.contains(target)));
    if (!target.isConnected || relevant.length) {
      emit(target.isConnected ? 'edit:dom-change' : 'edit:detached', {
        textLayerConnected: Boolean(textLayer?.isConnected),
        pageConnected: Boolean(pageWrapper?.isConnected),
        mutations: relevant.slice(0, 10).map(record => ({
          type: record.type,
          target: describeTextEditNode(record.target),
          attribute: record.attributeName,
          oldValue: record.oldValue,
          newValue: record.type === 'attributes' ? record.target.getAttribute(record.attributeName) : null,
          removed: [...record.removedNodes].slice(0, 5).map(describeTextEditNode)
        }))
      });
    }
    if (!target.isConnected) stop('target-detached');
  });
  observer.observe(ownerDocument.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeOldValue: true,
    attributeFilter: ['class', 'style', 'contenteditable', 'hidden'],
    characterData: true
  });
  emit('edit:trace-start');
  scheduleSnapshot('after-begin');
  return { target, snapshot: reason => emit('edit:snapshot', { reason }), stop };
};
