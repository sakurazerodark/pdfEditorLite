"""Single-document structured draft routes."""

from __future__ import annotations

from typing import Any, Callable

from fastapi import APIRouter, HTTPException

from .schemas import DraftDeleteResponse, DraftListResponse, DraftPayload, DraftSaveResponse, DraftSummary


def create_document_drafts_router(
    *,
    get_storage: Callable[[], Any],
    load_document_metadata: Callable[[str], dict[str, Any]],
    assert_source_revision: Callable[[dict[str, Any], dict[str, Any]], int],
    draft_key: Callable[[str], str],
    read_json: Callable[[str], dict[str, Any]],
    write_json: Callable[[str, dict[str, Any]], None],
    now_iso: Callable[[], str],
    revision_value: Callable[..., int | None],
) -> APIRouter:
    router = APIRouter()

    def summarize_draft(document_id: str, draft: dict[str, Any]) -> dict[str, Any]:
        edits = draft.get("edits") if isinstance(draft.get("edits"), dict) else {}
        return {
            "id": document_id,
            "documentId": document_id,
            "schemaVersion": draft.get("schemaVersion"),
            "updatedAt": draft.get("updatedAt"),
            "hasDraft": True,
            "annotationCount": len(edits.get("annotations") or draft.get("annotations") or []),
            "formFieldCount": len(edits.get("formFields") or draft.get("formFieldsData") or []),
            "editAreaCount": len(edits.get("editAreas") or draft.get("editAreasData") or []),
        }

    @router.post("/documents/{document_id}/draft", response_model=DraftSaveResponse, tags=["drafts"])
    def save_draft(document_id: str, payload: DraftPayload) -> dict[str, Any]:
        metadata = load_document_metadata(document_id)
        source_revision = assert_source_revision(metadata, payload.model_dump())
        existing: dict[str, Any] | None = None
        if get_storage().exists(draft_key(document_id)):
            existing = read_json(draft_key(document_id))
        existing_revision = revision_value(existing.get("draftRevision"), default=0) if existing else 0
        supplied_revision = revision_value(payload.draftRevision)
        if existing and supplied_revision is not None and supplied_revision != existing_revision:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "stale_draft_revision",
                    "message": "The draft revision is stale.",
                    "draftRevision": supplied_revision,
                    "currentDraftRevision": existing_revision,
                },
            )
        next_revision = (existing_revision + 1) if existing else (supplied_revision or 1)
        draft = payload.model_dump()
        draft["documentId"] = document_id
        draft["sourceRevision"] = source_revision
        draft["draftRevision"] = next_revision
        draft["updatedAt"] = now_iso()
        write_json(draft_key(document_id), draft)
        return {
            "documentId": document_id,
            "status": "saved",
            "updatedAt": draft["updatedAt"],
            "sourceRevision": source_revision,
            "draftRevision": next_revision,
            "requestId": payload.requestId,
        }

    @router.get("/documents/{document_id}/draft", response_model=DraftPayload, tags=["drafts"])
    def get_draft(document_id: str) -> dict[str, Any]:
        load_document_metadata(document_id)
        return read_json(draft_key(document_id))

    @router.delete("/documents/{document_id}/draft", response_model=DraftDeleteResponse, tags=["drafts"])
    def delete_draft(document_id: str) -> dict[str, Any]:
        load_document_metadata(document_id)
        get_storage().delete(draft_key(document_id))
        return {"documentId": document_id, "status": "deleted"}

    @router.get("/documents/{document_id}/drafts", response_model=DraftListResponse, tags=["drafts"])
    def list_document_drafts(document_id: str) -> dict[str, Any]:
        load_document_metadata(document_id)
        storage = get_storage()
        if not storage.exists(draft_key(document_id)):
            return {"documentId": document_id, "drafts": [], "hasDraft": False}

        draft = read_json(draft_key(document_id))
        return {
            "documentId": document_id,
            "drafts": [summarize_draft(document_id, draft)],
            "hasDraft": True,
        }

    return router
