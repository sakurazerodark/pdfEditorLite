from __future__ import annotations

import hashlib
import os
import uuid
import logging
import sys
from datetime import datetime
from pathlib import Path
from threading import Event, RLock
from typing import Any

import fitz
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware

from .storage import StorageBackend, build_storage
from .ocr import run_ocr
from . import job_runtime
from . import text_layout_service
from . import text_edit_service
from . import result_documents
from . import job_routes
from .config import load_environment
from .capabilities import get_capabilities
from .document_keys import document_key, draft_key, job_key, metadata_key
from .document_versions import content_version, document_revision, now_iso, revision_value
from .json_repository import JsonRepository
from .export_geometry import (
    CJK_FONT_ENV,
    contains_non_ascii,
    get_edit_rect,
    get_font_options,
    parse_hex_color,
    pdf_point_to_page,
    rect_from_points,
    resolve_cjk_font_path,
)
from .export_rendering import (
    apply_annotations,
    apply_edit_areas,
    apply_form_fields,
    apply_new_form_field,
    get_annotation_rect,
    parse_pdf_points,
)
from .text_fonts import select_replacement_font
from .drafts_api import create_drafts_router
from .documents_api import create_documents_router
from .document_drafts_api import create_document_drafts_router
from .text_extraction import (
    extract_text_pages as extract_text_pages_from_bytes,
    load_pdf_page_count as load_pdf_page_count_from_bytes,
    pdf_rect_from_page_bbox,
    span_color,
)
from .page_operations import create_page_operations_router, execute_page_operation_job
from .text_edit_engine import (
    NativeTextEditRejected,
    inspect_native_text_runs,
    native_text_engine_available,
    replace_native_text_run,
)
from .schemas import (
    DocumentMetadata,
    DraftDeleteResponse,
    DraftListResponse,
    DraftPayload,
    DraftSaveResponse,
    DraftSummary,
    DownloadResponse,
    HealthResponse,
    JobResponse,
    JsonPayload,
    TextChar,
    TextEditOperation,
    TextEditPayload,
    TextEditStyle,
    TextExtractionResponse,
    TextLayoutPage,
    TextLayoutResponse,
    TextLine,
    TextPage,
    TextRun,
    TextSpan,
    TextBlock,
)


logger = logging.getLogger("pdf-service.text-edit")


def _text_edit_debug_enabled() -> bool:
    return os.getenv("PDF_SERVICE_TEXT_EDIT_DEBUG", "0").strip().lower() not in {"0", "false", "no", "off"}


def _text_edit_debug(event: str, **details: Any) -> None:
    if _text_edit_debug_enabled():
        logger.warning("[text-edit] %s %s", event, details)


ROOT_DIR = Path(__file__).resolve().parents[1]
# Process variables keep priority; this loads the optional service-local .env.
load_environment()
DATA_DIR = ROOT_DIR / ".data"
DOCUMENTS_DIR = DATA_DIR / "documents"
DRAFTS_DIR = DATA_DIR / "drafts"
JOBS_DIR = DATA_DIR / "jobs"
app = FastAPI(
    title="PDF Editor Lite Service",
    version="0.2.0",
    description=(
        "Backend contract for the H5 PDF editor. The H5 client owns editing UI "
        "and sends structured metadata; this service owns documents, drafts, "
        "export jobs, OCR jobs, and download URLs."
    ),
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def assert_source_revision(metadata: dict[str, Any], payload: dict[str, Any]) -> int:
    """Validate an optional optimistic-concurrency source revision.

    Omitting the field preserves the original API behavior. Supplying it makes
    stale writes fail explicitly with a 409 response instead of silently
    operating on a different source document.
    """
    current = document_revision(metadata)
    supplied = payload.get("sourceRevision")
    if supplied is not None and revision_value(supplied) != current:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "stale_source_revision",
                "message": "The source document revision is stale.",
                "sourceRevision": supplied,
                "currentRevision": current,
            },
        )
    return current


def capabilities() -> dict[str, Any]:
    return get_capabilities(
        native_text_engine_available=native_text_engine_available,
        job_backend_env=JOB_BACKEND_ENV,
    )


_STORAGE_OVERRIDE: StorageBackend | None = None
_STORAGE_CACHE: tuple[tuple[str, ...], StorageBackend] | None = None
_JSON_STORAGE_LOCK = RLock()
# Serialise the durable request-id lookup and initial job write within this
# process.  RQ's job_id prevents duplicate queue entries after the write, but
# without this guard two concurrent HTTP requests could both miss the scan.
_JOB_CREATE_LOCK = job_runtime._JOB_CREATE_LOCK
JOB_BACKEND_ENV = job_runtime.JOB_BACKEND_ENV
REDIS_URL_ENV = job_runtime.REDIS_URL_ENV
RQ_QUEUE_ENV = job_runtime.RQ_QUEUE_ENV
JOB_STALE_SECONDS_ENV = job_runtime.JOB_STALE_SECONDS_ENV
JobQueueUnavailable = job_runtime.JobQueueUnavailable


