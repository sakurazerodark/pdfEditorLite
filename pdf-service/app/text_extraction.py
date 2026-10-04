"""Low-level PDF text extraction independent of service storage wiring."""

from __future__ import annotations

from typing import Any

import fitz
from fastapi import HTTPException

from .export_geometry import rect_from_points


def span_color(value: Any) -> str | None:
    if not isinstance(value, int):
        return None
    return f"#{value & 0xFFFFFF:06x}"


def pdf_rect_from_page_bbox(page: fitz.Page, bbox: Any) -> fitz.Rect | None:
    """Convert PyMuPDF page-space bboxes into PDF user space."""
    if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
        return None
    try:
        x0, y0, x1, y1 = (float(value) for value in bbox[:4])
    except (TypeError, ValueError):
        return None
    if x1 <= x0 or y1 <= y0:
        return None
    try:
        inverse = ~page.transformation_matrix
        points = [
            fitz.Point(x0, y0) * inverse,
            fitz.Point(x1, y0) * inverse,
            fitz.Point(x0, y1) * inverse,
            fitz.Point(x1, y1) * inverse,
        ]
    except (ArithmeticError, ValueError):
        return None
    return rect_from_points(points)


def extract_text_pages(source_bytes: bytes, page_number: int | None = None) -> list[dict[str, Any]]:
    try:
        document = fitz.open(stream=source_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to parse PDF document: {exc}") from exc

    try:
        page_indexes = range(document.page_count)
        if page_number is not None:
            if page_number > document.page_count:
                raise HTTPException(status_code=404, detail="PDF page not found")
            page_indexes = (page_number - 1,)

        pages: list[dict[str, Any]] = []
        for page_index in page_indexes:
            page = document.load_page(page_index)
            spans: list[dict[str, Any]] = []
            for block in page.get_text("dict").get("blocks", []):
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    for span in line.get("spans", []):
                        text = str(span.get("text") or "")
                        rect = pdf_rect_from_page_bbox(page, span.get("bbox"))
                        if not text or rect is None or rect.is_empty:
                            continue
                        spans.append({
                            "pageNum": page_index + 1,
                            "text": text,
                            "font": span.get("font"),
                            "fontSize": float(span["size"]) if span.get("size") is not None else None,
                            "color": span_color(span.get("color")),
                            "pdfX": rect.x0,
                            "pdfY": rect.y0,
                            "pdfW": rect.width,
                            "pdfH": rect.height,
                        })
            pages.append({
                "pageNum": page_index + 1,
                "width": float(page.mediabox.width),
                "height": float(page.mediabox.height),
                "spans": spans,
            })
        return pages
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to extract PDF text: {exc}") from exc
    finally:
        document.close()


def load_pdf_page_count(source_bytes: bytes) -> int:
    try:
        document = fitz.open(stream=source_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to parse PDF document: {exc}") from exc
    try:
        return document.page_count
    finally:
        document.close()
