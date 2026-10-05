from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Any, Callable

import fitz
from fastapi import HTTPException

from .document_keys import document_key, metadata_key
from .document_versions import content_version
from .export_geometry import CJK_FONT_ENV, contains_non_ascii, get_edit_rect, resolve_cjk_font_path
from .storage import StorageBackend
from .text_extraction import pdf_rect_from_page_bbox, span_color
from .text_fonts import font_profile_for_source


@dataclass(frozen=True)
class TextLayoutContext:
    load_document_metadata: Callable[[str], dict[str, Any]]
    get_storage: Callable[[], StorageBackend]
    read_json: Callable[[str], dict[str, Any]]
    write_json: Callable[[str, dict[str, Any]], None]
    extract_text_layout: Callable[..., dict[str, Any]]
    legacy_backend_masks: Callable[[str, str], dict[int, list[fitz.Rect]]]
    visual_replacement_blockers: Callable[..., tuple[list[tuple[fitz.Rect, str]], str | None]]
    visual_replacement_block_reason: Callable[..., str | None]
    visual_replacement_text_reason: Callable[[str], str | None]
    line_edit_target: Callable[..., dict[str, Any] | None]
    inspect_native_text_runs: Callable[..., Any]
    native_text_engine_available: Callable[[], bool]
    debug: Callable[..., None]


TEXT_LAYOUT_VERSION = "text-layout-v1"


def _text_layout_id(content_version_value: str, page_num: int, block_index: int, line_index: int, span_index: int, text: str) -> str:
    source = f"{content_version_value}:{page_num}:{block_index}:{line_index}:{span_index}:{text}"
    return hashlib.sha256(source.encode("utf-8")).hexdigest()[:32]


def _plain_white_backgrounds(page: fitz.Page) -> dict[int, fitz.Rect]:
    backgrounds: dict[int, fitz.Rect] = {}
    try:
        drawings = page.get_drawings(extended=True)
    except Exception:
        return backgrounds
    for drawing in drawings:
        if (
            drawing.get("type") != "f"
            or tuple(drawing.get("fill") or ()) != (1.0, 1.0, 1.0)
            or drawing.get("fill_opacity") != 1.0
            or drawing.get("level") != 0
            or drawing.get("layer") != ""
        ):
            continue
        items = drawing.get("items") or []
        if len(items) != 1 or items[0][0] != "re":
            continue
        rect = fitz.Rect(items[0][1])
        sequence = drawing.get("seqno")
        if rect.is_empty or rect.is_infinite or rect != drawing.get("rect") or not isinstance(sequence, int):
            continue
        backgrounds[sequence] = rect
    return backgrounds


