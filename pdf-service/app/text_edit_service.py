from __future__ import annotations

import hashlib
import re
import tempfile
import uuid
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import fitz
from fastapi import HTTPException

from .document_keys import document_key, metadata_key
from .document_versions import content_version
from .storage import StorageBackend
from .text_edit_engine import NativeTextEditRejected
from .text_fonts import font_profile_for_source


def edited_result_name(source_name: str) -> str:
    stem = Path(str(source_name or "document.pdf")).stem or "document"
    while stem.casefold().endswith("-edited"):
        stem = stem[:-len("-edited")].rstrip(" -_")
    return f"{stem or 'document'}-edited.pdf"


@dataclass(frozen=True)
class TextEditContext:
    debug: Callable[..., None]
    load_document_metadata: Callable[[str], dict[str, Any]]
    get_storage: Callable[[], StorageBackend]
    extract_text_layout: Callable[..., dict[str, Any]]
    get_edit_rect: Callable[..., fitz.Rect | None]
    select_replacement_font: Callable[..., Any]
    get_font_options: Callable[..., Any]
    pdf_point_to_page: Callable[..., Any]
    parse_hex_color: Callable[..., Any]
    validate_text_expansion: Callable[..., None]
    visual_replacement_blockers: Callable[..., Any]
    visual_replacement_block_reason: Callable[..., Any]
    replace_native_text_run: Callable[..., bytes]
    capabilities: Callable[[], dict[str, Any]]
    now_iso: Callable[[], str]
    document_file_url: Callable[[str, str], str]
    write_json: Callable[[str, dict[str, Any]], None]
    text_layout_version: str


def validate_text_expansion(
    context: TextEditContext,
    page: fitz.Page,
    run: dict[str, Any],
    layout: dict[str, Any],
    original: fitz.Rect,
    replacement_rect: fitz.Rect,
) -> None:
    def reject(message: str) -> None:
        raise HTTPException(status_code=422, detail={"code": "replacement_overflow", "message": message})

    if page.rotation or not page.rect.contains(replacement_rect):
        reject("Replacement exceeds the page boundary or requires unsupported rotated-page expansion.")
    try:
        source_lines = [
            line for block in page.get_text("dict")["blocks"] if block.get("type") == 0
            for line in block.get("lines", [])
            if any(fitz.Rect(span["bbox"]).intersects(original) for span in line.get("spans", []))
        ]
        if not source_lines or any(
            abs(float(line.get("dir", (0, 0))[0]) - 1) > 0.001
            or abs(float(line.get("dir", (0, 0))[1])) > 0.001
            or line.get("wmode", 0) != 0
            for line in source_lines
        ):
            reject("Horizontal expansion requires unrotated left-to-right text.")
        selected_ids = set(run.get("spanIds") or [run["id"]])
        other_boxes = []
        for layout_page in layout["pages"]:
            if layout_page["pageNum"] != run["pageNum"]:
                continue
            for block in layout_page["blocks"]:
                for line in block["lines"]:
                    for other in line["runs"]:
                        if other["id"] not in selected_ids:
                            rect = context.get_edit_rect(other, page)
                            if rect is None:
                                reject("Other text geometry could not be inspected safely.")
                            other_boxes.append(rect)
        blockers, inspect_error = context.visual_replacement_blockers(page, (layout.get("_legacyTextEditMasks") or {}).get(run["pageNum"]))
        reason = context.visual_replacement_block_reason(tuple(replacement_rect), blockers, inspect_error, other_boxes)
        if reason:
            reject(f"Replacement cannot expand into this area: {reason}")
    except HTTPException:
        raise
    except Exception as exc:
        reject(f"The expansion area could not be inspected safely: {exc}")


