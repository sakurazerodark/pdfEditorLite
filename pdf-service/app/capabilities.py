"""Runtime capability discovery exposed by the service contract."""

from __future__ import annotations

import os
import shutil
from collections.abc import Callable


def get_capabilities(
    *,
    native_text_engine_available: Callable[[], bool],
    job_backend_env: str,
) -> dict[str, object]:
    backend = os.environ.get(job_backend_env, "thread").strip().lower() or "thread"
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
        "textReplacement": True,
        "textLayout": True,
        "nativeContentStream": native_text,
        "fixedLineVisualReplacement": True,
        "textEditModes": text_edit_modes,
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
