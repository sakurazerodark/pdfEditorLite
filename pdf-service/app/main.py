from __future__ import annotations

import json
import os
import uuid
import importlib
import hashlib
import logging
import shutil
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from threading import Event, RLock, Thread
from typing import Any
from urllib.parse import quote

import fitz
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .storage import StorageBackend, build_storage
from .ocr import OCRExecutionError, OCRRuntimeUnavailable, run_ocr
from .config import load_environment
from .text_fonts import select_replacement_font
from .drafts_api import create_drafts_router
from .page_operations import create_page_operations_router, execute_page_operation_job
from .text_edit_engine import (
    NativeTextEditRejected,
    inspect_native_text_runs,
    native_text_engine_available,
    replace_native_text_run,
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
CJK_FONT_ENV = "PDF_SERVICE_CJK_FONT"
CJK_FONT_CANDIDATES = [
    "C:/Windows/Fonts/NotoSansSC-VF.ttf",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simsun.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.otf",
]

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


class JsonPayload(BaseModel):
    model_config = {"extra": "allow"}


class DocumentMetadata(BaseModel):
    model_config = {"extra": "allow"}

    id: str
    documentId: str
    name: str
    bytesId: str
    size: int
    createdAt: str
    readUrl: str
    downloadUrl: str
    # Revision is the immutable source document revision used for optimistic
    # concurrency checks.  New fields remain optional at the wire boundary for
    # metadata written by older service versions.
    revision: int = 1
    contentVersion: str | None = None
    capabilities: dict[str, Any] = Field(default_factory=dict)
    sourceDocumentId: str | None = None


class DraftPayload(BaseModel):
    model_config = {"extra": "allow"}

    schemaVersion: int | None = None
    id: str | None = None
    name: str | None = None
    documentId: str | None = None
    sourceBytesId: str | None = None
    timestamp: int | None = None
    updatedAt: str | None = None
    edits: dict[str, Any] | None = None
    sourceRevision: int | str | None = None
    draftRevision: int | str | None = None
    requestId: str | None = None


class DraftSaveResponse(BaseModel):
    documentId: str
    status: str
    updatedAt: str
    sourceRevision: int = 1
    draftRevision: int = 1
    requestId: str | None = None


class DraftDeleteResponse(BaseModel):
    documentId: str
    status: str


class DraftSummary(BaseModel):
    id: str
    documentId: str
    schemaVersion: int | None = None
    updatedAt: str | None = None
    hasDraft: bool
    annotationCount: int
    formFieldCount: int
    editAreaCount: int


class DraftListResponse(BaseModel):
    documentId: str
    drafts: list[DraftSummary]
    hasDraft: bool


class HealthResponse(BaseModel):
    model_config = {"extra": "allow"}

    status: str
    apiVersion: str
    capabilities: dict[str, Any]


class TextEditStyle(BaseModel):
    sourceFont: str | None = None
    fontName: str
    fontSize: float
    fontSubstituted: bool
    reason: str | None = None


class JobResponse(BaseModel):
    model_config = {"extra": "allow"}

    id: str
    jobId: str
    documentId: str
    kind: str
    status: str
    createdAt: str
    startedAt: str | None = None
    completedAt: str | None = None
    error: str | None = None
    errorCode: str | None = None
    payload: dict[str, Any]
    readUrl: str | None = None
    downloadUrl: str | None = None
    exportedDocumentId: str | None = None
    ocrDocumentId: str | None = None
    text: str | None = None
    resultText: str | None = None
    textStyle: TextEditStyle | None = None
    sourceRevision: int | None = None
    draftRevision: int | None = None
    requestId: str | None = None
    resultDocumentId: str | None = None
    heartbeatAt: str | None = None
    retryable: bool | None = None
    stale: bool | None = None
    # Worker coordination fields are durable but intentionally excluded from
    # the public job envelope and OpenAPI schema.
    leaseToken: str | None = Field(default=None, exclude=True)
    deliveryToken: str | None = Field(default=None, exclude=True)
    # Page-operation results are returned on the same durable job envelope as
    # export and OCR. Keep these fields explicit in OpenAPI while allowing
    # older/newer workers to add compatible result metadata.
    operation: str | None = None
    pageMap: list[int | None] | None = None
    document: dict[str, Any] | None = None
    engine: str | None = None
    mode: str | None = None
    applied: list[dict[str, Any]] | None = None
    rejected: list[dict[str, Any]] | None = None
    warnings: list[str] | None = None
    splitDocument: dict[str, Any] | None = None
    splitDocumentId: str | None = None
    splitPageMap: list[int | None] | None = None
    additionalPageMaps: list[list[int | None]] | None = None
    bytesId: str | None = None


class DownloadResponse(BaseModel):
    documentId: str
    downloadUrl: str


class TextSpan(BaseModel):
    """A source text span in PDF user-space coordinates.

    The span describes the existing content stream. It is intentionally not
    an edit instruction: replacing it safely requires rebuilding the content
    stream while preserving font resources and layout.
    """

    pageNum: int
    text: str
    font: str | None = None
    fontSize: float | None = None
    color: str | None = None
    pdfX: float
    pdfY: float
    pdfW: float
    pdfH: float


class TextPage(BaseModel):
    pageNum: int
    width: float
    height: float
    spans: list[TextSpan]


class TextExtractionResponse(BaseModel):
    documentId: str
    pages: list[TextPage]
    pageCount: int
    editable: bool = False
    replacementSupported: bool = False


class TextChar(BaseModel):
    text: str
    pdfX: float
    pdfY: float
    pdfW: float
    pdfH: float


class TextRun(BaseModel):
    id: str
    pageNum: int
    text: str
    textHash: str
    chars: list[TextChar] = Field(default_factory=list)
    font: str | None = None
    fontSize: float | None = None
    baselinePdfX: float | None = None
    baselinePdfY: float | None = None
    color: str | None = None
    pdfX: float
    pdfY: float
    pdfW: float
    pdfH: float
    editModes: list[str] = Field(default_factory=list)
    editReason: str | None = None
    editable: bool = False
    reason: str | None = None
    lineId: str | None = None
    spanIds: list[str] = Field(default_factory=list)


class TextLine(BaseModel):
    id: str
    runs: list[TextRun]
    editTarget: TextRun | None = None


class TextBlock(BaseModel):
    id: str
    lines: list[TextLine]


class TextLayoutPage(BaseModel):
    pageNum: int
    width: float
    height: float
    rotation: int
    blocks: list[TextBlock]


class TextLayoutResponse(BaseModel):
    documentId: str
    sourceRevision: int
    contentVersion: str
    layoutVersion: str
    pageCount: int
    pages: list[TextLayoutPage]
    capabilities: dict[str, Any]


class TextEditOperation(BaseModel):
    operationId: str | None = None
    op: str = "replace"
    spanId: str
    pageNum: int | None = Field(default=None, ge=1)
    lineId: str | None = None
    spanIds: list[str] = Field(default_factory=list)
    expectedText: str
    expectedTextHash: str | None = None
    replacementText: str
    mode: str = "fixed-line"
    allowHorizontalExpansion: bool = False


class TextEditPayload(BaseModel):
    sourceRevision: int
    contentVersion: str
    layoutVersion: str
    requestId: str
    operations: list[TextEditOperation] = Field(min_length=1, max_length=1)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def content_version(data: bytes) -> str:
    """Return a stable content version for a stored PDF."""
    return hashlib.sha256(data).hexdigest()


def revision_value(value: Any, *, default: int | None = None) -> int | None:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def document_revision(metadata: dict[str, Any]) -> int:
    return revision_value(metadata.get("revision"), default=1) or 1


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
    backend = os.environ.get(JOB_BACKEND_ENV, "thread").strip().lower() or "thread"
    requested_engine = os.environ.get("PDF_SERVICE_OCR_ENGINE", "auto").strip().lower() or "auto"
    has_tesseract = bool(shutil.which("tesseract"))
    has_ocrmypdf = bool(shutil.which("ocrmypdf"))
    if requested_engine == "tesseract":
        ocr_full = has_tesseract
        ocr_region = has_tesseract
    elif requested_engine == "ocrmypdf":
        ocr_full = has_ocrmypdf
        ocr_region = False
    elif requested_engine == "auto":
        ocr_full = has_ocrmypdf or has_tesseract
        ocr_region = has_tesseract
    else:
        ocr_full = False
        ocr_region = False
    native_text = native_text_engine_available()
    text_edit_modes = ["fixed-line-visual-replacement"]
    if native_text:
        text_edit_modes.insert(0, "native-content-stream")
    return {
        "upload": True,
        "draft": True,
        "export": True,
        "textExtraction": True,
        # Source text replacement is advertised as a conditional capability;
        # each run still passes an independent content-stream/visual check.
        "textReplacement": True,
        "textLayout": True,
        "nativeContentStream": native_text,
        "fixedLineVisualReplacement": True,
        "textEditModes": text_edit_modes,
        # Keep the legacy aggregate flag for older clients while exposing the
        # operation scopes supported by the selected engine configuration.
        "ocr": ocr_full or ocr_region,
        "ocrFull": ocr_full,
        "ocrRegion": ocr_region,
        "ocrEngines": [
            engine
            for engine, installed in (("tesseract", has_tesseract), ("ocrmypdf", has_ocrmypdf))
            if installed
        ],
        "pageOperations": True,
        "queue": backend,
    }


_STORAGE_OVERRIDE: StorageBackend | None = None
_STORAGE_CACHE: tuple[tuple[str, ...], StorageBackend] | None = None
_JSON_STORAGE_LOCK = RLock()
# Serialise the durable request-id lookup and initial job write within this
# process.  RQ's job_id prevents duplicate queue entries after the write, but
# without this guard two concurrent HTTP requests could both miss the scan.
_JOB_CREATE_LOCK = RLock()
JOB_BACKEND_ENV = "PDF_SERVICE_JOB_BACKEND"
REDIS_URL_ENV = "PDF_SERVICE_REDIS_URL"
RQ_QUEUE_ENV = "PDF_SERVICE_RQ_QUEUE"
JOB_STALE_SECONDS_ENV = "PDF_SERVICE_JOB_STALE_SECONDS"


class JobQueueUnavailable(RuntimeError):
    """Raised when the selected queue backend cannot accept a job."""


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


def document_key(document_id: str) -> str:
    return f"documents/{document_id}.pdf"


def metadata_key(document_id: str) -> str:
    return f"documents/{document_id}.json"


def draft_key(document_id: str) -> str:
    return f"drafts/{document_id}.json"


def job_key(job_id: str) -> str:
    return f"jobs/{job_id}.json"


def configured_job_stale_seconds() -> float | None:
    """Return the opt-in stale-job timeout, or ``None`` when disabled.

    A disabled default is intentional: OCR and other PDF operations can be
    legitimately long running. Deployments should set a conservative timeout
    only when they also want polling to reconcile workers that disappeared.
    Invalid and non-positive values are treated as disabled rather than
    surprising an otherwise healthy service.
    """
    raw = os.environ.get(JOB_STALE_SECONDS_ENV, "").strip()
    if not raw:
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def parse_iso_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        normalized = value.strip()
        if normalized.endswith("Z"):
            normalized = normalized[:-1] + "+00:00"
        parsed = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def is_stale_job(job: dict[str, Any], *, now: datetime | None = None) -> bool:
    timeout = configured_job_stale_seconds()
    if timeout is None or job.get("status") not in {"queued", "running"}:
        return False
    # A worker heartbeat is authoritative for running jobs. Falling back to
    # startedAt lets older job records still be recovered after a worker loss.
    anchor_key = "heartbeatAt" if job.get("status") == "running" else "createdAt"
    anchor = parse_iso_timestamp(job.get(anchor_key))
    if anchor is None and job.get("status") == "running":
        anchor = parse_iso_timestamp(job.get("startedAt"))
    if anchor is None:
        return False
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    else:
        current = current.astimezone(timezone.utc)
    return (current - anchor).total_seconds() > timeout


def reconcile_stale_job(job_id: str, job: dict[str, Any] | None = None) -> dict[str, Any]:
    """Mark a queued/running job failed when its worker lease expired.

    This is called from the polling endpoint, so no separate scheduler is
    needed. The transition is idempotent and terminal jobs are untouched.
    """
    current = job if job is not None else read_json(job_key(job_id))
    timeout = configured_job_stale_seconds()
    if timeout is None or not is_stale_job(current):
        return current
    with _JSON_STORAGE_LOCK:
        latest = read_json(job_key(job_id))
        if not is_stale_job(latest):
            return latest
        age_anchor = latest.get("heartbeatAt") or latest.get("startedAt") or latest.get("createdAt")
        latest.update(
            status="failed",
            completedAt=now_iso(),
            error=(
                f"Job became stale after {timeout:g}s without a worker heartbeat "
                f"(last activity: {age_anchor or 'unknown'})."
            ),
            retryable=True,
            stale=True,
            # Invalidate the worker that owned the expired lease. Any delayed
            # completion or failure write from that worker must fail its CAS.
            leaseToken=None,
        )
        write_json(job_key(job_id), latest)
        return latest


def read_json(key: str) -> dict[str, Any]:
    with _JSON_STORAGE_LOCK:
        storage = get_storage()
        if not storage.exists(key):
            raise HTTPException(status_code=404, detail="Not found")
        return json.loads(storage.read(key).decode("utf-8"))


def write_json(key: str, payload: dict[str, Any]) -> None:
    with _JSON_STORAGE_LOCK:
        get_storage().put(
            key,
            json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
            content_type="application/json",
        )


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


def _span_color(value: Any) -> str | None:
    if not isinstance(value, int):
        return None
    return f"#{value & 0xFFFFFF:06x}"


def _pdf_rect_from_page_bbox(page: fitz.Page, bbox: Any) -> fitz.Rect | None:
    """Convert pdf.js/PyMuPDF page-space bboxes into PDF user space.

    PyMuPDF text dictionaries use a top-left page coordinate system. The
    inverse page transformation restores the PDF coordinate system used by
    export edits, including the y-axis flip and page rotation handling.
    """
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


def extract_text_pages(document_id: str, page_number: int | None = None) -> list[dict[str, Any]]:
    """Extract source text spans without turning them into edit overlays."""
    source_bytes = get_storage().read(document_key(document_id))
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
                        rect = _pdf_rect_from_page_bbox(page, span.get("bbox"))
                        if not text or rect is None or rect.is_empty:
                            continue
                        spans.append({
                            "pageNum": page_index + 1,
                            "text": text,
                            "font": span.get("font"),
                            "fontSize": float(span["size"]) if span.get("size") is not None else None,
                            "color": _span_color(span.get("color")),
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


def load_pdf_page_count(document_id: str) -> int:
    source_bytes = get_storage().read(document_key(document_id))
    try:
        document = fitz.open(stream=source_bytes, filetype="pdf")
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to parse PDF document: {exc}") from exc
    try:
        return document.page_count
    finally:
        document.close()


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


def _legacy_backend_masks(document_id: str, current_version: str) -> dict[int, list[fitz.Rect]]:
    masks: dict[int, list[fitz.Rect]] = {}
    try:
        metadata = load_document_metadata(document_id)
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
        for key in get_storage().list_keys("jobs/"):
            job = read_json(key)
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
            metadata = load_document_metadata(document_id)
            result_version = content_version(get_storage().read(document_key(document_id)))
            source_id = metadata.get("sourceDocumentId")
            if not source_id or source_id != job.get("documentId") or result_version != metadata.get("contentVersion") or result_version != (job.get("document") or {}).get("contentVersion"):
                return {}
            payload = job.get("payload") or {}
            operations = payload.get("operations") or []
            if len(operations) != 1 or operations[0].get("mode") != "fixed-line":
                return {}
            operation = operations[0]
            layout = extract_text_layout(source_id, operation.get("pageNum"), include_chars=False, inspect_legacy_masks=False)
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
            with fitz.open(stream=get_storage().read(document_key(source_id)), filetype="pdf") as source:
                rects = [get_edit_rect(run, source[page_num - 1]) for run in selected]
                if any(rect is None or rect.is_empty for rect in rects):
                    return {}
                mask = fitz.Rect(rects[0])
                for rect in rects[1:]:
                    mask |= rect
                masks.setdefault(page_num, []).append(mask)
            document_id = source_id
        if masks:
            write_json(metadata_key(root_id), {
                **root_metadata,
                "_legacyTextEditMaskProof": {
                    "contentVersion": current_version,
                    "pages": {str(page_num): [list(rect) for rect in rects] for page_num, rects in masks.items()},
                },
            })
        return masks
    except Exception:
        return {}


def _visual_replacement_blockers(page: fitz.Page, legacy_masks: list[fitz.Rect] | None = None) -> tuple[list[tuple[fitz.Rect, str]], str | None]:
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
                _text_edit_debug("visual-legacy-backend-mask", sequence=sequence, rect=rect)
                continue
            if kind == "fill-path" and fitz.Rect(rect) == white_backgrounds.get(sequence):
                _text_edit_debug("visual-white-background", sequence=sequence, rect=rect)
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
        _text_edit_debug("visual-block-empty-target", bbox=bbox)
        return "The source text geometry is unavailable."
    for rect in other_text_boxes:
        intersection = target & rect
        if not intersection.is_empty and intersection.get_area() > 0.25:
            _text_edit_debug(
                "visual-block-other-text",
                target=tuple(round(value, 3) for value in target),
                other=tuple(round(value, 3) for value in rect),
                intersection_area=round(intersection.get_area(), 3),
            )
            return "Visual replacement is disabled where other text overlaps the source text."
    for rect, message in blockers:
        if rect.intersects(target):
            _text_edit_debug(
                "visual-block-artwork",
                target=tuple(round(value, 3) for value in target),
                blocker=tuple(round(value, 3) for value in rect),
                message=message,
            )
            return message
    return None


def _visual_replacement_text_reason(text: str) -> str | None:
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
    line_id: str,
    runs: list[dict[str, Any]],
    source_indexes: list[int],
    all_text_bboxes: list[fitz.Rect | None],
    visual_blockers: list[tuple[fitz.Rect, str]],
    visual_inspect_error: str | None,
) -> dict[str, Any] | None:
    """Build a safe fixed-line target for adjacent spans from one PDF line."""
    if len(runs) < 2 or len(runs) != len(source_indexes):
        _text_edit_debug("line-target-skip", lineId=line_id, runCount=len(runs), sourceIndexCount=len(source_indexes))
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
            _text_edit_debug("line-target-gap", lineId=line_id, gap=round(gap, 3), maxGap=round(max_gap, 3))
            return None

    member_indexes = set(source_indexes)
    member_boxes = [all_text_bboxes[index] for index in member_indexes if 0 <= index < len(all_text_bboxes)]
    member_boxes = [box for box in member_boxes if box is not None and not box.is_empty]
    if not member_boxes:
        _text_edit_debug("line-target-no-geometry", lineId=line_id, sourceIndexes=source_indexes)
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
    reason = _visual_replacement_block_reason(raw_bbox, visual_blockers, visual_inspect_error, other_text_boxes)
    text = "".join(str(run.get("text") or "") for run, _ in ordered)
    text_font_reason = _visual_replacement_text_reason(text)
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
    target = {
        "id": f"line:{line_id}",
        "lineId": line_id,
        "spanIds": [run["id"] for run, _ in ordered],
        "pageNum": first["pageNum"],
        "text": text,
        "textHash": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "chars": [char for run, _ in ordered for char in (run.get("chars") or [])],
        "font": next(iter(fonts)) if len(fonts) == 1 else None,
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
    _text_edit_debug(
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
    document_id: str,
    page_number: int | None = None,
    *,
    include_chars: bool = True,
    inspect_legacy_masks: bool = True,
) -> dict[str, Any]:
    metadata = load_document_metadata(document_id)
    source_bytes = get_storage().read(document_key(document_id))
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
            legacy_masks = _legacy_backend_masks(document_id, source_version)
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
                    legacy_masks = _legacy_backend_masks(document_id, source_version)
                page_masks = legacy_masks.get(page_num, [])
            visual_blockers, visual_inspect_error = _visual_replacement_blockers(page, page_masks)
            _text_edit_debug(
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
            raw = page.get_text("rawdict")
            native_candidates = [
                "".join(
                    str(char.get("c") or "")
                    for char in span.get("chars", [])
                    if str(char.get("c") or "") and (_pdf_rect_from_page_bbox(page, char.get("bbox")) is not None)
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
            native_checks = iter(inspect_native_text_runs(source_bytes, page_num, native_candidates))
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
                        char_text = []
                        for char in span.get("chars", []):
                            char_rect = _pdf_rect_from_page_bbox(page, char.get("bbox"))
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
                        rect = _pdf_rect_from_page_bbox(page, span.get("bbox"))
                        if not text or rect is None or rect.is_empty:
                            continue
                        line_source_indexes.append(source_index)
                        run_id = _text_layout_id(source_version, page_num, block_index, line_index, span_index, text)
                        font_name = str(span.get("font") or "")
                        edit_modes: list[str] = []
                        reason = native_check.get("message")
                        if native_check.get("supported"):
                            edit_modes.append("native-content-stream")
                        visual_reason = _visual_replacement_block_reason(span.get("bbox"), visual_blockers, visual_inspect_error, other_text_boxes)
                        text_font_reason = _visual_replacement_text_reason(text)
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
                        _text_edit_debug(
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
                            "fontSize": float(span.get("size") or 0) or None,
                            "baselinePdfX": origin.x if origin is not None else None,
                            "baselinePdfY": origin.y if origin is not None else None,
                            "color": _span_color(span.get("color")),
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
                        target = _line_edit_target(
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
                "nativeContentStream": native_text_engine_available(),
                "fixedLineVisualReplacement": True,
            },
        }
    finally:
        document.close()


def validate_text_expansion(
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
                            rect = get_edit_rect(other, page)
                            if rect is None:
                                reject("Other text geometry could not be inspected safely.")
                            other_boxes.append(rect)
        blockers, inspect_error = _visual_replacement_blockers(page, (layout.get("_legacyTextEditMasks") or {}).get(run["pageNum"]))
        reason = _visual_replacement_block_reason(tuple(replacement_rect), blockers, inspect_error, other_boxes)
        if reason:
            reject(f"Replacement cannot expand into this area: {reason}")
    except HTTPException:
        raise
    except Exception as exc:
        reject(f"The expansion area could not be inspected safely: {exc}")


def apply_text_edit_job(document_id: str, payload: dict[str, Any], base_url: str) -> dict[str, Any]:
    _text_edit_debug(
        "edit-job-start",
        documentId=document_id,
        requestId=payload.get("requestId"),
        contentVersion=payload.get("contentVersion"),
        layoutVersion=payload.get("layoutVersion"),
        operations=payload.get("operations"),
    )
    metadata = load_document_metadata(document_id)
    source_bytes = get_storage().read(document_key(document_id))
    current_version = content_version(source_bytes)
    if current_version != payload.get("contentVersion"):
        raise HTTPException(status_code=409, detail={"code": "stale_content_version", "message": "The source document changed. Reload the text layout."})
    if payload.get("layoutVersion") != TEXT_LAYOUT_VERSION:
        raise HTTPException(status_code=409, detail={"code": "stale_text_layout", "message": "The text layout version is stale."})
    operations = payload.get("operations") or []
    if len(operations) != 1:
        raise HTTPException(status_code=422, detail={"code": "unsupported_operation_count", "message": "One text run can be edited per request."})
    operation = operations[0]
    mode = str(operation.get("mode") or "fixed-line")
    if operation.get("op") != "replace" or mode not in {"fixed-line", "native-content-stream"}:
        raise HTTPException(status_code=422, detail={"code": "unsupported_text_operation", "message": "The requested text replacement mode is not supported."})
    layout = extract_text_layout(document_id, operation.get("pageNum"))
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
        _text_edit_debug(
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
        _text_edit_debug("edit-stale-text", documentId=document_id, spanId=operation.get("spanId"), actual=run and run.get("text"), expected=operation.get("expectedText"))
        raise HTTPException(status_code=409, detail={"code": "stale_text_span", "message": "The selected source text changed. Reload the text layout."})
    if operation.get("expectedTextHash") and operation["expectedTextHash"] != run["textHash"]:
        raise HTTPException(status_code=409, detail={"code": "stale_text_hash", "message": "The selected source text changed. Reload the text layout."})
    if mode not in (run.get("editModes") or []):
        _text_edit_debug("edit-mode-rejected", documentId=document_id, runId=run.get("id"), mode=mode, editModes=run.get("editModes"), editReason=run.get("editReason"))
        raise HTTPException(
            status_code=422,
            detail={
                "code": "text_edit_mode_unsupported",
                "message": run.get("editReason") or "The selected text does not support the requested edit mode.",
                "mode": mode,
            },
        )
    replacement = str(operation.get("replacementText") or "")
    _text_edit_debug(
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
    if mode == "native-content-stream":
        if operation.get("allowHorizontalExpansion"):
            raise HTTPException(status_code=422, detail={"code": "native_expansion_unsupported", "message": "Horizontal expansion is only supported for visual replacement."})
        try:
            result_bytes = replace_native_text_run(source_bytes, page_num, run["text"], replacement)
        except NativeTextEditRejected as exc:
            raise HTTPException(status_code=422, detail={"code": exc.code, "message": exc.message}) from exc
        engine_name = "pikepdf-qpdf-content-stream"
        result_mode = mode
        warnings: list[str] = []
    else:
        expanded = False
        try:
            with fitz.open(stream=source_bytes, filetype="pdf") as document:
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
                page_rect = get_edit_rect(run, page)
                if page_rect is None or page_rect.is_empty:
                    raise HTTPException(status_code=422, detail="Invalid text geometry")
                selected_font = select_replacement_font(page, run.get("font"), replacement, get_font_options)
                font_options, font = selected_font.options, selected_font.font
                font_size = float(run.get("fontSize") or 12)
                if not font_size > 0:
                    raise HTTPException(status_code=422, detail="The source font size is invalid.")
                text_style = selected_font.style(font_size)
                text_left = page_rect.x0
                baseline = page_rect.y1 - max(font_size * 0.28, 1)
                if run.get("baselinePdfX") is not None and run.get("baselinePdfY") is not None:
                    origin = pdf_point_to_page(page, (run["baselinePdfX"], run["baselinePdfY"]))
                    text_left, baseline = origin.x, origin.y
                width = font.text_length(replacement, fontsize=font_size)
                _text_edit_debug("edit-width-check", measuredWidth=width, originalWidth=page_rect.width, fontName=font_options["fontname"], expansionRequested=operation.get("allowHorizontalExpansion", False))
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
                    validate_text_expansion(page, run, layout, page_rect, replacement_rect)
                    expanded = True
                page.add_redact_annot(page_rect, fill=False, cross_out=False)
                page.apply_redactions(images=0, graphics=0, text=0)
                page.draw_rect(page_rect, color=None, fill=(1, 1, 1), overlay=True)
                selected_font.register(page, replacement)
                page.insert_text(
                    (text_left, baseline),
                    replacement,
                    fontsize=font_size,
                    color=parse_hex_color(run.get("color")),
                    overlay=True,
                    **font_options,
                )
                if replacement not in page.get_text():
                    raise HTTPException(status_code=422, detail={"code": "replacement_font_validation_failed", "message": "Replacement text could not be extracted correctly with the selected font."})
                result_bytes = document.tobytes(garbage=4, deflate=True)
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=422, detail={"code": "text_edit_failed", "message": f"Text replacement failed: {exc}"}) from exc
        engine_name = "pymupdf-redaction-and-redraw"
        result_mode = "fixed-line-visual-replacement"
        warnings = ["The original text operator was not rewritten; this is a visual replacement."]
        if text_style["fontSubstituted"]:
            warnings.append(f"原字体 {text_style['sourceFont'] or '混合/未知字体'} 无法复用，已替换为默认字体 {text_style['fontName']}；字号保持 {text_style['fontSize']:g} pt。原因：{text_style['reason']}。")
        if expanded:
            warnings.append("The single line was extended into verified empty space; no text reflow was performed.")

    result_id = uuid.uuid4().hex
    stored = get_storage().put(document_key(result_id), result_bytes, content_type="application/pdf")
    stem = Path(str(metadata.get("name") or "document.pdf")).stem or "document"
    result_metadata = {
        "id": result_id,
        "documentId": result_id,
        "sourceDocumentId": document_id,
        "name": f"{stem}-edited.pdf",
        "bytesId": result_id,
        "size": stored.size,
        "revision": 1,
        "contentVersion": content_version(result_bytes),
        "capabilities": capabilities(),
        "createdAt": now_iso(),
        "readUrl": document_file_url(base_url, result_id),
        "downloadUrl": document_file_url(base_url, result_id),
    }
    stored_metadata = dict(result_metadata)
    if layout.get("_legacyTextEditMasks"):
        stored_metadata["_legacyTextEditMaskProof"] = {
            "contentVersion": result_metadata["contentVersion"],
            "pages": {str(page_num): [list(rect) for rect in rects] for page_num, rects in layout["_legacyTextEditMasks"].items()},
        }
    write_json(metadata_key(result_id), stored_metadata)
    return {
        "engine": engine_name,
        "mode": result_mode,
        "applied": [{"operationId": operation.get("operationId"), "spanId": run["id"]}],
        "rejected": [],
        "warnings": warnings,
        "textStyle": text_style,
        "resultDocumentId": result_id,
        "document": result_metadata,
        "readUrl": result_metadata["readUrl"],
        "downloadUrl": result_metadata["downloadUrl"],
    }


def create_document_from_existing(
    request: Request | None,
    source_document_id: str,
    *,
    name_suffix: str,
    base_url: str | None = None,
) -> dict[str, Any]:
    source_metadata = load_document_metadata(source_document_id)
    target_document_id = uuid.uuid4().hex
    target_key = document_key(target_document_id)
    stored = get_storage().copy(document_key(source_document_id), target_key)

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
        "contentVersion": content_version(get_storage().read(target_key)),
        "capabilities": capabilities(),
        "createdAt": now_iso(),
        "readUrl": document_file_url(base_url or str(request.base_url), target_document_id),
        "downloadUrl": document_file_url(base_url or str(request.base_url), target_document_id),
    }
    write_json(metadata_key(target_document_id), metadata)
    return metadata


def has_export_edits(payload: dict[str, Any]) -> bool:
    edits = payload.get("edits") if isinstance(payload.get("edits"), dict) else {}
    return any(edits.get(key) for key in ("annotations", "formFields", "editAreas"))


def parse_hex_color(value: str | None, fallback: tuple[float, float, float] = (0, 0, 0)) -> tuple[float, float, float]:
    if not isinstance(value, str) or not value.startswith("#") or len(value) != 7:
        return fallback
    try:
        return (
            int(value[1:3], 16) / 255,
            int(value[3:5], 16) / 255,
            int(value[5:7], 16) / 255,
        )
    except ValueError:
        return fallback


def contains_non_ascii(text: str) -> bool:
    return any(ord(char) > 127 for char in text)


def resolve_cjk_font_path() -> str | None:
    configured = os.environ.get(CJK_FONT_ENV)
    if configured:
        path = Path(configured)
        if not path.exists():
            raise HTTPException(status_code=500, detail=f"{CJK_FONT_ENV} does not exist: {configured}")
        return str(path)

    for candidate in CJK_FONT_CANDIDATES:
        path = Path(candidate)
        if path.exists():
            return str(path)
    return None


def get_font_options(text: str) -> dict[str, str]:
    if not contains_non_ascii(text):
        return {"fontname": "helv"}

    font_path = resolve_cjk_font_path()
    if not font_path:
        raise HTTPException(
            status_code=422,
            detail=f"CJK export requires a font file. Set {CJK_FONT_ENV} to a CJK-capable .ttf/.ttc/.otf file.",
        )
    return {"fontname": "cjk", "fontfile": font_path}


def pdf_point_to_page(page: fitz.Page, point: tuple[float, float]) -> fitz.Point:
    """Convert PDF user-space coordinates to PyMuPDF's unrotated page space."""
    return fitz.Point(float(point[0]), float(point[1])) * page.transformation_matrix


def rect_from_points(points: list[fitz.Point]) -> fitz.Rect | None:
    if len(points) < 2:
        return None
    xs = [point.x for point in points]
    ys = [point.y for point in points]
    return fitz.Rect(min(xs), min(ys), max(xs), max(ys))


def get_edit_rect(area: dict[str, Any], page: fitz.Page) -> fitz.Rect | None:
    try:
        x = float(area["pdfX"])
        pdf_y = float(area["pdfY"])
        width = float(area["pdfW"])
        height = float(area["pdfH"])
    except (KeyError, TypeError, ValueError):
        return None
    if width <= 0 or height <= 0:
        return None
    points = [
        pdf_point_to_page(page, (x, pdf_y)),
        pdf_point_to_page(page, (x + width, pdf_y)),
        pdf_point_to_page(page, (x, pdf_y + height)),
        pdf_point_to_page(page, (x + width, pdf_y + height)),
    ]
    return rect_from_points(points)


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


def create_export_document(
    request: Request | None,
    source_document_id: str,
    payload: dict[str, Any],
    *,
    base_url: str | None = None,
) -> dict[str, Any]:
    if not has_export_edits(payload):
        return create_document_from_existing(
            request, source_document_id, name_suffix="-exported", base_url=base_url
        )

    source_metadata = load_document_metadata(source_document_id)
    target_document_id = uuid.uuid4().hex
    target_key = document_key(target_document_id)
    source_name = source_metadata.get("name", "document.pdf")
    stem = Path(source_name).stem or "document"

    try:
        with fitz.open(stream=get_storage().read(document_key(source_document_id)), filetype="pdf") as document:
            edits = payload.get("edits") if isinstance(payload.get("edits"), dict) else {}
            annotations = edits.get("annotations") if isinstance(edits.get("annotations"), list) else []
            form_fields = edits.get("formFields") if isinstance(edits.get("formFields"), list) else []
            edit_areas = edits.get("editAreas") if isinstance(edits.get("editAreas"), list) else []
            apply_annotations(document, annotations)
            apply_form_fields(document, form_fields)
            apply_edit_areas(document, edit_areas)
            options = payload.get("options") if isinstance(payload.get("options"), dict) else {}
            if options.get("flatten"):
                document.bake(annots=True, widgets=not bool(options.get("preserveForms")))
            exported_bytes = document.tobytes(garbage=4, deflate=True)
            stored = get_storage().put(target_key, exported_bytes, content_type="application/pdf")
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
        "contentVersion": content_version(get_storage().read(target_key)),
        "capabilities": capabilities(),
        "createdAt": now_iso(),
        "readUrl": document_file_url(base_url or str(request.base_url), target_document_id),
        "downloadUrl": document_file_url(base_url or str(request.base_url), target_document_id),
    }
    write_json(metadata_key(target_document_id), metadata)
    return metadata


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


@app.get("/health", response_model=HealthResponse, tags=["system"])
def health() -> dict[str, Any]:
    return {"status": "ok", "apiVersion": "1", "capabilities": capabilities()}


@app.post("/documents", response_model=DocumentMetadata, tags=["documents"])
async def upload_document(
    request: Request,
    file: UploadFile = File(...),
    fileName: str | None = Form(None),
) -> dict[str, Any]:
    if file.content_type not in {"application/pdf", "application/octet-stream", "", None}:
        raise HTTPException(status_code=400, detail="Only PDF uploads are supported")

    document_id = uuid.uuid4().hex
    stored = get_storage().put(document_key(document_id), file.file, content_type="application/pdf")

    metadata = {
        "id": document_id,
        "documentId": document_id,
        "name": fileName or file.filename or "document.pdf",
        "bytesId": document_id,
        "size": stored.size,
        "revision": 1,
        "contentVersion": content_version(get_storage().read(document_key(document_id))),
        "capabilities": capabilities(),
        "createdAt": now_iso(),
        "readUrl": document_file_url_for_request(request, document_id),
        "downloadUrl": document_file_url_for_request(request, document_id),
    }
    write_json(metadata_key(document_id), metadata)
    return metadata


@app.get("/documents/{document_id}", response_model=DocumentMetadata, tags=["documents"])
def get_document(request: Request, document_id: str) -> dict[str, Any]:
    metadata = load_document_metadata(document_id)
    metadata.pop("_legacyTextEditMaskProof", None)
    stored_content_version = metadata.get("contentVersion")
    if not stored_content_version:
        # Backfill the response for metadata written before version fields were
        # introduced without mutating legacy records during a read.
        stored_content_version = content_version(get_storage().read(document_key(document_id)))
    return {
        **metadata,
        "revision": document_revision(metadata),
        "contentVersion": stored_content_version,
        "capabilities": metadata.get("capabilities") or capabilities(),
        "readUrl": document_file_url_for_request(request, document_id),
        "downloadUrl": document_file_url_for_request(request, document_id),
    }


def _stream_storage_object(storage: StorageBackend, key: str):
    stream = storage.open_stream(key)
    try:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            yield chunk
    finally:
        stream.close()


@app.get(
    "/documents/{document_id}/file",
    response_class=StreamingResponse,
    responses={
        200: {
            "content": {
                "application/pdf": {
                    "schema": {"type": "string", "format": "binary"}
                }
            }
        }
    },
    tags=["documents"],
)
def read_document_file(document_id: str) -> StreamingResponse:
    metadata = load_document_metadata(document_id)
    storage = get_storage()
    key = document_key(document_id)
    return StreamingResponse(
        _stream_storage_object(storage, key),
        media_type="application/pdf",
        headers={
            "Content-Length": str(storage.size(key)),
            "Content-Disposition": (
                "inline; filename*=UTF-8''"
                + quote(str(metadata.get("name", "document.pdf")))
            )
        },
    )


@app.get(
    "/documents/{document_id}/text",
    response_model=TextExtractionResponse,
    tags=["documents"],
)
def read_document_text(
    document_id: str,
    page: int | None = Query(default=None, ge=1),
) -> dict[str, Any]:
    """Return source text spans for selection and future true text editing.

    This endpoint reports the existing PDF content stream only. It does not
    claim that spans can be replaced in place; export currently accepts
    structured overlays and annotations instead.
    """
    load_document_metadata(document_id)
    pages = extract_text_pages(document_id, page)
    return {
        "documentId": document_id,
        "pages": pages,
        "pageCount": len(pages) if page is None else load_pdf_page_count(document_id),
        "editable": False,
        "replacementSupported": False,
    }


@app.get(
    "/documents/{document_id}/text-layout",
    response_model=TextLayoutResponse,
    tags=["documents"],
)
def read_document_text_layout(
    document_id: str,
    page: int | None = Query(default=None, ge=1),
    mode: str = Query(default="runs"),
) -> dict[str, Any]:
    if mode not in {"runs", "chars"}:
        raise HTTPException(status_code=422, detail="mode must be 'runs' or 'chars'")
    return extract_text_layout(document_id, page, include_chars=mode == "chars")


@app.post("/documents/{document_id}/text-edits", response_model=JobResponse, tags=["jobs"])
def submit_text_edits(
    request: Request,
    document_id: str,
    payload: TextEditPayload,
) -> dict[str, Any]:
    metadata = load_document_metadata(document_id)
    assert_source_revision(metadata, payload.model_dump())
    current_version = content_version(get_storage().read(document_key(document_id)))
    if current_version != payload.contentVersion:
        raise HTTPException(
            status_code=409,
            detail={"code": "stale_content_version", "message": "The source document changed. Reload the text layout."},
        )
    return create_queued_job(request, document_id, "text_edit", payload.model_dump())


@app.post("/documents/{document_id}/draft", response_model=DraftSaveResponse, tags=["drafts"])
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


@app.get("/documents/{document_id}/draft", response_model=DraftPayload, tags=["drafts"])
def get_draft(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    return read_json(draft_key(document_id))


@app.delete("/documents/{document_id}/draft", response_model=DraftDeleteResponse, tags=["drafts"])
def delete_draft(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    get_storage().delete(draft_key(document_id))
    return {"documentId": document_id, "status": "deleted"}


@app.get("/documents/{document_id}/drafts", response_model=DraftListResponse, tags=["drafts"])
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


def _job_worker_count() -> int:
    try:
        return max(int(os.environ.get("PDF_SERVICE_JOB_WORKERS", "2")), 1)
    except ValueError:
        return 2


JOB_EXECUTOR = ThreadPoolExecutor(max_workers=_job_worker_count(), thread_name_prefix="pdf-service-job")


def get_rq_dependencies() -> tuple[Any, Any]:
    try:
        rq_module = importlib.import_module("rq")
        redis_module = importlib.import_module("redis")
    except ImportError as exc:
        raise JobQueueUnavailable(
            "RQ backend dependencies are missing; install them with uv sync --extra rq."
        ) from exc
    return rq_module, redis_module


def enqueue_rq_job(job_id: str, base_url: str) -> None:
    redis_url = os.environ.get(REDIS_URL_ENV, "").strip()
    if not redis_url:
        raise JobQueueUnavailable(f"{REDIS_URL_ENV} is required when {JOB_BACKEND_ENV}=rq.")
    rq_module, redis_module = get_rq_dependencies()
    connection = redis_module.Redis.from_url(redis_url)
    # Fail the HTTP request before returning a queued job when Redis is not
    # reachable. RQ otherwise may construct a queue object successfully and
    # only discover the outage during enqueue or worker execution.
    ping = getattr(connection, "ping", None)
    if callable(ping):
        ping()
    queue_name = os.environ.get(RQ_QUEUE_ENV, "pdf-service").strip() or "pdf-service"
    queue = rq_module.Queue(name=queue_name, connection=connection)
    # Carry the attempt generation in the durable job record instead of
    # relying on a queue delivery that only identifies the logical job. This
    # lets a delayed delivery from an earlier retry fail closed.
    delivery_token = None
    try:
        delivery_token = read_json(job_key(job_id)).get("deliveryToken")
    except HTTPException:
        # Keep the low-level helper usable by deployment smoke tests and
        # older callers that enqueue an already persisted job elsewhere.
        pass
    queue.enqueue(
        "app.main.run_queued_job",
        job_id,
        base_url,
        delivery_token,
        job_id=job_id,
    )


def create_queued_job(request: Request, document_id: str, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
    metadata = load_document_metadata(document_id)
    source_revision = assert_source_revision(metadata, payload)
    request_id = str(payload.get("requestId") or "").strip() or None
    with _JOB_CREATE_LOCK:
        if request_id:
            # Request IDs are scoped to a document and job kind. Active and
            # successful jobs are returned unchanged. A retryable failure is
            # reset in place so clients can safely retry the same requestId
            # without creating a second durable job record.
            for key in get_storage().list_keys("jobs/"):
                if not key.endswith(".json"):
                    continue
                try:
                    previous = json.loads(get_storage().read(key).decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if (
                    previous.get("documentId") != document_id
                    or previous.get("kind") != kind
                    or previous.get("requestId") != request_id
                ):
                    continue
                if previous.get("status") != "failed" or not previous.get("retryable"):
                    return previous
                # A worker may have persisted the result document and then
                # lost its final job write. Treat that durable result as
                # authoritative instead of creating another result on retry.
                previous_result_id = str(previous.get("resultDocumentId") or "").strip()
                if previous_result_id:
                    try:
                        load_document_metadata(previous_result_id)
                    except HTTPException:
                        pass
                    else:
                        previous.update(status="succeeded", completedAt=now_iso(), error=None, errorCode=None, retryable=None)
                        write_json(key, previous)
                        return previous
                previous.update(
                    status="queued",
                    createdAt=now_iso(),
                    startedAt=None,
                    completedAt=None,
                    error=None,
                    errorCode=None,
                    heartbeatAt=None,
                    retryable=None,
                    stale=None,
                    # A retry receives a fresh lease when it starts. This
                    # invalidates a worker from the stale attempt.
                    leaseToken=None,
                    # Queue deliveries are generation-scoped. A delayed
                    # delivery from the prior attempt must not claim this
                    # requeued job.
                    deliveryToken=uuid.uuid4().hex,
                )
                write_json(key, previous)
                job = previous
                break
            else:
                job = None
        else:
            job = None

        if job is None:
            job_id = uuid.uuid4().hex
            draft_revision = revision_value(payload.get("draftRevision"))
            job = {
                "id": job_id,
                "jobId": job_id,
                "documentId": document_id,
                "kind": kind,
                "status": "queued",
                "createdAt": now_iso(),
                "startedAt": None,
                "completedAt": None,
                "error": None,
                "errorCode": None,
                "payload": payload,
                "sourceRevision": source_revision,
                "draftRevision": draft_revision,
                "requestId": request_id,
                "resultDocumentId": None,
                "heartbeatAt": None,
                "leaseToken": None,
                "deliveryToken": uuid.uuid4().hex,
                "retryable": None,
                "stale": None,
                "readUrl": document_file_url_for_request(request, document_id),
                "downloadUrl": document_file_url_for_request(request, document_id),
            }
            write_json(job_key(job_id), job)
        else:
            # A retry keeps the original payload and job identity. This makes
            # polling and client-side deduplication stable across attempts.
            job_id = str(job["jobId"])
    try:
        backend = os.environ.get(JOB_BACKEND_ENV, "thread").strip().lower() or "thread"
        base_url = str(request.base_url).rstrip("/")
        if backend == "thread":
            JOB_EXECUTOR.submit(
                run_queued_job,
                job_id,
                base_url,
                job.get("deliveryToken"),
            )
        elif backend == "rq":
            enqueue_rq_job(job_id, base_url)
        else:
            raise JobQueueUnavailable(
                f"Unsupported {JOB_BACKEND_ENV}={backend!r}; use thread or rq."
            )
    except Exception as exc:
        job.update(
            status="failed",
            completedAt=now_iso(),
            error=f"Job queue unavailable: {exc}",
            retryable=True,
            stale=None,
        )
        write_json(job_key(job_id), job)
    return job


def _write_job_if_lease(job_id: str, lease_token: str, updates: dict[str, Any]) -> bool:
    """Apply a worker update only while its lease token is still current."""
    with _JSON_STORAGE_LOCK:
        current = read_json(job_key(job_id))
        if current.get("leaseToken") != lease_token:
            return False
        current.update(updates)
        write_json(job_key(job_id), current)
        return True


def _heartbeat_job(job_id: str, stop_event: Event, interval: float, lease_token: str) -> None:
    """Refresh a running worker lease without mutating operation results."""
    while not stop_event.wait(interval):
        try:
            if not _write_job_if_lease(
                job_id,
                lease_token,
                {"heartbeatAt": now_iso()},
            ):
                return
        except Exception:
            # The worker's main path remains authoritative if storage is
            # briefly unavailable; a later poll can reconcile the job.
            return


def _delivery_token_matches(job: dict[str, Any], delivery_token: str | None) -> bool:
    """Return whether this queue delivery belongs to the current attempt.

    Jobs written before delivery generations existed have no token and remain
    compatible with direct worker calls. New jobs always carry one, and a
    missing or stale token is rejected before any result reconciliation.
    """
    expected = job.get("deliveryToken")
    if expected:
        return bool(delivery_token) and str(delivery_token) == str(expected)
    return delivery_token is None


def run_queued_job(job_id: str, base_url: str, delivery_token: str | None = None) -> None:
    heartbeat_stop = Event()
    heartbeat_thread: Thread | None = None
    try:
        job = read_json(job_key(job_id))
        # Validate the delivery generation before handling an existing result
        # or claiming a queued attempt. Otherwise a delayed old delivery could
        # complete or mutate a job after a retry acquired a fresh lease.
        if not _delivery_token_matches(job, delivery_token):
            return
        # RQ can redeliver a job after a worker acknowledgement race. A
        # completed durable record is authoritative, so do not create a
        # second result document on redelivery.
        if job.get("status") == "succeeded":
            return
        # If a worker produced and persisted the result document but crashed
        # before its final job write, reconcile that durable result instead of
        # running the PDF operation a second time.
        result_document_id = str(job.get("resultDocumentId") or "").strip()
        # A polling request may have reconciled a worker lease as stale after
        # the result document was persisted but before the worker's final job
        # write. Treat that same durable result as authoritative on redelivery.
        if job.get("status") == "running" or (job.get("stale") and result_document_id):
            try:
                load_document_metadata(result_document_id)
            except HTTPException:
                pass
            else:
                job.update(status="succeeded", completedAt=now_iso(), error=None)
                write_json(job_key(job_id), job)
                return
        # A duplicate delivery while the original worker is still active is
        # not allowed to execute the PDF operation a second time. If that
        # worker later disappears, stale-lease reconciliation will mark the
        # job retryable and a new request can explicitly requeue it.
        if job.get("status") == "running":
            return
        # A delayed queue delivery must not execute a job that polling already
        # reconciled as stale. Such jobs remain retryable for an explicit new
        # request, but this delivery is no longer authorized to run it.
        if job.get("status") == "failed" and job.get("stale"):
            return
        # Claim the queued attempt under the storage lock. A stale poll may
        # have won the race since the initial read; in that case the worker no
        # longer has authority to execute the operation.
        started_at = now_iso()
        lease_token = uuid.uuid4().hex
        with _JSON_STORAGE_LOCK:
            latest = read_json(job_key(job_id))
            if latest.get("status") != "queued":
                return
            latest.update(
                status="running",
                startedAt=started_at,
                heartbeatAt=started_at,
                error=None,
                stale=None,
                leaseToken=lease_token,
            )
            write_json(job_key(job_id), latest)
            job = latest
        stale_timeout = configured_job_stale_seconds()
        if stale_timeout is not None:
            heartbeat_interval = max(min(stale_timeout / 3.0, 30.0), 0.1)
            heartbeat_thread = Thread(
                target=_heartbeat_job,
                args=(job_id, heartbeat_stop, heartbeat_interval, lease_token),
                name=f"pdf-service-heartbeat-{job_id[:8]}",
                daemon=True,
            )
            heartbeat_thread.start()

        document_id = job["documentId"]
        if job["kind"] == "export":
            metadata = create_export_document(
                None, document_id, job.get("payload") or {}, base_url=base_url
            )
            job.update(
                exportedDocumentId=metadata["documentId"],
                resultDocumentId=metadata["documentId"],
                readUrl=metadata["readUrl"],
                downloadUrl=metadata["downloadUrl"],
            )
        elif job["kind"] == "ocr":
            source_metadata = load_document_metadata(document_id)
            result = run_ocr(
                get_storage().read(document_key(document_id)),
                job.get("payload") or {},
            )
            job["text"] = result.result_text
            job["resultText"] = result.result_text
            if result.pdf_bytes is not None:
                ocr_document_id = uuid.uuid4().hex
                stored = get_storage().put(
                    document_key(ocr_document_id), result.pdf_bytes, content_type="application/pdf"
                )
                stem = Path(str(source_metadata.get("name") or "document.pdf")).stem or "document"
                ocr_metadata = {
                    "id": ocr_document_id,
                    "documentId": ocr_document_id,
                    "sourceDocumentId": document_id,
                    "name": f"{stem}-ocr.pdf",
                    "bytesId": ocr_document_id,
                    "size": stored.size,
                    "revision": 1,
                    "contentVersion": content_version(result.pdf_bytes),
                    "capabilities": capabilities(),
                    "createdAt": now_iso(),
                    "readUrl": document_file_url(base_url, ocr_document_id),
                    "downloadUrl": document_file_url(base_url, ocr_document_id),
                }
                write_json(metadata_key(ocr_document_id), ocr_metadata)
                job.update(
                    ocrDocumentId=ocr_document_id,
                    resultDocumentId=ocr_document_id,
                    bytesId=ocr_document_id,
                    readUrl=ocr_metadata["readUrl"],
                    downloadUrl=ocr_metadata["downloadUrl"],
                )
        elif job["kind"] == "page_operation":
            result = execute_page_operation_job(
                document_id=document_id,
                payload=job.get("payload") or {},
                base_url=base_url,
                get_storage=get_storage,
                load_document_metadata=load_document_metadata,
                get_capabilities=capabilities,
            )
            job.update(result)
        elif job["kind"] == "text_edit":
            result = apply_text_edit_job(
                document_id=document_id,
                payload=job.get("payload") or {},
                base_url=base_url,
            )
            job.update(result)
        else:
            raise RuntimeError(f"Unsupported job kind: {job['kind']}")

        # Refresh the lease in the same write as the terminal transition. This
        # prevents a poll racing the final worker write from treating a just
        # completed long operation as stale.
        _write_job_if_lease(
            job_id,
            lease_token,
            {
                **job,
                "status": "succeeded",
                "completedAt": now_iso(),
                "heartbeatAt": now_iso(),
                "error": None,
                "errorCode": None,
            },
        )
    except Exception as exc:  # Persist worker failures for the polling client.
        try:
            job = read_json(job_key(job_id))
            detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
            error_code = exc.code if isinstance(exc, NativeTextEditRejected) else None
            if isinstance(exc, NativeTextEditRejected):
                detail = exc.message
            elif isinstance(exc, HTTPException) and isinstance(exc.detail, dict):
                error_code = str(exc.detail.get("code") or "") or None
                detail = exc.detail.get("message") or exc.detail
            # Keep OCR failures actionable for clients. Missing engine or
            # unsupported engine configuration is a permanent capability
            # failure; process errors and timeouts can be retried with the
            # same requestId after the runtime is repaired.
            retryable: bool | None = None
            if isinstance(exc, OCRRuntimeUnavailable):
                retryable = False
            elif isinstance(exc, OCRExecutionError):
                retryable = True
            elif isinstance(exc, NativeTextEditRejected):
                retryable = False
            lease_token = locals().get("lease_token")
            if lease_token:
                _write_job_if_lease(
                    job_id,
                    lease_token,
                    {
                        "status": "failed",
                        "completedAt": now_iso(),
                        "error": str(detail),
                        "errorCode": error_code,
                        "retryable": retryable,
                    },
                )
            else:
                job.update(
                    status="failed",
                    completedAt=now_iso(),
                    error=str(detail),
                    errorCode=error_code,
                    retryable=retryable,
                )
                write_json(job_key(job_id), job)
        except Exception:
            # The job may be unreadable if storage itself failed; there is no
            # durable channel left through which this worker can report more.
            return
    finally:
        heartbeat_stop.set()
        if heartbeat_thread is not None:
            heartbeat_thread.join(timeout=1)


@app.post("/documents/{document_id}/export", response_model=JobResponse, tags=["jobs"])
def export_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    export_payload = payload.model_dump()
    return create_queued_job(request, document_id, "export", export_payload)


@app.post("/documents/{document_id}/ocr", response_model=JobResponse, tags=["jobs"])
def ocr_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return create_queued_job(request, document_id, "ocr", payload.model_dump())


@app.get("/jobs/{job_id}", response_model=JobResponse, tags=["jobs"])
def get_job(job_id: str) -> dict[str, Any]:
    return reconcile_stale_job(job_id)


@app.get("/documents/{document_id}/download", response_model=DownloadResponse, tags=["documents"])
def get_download_url(request: Request, document_id: str) -> dict[str, str]:
    load_document_metadata(document_id)
    return {"documentId": document_id, "downloadUrl": document_file_url_for_request(request, document_id)}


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
