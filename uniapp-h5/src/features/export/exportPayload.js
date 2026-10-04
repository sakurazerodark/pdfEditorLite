export const createExportPayloadBuilder = ({
  pdfState,
  cloneJson,
  createRequestId
}) => {
  const buildExportPayload = async (tab) => {
    const viewportCache = new Map();
    const getViewport = async (pageNum) => {
      if (!viewportCache.has(pageNum)) {
        const page = await pdfState.currentPdfDocument.getPage(pageNum);
        viewportCache.set(pageNum, page.getViewport({ scale: 1.5 }));
      }
      return viewportCache.get(pageNum);
    };
    const toPdfPoint = (viewport, x, y) => {
      const [pdfX, pdfY] = viewport.convertToPdfPoint(x, y);
      return [pdfX, pdfY];
    };
    const toPdfRect = (viewport, x, y, width, height) => {
      const points = [
        toPdfPoint(viewport, x, y),
        toPdfPoint(viewport, x + width, y),
        toPdfPoint(viewport, x, y + height),
        toPdfPoint(viewport, x + width, y + height)
      ];
      const xs = points.map(([pointX]) => pointX);
      const ys = points.map(([, pointY]) => pointY);
      return {
        points,
        pdfX: Math.min(...xs),
        pdfY: Math.min(...ys),
        pdfW: Math.max(...xs) - Math.min(...xs),
        pdfH: Math.max(...ys) - Math.min(...ys)
      };
    };

    const annotations = await Promise.all(cloneJson(pdfState.annotations).map(async (annotation) => {
      const pageNum = Number(annotation.pageNum);
      if (!Number.isInteger(pageNum) || pageNum < 1) return annotation;
      const viewport = await getViewport(pageNum);
      const size = Math.max(Number(annotation.size) || 1, 0.1);
      const [sizeX1, sizeY1] = toPdfPoint(viewport, 0, 0);
      const [sizeX2, sizeY2] = toPdfPoint(viewport, size, 0);
      const normalized = {
        ...annotation,
        sizePdf: Math.hypot(sizeX2 - sizeX1, sizeY2 - sizeY1)
      };

      if (annotation.type === 'brush' && Array.isArray(annotation.points)) {
        normalized.pointsPdf = annotation.points.map(point => toPdfPoint(viewport, Number(point.x), Number(point.y)));
      } else if (Array.isArray(annotation.rect) && annotation.rect.length === 4) {
        const [left, top, right, bottom] = annotation.rect.map(Number);
        const rectPdf = toPdfRect(viewport, left, top, right - left, bottom - top);
        normalized.rectPdf = rectPdf.points;
        if (annotation.type === 'underline') {
          normalized.pointsPdf = [
            toPdfPoint(viewport, left, bottom),
            toPdfPoint(viewport, right, bottom)
          ];
        }
        if (annotation.type === 'highlight') normalized.opacity = 0.4;
      }
      return normalized;
    }));

    const formFields = await Promise.all(cloneJson(pdfState.formFieldsData).map(async (field) => {
      const pageNum = Number(field.pageNum);
      if (!Number.isInteger(pageNum) || pageNum < 1) return field;
      const viewport = await getViewport(pageNum);
      const rectPdf = toPdfRect(viewport, Number(field.x), Number(field.y), Number(field.width), Number(field.height));
      return {
        ...field,
        pdfX: rectPdf.pdfX,
        pdfY: rectPdf.pdfY,
        pdfW: rectPdf.pdfW,
        pdfH: rectPdf.pdfH,
        fontSizePdf: (Number(field.fontSize) || 12) / (viewport.scale || 1.5)
      };
    }));

    return {
      schemaVersion: 1,
      documentId: tab?.documentId || null,
      sourceBytesId: tab?.contentVersion || pdfState.currentPdfBytesId,
      sourceRevision: tab?.sourceRevision ?? null,
      draftRevision: tab?.draftRevision ?? null,
      requestId: createRequestId('export'),
      pageCount: pdfState.numPages,
      edits: {
        annotations,
        formFields,
        editAreas: cloneJson(pdfState.editAreasData)
      },
      options: {
        flatten: true,
        preserveForms: false
      }
    };
  };

  return { buildExportPayload };
};
