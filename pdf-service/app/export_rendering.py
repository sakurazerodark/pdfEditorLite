"""Rendering helpers for structured export edits."""

from __future__ import annotations

from typing import Any

import fitz

from .export_geometry import (
    get_edit_rect,
    get_font_options,
    parse_hex_color,
    pdf_point_to_page,
    rect_from_points,
)


def apply_edit_areas(document: fitz.Document, edit_areas: list[dict[str, Any]]) -> None:
    for area in edit_areas:
        if not isinstance(area, dict):
            continue
        page_index = int(area.get("pageNum") or 0) - 1
        if page_index < 0 or page_index >= document.page_count:
            continue

        page = document.load_page(page_index)
        rect = get_edit_rect(area, page)
        if rect is None:
            continue

        if area.get("originalPdfX") is not None:
            mask_rect = get_edit_rect({
                "pdfX": area.get("originalPdfX"),
                "pdfY": area.get("originalPdfY"),
                "pdfW": area.get("originalPdfW", area.get("pdfW")),
                "pdfH": area.get("originalPdfH", area.get("pdfH")),
            }, page) or rect
            page.draw_rect(mask_rect, color=None, fill=(1, 1, 1), overlay=True)

        if area.get("hasBg") and area.get("bgColor"):
            page.draw_rect(rect, color=None, fill=parse_hex_color(area.get("bgColor"), (1, 1, 1)), overlay=True)
        if area.get("hasBorder") and area.get("borderColor"):
            page.draw_rect(rect, color=parse_hex_color(area.get("borderColor")), width=1, overlay=True)

        text = str(area.get("text") or "")
        if not text:
            continue
        font_size = float(area.get("fontSize") or 12)
        page.insert_textbox(
            rect,
            text,
            fontsize=max(font_size, 1),
            color=parse_hex_color(area.get("color")),
            overlay=True,
            **get_font_options(text),
        )


def parse_pdf_points(value: Any) -> list[fitz.Point]:
    if not isinstance(value, list):
        return []
    points: list[fitz.Point] = []
    for item in value:
        try:
            if isinstance(item, dict):
                points.append(fitz.Point(float(item["x"]), float(item["y"])))
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                points.append(fitz.Point(float(item[0]), float(item[1])))
        except (KeyError, TypeError, ValueError):
            continue
    return points


def get_annotation_rect(annotation: dict[str, Any], page: fitz.Page) -> fitz.Rect | None:
    raw = annotation.get("rectPdf")
    points = parse_pdf_points(raw)
    if len(points) < 2 and isinstance(raw, dict):
        try:
            points = [
                fitz.Point(float(raw["x1"]), float(raw["y1"])),
                fitz.Point(float(raw["x2"]), float(raw["y2"])),
            ]
        except (KeyError, TypeError, ValueError):
            return None
    if len(points) < 2:
        return None
    return rect_from_points([pdf_point_to_page(page, (point.x, point.y)) for point in points])


def apply_annotations(document: fitz.Document, annotations: list[dict[str, Any]]) -> None:
    for annotation in annotations:
        if not isinstance(annotation, dict):
            continue
        try:
            page_index = int(annotation.get("pageNum") or 0) - 1
        except (TypeError, ValueError):
            continue
        if page_index < 0 or page_index >= document.page_count:
            continue

        page = document.load_page(page_index)
        color = parse_hex_color(annotation.get("color"), (0, 0, 0))
        try:
            width = max(float(annotation.get("sizePdf", annotation.get("size", 1))), 0.1)
        except (TypeError, ValueError):
            width = 1

        kind = str(annotation.get("type") or "").lower()
        if kind == "brush":
            points = [pdf_point_to_page(page, (point.x, point.y)) for point in parse_pdf_points(annotation.get("pointsPdf"))]
            if len(points) == 1:
                page.draw_circle(points[0], width / 2, color=None, fill=color, overlay=True)
            for start, end in zip(points, points[1:]):
                page.draw_line(start, end, color=color, width=width, overlay=True)
        elif kind == "highlight":
            rect = get_annotation_rect(annotation, page)
            if rect and not rect.is_empty:
                try:
                    opacity = min(max(float(annotation.get("opacity", 0.4)), 0), 1)
                except (TypeError, ValueError):
                    opacity = 0.4
                page.draw_rect(rect, color=None, fill=color, fill_opacity=opacity, overlay=True)
        elif kind == "underline":
            points = [pdf_point_to_page(page, (point.x, point.y)) for point in parse_pdf_points(annotation.get("pointsPdf"))]
            if len(points) >= 2:
                page.draw_line(points[0], points[1], color=color, width=width, overlay=True)


def apply_new_form_field(page: fitz.Page, field: dict[str, Any]) -> None:
    rect = get_edit_rect(field, page)
    if rect is None or rect.is_empty:
        return

    if field.get("hasBg"):
        page.draw_rect(rect, color=None, fill=parse_hex_color(field.get("bgColor"), (1, 1, 1)), overlay=True)
    if field.get("hasBorder"):
        page.draw_rect(rect, color=parse_hex_color(field.get("borderColor")), width=1, overlay=True)

    if str(field.get("type") or "").lower() == "checkbox":
        if str(field.get("value") or "").lower() not in {"yes", "on", "true", "1"}:
            return
        inset = max(min(rect.width, rect.height) * 0.22, 1)
        page.draw_line(
            (rect.x0 + inset, rect.y0 + rect.height * 0.52),
            (rect.x0 + rect.width * 0.45, rect.y1 - inset),
            color=parse_hex_color(field.get("color")), width=1.5, overlay=True,
        )
        page.draw_line(
            (rect.x0 + rect.width * 0.45, rect.y1 - inset),
            (rect.x1 - inset, rect.y0 + inset),
            color=parse_hex_color(field.get("color")), width=1.5, overlay=True,
        )
        return

    text = str(field.get("value") or "")
    if not text:
        return
    try:
        font_size = max(float(field.get("fontSizePdf", field.get("fontSize", 12))), 1)
    except (TypeError, ValueError):
        font_size = 12
    page.insert_textbox(
        rect, text, fontsize=font_size, color=parse_hex_color(field.get("color")),
        overlay=True, **get_font_options(text),
    )


def apply_form_fields(document: fitz.Document, fields: list[dict[str, Any]]) -> None:
    for field in fields:
        if not isinstance(field, dict):
            continue
        try:
            page_index = int(field.get("pageNum") or 0) - 1
        except (TypeError, ValueError):
            continue
        if page_index < 0 or page_index >= document.page_count:
            continue

        page = document.load_page(page_index)
        if field.get("isNew"):
            apply_new_form_field(page, field)
            continue

        field_name = str(field.get("id") or "")
        if not field_name:
            continue
        value = str(field.get("value") or "")
        for widget in page.widgets() or []:
            if widget.field_name != field_name:
                continue
            if widget.field_type == fitz.PDF_WIDGET_TYPE_CHECKBOX:
                if value.strip().lower() in {"", "off", "no", "false", "0"}:
                    widget.field_value = "Off"
                else:
                    widget.field_value = widget.on_state() or "Yes"
            else:
                widget.field_value = value
            widget.update()