def _legacy_backend_masks(context: TextLayoutContext, document_id: str, current_version: str) -> dict[int, list[fitz.Rect]]:
    masks: dict[int, list[fitz.Rect]] = {}
    try:
        metadata = context.load_document_metadata(document_id)
        if not metadata.get("sourceDocumentId"):
            return masks
        proof = metadata.get("_legacyTextEditMaskProof")
        if isinstance(proof, dict) and proof.get("contentVersion") == current_version:
            cached_masks = {}
            for page_num, rectangles in proof["pages"].items():
                rects = [fitz.Rect(rectangle) for rectangle in rectangles]
                if int(page_num) < 1 or any(rect.is_empty or not all(-float("inf") < value < float("inf") for value in rect) for rect in rects):
                    return {}
                cached_masks[int(page_num)] = rects
            return cached_masks
        root_id, root_metadata = document_id, metadata
        jobs_by_result: dict[str, list[dict[str, Any]]] = {}
        for key in context.get_storage().list_keys("jobs/"):
            job = context.read_json(key)
            if job.get("kind") == "text_edit" and job.get("status") == "succeeded" and job.get("mode") == "fixed-line-visual-replacement":
                jobs_by_result.setdefault(str(job.get("resultDocumentId")), []).append(job)
        visited = set()
        for _ in range(32):
            if document_id in visited:
                return {}
            visited.add(document_id)
            matches = jobs_by_result.get(document_id, [])
            if len(matches) != 1:
                break
            job = matches[0]
            metadata = context.load_document_metadata(document_id)
            result_version = content_version(context.get_storage().read(document_key(document_id)))
            source_id = metadata.get("sourceDocumentId")
            if not source_id or source_id != job.get("documentId") or result_version != metadata.get("contentVersion") or result_version != (job.get("document") or {}).get("contentVersion"):
                return {}
            payload = job.get("payload") or {}
            operations = payload.get("operations") or []
            if len(operations) != 1 or operations[0].get("mode") != "fixed-line":
                return {}
            operation = operations[0]
            layout = context.extract_text_layout(source_id, operation.get("pageNum"), include_chars=False, inspect_legacy_masks=False)
            if layout["contentVersion"] != payload.get("contentVersion"):
                return {}
            selected = []
            for layout_page in layout["pages"]:
                for block in layout_page["blocks"]:
                    for line in block["lines"]:
                        if operation.get("lineId") and operation.get("spanIds") and line["id"] == operation["lineId"]:
                            selected = [run for run in line["runs"] if run["id"] in operation["spanIds"]]
                        elif not operation.get("spanIds"):
                            selected.extend(run for run in line["runs"] if run["id"] == operation.get("spanId"))
            if not selected or "".join(run["text"] for run in selected) != operation.get("expectedText"):
                return {}
            if operation.get("spanIds") and [run["id"] for run in selected] != operation["spanIds"]:
                return {}
            page_num = selected[0]["pageNum"]
            if any(run["pageNum"] != page_num for run in selected):
                return {}
            with fitz.open(stream=context.get_storage().read(document_key(source_id)), filetype="pdf") as source:
                rects = [get_edit_rect(run, source[page_num - 1]) for run in selected]
                if any(rect is None or rect.is_empty for rect in rects):
                    return {}
                mask = fitz.Rect(rects[0])
                for rect in rects[1:]:
                    mask |= rect
                masks.setdefault(page_num, []).append(mask)
            document_id = source_id
        if masks:
            context.write_json(metadata_key(root_id), {
                **root_metadata,
                "_legacyTextEditMaskProof": {
                    "contentVersion": current_version,
                    "pages": {str(page_num): [list(rect) for rect in rects] for page_num, rects in masks.items()},
                },
            })
        return masks
    except Exception:
        return {}


def _visual_replacement_blockers(context: TextLayoutContext, page: fitz.Page, legacy_masks: list[fitz.Rect] | None = None) -> tuple[list[tuple[fitz.Rect, str]], str | None]:
    blockers: list[tuple[fitz.Rect, str]] = []
    try:
        white_backgrounds = _plain_white_backgrounds(page)
        legacy_paints = {}
        if legacy_masks:
            for drawing in page.get_drawings(extended=True):
                items = drawing.get("items") or []
                if drawing.get("type") != "fs" or len(items) != 1 or items[0][0] != "re" or drawing.get("level") != 0 or drawing.get("layer") != "":
                    continue
                rect = fitz.Rect(items[0][1])
                if rect != drawing.get("rect") or not any(all(abs(actual - expected) < 0.001 for actual, expected in zip(rect, mask)) for mask in legacy_masks):
                    continue
                if tuple(drawing.get("fill") or ()) != (1, 1, 1) or tuple(drawing.get("color") or ()) != (1, 1, 1) or drawing.get("fill_opacity") != 1 or drawing.get("stroke_opacity") != 1:
                    continue
                if drawing.get("width") != 1 or drawing.get("dashes") != "[] 0" or drawing.get("lineJoin") != 0 or tuple(drawing.get("lineCap") or ()) != (0, 0, 0):
                    continue
                sequence = drawing.get("seqno")
                if isinstance(sequence, int):
                    legacy_paints[sequence] = ("fill-path", rect)
                    legacy_paints[sequence + 1] = ("stroke-path", rect + (-10, -10, 10, 10))
        for sequence, (kind, rect) in enumerate(page.get_bboxlog()):
            legacy = legacy_paints.get(sequence)
            if legacy and kind == legacy[0] and all(abs(actual - expected) < 0.001 for actual, expected in zip(fitz.Rect(rect), legacy[1])):
                context.debug("visual-legacy-backend-mask", sequence=sequence, rect=rect)
                continue
            if kind == "fill-path" and fitz.Rect(rect) == white_backgrounds.get(sequence):
                context.debug("visual-white-background", sequence=sequence, rect=rect)
                continue
            if not kind.endswith("-text"):
                blockers.append((fitz.Rect(rect), "Visual replacement is disabled where artwork overlaps the source text."))
    except Exception:
        return [], "The page artwork could not be inspected safely."

    try:
        for image in page.get_images(full=True):
            image_xref = int(image[0])
            if image_xref:
                blockers.extend(
                    (rect, "Visual replacement is disabled where an image overlaps the source text.")
                    for rect in page.get_image_rects(image_xref)
                )
    except Exception:
        return [], "The page artwork could not be inspected safely."

    try:
        for widget in page.widgets() or []:
            blockers.append((fitz.Rect(widget.rect), "Visual replacement is disabled where a form field overlaps the source text."))
        blockers.extend(
            (fitz.Rect(annot.rect), "Visual replacement is disabled where an annotation overlaps the source text.")
            for annot in page.annots() or []
        )
    except Exception:
        return [], "Page annotations or form fields could not be inspected safely."
    return blockers, None


