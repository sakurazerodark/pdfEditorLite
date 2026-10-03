from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import fitz

from .config import load_environment

load_environment()


OCR_ENGINE_ENV = "PDF_SERVICE_OCR_ENGINE"
OCR_LANGUAGE_ENV = "PDF_SERVICE_OCR_LANG"
OCR_DPI_ENV = "PDF_SERVICE_OCR_DPI"
OCR_TIMEOUT_ENV = "PDF_SERVICE_OCR_TIMEOUT_SECONDS"


class OCRRuntimeUnavailable(RuntimeError):
    """Raised when the configured OCR engine is not installed or executable."""


class OCRExecutionError(RuntimeError):
    """Raised when an installed OCR engine fails to process a document."""


@dataclass(frozen=True)
class OCRResult:
    pdf_bytes: bytes | None
    result_text: str


def _timeout_seconds() -> int:
    try:
        return max(int(os.environ.get(OCR_TIMEOUT_ENV, "600")), 1)
    except ValueError:
        return 600


def _language() -> str:
    return os.environ.get(OCR_LANGUAGE_ENV, "eng").strip() or "eng"


def _dpi() -> int:
    try:
        return min(max(int(os.environ.get(OCR_DPI_ENV, "250")), 72), 600)
    except ValueError:
        return 250


def _configured_engine(scope: str) -> tuple[str, str]:
    requested = os.environ.get(OCR_ENGINE_ENV, "auto").strip().lower() or "auto"
    ocrmypdf = shutil.which("ocrmypdf")
    tesseract = shutil.which("tesseract")

    if requested not in {"auto", "tesseract", "ocrmypdf"}:
        raise OCRRuntimeUnavailable(
            f"Unsupported {OCR_ENGINE_ENV}={requested!r}; use auto, tesseract, or ocrmypdf."
        )
    if requested == "ocrmypdf":
        if scope == "region":
            raise OCRRuntimeUnavailable(
                "OCRmyPDF supports full-document OCR only; configure Tesseract for region OCR."
            )
        if not ocrmypdf:
            raise OCRRuntimeUnavailable(
                "OCRmyPDF was selected but its executable was not found. Install OCRmyPDF and its system dependencies."
            )
        return "ocrmypdf", ocrmypdf
    if requested == "tesseract":
        if not tesseract:
            raise OCRRuntimeUnavailable(
                "Tesseract was selected but its executable was not found. Install Tesseract OCR and the requested language data."
            )
        return "tesseract", tesseract

    if scope == "full" and ocrmypdf:
        return "ocrmypdf", ocrmypdf
    if tesseract:
        return "tesseract", tesseract
    raise OCRRuntimeUnavailable(
        "No OCR engine is installed. Install Tesseract OCR, or install OCRmyPDF for full-document OCR."
    )


def _run(command: list[str], *, timeout: int, description: str) -> subprocess.CompletedProcess[bytes]:
    try:
        return subprocess.run(
            command,
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise OCRExecutionError(f"{description} exceeded the {timeout}s timeout.") from exc
    except FileNotFoundError as exc:
        raise OCRRuntimeUnavailable(f"OCR executable is no longer available: {command[0]}") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or b"").decode("utf-8", errors="replace").strip()
        if not detail:
            detail = f"process exited with code {exc.returncode}"
        raise OCRExecutionError(f"{description} failed: {detail[-1600:]}") from exc


def _rect_pdf_to_page(page: fitz.Page, rect_pdf: dict[str, Any]) -> fitz.Rect:
    try:
        x1 = float(rect_pdf["x1"])
        y1 = float(rect_pdf["y1"])
        x2 = float(rect_pdf["x2"])
        y2 = float(rect_pdf["y2"])
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("Region OCR requires rectPdf with numeric x1, y1, x2, and y2.") from exc
    if x1 == x2 or y1 == y2:
        raise ValueError("Region OCR rectangle must have non-zero width and height.")
    points = [
        fitz.Point(x1, y1) * page.transformation_matrix,
        fitz.Point(x2, y1) * page.transformation_matrix,
        fitz.Point(x1, y2) * page.transformation_matrix,
        fitz.Point(x2, y2) * page.transformation_matrix,
    ]
    rect = fitz.Rect(
        min(point.x for point in points),
        min(point.y for point in points),
        max(point.x for point in points),
        max(point.y for point in points),
    )
    rect &= page.cropbox
    if rect.is_empty or rect.width < 1 or rect.height < 1:
        raise ValueError("Region OCR rectangle does not intersect the requested page.")
    return rect


