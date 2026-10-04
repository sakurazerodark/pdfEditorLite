export const getBoxPdfRect = (wrapper, { x, y, width, height }) => {
  const viewport = wrapper?.__pdfViewport;
  if (viewport?.convertToPdfPoint) {
    const [x1, y1] = viewport.convertToPdfPoint(x, y + height);
    const [x2, y2] = viewport.convertToPdfPoint(x + width, y);
    return {
      pdfX: Math.min(x1, x2),
      pdfY: Math.min(y1, y2),
      pdfW: Math.abs(x2 - x1),
      pdfH: Math.abs(y2 - y1)
    };
  }

  return {
    pdfX: x / 1.5,
    pdfY: ((wrapper?.clientHeight || 0) - y - height) / 1.5,
    pdfW: width / 1.5,
    pdfH: height / 1.5
  };
};

export const getBoxEventCoords = (event) => {
  if (event.touches && event.touches.length > 0) {
    return { x: event.touches[0].clientX, y: event.touches[0].clientY };
  }
  return { x: event.clientX, y: event.clientY };
};

export const normalizeSelectionBox = (start, end) => ({
  left: Math.min(start.x, end.x),
  top: Math.min(start.y, end.y),
  right: Math.max(start.x, end.x),
  bottom: Math.max(start.y, end.y),
  width: Math.abs(end.x - start.x),
  height: Math.abs(end.y - start.y)
});

export const getRunViewportRect = (run, viewport) => {
  if (!viewport || !Number.isFinite(run.pdfX) || !Number.isFinite(run.pdfY)) return null;
  const points = [
    viewport.convertToViewportPoint(run.pdfX, run.pdfY),
    viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY),
    viewport.convertToViewportPoint(run.pdfX, run.pdfY + run.pdfH),
    viewport.convertToViewportPoint(run.pdfX + run.pdfW, run.pdfY + run.pdfH)
  ];
  return {
    left: Math.min(...points.map(point => point[0])),
    top: Math.min(...points.map(point => point[1])),
    right: Math.max(...points.map(point => point[0])),
    bottom: Math.max(...points.map(point => point[1]))
  };
};

export const getRunsViewportRect = (runs, viewport) => {
  const rects = runs.map(run => getRunViewportRect(run, viewport)).filter(Boolean);
  if (!rects.length) return null;
  return {
    left: Math.min(...rects.map(rect => rect.left)),
    top: Math.min(...rects.map(rect => rect.top)),
    right: Math.max(...rects.map(rect => rect.right)),
    bottom: Math.max(...rects.map(rect => rect.bottom))
  };
};