def _visual_replacement_block_reason(
    context: TextLayoutContext,
    bbox: Any,
    blockers: list[tuple[fitz.Rect, str]],
    inspect_error: str | None,
    other_text_boxes: list[fitz.Rect],
) -> str | None:
    """Reject visual masking when visible non-text content intersects a run."""
    if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
        return "The source text geometry is unavailable."
    if inspect_error:
        return inspect_error
    target = fitz.Rect(bbox)
    if target.is_empty:
        context.debug("visual-block-empty-target", bbox=bbox)
        return "The source text geometry is unavailable."
    for rect in other_text_boxes:
        intersection = target & rect
        if not intersection.is_empty and intersection.get_area() > 0.25:
            context.debug(
                "visual-block-other-text",
                target=tuple(round(value, 3) for value in target),
                other=tuple(round(value, 3) for value in rect),
                intersection_area=round(intersection.get_area(), 3),
            )
            return "Visual replacement is disabled where other text overlaps the source text."
    for rect, message in blockers:
        if rect.intersects(target):
            context.debug(
                "visual-block-artwork",
                target=tuple(round(value, 3) for value in target),
                blocker=tuple(round(value, 3) for value in rect),
                message=message,
            )
            return message
    return None


def _visual_replacement_text_reason(context: TextLayoutContext, text: str) -> str | None:
    """Return a stable reason when the configured redraw font cannot render text."""
    if not contains_non_ascii(text):
        return None
    try:
        if resolve_cjk_font_path():
            return None
    except HTTPException as exc:
        return str(exc.detail)
    return f"CJK visual replacement requires a font file. Set {CJK_FONT_ENV} or install a supported system font."


