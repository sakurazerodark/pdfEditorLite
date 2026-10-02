"""Reusable PDF page structure operations and their API router.

The router is intentionally independent from ``main``. The application wires
its existing storage and metadata helpers into ``create_page_operations_router``.
"""

from __future__ import annotations

import json
import uuid
import hashlib
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import fitz
from fastapi import APIRouter, HTTPException, Request

from app.storage import StorageBackend


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def map_edit_metadata(edits: dict[str, Any], page_map: list[int | None]) -> dict[str, Any]:
    """Remap one-based pageNum values while preserving each edit payload."""
    mapped = deepcopy(edits)
    for key in ("annotations", "formFields", "editAreas"):
        items = edits.get(key)
        if not isinstance(items, list):
            continue
        output = []
        for item in items:
            if not isinstance(item, dict):
                continue
            try:
                source_page_num = int(item.get("pageNum"))
            except (TypeError, ValueError):
                continue
            if source_page_num < 1 or source_page_num > len(page_map):
                continue
            target_page_num = page_map[source_page_num - 1]
            if target_page_num is not None:
                output.append({**item, "pageNum": target_page_num})
        mapped[key] = output
    return mapped


def _page_count(document: fitz.Document) -> int:
    return document.page_count


def _validated_range(start_page: Any, count: Any, page_count: int) -> tuple[int, int]:
    try:
        start = int(start_page)
        requested_count = int(count)
    except (TypeError, ValueError) as exc:
        raise ValueError("startPage and count must be integers") from exc
    if start < 1 or requested_count < 1 or start > page_count:
        raise ValueError("Page range is outside the document")
    actual_count = min(requested_count, page_count - start + 1)
    if actual_count >= page_count:
        raise ValueError("At least one page must remain in the document")
    return start - 1, actual_count


def _serialize(document: fitz.Document) -> bytes:
    return document.tobytes(garbage=4, deflate=True)


_WIDGET_ATTRIBUTES = (
    "field_name",
    "field_type",
    "rect",
    "field_value",
    "field_flags",
    "field_label",
    "field_display",
    "text_font",
    "text_fontsize",
    "text_color",
    "text_format",
    "text_maxlen",
    "fill_color",
    "border_color",
    "border_width",
    "border_style",
    "border_dashes",
    "button_caption",
    "choice_values",
    "script",
    "script_blur",
    "script_calc",
    "script_change",
    "script_focus",
    "script_format",
    "script_stroke",
)


def _snapshot_widgets(document: fitz.Document) -> list[list[dict[str, Any]]]:
    """Capture widget properties that can be recreated in another PDF."""
    snapshots: list[list[dict[str, Any]]] = []
    for page in document:
        page_widgets: list[dict[str, Any]] = []
        for widget in page.widgets() or []:
            spec: dict[str, Any] = {}
            for attribute in _WIDGET_ATTRIBUTES:
                try:
                    value = getattr(widget, attribute)
                except (AttributeError, ValueError):
                    continue
                if value is None:
                    continue
                if attribute == "rect":
                    value = tuple(float(item) for item in value)
                elif isinstance(value, tuple):
                    value = list(value)
                spec[attribute] = value
            if spec:
                page_widgets.append(spec)
        snapshots.append(page_widgets)
    return snapshots


def _restore_widgets(document: fitz.Document, snapshots: list[list[dict[str, Any]]], page_offset: int = 0) -> None:
    """Recreate widgets after insert_pdf/selection, which omit AcroForms."""
    for source_index, page_widgets in enumerate(snapshots):
        target_index = page_offset + source_index
        if target_index < 0 or target_index >= document.page_count:
            continue
        page = document.load_page(target_index)
        for spec in page_widgets:
            widget = fitz.Widget()
            for attribute, value in spec.items():
                if attribute == "rect":
                    value = fitz.Rect(*value)
                try:
                    setattr(widget, attribute, value)
                except (AttributeError, TypeError, ValueError):
                    # Optional appearance/script fields vary across PyMuPDF
                    # versions; retaining the field and its value is enough.
                    continue
            page.add_widget(widget)


