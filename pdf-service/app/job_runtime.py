"""Durable job queue, delivery, and worker lease runtime."""

from __future__ import annotations

import importlib
import json
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from threading import Event, RLock, Thread
from types import ModuleType
from typing import Any

from fastapi import HTTPException, Request

from .ocr import OCRExecutionError, OCRRuntimeUnavailable
from .text_edit_engine import NativeTextEditRejected


JOB_BACKEND_ENV = "PDF_SERVICE_JOB_BACKEND"
REDIS_URL_ENV = "PDF_SERVICE_REDIS_URL"
RQ_QUEUE_ENV = "PDF_SERVICE_RQ_QUEUE"
JOB_STALE_SECONDS_ENV = "PDF_SERVICE_JOB_STALE_SECONDS"


class JobQueueUnavailable(RuntimeError):
    """Raised when the selected queue backend cannot accept a job."""


_JOB_CREATE_LOCK = RLock()


def _job_worker_count() -> int:
    try:
        return max(int(os.environ.get("PDF_SERVICE_JOB_WORKERS", "2")), 1)
    except ValueError:
        return 2


JOB_EXECUTOR = ThreadPoolExecutor(max_workers=_job_worker_count(), thread_name_prefix="pdf-service-job")


def configured_job_stale_seconds() -> float | None:
    """Return the opt-in stale-job timeout, or ``None`` when disabled."""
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


def is_stale_job(context: ModuleType, job: dict[str, Any], *, now: datetime | None = None) -> bool:
    timeout = context.configured_job_stale_seconds()
    if timeout is None or job.get("status") not in {"queued", "running"}:
        return False
    anchor_key = "heartbeatAt" if job.get("status") == "running" else "createdAt"
    anchor = context.parse_iso_timestamp(job.get(anchor_key))
    if anchor is None and job.get("status") == "running":
        anchor = context.parse_iso_timestamp(job.get("startedAt"))
    if anchor is None:
        return False
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    else:
        current = current.astimezone(timezone.utc)
    return (current - anchor).total_seconds() > timeout


def reconcile_stale_job(context: ModuleType, job_id: str, job: dict[str, Any] | None = None) -> dict[str, Any]:
    """Mark a queued/running job failed when its worker lease expired."""
    current = job if job is not None else context.read_json(context.job_key(job_id))
    timeout = context.configured_job_stale_seconds()
    if timeout is None or not context.is_stale_job(current):
        return current
    with context._JSON_STORAGE_LOCK:
        latest = context.read_json(context.job_key(job_id))
        if not context.is_stale_job(latest):
            return latest
        age_anchor = latest.get("heartbeatAt") or latest.get("startedAt") or latest.get("createdAt")
        latest.update(
            status="failed",
            completedAt=context.now_iso(),
            error=(
                f"Job became stale after {timeout:g}s without a worker heartbeat "
                f"(last activity: {age_anchor or 'unknown'})."
            ),
            retryable=True,
            stale=True,
            leaseToken=None,
        )
        context.write_json(context.job_key(job_id), latest)
        return latest


def get_rq_dependencies() -> tuple[Any, Any]:
    try:
        rq_module = importlib.import_module("rq")
        redis_module = importlib.import_module("redis")
    except ImportError as exc:
        raise JobQueueUnavailable(
            "RQ backend dependencies are missing; install them with uv sync --extra rq."
        ) from exc
    return rq_module, redis_module


def enqueue_rq_job(context: ModuleType, job_id: str, base_url: str) -> None:
    redis_url = os.environ.get(REDIS_URL_ENV, "").strip()
    if not redis_url:
        raise JobQueueUnavailable(f"{REDIS_URL_ENV} is required when {JOB_BACKEND_ENV}=rq.")
    rq_module, redis_module = context.get_rq_dependencies()
    connection = redis_module.Redis.from_url(redis_url)
    ping = getattr(connection, "ping", None)
    if callable(ping):
        ping()
    queue_name = os.environ.get(RQ_QUEUE_ENV, "pdf-service").strip() or "pdf-service"
    queue = rq_module.Queue(name=queue_name, connection=connection)
    delivery_token = None
    try:
        delivery_token = context.read_json(context.job_key(job_id)).get("deliveryToken")
    except HTTPException:
        pass
    queue.enqueue(
        "app.main.run_queued_job",
        job_id,
        base_url,
        delivery_token,
        job_id=job_id,
    )