def _line_edit_target(
    context: TextLayoutContext,
    line_id: str,
    runs: list[dict[str, Any]],
    source_indexes: list[int],
    all_text_bboxes: list[fitz.Rect | None],
    visual_blockers: list[tuple[fitz.Rect, str]],
    visual_inspect_error: str | None,
) -> dict[str, Any] | None:
    """Build a safe fixed-line target for adjacent spans from one PDF line."""
    if len(runs) < 2 or len(runs) != len(source_indexes):
        context.debug("line-target-skip", lineId=line_id, runCount=len(runs), sourceIndexCount=len(source_indexes))
        return None
    ordered = sorted(
        zip(runs, source_indexes),
        key=lambda item: (float(item[0].get("pdfX") or 0), float(item[0].get("pdfY") or 0)),
    )
    max_font_size = max((float(run.get("fontSize") or 0) for run in runs), default=12.0)
    max_gap = max(6.0, max_font_size * 1.75)
    for previous, current in zip(ordered, ordered[1:]):
        previous_run, _ = previous
        current_run, _ = current
        gap = float(current_run.get("pdfX") or 0) - (
            float(previous_run.get("pdfX") or 0) + float(previous_run.get("pdfW") or 0)
        )
        if gap > max_gap:
            context.debug("line-target-gap", lineId=line_id, gap=round(gap, 3), maxGap=round(max_gap, 3))
            return None

    member_indexes = set(source_indexes)
    member_boxes = [all_text_bboxes[index] for index in member_indexes if 0 <= index < len(all_text_bboxes)]
    member_boxes = [box for box in member_boxes if box is not None and not box.is_empty]
    if not member_boxes:
        context.debug("line-target-no-geometry", lineId=line_id, sourceIndexes=source_indexes)
        return None
    raw_bbox = [
        min(box.x0 for box in member_boxes),
        min(box.y0 for box in member_boxes),
        max(box.x1 for box in member_boxes),
        max(box.y1 for box in member_boxes),
    ]
    other_text_boxes = [
        box for index, box in enumerate(all_text_bboxes)
        if index not in member_indexes and box is not None and not box.is_empty
    ]
    reason = context.visual_replacement_block_reason(raw_bbox, visual_blockers, visual_inspect_error, other_text_boxes)
    text = "".join(str(run.get("text") or "") for run, _ in ordered)
    text_font_reason = context.visual_replacement_text_reason(text)
    if not text.strip() or any(char in "\r\n" for char in text):
        reason = reason or "The selected text must stay on one line."
    elif text_font_reason:
        reason = reason or text_font_reason
    if len({run.get("fontSize") for run in runs}) > 1:
        reason = reason or "选区包含不同字号，请分别编辑同一字号的文本。"
    if reason:
        edit_modes: list[str] = []
    else:
        edit_modes = ["fixed-line"]

    pdf_rects = [
        fitz.Rect(
            float(run.get("pdfX") or 0),
            float(run.get("pdfY") or 0),
            float(run.get("pdfX") or 0) + float(run.get("pdfW") or 0),
            float(run.get("pdfY") or 0) + float(run.get("pdfH") or 0),
        )
        for run, _ in ordered
    ]
    left = min(rect.x0 for rect in pdf_rects)
    top = min(rect.y0 for rect in pdf_rects)
    right = max(rect.x1 for rect in pdf_rects)
    bottom = max(rect.y1 for rect in pdf_rects)
    first = ordered[0][0]
    colors = {run.get("color") for run, _ in ordered}
    fonts = {run.get("font") for run, _ in ordered}
    font_profiles = {
        tuple(sorted((run.get("fontProfile") or {}).items()))
        for run, _ in ordered
        if run.get("fontProfile")
    }
    target = {
        "id": f"line:{line_id}",
        "lineId": line_id,
        "spanIds": [run["id"] for run, _ in ordered],
        "pageNum": first["pageNum"],
        "text": text,
        "textHash": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "chars": [char for run, _ in ordered for char in (run.get("chars") or [])],
        "font": next(iter(fonts)) if len(fonts) == 1 else None,
        "fontProfile": dict(next(iter(font_profiles))) if len(font_profiles) == 1 else None,
        "fontSize": max_font_size or None,
        "baselinePdfX": first.get("baselinePdfX"),
        "baselinePdfY": first.get("baselinePdfY"),
        "color": next(iter(colors)) if len(colors) == 1 else first.get("color"),
        "pdfX": left,
        "pdfY": top,
        "pdfW": right - left,
        "pdfH": bottom - top,
        "editModes": edit_modes,
        "editReason": reason,
        "editable": bool(edit_modes),
        "reason": reason,
    }
    context.debug(
        "line-target",
        lineId=line_id,
        text=text,
        spanIds=target["spanIds"],
        bbox=[round(value, 3) for value in (left, top, right, bottom)],
        editModes=edit_modes,
        editReason=reason,
    )
    return target


