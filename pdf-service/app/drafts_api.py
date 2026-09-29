"""Cross-document structured draft management routes.

The router is deliberately separate from ``main.py`` so applications can
include it with their configured storage provider. Responses contain only
draft metadata and edit counts; draft edit payloads and PDF bytes are never
returned by these listing/deletion endpoints.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any, Callable

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from .storage import StorageBackend

_DOCUMENT_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_MAX_LIMIT = 100


class DraftSummary(BaseModel):
    id: str
    documentId: str
    name: str
    schemaVersion: int | None = None
    timestamp: int | None = None
    updatedAt: str | None = None
    hasDraft: bool = True
    annotationCount: int
    formFieldCount: int
    editAreaCount: int


class DraftPage(BaseModel):
    drafts: list[DraftSummary]
    total: int
    offset: int
    limit: int
    hasMore: bool


class DraftBulkDeleteRequest(BaseModel):
    documentIds: list[str] = Field(min_length=1, max_length=100)


class DraftDeleteResult(BaseModel):
    documentId: str
    status: str


class DraftBulkDeleteResult(BaseModel):
    deletedDocumentIds: list[str]
    deletedCount: int


def _valid_document_id(document_id: str) -> str:
    if not _DOCUMENT_ID.fullmatch(document_id):
        raise HTTPException(status_code=400, detail="Invalid document id")
    return document_id


def _count(items: Any) -> int:
    return len(items) if isinstance(items, list) else 0


def _timestamp(draft: dict[str, Any]) -> int | None:
    updated_at = draft.get("updatedAt")
    if isinstance(updated_at, str):
        try:
            parsed = datetime.fromisoformat(updated_at.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return int(parsed.timestamp() * 1000)
        except ValueError:
            pass
    value = draft.get("timestamp")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value)
    return None


def _summary(storage: StorageBackend, document_id: str, draft: dict[str, Any]) -> dict[str, Any]:
    edits = draft.get("edits") if isinstance(draft.get("edits"), dict) else {}
    metadata: dict[str, Any] = {}
    metadata_key = f"documents/{document_id}.json"
    if storage.exists(metadata_key):
        try:
            loaded = json.loads(storage.read(metadata_key).decode("utf-8"))
            if isinstance(loaded, dict):
                metadata = loaded
        except (UnicodeDecodeError, json.JSONDecodeError):
            metadata = {}
    return {
        "id": document_id,
        "documentId": document_id,
        "name": str(draft.get("name") or metadata.get("name") or f"Document {document_id}"),
        "schemaVersion": draft.get("schemaVersion"),
        "timestamp": _timestamp(draft),
        "updatedAt": draft.get("updatedAt"),
        "hasDraft": True,
        "annotationCount": _count(edits.get("annotations", draft.get("annotations"))),
        "formFieldCount": _count(edits.get("formFields", draft.get("formFieldsData"))),
        "editAreaCount": _count(edits.get("editAreas", draft.get("editAreasData"))),
    }


def create_drafts_router(storage_provider: Callable[[], StorageBackend]) -> APIRouter:
    """Create cross-document draft routes bound to the host storage backend."""
    router = APIRouter(tags=["drafts"])

    @router.get("/drafts", response_model=DraftPage)
    def list_drafts(
        q: str | None = Query(default=None, max_length=200),
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=50, ge=1, le=_MAX_LIMIT),
        storage: StorageBackend = Depends(storage_provider),
    ) -> dict[str, Any]:
        needle = (q or "").strip().casefold()
        summaries: list[dict[str, Any]] = []
        for key in storage.list_keys("drafts/"):
            document_id = key.removeprefix("drafts/")
            if not document_id.endswith(".json") or "/" in document_id:
                continue
            document_id = document_id[:-5]
            if not _DOCUMENT_ID.fullmatch(document_id):
                continue
            try:
                draft = json.loads(storage.read(key).decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue
            if not isinstance(draft, dict):
                continue
            summary = _summary(storage, document_id, draft)
            if needle and needle not in f"{summary['name']} {document_id}".casefold():
                continue
            summaries.append(summary)

        summaries.sort(key=lambda item: (item.get("timestamp") or 0, item["documentId"]), reverse=True)
        total = len(summaries)
        page = summaries[offset:offset + limit]
        return {"drafts": page, "total": total, "offset": offset, "limit": limit, "hasMore": offset + len(page) < total}

    @router.post("/drafts/bulk-delete", response_model=DraftBulkDeleteResult)
    def bulk_delete_drafts(
        payload: DraftBulkDeleteRequest,
        storage: StorageBackend = Depends(storage_provider),
    ) -> dict[str, Any]:
        document_ids = list(dict.fromkeys(_valid_document_id(value) for value in payload.documentIds))
        deleted = []
        for document_id in document_ids:
            key = f"drafts/{document_id}.json"
            if storage.exists(key):
                storage.delete(key)
                deleted.append(document_id)
        return {"deletedDocumentIds": deleted, "deletedCount": len(deleted)}

    @router.delete("/drafts/{document_id}", response_model=DraftDeleteResult)
    def delete_draft(
        document_id: str,
        storage: StorageBackend = Depends(storage_provider),
    ) -> dict[str, str]:
        _valid_document_id(document_id)
        storage.delete(f"drafts/{document_id}.json")
        return {"documentId": document_id, "status": "deleted"}

    return router
