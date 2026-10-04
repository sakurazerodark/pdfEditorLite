from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request

from .schemas import HealthResponse, JobResponse, JsonPayload, TextEditPayload
from .storage import StorageBackend


@dataclass(frozen=True)
class JobRouteContext:
    capabilities: Callable[[], dict[str, Any]]
    load_document_metadata: Callable[[str], dict[str, Any]]
    assert_source_revision: Callable[[dict[str, Any], dict[str, Any]], int]
    content_version: Callable[[bytes], str]
    get_storage: Callable[[], StorageBackend]
    document_key: Callable[[str], str]
    create_queued_job: Callable[[Request, str, str, dict[str, Any]], dict[str, Any]]
    reconcile_stale_job: Callable[[str], dict[str, Any]]


def health_response(context: JobRouteContext) -> dict[str, Any]:
    return {"status": "ok", "apiVersion": "1", "capabilities": context.capabilities()}


def submit_text_edit_job(
    context: JobRouteContext,
    request: Request,
    document_id: str,
    payload: TextEditPayload,
) -> dict[str, Any]:
    metadata = context.load_document_metadata(document_id)
    context.assert_source_revision(metadata, payload.model_dump())
    current_version = context.content_version(context.get_storage().read(context.document_key(document_id)))
    if current_version != payload.contentVersion:
        raise HTTPException(
            status_code=409,
            detail={"code": "stale_content_version", "message": "The source document changed. Reload the text layout."},
        )
    return context.create_queued_job(request, document_id, "text_edit", payload.model_dump())


def submit_export_job(context: JobRouteContext, request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    export_payload = payload.model_dump()
    return context.create_queued_job(request, document_id, "export", export_payload)


def submit_ocr_job(context: JobRouteContext, request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return context.create_queued_job(request, document_id, "ocr", payload.model_dump())


def job_status(context: JobRouteContext, job_id: str) -> dict[str, Any]:
    return context.reconcile_stale_job(job_id)


def create_job_router(get_context: Callable[[], JobRouteContext]) -> APIRouter:
    router = APIRouter()

    @router.get("/health", response_model=HealthResponse, tags=["system"])
    def health() -> dict[str, Any]:
        return health_response(get_context())

    @router.post("/documents/{document_id}/text-edits", response_model=JobResponse, tags=["jobs"])
    def submit_text_edits(
        request: Request, document_id: str, payload: TextEditPayload
    ) -> dict[str, Any]:
        return submit_text_edit_job(get_context(), request, document_id, payload)

    @router.post("/documents/{document_id}/export", response_model=JobResponse, tags=["jobs"])
    def export_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
        return submit_export_job(get_context(), request, document_id, payload)

    @router.post("/documents/{document_id}/ocr", response_model=JobResponse, tags=["jobs"])
    def ocr_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
        return submit_ocr_job(get_context(), request, document_id, payload)

    @router.get("/jobs/{job_id}", response_model=JobResponse, tags=["jobs"])
    def get_job(job_id: str) -> dict[str, Any]:
        return job_status(get_context(), job_id)

    return router