def set_storage_backend(storage: StorageBackend | None) -> None:
    """Override storage for application wiring and focused tests."""
    global _STORAGE_OVERRIDE, _STORAGE_CACHE
    _STORAGE_OVERRIDE = storage
    _STORAGE_CACHE = None


def get_storage() -> StorageBackend:
    global _STORAGE_CACHE
    if _STORAGE_OVERRIDE is not None:
        return _STORAGE_OVERRIDE
    backend_name = os.environ.get("PDF_SERVICE_STORAGE_BACKEND", "local").strip().lower()
    if backend_name in {"local", "filesystem", "file"}:
        # Resolve directories on every call so local tests and embedding apps
        # can replace their data directories without rebuilding the app.
        return build_storage(
            backend_name=backend_name,
            namespace_dirs={
                "documents": DOCUMENTS_DIR,
                "drafts": DRAFTS_DIR,
                "jobs": JOBS_DIR,
            },
        )
    # Include all connection parameters in the cache key. This matters for
    # long-lived workers and tests that switch S3 buckets, prefixes, or
    # endpoints without restarting the process.
    cache_key = (
        backend_name,
        os.environ.get("PDF_SERVICE_S3_BUCKET", ""),
        os.environ.get("PDF_SERVICE_S3_PREFIX", ""),
        os.environ.get("PDF_SERVICE_S3_ENDPOINT_URL", ""),
        os.environ.get("PDF_SERVICE_S3_PRESIGN_SECONDS", ""),
        os.environ.get("AWS_REGION", "") or os.environ.get("AWS_DEFAULT_REGION", ""),
    )
    if _STORAGE_CACHE is None or _STORAGE_CACHE[0] != cache_key:
        _STORAGE_CACHE = (cache_key, build_storage(backend_name=backend_name))
    return _STORAGE_CACHE[1]


def configured_job_stale_seconds() -> float | None:
    return job_runtime.configured_job_stale_seconds()


def parse_iso_timestamp(value: Any) -> datetime | None:
    return job_runtime.parse_iso_timestamp(value)


def is_stale_job(job: dict[str, Any], *, now: datetime | None = None) -> bool:
    return job_runtime.is_stale_job(sys.modules[__name__], job, now=now)


def reconcile_stale_job(job_id: str, job: dict[str, Any] | None = None) -> dict[str, Any]:
    return job_runtime.reconcile_stale_job(sys.modules[__name__], job_id, job)


_JSON_REPOSITORY = JsonRepository(get_storage, _JSON_STORAGE_LOCK)


def read_json(key: str) -> dict[str, Any]:
    return _JSON_REPOSITORY.read(key)


def write_json(key: str, payload: dict[str, Any]) -> None:
    _JSON_REPOSITORY.write(key, payload)


def public_url(request: Request, path: str) -> str:
    return str(request.base_url).rstrip("/") + path


def public_url_from_base(base_url: str, path: str) -> str:
    return base_url.rstrip("/") + path


def document_file_url(base_url: str, document_id: str) -> str:
    """Return an optional S3 signed URL, falling back to the service URL."""
    service_url = public_url_from_base(base_url, f"/documents/{document_id}/file")
    signer = getattr(get_storage(), "presigned_get_url", None)
    if callable(signer):
        signed_url = signer(document_key(document_id))
        if signed_url:
            return signed_url
    return service_url


def document_file_url_for_request(request: Request, document_id: str) -> str:
    return document_file_url(str(request.base_url), document_id)


def load_document_metadata(document_id: str) -> dict[str, Any]:
    metadata = read_json(metadata_key(document_id))
    if not get_storage().exists(document_key(document_id)):
        raise HTTPException(status_code=404, detail="Document file not found")
    return metadata


_span_color = span_color
_pdf_rect_from_page_bbox = pdf_rect_from_page_bbox


def extract_text_pages(document_id: str, page_number: int | None = None) -> list[dict[str, Any]]:
    return extract_text_pages_from_bytes(get_storage().read(document_key(document_id)), page_number)


def load_pdf_page_count(document_id: str) -> int:
    return load_pdf_page_count_from_bytes(get_storage().read(document_key(document_id)))


TEXT_LAYOUT_VERSION = text_layout_service.TEXT_LAYOUT_VERSION


