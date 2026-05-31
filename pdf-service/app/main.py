from __future__ import annotations

import json
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel


ROOT_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT_DIR / ".data"
DOCUMENTS_DIR = DATA_DIR / "documents"
DRAFTS_DIR = DATA_DIR / "drafts"
JOBS_DIR = DATA_DIR / "jobs"

for directory in (DOCUMENTS_DIR, DRAFTS_DIR, JOBS_DIR):
    directory.mkdir(parents=True, exist_ok=True)


app = FastAPI(title="PDF Editor Lite Service")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class JsonPayload(BaseModel):
    model_config = {"extra": "allow"}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def document_path(document_id: str) -> Path:
    return DOCUMENTS_DIR / f"{document_id}.pdf"


def metadata_path(document_id: str) -> Path:
    return DOCUMENTS_DIR / f"{document_id}.json"


def draft_path(document_id: str) -> Path:
    return DRAFTS_DIR / f"{document_id}.json"


def job_path(job_id: str) -> Path:
    return JOBS_DIR / f"{job_id}.json"


def read_json(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise HTTPException(status_code=404, detail="Not found")
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, payload: dict[str, Any]) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def public_url(request: Request, path: str) -> str:
    return str(request.base_url).rstrip("/") + path


def load_document_metadata(document_id: str) -> dict[str, Any]:
    metadata = read_json(metadata_path(document_id))
    if not document_path(document_id).exists():
        raise HTTPException(status_code=404, detail="Document file not found")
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


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/documents")
async def upload_document(
    request: Request,
    file: UploadFile = File(...),
    fileName: str | None = Form(None),
) -> dict[str, Any]:
    if file.content_type not in {"application/pdf", "application/octet-stream", "", None}:
        raise HTTPException(status_code=400, detail="Only PDF uploads are supported")

    document_id = uuid.uuid4().hex
    path = document_path(document_id)
    with path.open("wb") as output:
        shutil.copyfileobj(file.file, output)

    metadata = {
        "id": document_id,
        "documentId": document_id,
        "name": fileName or file.filename or "document.pdf",
        "bytesId": document_id,
        "size": path.stat().st_size,
        "createdAt": now_iso(),
        "readUrl": public_url(request, f"/documents/{document_id}/file"),
        "downloadUrl": public_url(request, f"/documents/{document_id}/file"),
    }
    write_json(metadata_path(document_id), metadata)
    return metadata


@app.get("/documents/{document_id}")
def get_document(request: Request, document_id: str) -> dict[str, Any]:
    metadata = load_document_metadata(document_id)
    return {
        **metadata,
        "readUrl": public_url(request, f"/documents/{document_id}/file"),
        "downloadUrl": public_url(request, f"/documents/{document_id}/file"),
    }


@app.get("/documents/{document_id}/file")
def read_document_file(document_id: str) -> FileResponse:
    metadata = load_document_metadata(document_id)
    return FileResponse(
        document_path(document_id),
        media_type="application/pdf",
        filename=metadata.get("name", "document.pdf"),
    )


@app.post("/documents/{document_id}/draft")
def save_draft(document_id: str, payload: JsonPayload) -> dict[str, Any]:
    load_document_metadata(document_id)
    draft = payload.model_dump()
    draft["documentId"] = document_id
    draft["updatedAt"] = now_iso()
    write_json(draft_path(document_id), draft)
    return {"documentId": document_id, "status": "saved", "updatedAt": draft["updatedAt"]}


@app.get("/documents/{document_id}/draft")
def get_draft(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    return read_json(draft_path(document_id))


@app.delete("/documents/{document_id}/draft")
def delete_draft(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    path = draft_path(document_id)
    if path.exists():
        path.unlink()
    return {"documentId": document_id, "status": "deleted"}


@app.get("/documents/{document_id}/drafts")
def list_document_drafts(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    path = draft_path(document_id)
    if not path.exists():
        return {"documentId": document_id, "drafts": [], "hasDraft": False}

    draft = read_json(path)
    return {
        "documentId": document_id,
        "drafts": [summarize_draft(document_id, draft)],
        "hasDraft": True,
    }


def create_completed_job(request: Request, document_id: str, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
    load_document_metadata(document_id)
    job_id = uuid.uuid4().hex
    job = {
        "id": job_id,
        "jobId": job_id,
        "documentId": document_id,
        "kind": kind,
        "status": "succeeded",
        "createdAt": now_iso(),
        "completedAt": now_iso(),
        "payload": payload,
        "readUrl": public_url(request, f"/documents/{document_id}/file"),
        "downloadUrl": public_url(request, f"/documents/{document_id}/file"),
    }
    if kind == "ocr" and payload.get("scope") == "region":
        job["text"] = ""
        job["resultText"] = ""
    write_json(job_path(job_id), job)
    return job


@app.post("/documents/{document_id}/export")
def export_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return create_completed_job(request, document_id, "export", payload.model_dump())


@app.post("/documents/{document_id}/ocr")
def ocr_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return create_completed_job(request, document_id, "ocr", payload.model_dump())


@app.get("/jobs/{job_id}")
def get_job(job_id: str) -> dict[str, Any]:
    return read_json(job_path(job_id))


@app.get("/documents/{document_id}/download")
def get_download_url(request: Request, document_id: str) -> dict[str, str]:
    load_document_metadata(document_id)
    return {"documentId": document_id, "downloadUrl": public_url(request, f"/documents/{document_id}/file")}
