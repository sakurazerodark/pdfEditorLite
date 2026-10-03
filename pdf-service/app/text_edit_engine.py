"""A deliberately narrow native content-stream text replacement engine."""

from __future__ import annotations

import io
import string
from dataclasses import dataclass
from typing import Any, Iterable

import fitz
import pikepdf


NATIVE_CONTENT_STREAM_MODE = "native-content-stream"


class NativeTextEditRejected(Exception):
    """A stable, user-safe reason why native replacement was refused."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class _Candidate:
    show_index: int
    source_text: str
    font_alias: str
    font_size: float


_STANDARD_FONTS = {
    "Courier": "cour",
    "Courier-Bold": "cobo",
    "Courier-Oblique": "coit",
    "Courier-BoldOblique": "cobi",
    "Helvetica": "helv",
    "Helvetica-Bold": "hebo",
    "Helvetica-Oblique": "heit",
    "Helvetica-BoldOblique": "hebi",
    "Times-Roman": "tiro",
    "Times-Bold": "tibo",
    "Times-Italic": "tiit",
    "Times-BoldItalic": "tibi",
}
_ALLOWED_OPERATORS = {"q", "Q", "BT", "ET", "Tm", "Tf", "Tj"}
_SHOW_OPERATORS = {"Tj", "TJ", "'", '"'}
_PRINTABLE_ASCII = set(string.printable) - set("\t\n\r\x0b\x0c")


def native_text_engine_available() -> bool:
    """Whether the structured content-stream dependency is importable."""
    return True


def _reject(code: str, message: str) -> None:
    raise NativeTextEditRejected(code, message)


def _is_pdf_name(value: Any, expected: str) -> bool:
    return isinstance(value, pikepdf.Name) and str(value) == expected


def _is_signed(pdf: pikepdf.Pdf) -> bool:
    perms = pdf.Root.get("/Perms")
    if perms is not None and (perms.get("/DocMDP") is not None or perms.get("/UR") is not None):
        return True
    seen: set[tuple[int, int]] = set()

    def contains_signature(value: Any) -> bool:
        if isinstance(value, pikepdf.Dictionary):
            object_number = tuple(value.objgen)
            if object_number != (0, 0):
                if object_number in seen:
                    return False
                seen.add(object_number)
            if "/ByteRange" in value:
                return True
            if _is_pdf_name(value.get("/Type"), "/Sig"):
                return True
            if _is_pdf_name(value.get("/FT"), "/Sig") and value.get("/V") is not None:
                return True
            return any(contains_signature(child) for child in value.values())
        if isinstance(value, pikepdf.Array):
            return any(contains_signature(child) for child in value)
        return False

    return contains_signature(pdf.Root) or any(contains_signature(obj) for obj in pdf.objects)


def _read_candidate(pdf_bytes: bytes, page_num: int) -> _Candidate:
    if not isinstance(pdf_bytes, (bytes, bytearray)) or not pdf_bytes:
        _reject("invalid_pdf", "The source PDF is empty or invalid.")
    try:
        pdf = pikepdf.Pdf.open(io.BytesIO(pdf_bytes))
    except pikepdf.PasswordError as exc:
        raise NativeTextEditRejected("encrypted_pdf_unsupported", "Encrypted PDFs are not supported.") from exc
    except Exception as exc:
        raise NativeTextEditRejected("invalid_pdf", "The source PDF could not be parsed.") from exc

    try:
        if pdf.is_encrypted:
            _reject("encrypted_pdf_unsupported", "Encrypted PDFs are not supported.")
        if _is_signed(pdf):
            _reject("signed_pdf_unsupported", "Signed PDFs are not supported because editing invalidates their signatures.")
        if page_num < 1 or page_num > len(pdf.pages):
            _reject("invalid_page", "The requested PDF page does not exist.")

        page = pdf.pages[page_num - 1]
        if int(page.obj.get("/Rotate", 0)) % 360 != 0:
            _reject("unsupported_page_rotation", "Rotated pages are not supported by this engine.")
        media_box = tuple(float(value) for value in page.obj.get("/MediaBox", []))
        crop_box = tuple(float(value) for value in page.obj.get("/CropBox", page.obj.get("/MediaBox", [])))
        if media_box != crop_box:
            _reject("unsupported_crop_box", "Pages with a CropBox different from the MediaBox are not supported.")
        contents = page.obj.get("/Contents")
        if isinstance(contents, pikepdf.Array):
            if len(contents) != 1:
                _reject("multiple_content_streams", "The page must contain exactly one content stream.")
            stream = contents[0]
        else:
            stream = contents
        if not isinstance(stream, pikepdf.Stream):
            _reject("missing_content_stream", "The page has no supported content stream.")

        try:
            instructions = pikepdf.parse_content_stream(stream)
        except Exception as exc:
            raise NativeTextEditRejected("invalid_content_stream", "The page content stream could not be parsed safely.") from exc

        show_indexes = [index for index, (_, operator) in enumerate(instructions) if str(operator) in _SHOW_OPERATORS]
        if len(show_indexes) > 1:
            _reject("multiple_text_show_operators", "The page must contain exactly one text-show operator.")
        if not show_indexes:
            _reject("text_show_operator_not_found", "The page has no supported text-show operator.")
        show_index = show_indexes[0]
        if str(instructions[show_index][1]) != "Tj":
            _reject("unsupported_text_operator", "Only a single Tj text-show operator is supported; TJ and quote operators are refused.")

        operators = [str(operator) for _, operator in instructions]
        if any(operator not in _ALLOWED_OPERATORS for operator in operators):
            _reject("unsupported_content_operator", "The page contains content operators outside the supported simple-text subset.")
        if operators.count("BT") != 1 or operators.count("ET") != 1:
            _reject("unsupported_text_state", "The page must contain exactly one balanced text object.")
        text_index = operators.index("BT")
        end_text_index = operators.index("ET")
        if not text_index < show_index < end_text_index:
            _reject("unsupported_text_state", "The text-show operator must be inside one balanced text object.")
        if any(operator in {"BT", "ET"} for operator in operators[text_index + 1:end_text_index]):
            _reject("unsupported_text_state", "Nested or unbalanced text objects are not supported.")
        if operators.count("Tm") != 1 or operators.count("Tf") != 1:
            _reject("unsupported_text_state", "The text object must set exactly one matrix and one font.")
        if operators.count("Tj") != 1:
            _reject("multiple_text_show_operators", "The page must contain exactly one text-show operator.")
        if any(operator not in {"q", "Q", "BT", "ET", "Tm", "Tf", "Tj"} for operator in operators):
            _reject("unsupported_content_operator", "The page contains unsupported content operators.")

        core_operators = [operator for operator in operators if operator not in {"q", "Q"}]
        if core_operators not in (["BT", "Tm", "Tf", "Tj", "ET"], ["BT", "Tf", "Tm", "Tj", "ET"]):
            _reject("unsupported_content_order", "The page must contain one simple BT/Tm/Tf/Tj/ET text sequence.")
        if operators.count("q") != operators.count("Q") or operators.count("q") > 1:
            _reject("unsupported_graphics_state", "At most one balanced outer graphics-state pair is supported.")
        if operators.count("q") and (operators[0] != "q" or operators[-1] != "Q"):
            _reject("unsupported_graphics_state", "The graphics-state pair must wrap the entire text object.")

        depth = 0
        for operator in operators:
            if operator == "q":
                depth += 1
            elif operator == "Q":
                depth -= 1
                if depth < 0:
                    _reject("unsupported_graphics_state", "The page graphics-state operators are unbalanced.")
        if depth != 0:
            _reject("unsupported_graphics_state", "The page graphics-state operators are unbalanced.")

        tm_args = instructions[operators.index("Tm")][0]
        if len(tm_args) != 6 or any(not isinstance(value, (int, float)) for value in tm_args):
            _reject("unsupported_text_matrix", "The text matrix is malformed.")
        a, b, c, d, _, _ = map(float, tm_args)
        if (a, b, c, d) != (1.0, 0.0, 0.0, 1.0):
            _reject("unsupported_text_matrix", "Rotated, scaled, or skewed text matrices are not supported.")

        tf_args = instructions[operators.index("Tf")][0]
        if len(tf_args) != 2 or not isinstance(tf_args[0], pikepdf.Name) or not isinstance(tf_args[1], (int, float)):
            _reject("unsupported_font", "The page font selection is malformed.")
        font_name = str(tf_args[0])
        font_size = float(tf_args[1])
        if font_size <= 0:
            _reject("unsupported_font", "The selected font size is invalid.")
        font = page.obj.get("/Resources", {}).get("/Font", {}).get(font_name)
        if font is None or not _is_pdf_name(font.get("/Subtype"), "/Type1"):
            _reject("unsupported_font", "Only directly referenced standard Type 1 fonts are supported.")
        base_font = str(font.get("/BaseFont", "")).lstrip("/")
        font_alias = _STANDARD_FONTS.get(base_font)
        if font_alias is None:
            _reject("unsupported_font", "Only standard Helvetica, Times, and Courier fonts are supported.")
        encoding = font.get("/Encoding")
        if encoding is not None and not _is_pdf_name(encoding, "/WinAnsiEncoding"):
            _reject("unsupported_font_encoding", "Only standard WinAnsi font encoding is supported.")

        show_args = instructions[show_index][0]
        if len(show_args) != 1 or not isinstance(show_args[0], pikepdf.String):
            _reject("unsupported_text_operand", "The Tj operator must have exactly one simple PDF string operand.")
        source_bytes = bytes(show_args[0])
        try:
            source_text = source_bytes.decode("ascii")
        except UnicodeDecodeError as exc:
            raise NativeTextEditRejected("unsupported_source_encoding", "The source text must use printable ASCII characters.") from exc
        if not source_text or any(character not in _PRINTABLE_ASCII for character in source_text):
            _reject("unsupported_source_encoding", "The source text must use printable ASCII characters.")

        # Unrelated operators are excluded above, so this single text object is the
        # only source of page text and the selected Tj is unambiguous.
        pdf.close()
        with fitz.open(stream=pdf_bytes, filetype="pdf") as extracted_pdf:
            page_text = extracted_pdf.load_page(page_num - 1).get_text("text").rstrip("\n")
        if page_text != source_text:
            _reject("source_text_mismatch", "The parsed text operator does not match the page's extracted text.")
        return _Candidate(show_index, source_text, font_alias, font_size)
    except Exception:
        pdf.close()
        raise


def _inspect_opened(pdf_bytes: bytes, page_num: int, expected_texts: Iterable[str]) -> tuple[list[dict[str, Any]], _Candidate | None]:
    try:
        candidate = _read_candidate(pdf_bytes, page_num)
    except NativeTextEditRejected as exc:
        return ([{"expectedText": text, "supported": False, "code": exc.code, "message": exc.message} for text in expected_texts], None)
    except Exception:
        return ([{"expectedText": text, "supported": False, "code": "engine_inspection_failed", "message": "The page could not be checked safely."} for text in expected_texts], None)

    results = []
    for text in expected_texts:
        if text != candidate.source_text:
            results.append({"expectedText": text, "supported": False, "code": "target_text_mismatch", "message": "The expected text does not match the page's only text-show operator."})
        else:
            results.append({"expectedText": text, "supported": True, "code": None, "message": None, "mode": NATIVE_CONTENT_STREAM_MODE})
    return results, candidate


def inspect_native_text_runs(pdf_bytes: bytes, page_num: int, expected_texts: Iterable[str]) -> list[dict[str, Any]]:
    """Check multiple candidate run strings on one page with a single parse."""
    texts = list(expected_texts)
    results, _ = _inspect_opened(pdf_bytes, page_num, texts)
    return results


def inspect_native_text_run(pdf_bytes: bytes, page_num: int, expected_text: str) -> dict[str, Any]:
    """Return the native-edit capability for one expected source run."""
    return inspect_native_text_runs(pdf_bytes, page_num, [expected_text])[0]


def replace_native_text_run(pdf_bytes: bytes, page_num: int, expected_text: str, replacement_text: str) -> bytes:
    """Replace the sole supported Tj string and return a new PDF byte sequence."""
    inspections, candidate = _inspect_opened(pdf_bytes, page_num, [expected_text])
    inspection = inspections[0]
    if not inspection["supported"]:
        raise NativeTextEditRejected(inspection["code"], inspection["message"])
    if not replacement_text or any(character not in _PRINTABLE_ASCII for character in replacement_text):
        _reject("unsupported_replacement_text", "Replacement text must contain printable ASCII characters only.")

    assert candidate is not None
    source_width = fitz.get_text_length(candidate.source_text, fontname=candidate.font_alias, fontsize=candidate.font_size)
    replacement_width = fitz.get_text_length(replacement_text, fontname=candidate.font_alias, fontsize=candidate.font_size)
    if replacement_width > source_width + 0.01:
        _reject("replacement_overflow", "Replacement text must fit within the original text advance width.")

    pdf = pikepdf.Pdf.open(io.BytesIO(pdf_bytes))
    try:
        page = pdf.pages[page_num - 1]
        content = page.obj["/Contents"]
        stream = content[0] if isinstance(content, pikepdf.Array) else content
        instructions = pikepdf.parse_content_stream(stream)
        operands, operator = instructions[candidate.show_index]
        if str(operator) != "Tj" or len(operands) != 1:
            _reject("engine_revalidation_failed", "The source content changed during replacement validation.")
        instructions[candidate.show_index] = ([pikepdf.String(replacement_text.encode("ascii"))], operator)
        stream.write(pikepdf.unparse_content_stream(instructions))
        output = io.BytesIO()
        pdf.save(output)
        result = output.getvalue()
    except NativeTextEditRejected:
        raise
    except Exception as exc:
        raise NativeTextEditRejected("native_replacement_failed", "The content stream could not be rewritten safely.") from exc
    finally:
        pdf.close()

    try:
        with fitz.open(stream=result, filetype="pdf") as check:
            extracted = check.load_page(page_num - 1).get_text("text").rstrip("\n")
    except Exception as exc:
        raise NativeTextEditRejected("output_validation_failed", "The rewritten PDF could not be reopened.") from exc
    if extracted != replacement_text:
        raise NativeTextEditRejected("output_validation_failed", "The rewritten PDF text did not match the replacement.")
    _validate_render_diff(pdf_bytes, result, page_num, expected_text, replacement_text)
    return result


def _text_bbox(page: fitz.Page, text: str) -> fitz.Rect:
    matches = [
        fitz.Rect(span["bbox"])
        for block in page.get_text("dict").get("blocks", [])
        for line in block.get("lines", [])
        for span in line.get("spans", [])
        if span.get("text") == text
    ]
    if len(matches) != 1:
        _reject("output_visual_validation_failed", "The edited text region could not be located uniquely for visual validation.")
    return matches[0]


def _validate_render_diff(source: bytes, result: bytes, page_num: int, old_text: str, new_text: str) -> None:
    try:
        with fitz.open(stream=source, filetype="pdf") as source_pdf, fitz.open(stream=result, filetype="pdf") as result_pdf:
            source_page = source_pdf.load_page(page_num - 1)
            result_page = result_pdf.load_page(page_num - 1)
            source_pixmap = source_page.get_pixmap(alpha=False)
            result_pixmap = result_page.get_pixmap(alpha=False)
            if (source_pixmap.width, source_pixmap.height, source_pixmap.n) != (
                result_pixmap.width,
                result_pixmap.height,
                result_pixmap.n,
            ):
                _reject("output_visual_validation_failed", "The rewritten PDF page dimensions changed.")

            margin = 2
            region = _text_bbox(source_page, old_text) | _text_bbox(result_page, new_text)
            x0 = max(0, int(region.x0) - margin - source_pixmap.x)
            y0 = max(0, int(region.y0) - margin - source_pixmap.y)
            x1 = min(source_pixmap.width, int(region.x1 + 0.999) + margin - source_pixmap.x)
            y1 = min(source_pixmap.height, int(region.y1 + 0.999) + margin - source_pixmap.y)
            channels = source_pixmap.n
            row_bytes = source_pixmap.width * channels
            source_samples = source_pixmap.samples
            result_samples = result_pixmap.samples
            for y in range(source_pixmap.height):
                if y0 <= y < y1:
                    continue
                start = y * row_bytes
                if source_samples[start:start + row_bytes] != result_samples[start:start + row_bytes]:
                    _reject("output_visual_diff_outside_text", "Rendered pixels changed outside the edited text region.")
            for y in range(y0, y1):
                row_start = y * row_bytes
                left_end = row_start + x0 * channels
                right_start = row_start + x1 * channels
                if (
                    source_samples[row_start:left_end] != result_samples[row_start:left_end]
                    or source_samples[right_start:row_start + row_bytes] != result_samples[right_start:row_start + row_bytes]
                ):
                    _reject("output_visual_diff_outside_text", "Rendered pixels changed outside the edited text region.")
    except NativeTextEditRejected:
        raise
    except Exception as exc:
        raise NativeTextEditRejected("output_visual_validation_failed", "The rewritten PDF could not pass visual validation.") from exc