def _text_layout_context() -> text_layout_service.TextLayoutContext:
    return text_layout_service.TextLayoutContext(
        load_document_metadata=load_document_metadata,
        get_storage=get_storage,
        read_json=read_json,
        write_json=write_json,
        extract_text_layout=lambda *args, **kwargs: extract_text_layout(*args, **kwargs),
        legacy_backend_masks=lambda *args, **kwargs: _legacy_backend_masks(*args, **kwargs),
        visual_replacement_blockers=lambda *args, **kwargs: _visual_replacement_blockers(*args, **kwargs),
        visual_replacement_block_reason=lambda *args, **kwargs: _visual_replacement_block_reason(*args, **kwargs),
        visual_replacement_text_reason=lambda *args, **kwargs: _visual_replacement_text_reason(*args, **kwargs),
        line_edit_target=lambda *args, **kwargs: _line_edit_target(*args, **kwargs),
        inspect_native_text_runs=inspect_native_text_runs,
        native_text_engine_available=native_text_engine_available,
        debug=_text_edit_debug,
    )


def _text_layout_id(content_version_value: str, page_num: int, block_index: int, line_index: int, span_index: int, text: str) -> str:
    return text_layout_service._text_layout_id(content_version_value, page_num, block_index, line_index, span_index, text)


def _plain_white_backgrounds(page: fitz.Page) -> dict[int, fitz.Rect]:
    return text_layout_service._plain_white_backgrounds(page)


def _legacy_backend_masks(document_id: str, current_version: str) -> dict[int, list[fitz.Rect]]:
    return text_layout_service._legacy_backend_masks(_text_layout_context(), document_id, current_version)


def _visual_replacement_blockers(page: fitz.Page, legacy_masks: list[fitz.Rect] | None = None) -> tuple[list[tuple[fitz.Rect, str]], str | None]:
    return text_layout_service._visual_replacement_blockers(_text_layout_context(), page, legacy_masks)


def _visual_replacement_block_reason(
    bbox: Any,
    blockers: list[tuple[fitz.Rect, str]],
    inspect_error: str | None,
    other_text_boxes: list[fitz.Rect],
) -> str | None:
    return text_layout_service._visual_replacement_block_reason(_text_layout_context(), bbox, blockers, inspect_error, other_text_boxes)


def _visual_replacement_text_reason(text: str) -> str | None:
    return text_layout_service._visual_replacement_text_reason(_text_layout_context(), text)


def _line_edit_target(
    line_id: str,
    runs: list[dict[str, Any]],
    source_indexes: list[int],
    all_text_bboxes: list[fitz.Rect | None],
    visual_blockers: list[tuple[fitz.Rect, str]],
    visual_inspect_error: str | None,
) -> dict[str, Any] | None:
    return text_layout_service._line_edit_target(
        _text_layout_context(), line_id, runs, source_indexes, all_text_bboxes,
        visual_blockers, visual_inspect_error,
    )


def extract_text_layout(
    document_id: str,
    page_number: int | None = None,
    *,
    include_chars: bool = True,
    inspect_legacy_masks: bool = True,
) -> dict[str, Any]:
    return text_layout_service.extract_text_layout(
        _text_layout_context(), document_id, page_number,
        include_chars=include_chars, inspect_legacy_masks=inspect_legacy_masks,
    )


def _text_edit_context() -> text_edit_service.TextEditContext:
    return text_edit_service.TextEditContext(
        debug=_text_edit_debug,
        load_document_metadata=load_document_metadata,
        get_storage=get_storage,
        extract_text_layout=lambda *args, **kwargs: extract_text_layout(*args, **kwargs),
        get_edit_rect=get_edit_rect,
        select_replacement_font=select_replacement_font,
        get_font_options=get_font_options,
        pdf_point_to_page=pdf_point_to_page,
        parse_hex_color=parse_hex_color,
        validate_text_expansion=validate_text_expansion,
        visual_replacement_blockers=lambda *args, **kwargs: _visual_replacement_blockers(*args, **kwargs),
        visual_replacement_block_reason=lambda *args, **kwargs: _visual_replacement_block_reason(*args, **kwargs),
        replace_native_text_run=replace_native_text_run,
        capabilities=capabilities,
        now_iso=now_iso,
        document_file_url=document_file_url,
        write_json=write_json,
        text_layout_version=TEXT_LAYOUT_VERSION,
    )


def validate_text_expansion(
    page: fitz.Page,
    run: dict[str, Any],
    layout: dict[str, Any],
    original: fitz.Rect,
    replacement_rect: fitz.Rect,
) -> None:
    return text_edit_service.validate_text_expansion(
        _text_edit_context(), page, run, layout, original, replacement_rect
    )


def apply_text_edit_job(document_id: str, payload: dict[str, Any], base_url: str) -> dict[str, Any]:
    return text_edit_service.apply_text_edit_job(
        _text_edit_context(), document_id, payload, base_url
    )