def apply_page_operation(
    source_bytes: bytes,
    operation: str,
    options: dict[str, Any] | None = None,
    additional_sources: list[bytes] | None = None,
) -> dict[str, Any]:
    """Apply an operation and return PDFs plus source-page to result mappings.

    Mapping arrays are indexed by source page (zero based); values are result
    page numbers (one based), or ``None`` when a page was removed/extracted.
    """
    options = options or {}
    additional_sources = additional_sources or []
    try:
        with fitz.open(stream=source_bytes, filetype="pdf") as document:
            original_count = _page_count(document)
            if not original_count:
                raise ValueError("The source PDF contains no pages")

            if operation == "insert":
                try:
                    after_page = int(options.get("afterPage", 0))
                    count = int(options.get("count", 1))
                except (TypeError, ValueError) as exc:
                    raise ValueError("afterPage and count must be integers") from exc
                if after_page < 0 or after_page > original_count or count < 1 or count > 100:
                    raise ValueError("Invalid insert position or page count")
                sizes = {
                    "a4": (595.28, 841.89), "a3": (841.89, 1190.55),
                    "a5": (419.53, 595.28), "b5": (498.90, 708.66),
                    "letter": (612.0, 792.0),
                }
                size = str(options.get("size", "auto")).lower()
                if size == "auto":
                    ref_index = max(0, min(after_page - 1, original_count - 1))
                    rect = document.load_page(ref_index).rect
                    width, height = rect.width, rect.height
                elif size in sizes:
                    width, height = sizes[size]
                else:
                    raise ValueError("Unsupported page size")
                for offset in range(count):
                    document.new_page(pno=after_page + offset, width=width, height=height)
                return {"documentBytes": _serialize(document), "pageMap": [i + 1 if i < after_page else i + count + 1 for i in range(original_count)]}

            if operation == "delete":
                start_index, count = _validated_range(options.get("startPage"), options.get("count"), original_count)
                end_index = start_index + count
                for index in range(end_index - 1, start_index - 1, -1):
                    document.delete_page(index)
                page_map = [
                    None if start_index <= i < end_index else (i + 1 if i < start_index else i - count + 1)
                    for i in range(original_count)
                ]
                return {"documentBytes": _serialize(document), "pageMap": page_map}

            if operation == "rotate":
                try:
                    page_num = int(options.get("pageNum"))
                    rotation = int(options.get("degrees", 90))
                except (TypeError, ValueError) as exc:
                    raise ValueError("pageNum and degrees must be integers") from exc
                if page_num < 1 or page_num > original_count or rotation % 90:
                    raise ValueError("Rotation requires a valid page and a multiple of 90 degrees")
                page = document.load_page(page_num - 1)
                page.set_rotation((page.rotation + rotation) % 360)
                return {"documentBytes": _serialize(document), "pageMap": list(range(1, original_count + 1))}

            if operation == "reorder":
                order = options.get("order")
                if not isinstance(order, list) or len(order) != original_count:
                    raise ValueError("order must contain every page index")
                try:
                    order = [int(index) for index in order]
                except (TypeError, ValueError) as exc:
                    raise ValueError("order must contain integer page indexes") from exc
                if sorted(order) != list(range(original_count)):
                    raise ValueError("order must be a permutation of zero-based page indexes")
                document.select(order)
                page_map = [0] * original_count
                for new_index, old_index in enumerate(order):
                    page_map[old_index] = new_index + 1
                return {"documentBytes": _serialize(document), "pageMap": page_map}

            if operation == "merge":
                additional_page_maps: list[list[int]] = []
                target_page_offset = original_count
                for extra_bytes in additional_sources:
                    with fitz.open(stream=extra_bytes, filetype="pdf") as extra_document:
                        if extra_document.page_count == 0:
                            additional_page_maps.append([])
                            continue
                        extra_widgets = _snapshot_widgets(extra_document)
                        extra_page_count = extra_document.page_count
                        document.insert_pdf(extra_document, links=True, annots=True)
                        _restore_widgets(document, extra_widgets, target_page_offset)
                        additional_page_maps.append(
                            list(range(target_page_offset + 1, target_page_offset + extra_page_count + 1))
                        )
                        target_page_offset += extra_page_count
                return {
                    "documentBytes": _serialize(document),
                    "pageMap": list(range(1, original_count + 1)),
                    "additionalPageMaps": additional_page_maps,
                }

            if operation == "split":
                start_index, count = _validated_range(options.get("startPage"), options.get("count"), original_count)
                end_index = start_index + count - 1
                source_widgets = _snapshot_widgets(document)
                extracted = fitz.open()
                try:
                    extracted.insert_pdf(document, from_page=start_index, to_page=end_index, links=True, annots=True)
                    _restore_widgets(extracted, source_widgets[start_index : end_index + 1])
                    for index in range(end_index, start_index - 1, -1):
                        document.delete_page(index)
                    remaining_map = [
                        None if start_index <= i <= end_index else (i + 1 if i < start_index else i - count + 1)
                        for i in range(original_count)
                    ]
                    extracted_map = [i - start_index + 1 if start_index <= i <= end_index else None for i in range(original_count)]
                    return {"documentBytes": _serialize(document), "pageMap": remaining_map, "splitDocumentBytes": _serialize(extracted), "splitPageMap": extracted_map}
                finally:
                    extracted.close()

            raise ValueError(f"Unsupported page operation: {operation}")
    except (fitz.FileDataError, fitz.EmptyFileError) as exc:
        raise ValueError(f"Invalid or unreadable PDF: {exc}") from exc