def _render_page(page: fitz.Page, image_path: Path, *, clip: fitz.Rect | None = None) -> None:
    scale = _dpi() / 72
    pixmap = page.get_pixmap(matrix=fitz.Matrix(scale, scale), clip=clip, alpha=False)
    pixmap.save(str(image_path))


def _ocr_region_tesseract(
    executable: str,
    pdf_bytes: bytes,
    payload: dict[str, Any],
) -> OCRResult:
    try:
        page_num = int(payload.get("pageNum"))
    except (TypeError, ValueError) as exc:
        raise ValueError("Region OCR requires a valid pageNum.") from exc
    if page_num < 1:
        raise ValueError("Region OCR pageNum must be one-based and positive.")

    with fitz.open(stream=pdf_bytes, filetype="pdf") as document:
        if page_num > document.page_count:
            raise ValueError(f"Region OCR pageNum {page_num} exceeds the {document.page_count}-page document.")
        page = document.load_page(page_num - 1)
        rect = _rect_pdf_to_page(page, payload.get("rectPdf") or {})
        with tempfile.TemporaryDirectory(prefix="pdf-service-ocr-") as directory:
            image_path = Path(directory) / "region.png"
            _render_page(page, image_path, clip=rect)
            result = _run(
                [executable, str(image_path), "stdout", "-l", _language(), "--psm", "6"],
                timeout=_timeout_seconds(),
                description="Tesseract region OCR",
            )
    return OCRResult(pdf_bytes=None, result_text=result.stdout.decode("utf-8", errors="replace").strip())


def _ocr_full_tesseract(executable: str, pdf_bytes: bytes) -> OCRResult:
    output_document = fitz.open()
    extracted_text: list[str] = []
    try:
        with fitz.open(stream=pdf_bytes, filetype="pdf") as source:
            with tempfile.TemporaryDirectory(prefix="pdf-service-ocr-") as directory:
                temp_dir = Path(directory)
                for page_index in range(source.page_count):
                    page = source.load_page(page_index)
                    image_path = temp_dir / f"page-{page_index + 1}.png"
                    output_base = temp_dir / f"ocr-{page_index + 1}"
                    _render_page(page, image_path)
                    _run(
                        [executable, str(image_path), str(output_base), "-l", _language(), "pdf"],
                        timeout=_timeout_seconds(),
                        description=f"Tesseract OCR for page {page_index + 1}",
                    )
                    ocr_pdf_path = output_base.with_suffix(".pdf")
                    if not ocr_pdf_path.is_file() or ocr_pdf_path.stat().st_size == 0:
                        raise OCRExecutionError(
                            f"Tesseract produced no searchable PDF for page {page_index + 1}."
                        )
                    with fitz.open(ocr_pdf_path) as page_pdf:
                        output_document.insert_pdf(page_pdf)
                        extracted_text.append(page_pdf[0].get_text().strip())
        if output_document.page_count == 0:
            raise OCRExecutionError("Tesseract produced no OCR pages.")
        return OCRResult(
            pdf_bytes=output_document.tobytes(garbage=4, deflate=True),
            result_text="\n".join(text for text in extracted_text if text).strip(),
        )
    finally:
        output_document.close()


def _ocr_full_ocrmypdf(executable: str, pdf_bytes: bytes) -> OCRResult:
    with tempfile.TemporaryDirectory(prefix="pdf-service-ocr-") as directory:
        source_path = Path(directory) / "source.pdf"
        output_path = Path(directory) / "searchable.pdf"
        source_path.write_bytes(pdf_bytes)
        _run(
            [
                executable,
                "--skip-text",
                "--output-type",
                "pdf",
                "-l",
                _language(),
                str(source_path),
                str(output_path),
            ],
            timeout=_timeout_seconds(),
            description="OCRmyPDF full-document OCR",
        )
        if not output_path.is_file() or output_path.stat().st_size == 0:
            raise OCRExecutionError("OCRmyPDF completed without producing a searchable PDF.")
        ocr_bytes = output_path.read_bytes()
    with fitz.open(stream=ocr_bytes, filetype="pdf") as document:
        result_text = "\n".join(page.get_text().strip() for page in document)
    return OCRResult(pdf_bytes=ocr_bytes, result_text=result_text.strip())


def run_ocr(pdf_bytes: bytes, payload: dict[str, Any]) -> OCRResult:
    scope = str(payload.get("scope") or "full").strip().lower()
    if scope not in {"full", "region"}:
        raise ValueError("OCR scope must be 'full' or 'region'.")
    engine, executable = _configured_engine(scope)
    if scope == "region":
        return _ocr_region_tesseract(executable, pdf_bytes, payload)
    if engine == "ocrmypdf":
        return _ocr_full_ocrmypdf(executable, pdf_bytes)
    return _ocr_full_tesseract(executable, pdf_bytes)
