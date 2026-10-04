from __future__ import annotations

import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import fitz
from fastapi import HTTPException, Request

from .storage import StorageBackend


@dataclass(frozen=True)
class ResultDocumentContext:
    load_document_metadata: Callable[[str], dict[str, Any]]
    get_storage: Callable[[], StorageBackend]
    document_key: Callable[[str], str]
    metadata_key: Callable[[str], str]
    content_version: Callable[[bytes], str]
    capabilities: Callable[[], dict[str, Any]]
    now_iso: Callable[[], str]
    document_file_url: Callable[[str, str], str]
    write_json: Callable[[str, dict[str, Any]], None]
    has_export_edits: Callable[[dict[str, Any]], bool]
    create_document_from_existing: Callable[..., dict[str, Any]]
    apply_annotations: Callable[..., None]
    apply_form_fields: Callable[..., None]
    apply_edit_areas: Callable[..., None]


def create_document_from_existing(
    context: ResultDocumentContext,
    request: Request | None,
    source_document_id: str,
    *,
    name_suffix: str,
    base_url: str | None = None,
) -> dict[str, Any]:
    source_metadata = context.load_document_metadata(source_document_id)
    target_document_id = uuid.uuid4().hex
    target_key = context.document_key(target_document_id)
    stored = context.get_storage().copy(context.document_key(source_document_id), target_key)

    source_name = source_metadata.get("name", "document.pdf")
    stem = Path(source_name).stem or "document"
    metadata = {
        "id": target_document_id,
        "documentId": target_document_id,
        "sourceDocumentId": source_document_id,
        "name": f"{stem}{name_suffix}.pdf",
        "bytesId": target_document_id,
        "size": stored.size,
        "revision": 1,
        "contentVersion": context.content_version(context.get_storage().read(target_key)),
        "capabilities": context.capabilities(),
        "createdAt": context.now_iso(),
        "readUrl": context.document_file_url(base_url or str(request.base_url), target_document_id),
        "downloadUrl": context.document_file_url(base_url or str(request.base_url), target_document_id),
    }
    context.write_json(context.metadata_key(target_document_id), metadata)
    return metadata


def has_export_edits(payload: dict[str, Any]) -> bool:
    edits = payload.get("edits") if isinstance(payload.get("edits"), dict) else {}
    return any(edits.get(key) for key in ("annotations", "formFields", "editAreas"))


def create_export_document(
    context: ResultDocumentContext,
    request: Request | None,
    source_document_id: str,
    payload: dict[str, Any],
    *,
    base_url: str | None = None,
) -> dict[str, Any]:
    if not context.has_export_edits(payload):
        return context.create_document_from_existing(
            request, source_document_id, name_suffix="-exported", base_url=base_url
        )

    source_metadata = context.load_document_metadata(source_document_id)
    target_document_id = uuid.uuid4().hex
    target_key = context.document_key(target_document_id)
    source_name = source_metadata.get("name", "document.pdf")
    stem = Path(source_name).stem or "document"

    try:
        with fitz.open(stream=context.get_storage().read(context.document_key(source_document_id)), filetype="pdf") as document:
            edits = payload.get("edits") if isinstance(payload.get("edits"), dict) else {}
            annotations = edits.get("annotations") if isinstance(edits.get("annotations"), list) else []
            form_fields = edits.get("formFields") if isinstance(edits.get("formFields"), list) else []
            edit_areas = edits.get("editAreas") if isinstance(edits.get("editAreas"), list) else []
            context.apply_annotations(document, annotations)
            context.apply_form_fields(document, form_fields)
            context.apply_edit_areas(document, edit_areas)
            options = payload.get("options") if isinstance(payload.get("options"), dict) else {}
            if options.get("flatten"):
                document.bake(annots=True, widgets=not bool(options.get("preserveForms")))
            exported_bytes = document.tobytes(garbage=4, deflate=True)
            stored = context.get_storage().put(target_key, exported_bytes, content_type="application/pdf")
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to export PDF: {exc}") from exc

    metadata = {
        "id": target_document_id,
        "documentId": target_document_id,
        "sourceDocumentId": source_document_id,
        "name": f"{stem}-exported.pdf",
        "bytesId": target_document_id,
        "size": stored.size,
        "revision": 1,
        "contentVersion": context.content_version(context.get_storage().read(target_key)),
        "capabilities": context.capabilities(),
        "createdAt": context.now_iso(),
        "readUrl": context.document_file_url(base_url or str(request.base_url), target_document_id),
        "downloadUrl": context.document_file_url(base_url or str(request.base_url), target_document_id),
    }
    context.write_json(context.metadata_key(target_document_id), metadata)
    return metadata