def apply_text_edit_job(
    context: TextEditContext,
    document_id: str,
    payload: dict[str, Any],
    base_url: str,
    *,
    source_bytes_override: bytes | None = None,
    metadata_override: dict[str, Any] | None = None,
    layout_override: dict[str, Any] | None = None,
    persist_result: bool = True,
    document_override: fitz.Document | None = None,
    serialize_result: bool = True,
) -> dict[str, Any]:
    context.debug(
        "edit-job-start",
        documentId=document_id,
        requestId=payload.get("requestId"),
        contentVersion=payload.get("contentVersion"),
        layoutVersion=payload.get("layoutVersion"),
        operations=payload.get("operations"),
    )
    metadata = metadata_override or context.load_document_metadata(document_id)
    source_bytes = source_bytes_override if source_bytes_override is not None else context.get_storage().read(document_key(document_id))
    current_version = content_version(source_bytes)
    if source_bytes_override is None and current_version != payload.get("contentVersion"):
        raise HTTPException(status_code=409, detail={"code": "stale_content_version", "message": "The source document changed. Reload the text layout."})
    if payload.get("layoutVersion") != context.text_layout_version:
        raise HTTPException(status_code=409, detail={"code": "stale_text_layout", "message": "The text layout version is stale."})
    operations = payload.get("operations") or []
    if len(operations) != 1:
        return apply_text_edit_batch_job(context, document_id, payload, base_url)
    operation = operations[0]
    mode = str(operation.get("mode") or "fixed-line")
    if operation.get("op") != "replace" or mode not in {"fixed-line", "native-content-stream"}:
        raise HTTPException(status_code=422, detail={"code": "unsupported_text_operation", "message": "The requested text replacement mode is not supported."})
    layout = layout_override or context.extract_text_layout(
        document_id,
        operation.get("pageNum"),
        include_chars=False,
    )
    run = None
    line_id = operation.get("lineId")
    span_ids = [str(span_id) for span_id in (operation.get("spanIds") or []) if span_id]
    if line_id and span_ids:
        source_line = next(
            (
                line
                for page in layout["pages"]
                for block in page["blocks"]
                for line in block["lines"]
                if line["id"] == line_id
            ),
            None,
        )
        if not source_line:
            raise HTTPException(status_code=409, detail={"code": "stale_text_span", "message": "The selected source text changed. Reload the text layout."})
        if len(set(span_ids)) != len(span_ids):
            raise HTTPException(status_code=422, detail={"code": "duplicate_text_spans", "message": "A line edit cannot contain duplicate text spans."})
        line_runs = list(source_line.get("runs") or [])
        line_run_ids = [str(item.get("id")) for item in line_runs]
        selected_indexes = [line_run_ids.index(span_id) if span_id in line_run_ids else -1 for span_id in span_ids]
        if any(index < 0 for index in selected_indexes):
            raise HTTPException(status_code=409, detail={"code": "stale_text_span", "message": "The selected source text changed. Reload the text layout."})
        if selected_indexes != list(range(min(selected_indexes), max(selected_indexes) + 1)):
            raise HTTPException(status_code=422, detail={"code": "non_contiguous_text_spans", "message": "A line edit must contain adjacent text spans from one visual line."})
        target = source_line.get("editTarget")
        selected = [line_runs[index] for index in selected_indexes]
        context.debug(
            "edit-line-request",
            documentId=document_id,
            lineId=line_id,
            spanIds=span_ids,
            selectedTexts=[item.get("text") for item in selected],
            expectedText=operation.get("expectedText"),
            target=target,
        )
        if not target or "fixed-line" not in (target.get("editModes") or []):
            raise HTTPException(status_code=422, detail={"code": "line_text_edit_unsupported", "message": (target or {}).get("editReason") or "The selected line is not safe for visual replacement."})
        left = min(float(item["pdfX"]) for item in selected)
        top = min(float(item["pdfY"]) for item in selected)
        right = max(float(item["pdfX"]) + float(item["pdfW"]) for item in selected)
        bottom = max(float(item["pdfY"]) + float(item["pdfH"]) for item in selected)
        combined_text = "".join(str(item.get("text") or "") for item in selected)
        selected_fonts = {item.get("font") for item in selected}
        run = {
            **target,
            "id": str(operation.get("spanId") or f"line:{line_id}"),
            "lineId": line_id,
            "spanIds": span_ids,
            "text": combined_text,
            "textHash": hashlib.sha256(combined_text.encode("utf-8")).hexdigest(),
            "pdfX": left,
            "pdfY": top,
            "pdfW": right - left,
            "pdfH": bottom - top,
            "fontSize": max(float(item.get("fontSize") or 0) for item in selected) or None,
            "font": next(iter(selected_fonts)) if len(selected_fonts) == 1 else None,
            "baselinePdfX": selected[0].get("baselinePdfX"),
            "baselinePdfY": selected[0].get("baselinePdfY"),
        }
    if run is None:
        run = next((run for page in layout["pages"] for block in page["blocks"] for line in block["lines"] for run in line["runs"] if run["id"] == operation.get("spanId")), None)
    if not run or run["text"] != operation.get("expectedText"):
        context.debug("edit-stale-text", documentId=document_id, spanId=operation.get("spanId"), actual=run and run.get("text"), expected=operation.get("expectedText"))
        raise HTTPException(status_code=409, detail={"code": "stale_text_span", "message": "The selected source text changed. Reload the text layout."})
    if operation.get("expectedTextHash") and operation["expectedTextHash"] != run["textHash"]:
        raise HTTPException(status_code=409, detail={"code": "stale_text_hash", "message": "The selected source text changed. Reload the text layout."})
    if mode not in (run.get("editModes") or []):
        context.debug("edit-mode-rejected", documentId=document_id, runId=run.get("id"), mode=mode, editModes=run.get("editModes"), editReason=run.get("editReason"))
        raise HTTPException(
            status_code=422,
            detail={
                "code": "text_edit_mode_unsupported",
                "message": run.get("editReason") or "The selected text does not support the requested edit mode.",
                "mode": mode,
            },
        )
    replacement = str(operation.get("replacementText") or "")
    context.debug(
        "edit-validated",
        documentId=document_id,
        runId=run.get("id"),
        lineId=run.get("lineId"),
        spanIds=run.get("spanIds"),
        mode=mode,
        sourceText=run.get("text"),
        replacementText=replacement,
        bbox=[run.get("pdfX"), run.get("pdfY"), run.get("pdfW"), run.get("pdfH")],
    )
    if not replacement or "\n" in replacement or "\r" in replacement:
        raise HTTPException(status_code=422, detail={"code": "fixed_line_text_required", "message": "Replacement text must be non-empty and stay on one line."})

    page_num = int(run["pageNum"])
    text_style = {
        "sourceFont": run.get("font"), "fontName": run.get("font") or "original",
        "fontSize": float(run.get("fontSize") or 12), "fontSubstituted": False, "reason": None,
    }
    font_profile = font_profile_for_source(run.get("font"), source="native")
    if mode == "native-content-stream":
        if operation.get("allowHorizontalExpansion"):
            raise HTTPException(status_code=422, detail={"code": "native_expansion_unsupported", "message": "Horizontal expansion is only supported for visual replacement."})
        try:
            result_bytes = context.replace_native_text_run(source_bytes, page_num, run["text"], replacement)
        except NativeTextEditRejected as exc:
            raise HTTPException(status_code=422, detail={"code": exc.code, "message": exc.message}) from exc
        engine_name = "pikepdf-qpdf-content-stream"
        result_mode = mode
        warnings: list[str] = []
        serialization_mode = "full"
    else:
        expanded = False
        source_path: Path | None = None
        try:
            if document_override is None:
                with tempfile.NamedTemporaryFile(prefix="pdf-edit-", suffix=".pdf", delete=False) as source_file:
                    source_file.write(source_bytes)
                    source_file.flush()
                    source_path = Path(source_file.name)
                document_context = fitz.open(str(source_path))
            else:
                document_context = nullcontext(document_override)
            with document_context as document:
                signature_type = getattr(fitz, "PDF_WIDGET_TYPE_SIGNATURE", None)
                if signature_type is not None:
                    for source_page in document:
                        if any(
                            widget.field_type == signature_type and widget.field_value
                            for widget in (source_page.widgets() or [])
                        ):
                            raise HTTPException(
                                status_code=422,
                                detail={"code": "signed_pdf_unsupported", "message": "Text replacement is disabled for digitally signed PDFs because any modification invalidates the signature."},
                            )
                page = document.load_page(page_num - 1)
                page_rect = context.get_edit_rect(run, page)
                if page_rect is None or page_rect.is_empty:
                    raise HTTPException(status_code=422, detail="Invalid text geometry")
                selected_font = context.select_replacement_font(page, run.get("font"), replacement, context.get_font_options)
                font_options, font = selected_font.options, selected_font.font
                font_size = float(run.get("fontSize") or 12)
                if not font_size > 0:
                    raise HTTPException(status_code=422, detail="The source font size is invalid.")
                text_style = selected_font.style(font_size)
                font_profile = selected_font.profile()
                text_left = page_rect.x0
                baseline = page_rect.y1 - max(font_size * 0.28, 1)
                validation_rect = page_rect
                if run.get("baselinePdfX") is not None and run.get("baselinePdfY") is not None:
                    origin = context.pdf_point_to_page(page, (run["baselinePdfX"], run["baselinePdfY"]))
                    text_left, baseline = origin.x, origin.y
                width = font.text_length(replacement, fontsize=font_size)
                context.debug("edit-width-check", measuredWidth=width, originalWidth=page_rect.width, fontName=font_options["fontname"], expansionRequested=operation.get("allowHorizontalExpansion", False))
                if text_left + width > page_rect.x1 + 0.01:
                    if not operation.get("allowHorizontalExpansion"):
                        raise HTTPException(status_code=422, detail={"code": "replacement_overflow", "message": "Replacement does not fit the original text run. Shorten the text or enable safe horizontal expansion."})
                    replacement_rect = page_rect | fitz.Rect(text_left, page_rect.y0, text_left + width + 1, page_rect.y1)
                    cursor = text_left
                    for character in replacement:
                        glyph = fitz.Rect() if character.isspace() else (
                            selected_font.glyph_bounds[character] if selected_font.glyph_bounds is not None else font.glyph_bbox(ord(character))
                        )
                        if not glyph.is_empty:
                            replacement_rect |= fitz.Rect(
                                cursor + glyph.x0 * font_size - 1, baseline - glyph.y1 * font_size - 1,
                                cursor + glyph.x1 * font_size + 1, baseline - glyph.y0 * font_size + 1,
                            )
                        cursor += font.glyph_advance(ord(character)) * font_size
                    context.validate_text_expansion(page, run, layout, page_rect, replacement_rect)
                    validation_rect = replacement_rect
                    expanded = True
                page.add_redact_annot(page_rect, fill=False, cross_out=False)
                page.apply_redactions(images=0, graphics=0, text=0)
                page.draw_rect(page_rect, color=None, fill=(1, 1, 1), overlay=True)
                selected_font.register(page, replacement)
                page.insert_text(
                    (text_left, baseline),
                    replacement,
                    fontsize=font_size,
                    color=context.parse_hex_color(run.get("color")),
                    overlay=True,
                    **font_options,
                )
                validation_clip = validation_rect + (-2, -2, 2, 2)
                if replacement not in page.get_text("text", clip=validation_clip):
                    raise HTTPException(status_code=422, detail={"code": "replacement_font_validation_failed", "message": "Replacement text could not be extracted correctly with the selected font."})
                if serialize_result:
                    result_bytes = document.tobytes(garbage=4, deflate=True)
                    serialization_mode = "full"
                else:
                    result_bytes = source_bytes
                    serialization_mode = "deferred"
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=422, detail={"code": "text_edit_failed", "message": f"Text replacement failed: {exc}"}) from exc
        finally:
            if source_path is not None:
                try:
                    source_path.unlink()
                except FileNotFoundError:
                    pass
        context.debug(
            "edit-serialize",
            mode=serialization_mode,
            resultBytes=len(result_bytes),
        )
        engine_name = "pymupdf-redaction-and-redraw"
        result_mode = "fixed-line-visual-replacement"
        warnings = ["The original text operator was not rewritten; this is a visual replacement."]
        if text_style["fontSubstituted"]:
            warnings.append(f"原字体 {text_style['sourceFont'] or '混合/未知字体'} 无法复用，已替换为默认字体 {text_style['fontName']}；字号保持 {text_style['fontSize']:g} pt。原因：{text_style['reason']}。")
        if expanded:
            warnings.append("The single line was extended into verified empty space; no text reflow was performed.")

    if not persist_result:
        return {
            "engine": engine_name,
            "mode": result_mode,
            "applied": [{"operationId": operation.get("operationId"), "spanId": run["id"]}],
            "rejected": [],
            "warnings": warnings,
            "textStyle": text_style,
            "fontProfile": font_profile,
            "_resultBytes": result_bytes,
            "_layout": layout,
        }

    result_id = uuid.uuid4().hex
    stored = context.get_storage().put(document_key(result_id), result_bytes, content_type="application/pdf")
    result_metadata = {
        "id": result_id,
        "documentId": result_id,
        "sourceDocumentId": document_id,
        "name": edited_result_name(metadata.get("name") or "document.pdf"),
        "bytesId": result_id,
        "size": stored.size,
        "revision": 1,
        "contentVersion": content_version(result_bytes),
        "capabilities": context.capabilities(),
        "createdAt": context.now_iso(),
        "readUrl": context.document_file_url(base_url, result_id),
        "downloadUrl": context.document_file_url(base_url, result_id),
    }
    stored_metadata = dict(result_metadata)
    if layout.get("_legacyTextEditMasks"):
        stored_metadata["_legacyTextEditMaskProof"] = {
            "contentVersion": result_metadata["contentVersion"],
            "pages": {str(page_num): [list(rect) for rect in rects] for page_num, rects in layout["_legacyTextEditMasks"].items()},
        }
    context.write_json(metadata_key(result_id), stored_metadata)
    return {
        "engine": engine_name,
        "mode": result_mode,
        "applied": [{"operationId": operation.get("operationId"), "spanId": run["id"]}],
        "rejected": [],
        "warnings": warnings,
        "textStyle": text_style,
        "fontProfile": font_profile,
        "resultDocumentId": result_id,
        "document": result_metadata,
        "readUrl": result_metadata["readUrl"],
        "downloadUrl": result_metadata["downloadUrl"],
    }


