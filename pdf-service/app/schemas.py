"""HTTP request and response models for the PDF service."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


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
    __module__ = "app.main"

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


class FontProfile(BaseModel):
    profileId: str
    source: str
    backendFont: str
    previewFamily: str
    metricsVersion: str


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
    fontProfile: FontProfile | None = None
    sourceRevision: int | None = None
    draftRevision: int | None = None
    requestId: str | None = None
    resultDocumentId: str | None = None
    heartbeatAt: str | None = None
    retryable: bool | None = None
    stale: bool | None = None
    leaseToken: str | None = Field(default=None, exclude=True)
    deliveryToken: str | None = Field(default=None, exclude=True)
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
    fontProfile: FontProfile | None = None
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
    fontProfile: FontProfile | None = None
    mode: str = "fixed-line"
    allowHorizontalExpansion: bool = False


class TextEditPayload(BaseModel):
    sourceRevision: int
    contentVersion: str
    layoutVersion: str
    requestId: str
    operations: list[TextEditOperation] = Field(min_length=1, max_length=64)