def create_queued_job(
    context: ModuleType, request: Request, document_id: str, kind: str, payload: dict[str, Any]
) -> dict[str, Any]:
    metadata = context.load_document_metadata(document_id)
    source_revision = context.assert_source_revision(metadata, payload)
    request_id = str(payload.get("requestId") or "").strip() or None
    with context._JOB_CREATE_LOCK:
        if request_id:
            for key in context.get_storage().list_keys("jobs/"):
                if not key.endswith(".json"):
                    continue
                try:
                    previous = json.loads(context.get_storage().read(key).decode("utf-8"))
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
                previous_result_id = str(previous.get("resultDocumentId") or "").strip()
                if previous_result_id:
                    try:
                        context.load_document_metadata(previous_result_id)
                    except HTTPException:
                        pass
                    else:
                        previous.update(status="succeeded", completedAt=context.now_iso(), error=None, errorCode=None, retryable=None)
                        context.write_json(key, previous)
                        return previous
                previous.update(
                    status="queued",
                    createdAt=context.now_iso(),
                    startedAt=None,
                    completedAt=None,
                    error=None,
                    errorCode=None,
                    heartbeatAt=None,
                    retryable=None,
                    stale=None,
                    leaseToken=None,
                    deliveryToken=uuid.uuid4().hex,
                )
                context.write_json(key, previous)
                job = previous
                break
            else:
                job = None
        else:
            job = None

        if job is None:
            job_id = uuid.uuid4().hex
            draft_revision = context.revision_value(payload.get("draftRevision"))
            job = {
                "id": job_id,
                "jobId": job_id,
                "documentId": document_id,
                "kind": kind,
                "status": "queued",
                "createdAt": context.now_iso(),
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
                "readUrl": context.document_file_url_for_request(request, document_id),
                "downloadUrl": context.document_file_url_for_request(request, document_id),
            }
            context.write_json(context.job_key(job_id), job)
        else:
            job_id = str(job["jobId"])
    try:
        backend = os.environ.get(JOB_BACKEND_ENV, "thread").strip().lower() or "thread"
        base_url = str(request.base_url).rstrip("/")
        if backend == "thread":
            context.JOB_EXECUTOR.submit(
                context.run_queued_job,
                job_id,
                base_url,
                job.get("deliveryToken"),
            )
        elif backend == "rq":
            context.enqueue_rq_job(job_id, base_url)
        else:
            raise JobQueueUnavailable(
                f"Unsupported {JOB_BACKEND_ENV}={backend!r}; use thread or rq."
            )
    except Exception as exc:
        job.update(
            status="failed",
            completedAt=context.now_iso(),
            error=f"Job queue unavailable: {exc}",
            retryable=True,
            stale=None,
        )
        context.write_json(context.job_key(job_id), job)
    return job


def write_job_if_lease(context: ModuleType, job_id: str, lease_token: str, updates: dict[str, Any]) -> bool:
    """Apply a worker update only while its lease token is still current."""
    with context._JSON_STORAGE_LOCK:
        current = context.read_json(context.job_key(job_id))
        if current.get("leaseToken") != lease_token:
            return False
        current.update(updates)
        context.write_json(context.job_key(job_id), current)
        return True


def heartbeat_job(context: ModuleType, job_id: str, stop_event: Event, interval: float, lease_token: str) -> None:
    """Refresh a running worker lease without mutating operation results."""
    while not stop_event.wait(interval):
        try:
            if not context._write_job_if_lease(job_id, lease_token, {"heartbeatAt": context.now_iso()}):
                return
        except Exception:
            return


def delivery_token_matches(job: dict[str, Any], delivery_token: str | None) -> bool:
    expected = job.get("deliveryToken")
    if expected:
        return bool(delivery_token) and str(delivery_token) == str(expected)
    return delivery_token is None