def apply_text_edit_batch_job(context: TextEditContext, document_id: str, payload: dict[str, Any], base_url: str) -> dict[str, Any]:
    operations = payload.get("operations") or []
    if not 1 < len(operations) <= 64:
        raise HTTPException(status_code=422, detail={"code": "unsupported_operation_count", "message": "A text edit batch must contain between 2 and 64 operations."})
    span_keys = [str(operation.get("spanId") or "") for operation in operations]
    if len(set(span_keys)) != len(span_keys):
        raise HTTPException(status_code=422, detail={"code": "duplicate_text_spans", "message": "A text edit batch cannot contain duplicate text spans."})
    modes = {str(operation.get("mode") or "fixed-line") for operation in operations}
    if len(modes) > 1:
        raise HTTPException(status_code=422, detail={"code": "mixed_edit_modes_unsupported", "message": "A text edit batch must use one editing mode."})
    metadata = context.load_document_metadata(document_id)
    source_bytes = context.get_storage().read(document_key(document_id))
    current_version = content_version(source_bytes)
    if current_version != payload.get("contentVersion"):
        raise HTTPException(status_code=409, detail={"code": "stale_content_version", "message": "The source document changed. Reload the text layout."})
    if payload.get("layoutVersion") != context.text_layout_version:
        raise HTTPException(status_code=409, detail={"code": "stale_text_layout", "message": "The text layout version is stale."})
    layout = context.extract_text_layout(document_id, None, include_chars=False)
    applied: list[dict[str, Any]] = []
    warnings: list[str] = []
    last_result: dict[str, Any] | None = None
    if modes == {"fixed-line"}:
        with fitz.open(stream=source_bytes, filetype="pdf") as document:
            for operation in operations:
                single_payload = {**payload, "operations": [operation]}
                last_result = apply_text_edit_job(
                    context,
                    document_id,
                    single_payload,
                    base_url,
                    source_bytes_override=source_bytes,
                    metadata_override=metadata,
                    layout_override=layout,
                    persist_result=False,
                    document_override=document,
                    serialize_result=False,
                )
                applied.extend(last_result.get("applied") or [])
                warnings.extend(last_result.get("warnings") or [])
            current_bytes = document.tobytes(garbage=4, deflate=True)
    else:
        current_bytes = source_bytes
        for operation in operations:
            single_payload = {**payload, "operations": [operation]}
            last_result = apply_text_edit_job(
                context,
                document_id,
                single_payload,
                base_url,
                source_bytes_override=current_bytes,
                metadata_override=metadata,
                layout_override=layout,
                persist_result=False,
            )
            current_bytes = last_result["_resultBytes"]
            applied.extend(last_result.get("applied") or [])
            warnings.extend(last_result.get("warnings") or [])
    assert last_result is not None
    result_id = uuid.uuid4().hex
    stored = context.get_storage().put(document_key(result_id), current_bytes, content_type="application/pdf")
    result_metadata = {
        "id": result_id,
        "documentId": result_id,
        "sourceDocumentId": document_id,
        "name": edited_result_name(metadata.get("name") or "document.pdf"),
        "bytesId": result_id,
        "size": stored.size,
        "revision": 1,
        "contentVersion": content_version(current_bytes),
        "capabilities": context.capabilities(),
        "createdAt": context.now_iso(),
        "readUrl": context.document_file_url(base_url, result_id),
        "downloadUrl": context.document_file_url(base_url, result_id),
    }
    context.write_json(metadata_key(result_id), result_metadata)
    return {
        "engine": "pymupdf-batched-text-edit",
        "mode": "batched-text-edit",
        "applied": applied,
        "rejected": [],
        "warnings": list(dict.fromkeys(warnings)),
        "textStyle": last_result.get("textStyle"),
        "fontProfile": last_result.get("fontProfile"),
        "resultDocumentId": result_id,
        "document": result_metadata,
        "readUrl": result_metadata["readUrl"],
        "downloadUrl": result_metadata["downloadUrl"],
    }
