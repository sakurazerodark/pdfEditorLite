"""Document read/upload HTTP routes."""

from __future__ import annotations

from typing import Any, Callable
from urllib.parse import quote

from fastapi import APIRouter, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import StreamingResponse

from .schemas import (
    DocumentMetadata,
    DownloadResponse,
    TextExtractionResponse,
    TextLayoutResponse,
)


def create_documents_router(
    *,
    get_storage: Callable[[], Any],
    load_document_metadata: Callable[[str], dict[str, Any]],
    document_key: Callable[[str], str],
    metadata_key: Callable[[str], str],
    content_version: Callable[[bytes], str],
    capabilities: Callable[[], dict[str, Any]],
    now_iso: Callable[[], str],
    document_revision: Callable[[dict[str, Any]], int],
    document_file_url_for_request: Callable[[Request, str], str],
    extract_text_pages: Callable[[str, int | None], list[dict[str, Any]]],
    load_pdf_page_count: Callable[[str], int],
    extract_text_layout: Callable[..., dict[str, Any]],
    read_json: Callable[[str], dict[str, Any]],
    write_json: Callable[[str, dict[str, Any]], None],
) -> APIRouter:
    router = APIRouter()

    @router.post("/documents", response_model=DocumentMetadata, tags=["documents"])
    async def upload_document(
        request: Request,
        file: UploadFile = File(...),
        fileName: str | None = Form(None),
    ) -> dict[str, Any]:
        if file.content_type not in {"application/pdf", "application/octet-stream", "", None}:
            raise HTTPException(status_code=400, detail="Only PDF uploads are supported")

        import uuid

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

    @router.get("/documents/{document_id}", response_model=DocumentMetadata, tags=["documents"])
    def get_document(request: Request, document_id: str) -> dict[str, Any]:
        metadata = load_document_metadata(document_id)
        metadata.pop("_legacyTextEditMaskProof", None)
        stored_content_version = metadata.get("contentVersion")
        if not stored_content_version:
            stored_content_version = content_version(get_storage().read(document_key(document_id)))
        return {
            **metadata,
            "revision": document_revision(metadata),
            "contentVersion": stored_content_version,
            "capabilities": metadata.get("capabilities") or capabilities(),
            "readUrl": document_file_url_for_request(request, document_id),
            "downloadUrl": document_file_url_for_request(request, document_id),
        }

    def stream_storage_object(storage: Any, key: str):
        stream = storage.open_stream(key)
        try:
            while True:
                chunk = stream.read(1024 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            stream.close()

    @router.get(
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
            stream_storage_object(storage, key),
            media_type="application/pdf",
            headers={
                "Content-Length": str(storage.size(key)),
                "Content-Disposition": "inline; filename*=UTF-8''" + quote(str(metadata.get("name", "document.pdf"))),
            },
        )

    @router.get("/documents/{document_id}/text", response_model=TextExtractionResponse, tags=["documents"])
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

    @router.get("/documents/{document_id}/text-layout", response_model=TextLayoutResponse, tags=["documents"])
    def read_document_text_layout(
        document_id: str,
        page: int | None = Query(default=None, ge=1),
        mode: str = Query(default="runs"),
    ) -> dict[str, Any]:
        if mode not in {"runs", "chars"}:
            raise HTTPException(status_code=422, detail="mode must be 'runs' or 'chars'")
        return extract_text_layout(document_id, page, include_chars=mode == "chars")

    @router.get("/documents/{document_id}/download", response_model=DownloadResponse, tags=["documents"])
    def get_download_url(request: Request, document_id: str) -> dict[str, str]:
        load_document_metadata(document_id)
        return {"documentId": document_id, "downloadUrl": document_file_url_for_request(request, document_id)}

    return router
