from __future__ import annotations

import json
import os
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import fitz
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel


ROOT_DIR = Path(__file__).resolve().parents[1]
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

for directory in (DOCUMENTS_DIR, DRAFTS_DIR, JOBS_DIR):
    directory.mkdir(parents=True, exist_ok=True)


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


class DraftSaveResponse(BaseModel):
    documentId: str
    status: str
    updatedAt: str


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


class JobResponse(BaseModel):
    model_config = {"extra": "allow"}

    id: str
    jobId: str
    documentId: str
    kind: str
    status: str
    createdAt: str
    completedAt: str | None = None
    payload: dict[str, Any]
    readUrl: str | None = None
    downloadUrl: str | None = None
    exportedDocumentId: str | None = None
    ocrDocumentId: str | None = None
    text: str | None = None
    resultText: str | None = None


class DownloadResponse(BaseModel):
    documentId: str
    downloadUrl: str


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


def create_document_from_existing(
    request: Request,
    source_document_id: str,
    *,
    name_suffix: str,
) -> dict[str, Any]:
    source_metadata = load_document_metadata(source_document_id)
    target_document_id = uuid.uuid4().hex
    target_path = document_path(target_document_id)
    shutil.copyfile(document_path(source_document_id), target_path)

    source_name = source_metadata.get("name", "document.pdf")
    stem = Path(source_name).stem or "document"
    metadata = {
        "id": target_document_id,
        "documentId": target_document_id,
        "sourceDocumentId": source_document_id,
        "name": f"{stem}{name_suffix}.pdf",
        "bytesId": target_document_id,
        "size": target_path.stat().st_size,
        "createdAt": now_iso(),
        "readUrl": public_url(request, f"/documents/{target_document_id}/file"),
        "downloadUrl": public_url(request, f"/documents/{target_document_id}/file"),
    }
    write_json(metadata_path(target_document_id), metadata)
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


def get_edit_rect(area: dict[str, Any], page_height: float) -> fitz.Rect | None:
    try:
        x = float(area["pdfX"])
        pdf_y = float(area["pdfY"])
        width = float(area["pdfW"])
        height = float(area["pdfH"])
    except (KeyError, TypeError, ValueError):
        return None
    if width <= 0 or height <= 0:
        return None
    y = page_height - pdf_y - height
    return fitz.Rect(x, y, x + width, y + height)


def apply_edit_areas(document: fitz.Document, edit_areas: list[dict[str, Any]]) -> None:
    for area in edit_areas:
        if not isinstance(area, dict):
            continue
        page_index = int(area.get("pageNum") or 0) - 1
        if page_index < 0 or page_index >= document.page_count:
            continue

        page = document.load_page(page_index)
        rect = get_edit_rect(area, page.rect.height)
        if rect is None:
            continue

        if area.get("originalPdfX") is not None:
            mask_rect = get_edit_rect({
                "pdfX": area.get("originalPdfX"),
                "pdfY": area.get("originalPdfY"),
                "pdfW": area.get("originalPdfW", area.get("pdfW")),
                "pdfH": area.get("originalPdfH", area.get("pdfH")),
            }, page.rect.height) or rect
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


def create_export_document(request: Request, source_document_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    if not has_export_edits(payload):
        return create_document_from_existing(request, source_document_id, name_suffix="-exported")

    source_metadata = load_document_metadata(source_document_id)
    target_document_id = uuid.uuid4().hex
    target_path = document_path(target_document_id)
    source_name = source_metadata.get("name", "document.pdf")
    stem = Path(source_name).stem or "document"

    try:
        with fitz.open(document_path(source_document_id)) as document:
            edits = payload.get("edits") if isinstance(payload.get("edits"), dict) else {}
            edit_areas = edits.get("editAreas") if isinstance(edits.get("editAreas"), list) else []
            apply_edit_areas(document, edit_areas)
            document.save(target_path, garbage=4, deflate=True)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Failed to export PDF: {exc}") from exc

    metadata = {
        "id": target_document_id,
        "documentId": target_document_id,
        "sourceDocumentId": source_document_id,
        "name": f"{stem}-exported.pdf",
        "bytesId": target_document_id,
        "size": target_path.stat().st_size,
        "createdAt": now_iso(),
        "readUrl": public_url(request, f"/documents/{target_document_id}/file"),
        "downloadUrl": public_url(request, f"/documents/{target_document_id}/file"),
    }
    write_json(metadata_path(target_document_id), metadata)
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


@app.get("/health", tags=["system"])
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/documents", response_model=DocumentMetadata, tags=["documents"])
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


@app.get("/documents/{document_id}", response_model=DocumentMetadata, tags=["documents"])
def get_document(request: Request, document_id: str) -> dict[str, Any]:
    metadata = load_document_metadata(document_id)
    return {
        **metadata,
        "readUrl": public_url(request, f"/documents/{document_id}/file"),
        "downloadUrl": public_url(request, f"/documents/{document_id}/file"),
    }


@app.get("/documents/{document_id}/file", tags=["documents"])
def read_document_file(document_id: str) -> FileResponse:
    metadata = load_document_metadata(document_id)
    return FileResponse(
        document_path(document_id),
        media_type="application/pdf",
        filename=metadata.get("name", "document.pdf"),
    )


@app.post("/documents/{document_id}/draft", response_model=DraftSaveResponse, tags=["drafts"])
def save_draft(document_id: str, payload: DraftPayload) -> dict[str, Any]:
    load_document_metadata(document_id)
    draft = payload.model_dump()
    draft["documentId"] = document_id
    draft["updatedAt"] = now_iso()
    write_json(draft_path(document_id), draft)
    return {"documentId": document_id, "status": "saved", "updatedAt": draft["updatedAt"]}


@app.get("/documents/{document_id}/draft", response_model=DraftPayload, tags=["drafts"])
def get_draft(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    return read_json(draft_path(document_id))


@app.delete("/documents/{document_id}/draft", response_model=DraftDeleteResponse, tags=["drafts"])
def delete_draft(document_id: str) -> dict[str, Any]:
    load_document_metadata(document_id)
    path = draft_path(document_id)
    if path.exists():
        path.unlink()
    return {"documentId": document_id, "status": "deleted"}


@app.get("/documents/{document_id}/drafts", response_model=DraftListResponse, tags=["drafts"])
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


@app.post("/documents/{document_id}/export", response_model=JobResponse, tags=["jobs"])
def export_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    export_payload = payload.model_dump()
    export_metadata = create_export_document(request, document_id, export_payload)
    job = create_completed_job(request, document_id, "export", export_payload)
    job["exportedDocumentId"] = export_metadata["documentId"]
    job["downloadUrl"] = export_metadata["downloadUrl"]
    job["readUrl"] = export_metadata["readUrl"]
    write_json(job_path(job["jobId"]), job)
    return job


@app.post("/documents/{document_id}/ocr", response_model=JobResponse, tags=["jobs"])
def ocr_document(request: Request, document_id: str, payload: JsonPayload) -> dict[str, Any]:
    return create_completed_job(request, document_id, "ocr", payload.model_dump())


@app.get("/jobs/{job_id}", response_model=JobResponse, tags=["jobs"])
def get_job(job_id: str) -> dict[str, Any]:
    return read_json(job_path(job_id))


@app.get("/documents/{document_id}/download", response_model=DownloadResponse, tags=["documents"])
def get_download_url(request: Request, document_id: str) -> dict[str, str]:
    load_document_metadata(document_id)
    return {"documentId": document_id, "downloadUrl": public_url(request, f"/documents/{document_id}/file")}