def extract_text_layout(
    context: TextLayoutContext,
    document_id: str,
    page_number: int | None = None,
    *,
    include_chars: bool = True,
    inspect_legacy_masks: bool = True,
) -> dict[str, Any]:
    metadata = context.load_document_metadata(document_id)
    source_bytes = context.get_storage().read(document_key(document_id))
    source_version = content_version(source_bytes)
    try:
        document = fitz.open(stream=source_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to parse PDF document: {exc}") from exc

    try:
        if page_number is not None and page_number > document.page_count:
            raise HTTPException(status_code=404, detail="PDF page not found")
        page_indexes = range(document.page_count) if page_number is None else (page_number - 1,)
        pages: list[dict[str, Any]] = []
        legacy_masks = None
        cached_proof = metadata.get("_legacyTextEditMaskProof")
        if inspect_legacy_masks and isinstance(cached_proof, dict) and cached_proof.get("contentVersion") == source_version:
            legacy_masks = context.legacy_backend_masks(document_id, source_version)
        for page_index in page_indexes:
            page_num = page_index + 1
            page = document.load_page(page_index)
            page_masks = []
            try:
                has_stroked_paths = any(drawing.get("type") == "fs" for drawing in page.get_drawings(extended=True))
            except Exception:
                has_stroked_paths = False
            if inspect_legacy_masks and metadata.get("sourceDocumentId") and has_stroked_paths:
                if legacy_masks is None:
                    legacy_masks = context.legacy_backend_masks(document_id, source_version)
                page_masks = legacy_masks.get(page_num, [])
            visual_blockers, visual_inspect_error = context.visual_replacement_blockers(page, page_masks)
            context.debug(
                "layout-page",
                documentId=document_id,
                pageNum=page_num,
                blockerCount=len(visual_blockers),
                blockers=[
                    {"rect": tuple(round(value, 3) for value in rect), "message": message}
                    for rect, message in visual_blockers
                ],
                inspectError=visual_inspect_error,
            )
            raw = page.get_text("rawdict" if include_chars else "dict")
            native_candidates = [
                (
                    "".join(
                        str(char.get("c") or "")
                        for char in span.get("chars", [])
                        if str(char.get("c") or "") and (pdf_rect_from_page_bbox(page, char.get("bbox")) is not None)
                    )
                    if include_chars
                    else str(span.get("text") or "")
                )
                for block in raw.get("blocks", []) if block.get("type") == 0
                for line in block.get("lines", [])
                for span in line.get("spans", [])
            ]
            all_text_bboxes = [
                fitz.Rect(span["bbox"]) if isinstance(span.get("bbox"), (list, tuple)) and len(span["bbox"]) >= 4 else None
                for block in raw.get("blocks", []) if block.get("type") == 0
                for line in block.get("lines", [])
                for span in line.get("spans", [])
            ]
            native_checks = iter(context.inspect_native_text_runs(source_bytes, page_num, native_candidates))
            native_candidate_index = 0
            blocks: list[dict[str, Any]] = []
            for block_index, block in enumerate(raw.get("blocks", [])):
                if block.get("type") != 0:
                    continue
                lines: list[dict[str, Any]] = []
                for line_index, line in enumerate(block.get("lines", [])):
                    runs: list[dict[str, Any]] = []
                    line_source_indexes: list[int] = []
                    for span_index, span in enumerate(line.get("spans", [])):
                        native_check = next(native_checks, {"supported": False, "message": "The source text could not be mapped to a content-stream operator."})
                        other_text_boxes = [
                            rect for index, rect in enumerate(all_text_bboxes)
                            if index != native_candidate_index and rect is not None
                        ]
                        source_index = native_candidate_index
                        native_candidate_index += 1
                        chars = []
                        if include_chars:
                            char_text = []
                            for char in span.get("chars", []):
                                char_rect = pdf_rect_from_page_bbox(page, char.get("bbox"))
                                value = str(char.get("c") or "")
                                if value and char_rect and not char_rect.is_empty:
                                    char_text.append(value)
                                    chars.append({
                                        "text": value,
                                        "pdfX": char_rect.x0,
                                        "pdfY": char_rect.y0,
                                        "pdfW": char_rect.width,
                                        "pdfH": char_rect.height,
                                    })
                            text = "".join(char_text)
                        else:
                            text = str(span.get("text") or "")
                        rect = pdf_rect_from_page_bbox(page, span.get("bbox"))
                        if not text or rect is None or rect.is_empty:
                            continue
                        line_source_indexes.append(source_index)
                        run_id = _text_layout_id(source_version, page_num, block_index, line_index, span_index, text)
                        font_name = str(span.get("font") or "")
                        font_profile = font_profile_for_source(font_name) if font_name else None
                        edit_modes: list[str] = []
                        reason = native_check.get("message")
                        if native_check.get("supported"):
                            edit_modes.append("native-content-stream")
                        visual_reason = context.visual_replacement_block_reason(span.get("bbox"), visual_blockers, visual_inspect_error, other_text_boxes)
                        text_font_reason = context.visual_replacement_text_reason(text)
                        has_text = bool(text.strip()) and all(char not in "\r\n" for char in text)
                        if not native_check.get("supported"):
                            unsafe_document = native_check.get("code") in {"signed_pdf_unsupported", "encrypted_pdf_unsupported"}
                            if has_text and visual_reason is None and text_font_reason is None and not unsafe_document:
                                edit_modes.append("fixed-line")
                                reason = None
                            elif unsafe_document:
                                reason = native_check.get("message")
                            elif text_font_reason:
                                reason = text_font_reason
                            else:
                                reason = visual_reason or reason
                        editable = bool(edit_modes)
                        context.debug(
                            "layout-run",
                            documentId=document_id,
                            pageNum=page_num,
                            lineId=f"{page_num}-{block_index}-{line_index}",
                            spanIndex=span_index,
                            runId=run_id,
                            text=text,
                            bbox=[round(value, 3) for value in (rect.x0, rect.y0, rect.x1, rect.y1)],
                            editModes=edit_modes,
                            editReason=reason,
                            visualReason=visual_reason,
                            textFontReason=text_font_reason,
                        )
                        origin = fitz.Point(span["origin"]) * ~page.transformation_matrix if span.get("origin") else None
                        runs.append({
                            "id": run_id,
                            "pageNum": page_num,
                            "text": text,
                            "textHash": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                            "chars": chars if include_chars else [],
                            "font": font_name or None,
                            "fontProfile": font_profile,
                            "fontSize": float(span.get("size") or 0) or None,
                            "baselinePdfX": origin.x if origin is not None else None,
                            "baselinePdfY": origin.y if origin is not None else None,
                            "color": span_color(span.get("color")),
                            "pdfX": rect.x0,
                            "pdfY": rect.y0,
                            "pdfW": rect.width,
                            "pdfH": rect.height,
                            "editModes": edit_modes,
                            "editReason": None if editable else reason,
                            "editable": editable,
                            "reason": reason,
                        })
                    if runs:
                        line_id = f"{page_num}-{block_index}-{line_index}"
                        line = {"id": line_id, "runs": runs}
                        target = context.line_edit_target(
                            line_id,
                            runs,
                            line_source_indexes,
                            all_text_bboxes,
                            visual_blockers,
                            visual_inspect_error,
                        )
                        if target:
                            line["editTarget"] = target
                        lines.append(line)
                if lines:
                    blocks.append({"id": f"{page_num}-{block_index}", "lines": lines})
            pages.append({
                "pageNum": page_num,
                "width": float(page.mediabox.width),
                "height": float(page.mediabox.height),
                "rotation": int(page.rotation),
                "blocks": blocks,
            })
        revision = int(metadata.get("revision") or 1)
        return {
            "documentId": document_id,
            "sourceRevision": revision,
            "contentVersion": source_version,
            "layoutVersion": TEXT_LAYOUT_VERSION,
            "pageCount": document.page_count,
            "pages": pages,
            "_legacyTextEditMasks": legacy_masks or {},
            "capabilities": {
                "nativeContentStream": context.native_text_engine_available(),
                "fixedLineVisualReplacement": True,
            },
        }
    finally:
        document.close()
