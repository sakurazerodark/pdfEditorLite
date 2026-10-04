import { getRunsViewportRect } from '../../utils/pdfCoordinates.js';

export const flattenTextLayoutRuns = (layout) => (layout?.pages || []).flatMap(page =>
  (page.blocks || []).flatMap(block =>
    (block.lines || []).flatMap(line => (line.runs || []).map(run => ({
      ...run,
      lineId: line.id,
      blockId: block.id,
      lineEditTarget: line.editTarget || null
    })))
  )
);

export const normalizedText = (value) => String(value || '').replace(/\s+/g, ' ').trim();

export const getPointerPointInLayer = (event, textLayer) => {
  const rect = textLayer.getBoundingClientRect();
  const style = getComputedStyle(textLayer);
  const width = parseFloat(style.width) || textLayer.offsetWidth || rect.width;
  const height = parseFloat(style.height) || textLayer.offsetHeight || rect.height;
  const scaleX = rect.width / width || 1;
  const scaleY = rect.height / height || 1;
  return { x: (event.clientX - rect.left) / scaleX, y: (event.clientY - rect.top) / scaleY };
};

export const getRunMatchDistance = (run, target, textLayer, viewport) => {
  if (!viewport || !Number.isFinite(run.pdfX) || !Number.isFinite(run.pdfY)) return Infinity;
  const targetRect = target.getBoundingClientRect();
  const [x0, y0] = viewport.convertToViewportPoint(run.pdfX, run.pdfY + run.pdfH);
  const [x1, y1] = viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY);
  const targetCenter = getPointerPointInLayer({ clientX: targetRect.left + targetRect.width / 2, clientY: targetRect.top + targetRect.height / 2 }, textLayer);
  return Math.hypot((x0 + x1) / 2 - targetCenter.x, (y0 + y1) / 2 - targetCenter.y);
};

export const rangeTextSpans = (range, textLayer) => [...textLayer.querySelectorAll('span')].filter(span => {
  try { return range.intersectsNode(span); } catch { return false; }
});

export const getRunRangeDistance = (run, range, textLayer, viewport) => {
  if (!viewport || !range || !Number.isFinite(run.pdfX) || !Number.isFinite(run.pdfY)) return Infinity;
  const rangeRect = range.getBoundingClientRect();
  const [x0, y0] = viewport.convertToViewportPoint(run.pdfX, run.pdfY + run.pdfH);
  const [x1, y1] = viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY);
  const rangeCenter = getPointerPointInLayer({ clientX: rangeRect.left + rangeRect.width / 2, clientY: rangeRect.top + rangeRect.height / 2 }, textLayer);
  return Math.hypot((x0 + x1) / 2 - rangeCenter.x, (y0 + y1) / 2 - rangeCenter.y);
};

export const updateNativeSelectionBoxElement = (state, box) => {
  if (!state?.element) return;
  state.element.style.left = `${box.left}px`;
  state.element.style.top = `${box.top}px`;
  state.element.style.width = `${box.width}px`;
  state.element.style.height = `${box.height}px`;
};

export const createNativeLineEditTarget = (runs, textLayer, viewport) => {
  const rect = getRunsViewportRect(runs, viewport);
  if (!rect) return null;
  const sourceRun = runs[0] || {};
  const target = document.createElement('div');
  target.className = 'text-run-editable-range text-run-line-editable';
  target.dataset.nativeTextLineOverlay = 'true';
  target.textContent = runs.map(run => run.text || '').join('');
  target.style.left = `${rect.left}px`;
  target.style.top = `${rect.top}px`;
  target.style.width = `${Math.max(rect.right - rect.left, 1)}px`;
  target.style.height = `${Math.max(rect.bottom - rect.top, 1)}px`;
  target.style.position = 'absolute';
  target.style.zIndex = '21';
  target.style.pointerEvents = 'auto';
  target.style.whiteSpace = 'pre';
  const fontSize = Number(sourceRun.fontSize);
  if (fontSize > 0) {
    const fontScale = viewport.transform
      ? Math.hypot(viewport.transform[0], viewport.transform[1])
      : Math.abs(viewport.scale || 1);
    target.style.fontSize = `${fontSize * fontScale}px`;
  }
  target.style.lineHeight = `${Math.max(rect.bottom - rect.top, 1)}px`;
  textLayer.appendChild(target);
  return target;
};

export const getRunSpan = (run, textLayer, viewport) => {
  const runText = normalizedText(run.text);
  const spans = [...textLayer.querySelectorAll('span')];
  const matching = spans.filter(span => {
    const spanText = normalizedText(span.textContent);
    return spanText === runText || spanText.includes(runText) || runText.includes(spanText);
  });
  return matching.sort((a, b) => getRunMatchDistance(run, a, textLayer, viewport) - getRunMatchDistance(run, b, textLayer, viewport))[0] || null;
};