def run_queued_job(context: ModuleType, job_id: str, base_url: str, delivery_token: str | None = None) -> None:
    heartbeat_stop = Event()
    heartbeat_thread: Thread | None = None
    try:
        job = context.read_json(context.job_key(job_id))
        if not context._delivery_token_matches(job, delivery_token):
            return
        if job.get("status") == "succeeded":
            return
        result_document_id = str(job.get("resultDocumentId") or "").strip()
        if job.get("status") == "running" or (job.get("stale") and result_document_id):
            try:
                context.load_document_metadata(result_document_id)
            except HTTPException:
                pass
            else:
                job.update(status="succeeded", completedAt=context.now_iso(), error=None)
                context.write_json(context.job_key(job_id), job)
                return
        if job.get("status") == "running":
            return
        if job.get("status") == "failed" and job.get("stale"):
            return
        started_at = context.now_iso()
        lease_token = uuid.uuid4().hex
        with context._JSON_STORAGE_LOCK:
            latest = context.read_json(context.job_key(job_id))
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
            context.write_json(context.job_key(job_id), latest)
            job = latest
        stale_timeout = context.configured_job_stale_seconds()
        if stale_timeout is not None:
            heartbeat_interval = max(min(stale_timeout / 3.0, 30.0), 0.1)
            heartbeat_thread = Thread(
                target=context._heartbeat_job,
                args=(job_id, heartbeat_stop, heartbeat_interval, lease_token),
                name=f"pdf-service-heartbeat-{job_id[:8]}",
                daemon=True,
            )
            heartbeat_thread.start()

        document_id = job["documentId"]
        if job["kind"] == "export":
            metadata = context.create_export_document(
                None, document_id, job.get("payload") or {}, base_url=base_url
            )
            job.update(
                exportedDocumentId=metadata["documentId"],
                resultDocumentId=metadata["documentId"],
                readUrl=metadata["readUrl"],
                downloadUrl=metadata["downloadUrl"],
            )
        elif job["kind"] == "ocr":
            source_metadata = context.load_document_metadata(document_id)
            result = context.run_ocr(
                context.get_storage().read(context.document_key(document_id)),
                job.get("payload") or {},
            )
            job["text"] = result.result_text
            job["resultText"] = result.result_text
            if result.pdf_bytes is not None:
                ocr_document_id = uuid.uuid4().hex
                stored = context.get_storage().put(
                    context.document_key(ocr_document_id), result.pdf_bytes, content_type="application/pdf"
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
                    "contentVersion": context.content_version(result.pdf_bytes),
                    "capabilities": context.capabilities(),
                    "createdAt": context.now_iso(),
                    "readUrl": context.document_file_url(base_url, ocr_document_id),
                    "downloadUrl": context.document_file_url(base_url, ocr_document_id),
                }
                context.write_json(context.metadata_key(ocr_document_id), ocr_metadata)
                job.update(
                    ocrDocumentId=ocr_document_id,
                    resultDocumentId=ocr_document_id,
                    bytesId=ocr_document_id,
                    readUrl=ocr_metadata["readUrl"],
                    downloadUrl=ocr_metadata["downloadUrl"],
                )
        elif job["kind"] == "page_operation":
            result = context.execute_page_operation_job(
                document_id=document_id,
                payload=job.get("payload") or {},
                base_url=base_url,
                get_storage=context.get_storage,
                load_document_metadata=context.load_document_metadata,
                get_capabilities=context.capabilities,
            )
            job.update(result)
        elif job["kind"] == "text_edit":
            result = context.apply_text_edit_job(
                document_id=document_id,
                payload=job.get("payload") or {},
                base_url=base_url,
            )
            job.update(result)
        else:
            raise RuntimeError(f"Unsupported job kind: {job['kind']}")

        context._write_job_if_lease(
            job_id,
            lease_token,
            {
                **job,
                "status": "succeeded",
                "completedAt": context.now_iso(),
                "heartbeatAt": context.now_iso(),
                "error": None,
                "errorCode": None,
            },
        )
    except Exception as exc:
        try:
            job = context.read_json(context.job_key(job_id))
            detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
            error_code = exc.code if isinstance(exc, NativeTextEditRejected) else None
            if isinstance(exc, NativeTextEditRejected):
                detail = exc.message
            elif isinstance(exc, HTTPException) and isinstance(exc.detail, dict):
                error_code = str(exc.detail.get("code") or "") or None
                detail = exc.detail.get("message") or exc.detail
            retryable: bool | None = None
            if isinstance(exc, OCRRuntimeUnavailable):
                retryable = False
            elif isinstance(exc, OCRExecutionError):
                retryable = True
            elif isinstance(exc, NativeTextEditRejected):
                retryable = False
            lease_token = locals().get("lease_token")
            if lease_token:
                context._write_job_if_lease(
                    job_id,
                    lease_token,
                    {
                        "status": "failed",
                        "completedAt": context.now_iso(),
                        "error": str(detail),
                        "errorCode": error_code,
                        "retryable": retryable,
                    },
                )
            else:
                job.update(
                    status="failed",
                    completedAt=context.now_iso(),
                    error=str(detail),
                    errorCode=error_code,
                    retryable=retryable,
                )
                context.write_json(context.job_key(job_id), job)
        except Exception:
            return
    finally:
        heartbeat_stop.set()
        if heartbeat_thread is not None:
            heartbeat_thread.join(timeout=1)
