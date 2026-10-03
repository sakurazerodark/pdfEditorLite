from __future__ import annotations

import io

import fitz
import pikepdf
import pytest

from app.text_edit_engine import (
    NATIVE_CONTENT_STREAM_MODE,
    NativeTextEditRejected,
    inspect_native_text_run,
    inspect_native_text_runs,
    replace_native_text_run,
)


def _base_pdf(text: str = "Hello") -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.insert_text((36, 60), text, fontname="helv", fontsize=12)
    result = document.tobytes()
    document.close()
    return result


def _rewrite_fixture(mutator) -> bytes:
    pdf = pikepdf.Pdf.open(io.BytesIO(_base_pdf()))
    page = pdf.pages[0]
    contents = page.obj["/Contents"]
    stream = contents[0] if isinstance(contents, pikepdf.Array) else contents
    instructions = pikepdf.parse_content_stream(stream)
    mutator(page, instructions)
    stream.write(pikepdf.unparse_content_stream(instructions))
    output = io.BytesIO()
    pdf.save(output)
    pdf.close()
    return output.getvalue()


def _simple_tj_pdf(text: str = "Hello") -> bytes:
    def mutate(_page, instructions):
        for index, (operands, operator) in enumerate(instructions):
            if str(operator) == "TJ":
                source = b"".join(bytes(part) for part in operands[0] if isinstance(part, pikepdf.String))
                assert source.decode("ascii") == text
                instructions[index] = ([pikepdf.String(source)], pikepdf.Operator("Tj"))
                return
        raise AssertionError("PyMuPDF fixture did not contain a TJ operator")

    return _rewrite_fixture(mutate)


def test_single_standard_font_tj_is_supported_and_replaced():
    source = _simple_tj_pdf()

    capability = inspect_native_text_run(source, 1, "Hello")
    assert capability["supported"] is True
    assert capability["mode"] == NATIVE_CONTENT_STREAM_MODE

    result = replace_native_text_run(source, 1, "Hello", "Hi")
    with fitz.open(stream=result, filetype="pdf") as output:
        assert output.page_count == 1
        assert output[0].get_text().strip() == "Hi"
    with fitz.open(stream=source, filetype="pdf") as original:
        assert original[0].get_text().strip() == "Hello"


def test_batch_inspection_parses_page_once_and_reports_target_mismatch():
    result = inspect_native_text_runs(_simple_tj_pdf(), 1, ["Hello", "Other"])

    assert result[0]["supported"] is True
    assert result[1]["supported"] is False
    assert result[1]["code"] == "target_text_mismatch"


def test_tj_operator_is_rejected():
    result = inspect_native_text_run(_base_pdf(), 1, "Hello")

    assert result["supported"] is False
    assert result["code"] == "unsupported_text_operator"


def test_multiple_text_show_operators_are_rejected():
    def mutate(_page, instructions):
        index = next(i for i, (_, op) in enumerate(instructions) if str(op) == "TJ")
        instructions[index] = ([pikepdf.String(b"Hello")], pikepdf.Operator("Tj"))
        instructions.insert(index + 1, ([pikepdf.String(b"Again")], pikepdf.Operator("Tj")))

    result = inspect_native_text_run(_rewrite_fixture(mutate), 1, "Hello")
    assert result["code"] == "multiple_text_show_operators"


def test_wrong_expected_text_is_rejected_with_stable_error():
    result = inspect_native_text_run(_simple_tj_pdf(), 1, "Not the page text")

    assert result["supported"] is False
    assert result["code"] == "target_text_mismatch"
    with pytest.raises(NativeTextEditRejected) as error:
        replace_native_text_run(_simple_tj_pdf(), 1, "Not the page text", "Replacement")
    assert error.value.code == "target_text_mismatch"


def test_non_standard_font_is_rejected():
    def mutate(page, _instructions):
        font = page.Resources.Font["/helv"]
        font["/BaseFont"] = pikepdf.Name("/ProjectCustomFont")

    result = inspect_native_text_run(_rewrite_fixture_to_tj(mutate), 1, "Hello")
    assert result["supported"] is False
    assert result["code"] == "unsupported_font"


def test_signed_pdf_is_rejected():
    def mutate(page, _instructions):
        signature = pikepdf.Dictionary(
            Type=pikepdf.Name("/Sig"),
            ByteRange=pikepdf.Array([0, 10, 20, 30]),
            Contents=pikepdf.String(b"signature"),
        )
        page.obj["/SignatureFixture"] = signature

    result = inspect_native_text_run(_rewrite_fixture_to_tj(mutate), 1, "Hello")
    assert result["supported"] is False
    assert result["code"] == "signed_pdf_unsupported"


def test_encrypted_pdf_is_rejected():
    with fitz.open(stream=_simple_tj_pdf(), filetype="pdf") as document:
        encrypted = document.tobytes(
            encryption=fitz.PDF_ENCRYPT_AES_256,
            owner_pw="owner-secret",
            user_pw="user-secret",
        )

    result = inspect_native_text_run(encrypted, 1, "Hello")
    assert result["supported"] is False
    assert result["code"] == "encrypted_pdf_unsupported"


def test_replacement_that_exceeds_original_advance_is_rejected():
    with pytest.raises(NativeTextEditRejected) as error:
        replace_native_text_run(_simple_tj_pdf(), 1, "Hello", "A much longer replacement")

    assert error.value.code == "replacement_overflow"


def _rewrite_fixture_to_tj(mutator) -> bytes:
    def convert(page, instructions):
        for index, (operands, operator) in enumerate(instructions):
            if str(operator) == "TJ":
                source = b"".join(bytes(part) for part in operands[0] if isinstance(part, pikepdf.String))
                instructions[index] = ([pikepdf.String(source)], pikepdf.Operator("Tj"))
                break
        mutator(page, instructions)

    return _rewrite_fixture(convert)