def execute_page_operation_job(
    *,
    document_id: str,
    payload: dict[str, Any],
    base_url: str,
    get_storage: Callable[[], StorageBackend],
    load_document_metadata: Callable[[str], dict[str, Any]],
    get_capabilities: Callable[[], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Execute a queued page operation and persist all result documents.

    This function contains no request or queue concerns, so it can run from
    either the process thread pool or an RQ worker. It returns fields to merge
    into the durable job record.
    """
    source_metadata = load_document_metadata(document_id)
    operation = str(payload.get("operation") or "").lower()
    options = payload.get("options") if isinstance(payload.get("options"), dict) else {}
    edits = payload.get("edits") if isinstance(payload.get("edits"), dict) else {}
    extra_ids = payload.get("additionalDocumentIds") if isinstance(payload.get("additionalDocumentIds"), list) else []
    if operation != "merge" and extra_ids:
        raise HTTPException(status_code=422, detail="additionalDocumentIds are only valid for merge")

    storage = get_storage()
    try:
        source_bytes = storage.read(f"documents/{document_id}.pdf")
        additional_sources: list[bytes] = []
        additional_names: list[str] = []
        for extra_id in extra_ids:
            extra_id = str(extra_id)
            if extra_id == document_id:
                raise ValueError("A document cannot be merged into itself")
            extra_metadata = load_document_metadata(extra_id)
            additional_sources.append(storage.read(f"documents/{extra_id}.pdf"))
            additional_names.append(str(extra_metadata.get("name") or "document.pdf"))
        result = apply_page_operation(source_bytes, operation, options, additional_sources)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Page operation failed: {exc}") from exc

    def store_result(data: bytes, name_suffix: str) -> dict[str, Any]:
        result_id = uuid.uuid4().hex
        key = f"documents/{result_id}.pdf"
        stored = storage.put(key, data, content_type="application/pdf")
        original_name = str(source_metadata.get("name") or "document.pdf")
        stem = Path(original_name).stem or "document"
        metadata = {
            "id": result_id, "documentId": result_id,
            "sourceDocumentId": document_id, "name": f"{stem}{name_suffix}.pdf",
            "bytesId": result_id, "size": stored.size, "createdAt": now_iso(),
            "revision": 1,
            "contentVersion": hashlib.sha256(data).hexdigest(),
            "capabilities": get_capabilities() if get_capabilities is not None else {},
            "readUrl": f"{base_url.rstrip('/')}/documents/{result_id}/file",
            "downloadUrl": f"{base_url.rstrip('/')}/documents/{result_id}/file",
        }
        storage.put(
            f"documents/{result_id}.json",
            json.dumps(metadata, ensure_ascii=False, indent=2).encode("utf-8"),
            content_type="application/json",
        )
        return metadata

    def store_mapped_draft(metadata: dict[str, Any], page_map: list[int | None]) -> None:
        if not edits:
            return
        draft = {
            "schemaVersion": payload.get("schemaVersion", 1),
            "documentId": metadata["documentId"],
            "sourceDocumentId": document_id,
            "updatedAt": now_iso(),
            "edits": map_edit_metadata(edits, page_map),
        }
        storage.put(
            f"drafts/{metadata['documentId']}.json",
            json.dumps(draft, ensure_ascii=False, indent=2).encode("utf-8"),
            content_type="application/json",
        )

    target = store_result(result["documentBytes"], f"-{operation}")
    store_mapped_draft(target, result["pageMap"])
    output: dict[str, Any] = {
        "operation": operation,
        "resultDocumentId": target["documentId"],
        "sourceRevision": payload.get("sourceRevision") if payload.get("sourceRevision") is not None else int(source_metadata.get("revision") or 1),
        "draftRevision": payload.get("draftRevision"),
        "document": target,
        "readUrl": target["readUrl"],
        "downloadUrl": target["downloadUrl"],
        "pageMap": result["pageMap"],
    }
    if operation == "merge":
        output["additionalPageMaps"] = result.get("additionalPageMaps", [])
    if operation == "split":
        extracted = store_result(result["splitDocumentBytes"], "-split")
        store_mapped_draft(extracted, result["splitPageMap"])
        output.update({
            "splitDocumentId": extracted["documentId"],
            "splitDocument": extracted,
            "splitReadUrl": extracted["readUrl"],
            "splitDownloadUrl": extracted["downloadUrl"],
            "splitPageMap": result["splitPageMap"],
        })
    if operation == "merge":
        output["additionalDocumentIds"] = [str(item) for item in extra_ids]
        output["additionalDocumentNames"] = additional_names
    return output


def create_page_operations_router(
    *,
    get_storage: Callable[[], StorageBackend],
    load_document_metadata: Callable[[str], dict[str, Any]],
    public_url: Callable[[Request, str], str],
    validate_source_revision: Callable[[dict[str, Any], dict[str, Any]], int] | None = None,
    get_capabilities: Callable[[], dict[str, Any]] | None = None,
    create_job: Callable[[Request, str, str, dict[str, Any]], dict[str, Any]] | None = None,
    response_model: Any = None,
) -> APIRouter:
    """Build routes using the host service's established storage wiring."""
    router = APIRouter(tags=["page operations"])

    @router.post("/documents/{document_id}/page-operations", response_model=response_model)
    def run_page_operation(request: Request, document_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        source_metadata = load_document_metadata(document_id)
        source_revision = (
            validate_source_revision(source_metadata, payload)
            if validate_source_revision is not None
            else int(source_metadata.get("revision") or 1)
        )
        request_id = str(payload.get("requestId") or "").strip() or None
        operation = str(payload.get("operation") or "").lower()
        extra_ids = payload.get("additionalDocumentIds") if isinstance(payload.get("additionalDocumentIds"), list) else []
        if operation != "merge" and extra_ids:
            raise HTTPException(status_code=422, detail="additionalDocumentIds are only valid for merge")

        # The application supplies the shared job creator. Keeping this branch
        # at the router boundary means page operations use the same durable
        # queue, idempotency and status transitions as export/OCR.
        if create_job is not None:
            return create_job(request, document_id, "page_operation", payload)

        if request_id:
            for key in get_storage().list_keys("jobs/"):
                if not key.endswith(".json"):
                    continue
                try:
                    previous = json.loads(get_storage().read(key).decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if (
                    previous.get("documentId") == document_id
                    and previous.get("kind") == "page_operation"
                    and previous.get("requestId") == request_id
                ):
                    return previous
        storage = get_storage()
        result = execute_page_operation_job(
            document_id=document_id,
            payload=payload,
            base_url=str(request.base_url).rstrip("/"),
            get_storage=get_storage,
            load_document_metadata=load_document_metadata,
            get_capabilities=get_capabilities,
        )
        job_id = uuid.uuid4().hex
        job: dict[str, Any] = {
            "id": job_id, "jobId": job_id, "documentId": document_id,
            "kind": "page_operation", "operation": operation, "status": "succeeded",
            "createdAt": now_iso(), "completedAt": now_iso(),
            "payload": payload,
            "sourceRevision": source_revision,
            "draftRevision": payload.get("draftRevision"),
            "requestId": request_id,
            **result,
        }
        storage.put(f"jobs/{job_id}.json", json.dumps(job, ensure_ascii=False, indent=2).encode("utf-8"), content_type="application/json")
        return job

    return router