def _result_document_context() -> result_documents.ResultDocumentContext:
    return result_documents.ResultDocumentContext(
        load_document_metadata=load_document_metadata,
        get_storage=get_storage,
        document_key=document_key,
        metadata_key=metadata_key,
        content_version=content_version,
        capabilities=capabilities,
        now_iso=now_iso,
        document_file_url=document_file_url,
        write_json=write_json,
        has_export_edits=has_export_edits,
        create_document_from_existing=create_document_from_existing,
        apply_annotations=apply_annotations,
        apply_form_fields=apply_form_fields,
        apply_edit_areas=apply_edit_areas,
    )


def create_document_from_existing(
    request: Request | None,
    source_document_id: str,
    *,
    name_suffix: str,
    base_url: str | None = None,
) -> dict[str, Any]:
    return result_documents.create_document_from_existing(
        _result_document_context(), request, source_document_id,
        name_suffix=name_suffix, base_url=base_url,
    )


def has_export_edits(payload: dict[str, Any]) -> bool:
    return result_documents.has_export_edits(payload)


def create_export_document(
    request: Request | None,
    source_document_id: str,
    payload: dict[str, Any],
    *,
    base_url: str | None = None,
) -> dict[str, Any]:
    return result_documents.create_export_document(
        _result_document_context(), request, source_document_id, payload, base_url=base_url
    )


def _job_worker_count() -> int:
    return job_runtime._job_worker_count()


JOB_EXECUTOR = job_runtime.JOB_EXECUTOR


def get_rq_dependencies() -> tuple[Any, Any]:
    return job_runtime.get_rq_dependencies()


def enqueue_rq_job(job_id: str, base_url: str) -> None:
    job_runtime.enqueue_rq_job(sys.modules[__name__], job_id, base_url)


def create_queued_job(request: Request, document_id: str, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
    return job_runtime.create_queued_job(sys.modules[__name__], request, document_id, kind, payload)


def _write_job_if_lease(job_id: str, lease_token: str, updates: dict[str, Any]) -> bool:
    return job_runtime.write_job_if_lease(sys.modules[__name__], job_id, lease_token, updates)


def _heartbeat_job(job_id: str, stop_event: Event, interval: float, lease_token: str) -> None:
    job_runtime.heartbeat_job(sys.modules[__name__], job_id, stop_event, interval, lease_token)


def _delivery_token_matches(job: dict[str, Any], delivery_token: str | None) -> bool:
    return job_runtime.delivery_token_matches(job, delivery_token)


def run_queued_job(job_id: str, base_url: str, delivery_token: str | None = None) -> None:
    job_runtime.run_queued_job(sys.modules[__name__], job_id, base_url, delivery_token)


def _job_route_context() -> job_routes.JobRouteContext:
    return job_routes.JobRouteContext(
        capabilities=capabilities,
        load_document_metadata=load_document_metadata,
        assert_source_revision=assert_source_revision,
        content_version=content_version,
        get_storage=get_storage,
        document_key=document_key,
        create_queued_job=create_queued_job,
        reconcile_stale_job=reconcile_stale_job,
    )


def health() -> dict[str, Any]:
    return job_routes.health_response(_job_route_context())


def submit_text_edits(
    request: Request,
    document_id: str,
    payload: TextEditPayload,
) -> dict[str, Any]:
    return job_routes.submit_text_edit_job(_job_route_context(), request, document_id, payload)


def export_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return job_routes.submit_export_job(_job_route_context(), request, document_id, payload)


def ocr_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return job_routes.submit_ocr_job(_job_route_context(), request, document_id, payload)


def get_job(job_id: str) -> dict[str, Any]:
    return job_routes.job_status(_job_route_context(), job_id)


app.include_router(job_routes.create_job_router(_job_route_context))
app.include_router(create_documents_router(
    get_storage=get_storage,
    load_document_metadata=load_document_metadata,
    document_key=document_key,
    metadata_key=metadata_key,
    content_version=content_version,
    capabilities=capabilities,
    now_iso=now_iso,
    document_revision=document_revision,
    document_file_url_for_request=document_file_url_for_request,
    extract_text_pages=extract_text_pages,
    load_pdf_page_count=load_pdf_page_count,
    extract_text_layout=lambda *args, **kwargs: extract_text_layout(*args, **kwargs),
    read_json=read_json,
    write_json=write_json,
))
app.include_router(create_document_drafts_router(
    get_storage=get_storage,
    load_document_metadata=load_document_metadata,
    assert_source_revision=assert_source_revision,
    draft_key=draft_key,
    read_json=read_json,
    write_json=write_json,
    now_iso=now_iso,
    revision_value=revision_value,
))
app.include_router(create_drafts_router(get_storage))
app.include_router(
    create_page_operations_router(
        get_storage=get_storage,
        load_document_metadata=load_document_metadata,
        public_url=public_url,
        validate_source_revision=assert_source_revision,
        get_capabilities=capabilities,
        create_job=create_queued_job,
        response_model=JobResponse,
    )
)
