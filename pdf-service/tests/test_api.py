import hashlib
import json
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import fitz
import io
import pikepdf
import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import main  # noqa: E402
from app import ocr  # noqa: E402
from app.text_fonts import ReplacementFont


@pytest.fixture()
def client(tmp_path, monkeypatch):
    documents_dir = tmp_path / "documents"
    drafts_dir = tmp_path / "drafts"
    jobs_dir = tmp_path / "jobs"
    for directory in (documents_dir, drafts_dir, jobs_dir):
        directory.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(main, "DOCUMENTS_DIR", documents_dir)
    monkeypatch.setattr(main, "DRAFTS_DIR", drafts_dir)
    monkeypatch.setattr(main, "JOBS_DIR", jobs_dir)

    with TestClient(main.app) as test_client:
        yield test_client


def upload_pdf(client):
    response = client.post(
        "/documents",
        data={"fileName": "sample.pdf"},
        files={"file": ("sample.pdf", b"%PDF-1.4\n%%EOF\n", "application/pdf")},
    )
    assert response.status_code == 200
    return response.json()


def make_pdf_bytes(text="Hello") -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.insert_text((36, 36), text, fontsize=12)
    pdf_bytes = document.tobytes()
    document.close()
    return pdf_bytes


def make_native_text_pdf_bytes(text="Hello") -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.insert_text((36, 60), text, fontname="helv", fontsize=12)
    source = document.tobytes()
    document.close()

    pdf = pikepdf.Pdf.open(io.BytesIO(source))
    page = pdf.pages[0]
    contents = page.obj["/Contents"]
    stream = contents[0] if isinstance(contents, pikepdf.Array) else contents
    instructions = pikepdf.parse_content_stream(stream)
    for index, (operands, operator) in enumerate(instructions):
        if str(operator) == "TJ":
            encoded = b"".join(bytes(part) for part in operands[0] if isinstance(part, pikepdf.String))
            assert encoded.decode("ascii") == text
            instructions[index] = ([pikepdf.String(encoded)], pikepdf.Operator("Tj"))
            break
    else:
        raise AssertionError("Expected a simple TJ text instruction")
    stream.write(pikepdf.unparse_content_stream(instructions))
    output = io.BytesIO()
    pdf.save(output)
    pdf.close()
    return output.getvalue()


def make_artwork_text_pdf_bytes() -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.draw_rect(fitz.Rect(32, 42, 100, 64), color=(1, 0, 0), fill=(1, 0, 0))
    page.insert_text((36, 60), "Hello", fontname="helv", fontsize=12)
    output = document.tobytes()
    document.close()
    return output


def make_multi_span_line_pdf_bytes() -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.insert_text((36, 60), "Hello", fontname="helv", fontsize=12)
    page.insert_text((72, 60), " world", fontname="tiro", fontsize=12)
    output = document.tobytes()
    document.close()
    return output


def make_white_background_text_pdf_bytes(*, fill=(1, 1, 1), opacity=1.0, stroke=None, polygon=False) -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    background = fitz.Rect(0, 42, 300, 64)
    if polygon:
        page.draw_polyline([background.tl, background.tr, background.bl], closePath=True, color=stroke, fill=fill, fill_opacity=opacity)
    else:
        page.draw_rect(background, color=stroke, fill=fill, fill_opacity=opacity)
    page.insert_text((36, 60), "Hello", fontname="helv", fontsize=12)
    page.insert_text((36, 120), "Unchanged", fontname="helv", fontsize=12)
    page.draw_rect(fitz.Rect(180, 100, 230, 150), color=None, fill=(1, 0, 0))
    output = document.tobytes()
    document.close()
    return output


def make_cjk_text_pdf_bytes() -> bytes:
    font_path = r"C:\Windows\Fonts\msyh.ttc"
    if not Path(font_path).exists():
        pytest.skip("CJK font fixture is unavailable")
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.insert_text((36, 60), "你好", fontname="cjk", fontfile=font_path, fontsize=12)
    output = document.tobytes()
    document.close()
    return output


def make_pdf_with_text_widget() -> bytes:
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    widget = fitz.Widget()
    widget.field_name = "customer_name"
    widget.field_type = fitz.PDF_WIDGET_TYPE_TEXT
    widget.rect = fitz.Rect(30, 40, 180, 70)
    widget.field_value = "Original value"
    page.add_widget(widget)
    pdf_bytes = document.tobytes()
    document.close()
    return pdf_bytes


def upload_valid_pdf(client, file_name="sample.pdf", pdf_bytes=None):
    pdf_bytes = pdf_bytes or make_pdf_bytes()
    response = client.post(
        "/documents",
        data={"fileName": file_name},
        files={"file": (file_name, pdf_bytes, "application/pdf")},
    )
    assert response.status_code == 200
    return response.json()


def wait_for_job(client, job_or_response, *, timeout=5):
    job = job_or_response.json() if hasattr(job_or_response, "json") else job_or_response
    deadline = time.monotonic() + timeout
    while job.get("status") not in {"succeeded", "failed"}:
        if time.monotonic() >= deadline:
            raise AssertionError(f"Job did not finish: {job}")
        time.sleep(0.01)
        response = client.get(f"/jobs/{job['jobId']}")
        assert response.status_code == 200
        job = response.json()
    return job


def find_test_cjk_font() -> str | None:
    candidates = [
        "C:/Windows/Fonts/NotoSansSC-VF.ttf",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simsun.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.otf",
    ]
    for candidate in candidates:
        if Path(candidate).exists():
            return candidate
    return None


def test_result_document_copy_facade_uses_current_callbacks(client, monkeypatch):
    source = upload_valid_pdf(client, file_name="\u6587\u6863.pdf")
    source_bytes = main.get_storage().read(main.document_key(source["documentId"]))
    monkeypatch.setattr(main, "capabilities", lambda: {"migration": True})
    monkeypatch.setattr(main, "content_version", lambda data: "copied-version")
    monkeypatch.setattr(main, "now_iso", lambda: "2026-10-04T00:00:00+00:00")
    monkeypatch.setattr(main, "document_file_url", lambda base, document: f"{base}/copy/{document}")
    result = main.create_document_from_existing(
        None, source["documentId"], name_suffix="-copied", base_url="http://result"
    )
    assert result["documentId"] != source["documentId"]
    assert result["sourceDocumentId"] == source["documentId"]
    assert result["name"] == "\u6587\u6863-copied.pdf"
    assert result["contentVersion"] == "copied-version"
    assert result["capabilities"] == {"migration": True}
    assert result["createdAt"] == "2026-10-04T00:00:00+00:00"
    assert result["readUrl"] == result["downloadUrl"] == f"http://result/copy/{result['documentId']}"
    assert main.read_json(main.metadata_key(result["documentId"])) == result
    assert main.get_storage().read(main.document_key(result["documentId"])) == source_bytes
    assert main.get_storage().read(main.document_key(source["documentId"])) == source_bytes


def test_export_document_facade_keeps_copy_monkeypatch_entry(monkeypatch):
    result = {"documentId": "copied-result"}
    calls = []

    def fake_copy(request, source_document_id, *, name_suffix, base_url):
        calls.append((request, source_document_id, name_suffix, base_url))
        return result

    monkeypatch.setattr(main, "has_export_edits", lambda payload: False)
    monkeypatch.setattr(main, "create_document_from_existing", fake_copy)
    assert main.create_export_document(
        None, "source", {"edits": {"annotations": [{}]}}, base_url="http://result"
    ) is result
    assert calls == [(None, "source", "-exported", "http://result")]


def test_export_document_facade_keeps_render_monkeypatch_entries(client, monkeypatch):
    source = upload_valid_pdf(client)
    source_bytes = main.get_storage().read(main.document_key(source["documentId"]))
    calls = []
    edits = {"annotations": [{"id": "annotation"}], "formFields": [{"id": "form"}], "editAreas": [{"id": "area"}]}

    def track_renderer(name):
        def render(document, items):
            assert isinstance(document, fitz.Document)
            calls.append((name, items))
        return render

    for helper, key in (("apply_annotations", "annotations"), ("apply_form_fields", "formFields"), ("apply_edit_areas", "editAreas")):
        monkeypatch.setattr(main, helper, track_renderer(key))
    result = main.create_export_document(None, source["documentId"], {"edits": edits}, base_url="http://result")
    assert calls == list(edits.items())
    assert result["sourceDocumentId"] == source["documentId"]
    assert result["documentId"] != source["documentId"]
    assert main.read_json(main.metadata_key(result["documentId"])) == result
    with fitz.open(stream=main.get_storage().read(main.document_key(result["documentId"])), filetype="pdf") as document:
        assert document[0].get_text().strip() == "Hello"
    assert main.get_storage().read(main.document_key(source["documentId"])) == source_bytes


def test_export_document_facade_preserves_renderer_error(client, monkeypatch):
    source = upload_valid_pdf(client)

    def fail_renderer(document, annotations):
        raise ValueError("migration renderer failure")

    monkeypatch.setattr(main, "apply_annotations", fail_renderer)
    with pytest.raises(HTTPException) as failure:
        main.create_export_document(None, source["documentId"], {"edits": {"annotations": [{}]}}, base_url="http://result")
    assert failure.value.status_code == 422
    assert failure.value.detail == "Failed to export PDF: migration renderer failure"


def test_job_router_health_and_status_use_current_callbacks(client, monkeypatch):
    monkeypatch.setattr(main, "capabilities", lambda: {"migration": True})
    expected_health = {"status": "ok", "apiVersion": "1", "capabilities": {"migration": True}}
    assert client.get("/health").json() == main.health() == expected_health
    job = {"id": "patched-job", "jobId": "patched-job", "documentId": "source", "kind": "export", "status": "succeeded", "createdAt": "2026-10-04T00:00:00+00:00", "payload": {}}
    calls = []

    def reconcile(job_id):
        calls.append(job_id)
        return job

    monkeypatch.setattr(main, "reconcile_stale_job", reconcile)
    response = client.get("/jobs/patched-job")
    assert response.status_code == 200
    assert all(response.json()[key] == value for key, value in job.items())
    assert main.get_job("patched-job") is job
    assert calls == ["patched-job", "patched-job"]


@pytest.mark.parametrize("path,kind,facade", [
    ("export", "export", "export_document"),
    ("ocr", "ocr", "ocr_document"),
    ("text-edits", "text_edit", "submit_text_edits"),
])
def test_job_submission_router_and_facade_keep_queue_callback(client, monkeypatch, path, kind, facade):
    source = upload_valid_pdf(client)
    payload = {"sourceRevision": source["revision"], "requestId": "migration-request"}
    payload_model = main.JsonPayload
    if kind == "text_edit":
        payload.update(contentVersion=source["contentVersion"], layoutVersion=main.TEXT_LAYOUT_VERSION, operations=[{
            "spanId": "test-span", "expectedText": "Hello", "replacementText": "Hi",
        }])
        payload_model = main.TextEditPayload
    calls = []

    def create_job(request, document_id, job_kind, job_payload):
        calls.append((document_id, job_kind, job_payload))
        return {"id": "patched-job", "jobId": "patched-job", "documentId": document_id, "kind": job_kind, "status": "queued", "createdAt": "2026-10-04T00:00:00+00:00", "payload": job_payload}

    monkeypatch.setattr(main, "create_queued_job", create_job)
    response = client.post(f"/documents/{source['documentId']}/{path}", json=payload)
    assert response.status_code == 200
    expected_payload = payload_model(**payload).model_dump()
    assert response.json()["payload"] == expected_payload
    request = Request({"type": "http", "scheme": "http", "server": ("testserver", 80), "path": "/", "headers": []})
    result = getattr(main, facade)(request, source["documentId"], payload_model(**payload))
    assert result["jobId"] == "patched-job"
    assert calls == [(source["documentId"], kind, expected_payload)] * 2


def test_job_router_preserves_route_identity_and_openapi(client):
    routes = {
        ("/health", "get"): "health_health_get",
        ("/documents/{document_id}/text-edits", "post"): "submit_text_edits_documents__document_id__text_edits_post",
        ("/documents/{document_id}/export", "post"): "export_document_documents__document_id__export_post",
        ("/documents/{document_id}/ocr", "post"): "ocr_document_documents__document_id__ocr_post",
        ("/jobs/{job_id}", "get"): "get_job_jobs__job_id__get",
    }
    schema = client.get("/openapi.json").json()
    for (path, method), operation_id in routes.items():
        assert schema["paths"][path][method]["operationId"] == operation_id
        matches = [route for route in main.app.routes if route.path == path and method.upper() in route.methods]
        assert len(matches) == 1
        assert matches[0].endpoint.__module__ == "app.job_routes"


def test_refactor_preserves_complete_openapi_contract(client):
    schema = client.get("/openapi.json").json()
    serialized = json.dumps(schema, sort_keys=True, ensure_ascii=False).encode("utf-8")
    assert hashlib.sha256(serialized).hexdigest() == "a474aaeef4f808653fa67f4807177cb7f5a56bf6c71a30b1b11994cbd97fa93e"
    assert schema["components"]["schemas"]["DraftListResponse"]["properties"]["drafts"]["items"]["$ref"] == "#/components/schemas/app__main__DraftSummary"


def test_health(client):
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["apiVersion"] == "1"
    assert body["capabilities"]["upload"] is True
    assert "ocr" in body["capabilities"]
    assert body["capabilities"]["textExtraction"] is True
    assert body["capabilities"]["textReplacement"] is True
    assert body["capabilities"]["textLayout"] is True
    assert body["capabilities"]["nativeContentStream"] is True
    assert body["capabilities"]["fixedLineVisualReplacement"] is True


def test_health_reports_ocr_scopes_for_selected_engine(client, monkeypatch):
    monkeypatch.setenv(ocr.OCR_ENGINE_ENV, "ocrmypdf")
    monkeypatch.setattr(
        ocr.shutil,
        "which",
        lambda name: "/bin/ocrmypdf" if name == "ocrmypdf" else None,
    )
    capabilities = client.get("/health").json()["capabilities"]
    assert capabilities["ocr"] is True
    assert capabilities["ocrFull"] is True
    assert capabilities["ocrRegion"] is False
    assert capabilities["ocrEngines"] == ["ocrmypdf"]


def test_openapi_exposes_frontend_contract(client):
    response = client.get("/openapi.json")
    assert response.status_code == 200
    schema = response.json()

    assert schema["info"]["version"] == "0.2.0"
    assert schema["paths"]["/health"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/HealthResponse")
    assert schema["paths"]["/documents"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/DocumentMetadata")
    assert schema["paths"]["/documents/{document_id}/draft"]["post"]["requestBody"]["content"]["application/json"]["schema"]["$ref"].endswith("/DraftPayload")
    assert schema["paths"]["/documents/{document_id}/drafts"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/DraftListResponse")
    assert schema["paths"]["/documents/{document_id}/text"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/TextExtractionResponse")
    assert schema["paths"]["/documents/{document_id}/text-layout"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/TextLayoutResponse")
    assert schema["paths"]["/documents/{document_id}/text-edits"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/JobResponse")
    expansion = schema["components"]["schemas"]["TextEditOperation"]["properties"]["allowHorizontalExpansion"]
    assert expansion["type"] == "boolean"
    assert expansion["default"] is False
    page_hint = schema["components"]["schemas"]["TextEditOperation"]["properties"]["pageNum"]
    assert page_hint.get("default") is None
    assert "pageNum" not in schema["components"]["schemas"]["TextEditOperation"]["required"]
    assert {"type": "null"} in page_hint["anyOf"]
    assert {"type": "integer", "minimum": 1} in page_hint["anyOf"]
    assert "baselinePdfX" in schema["components"]["schemas"]["TextRun"]["properties"]
    assert "baselinePdfY" in schema["components"]["schemas"]["TextRun"]["properties"]
    assert "fontProfile" in schema["components"]["schemas"]["TextRun"]["properties"]
    assert "fontProfile" in schema["components"]["schemas"]["TextEditOperation"]["properties"]
    assert "textStyle" in schema["components"]["schemas"]["JobResponse"]["properties"]
    assert "fontProfile" in schema["components"]["schemas"]["JobResponse"]["properties"]
    assert set(schema["components"]["schemas"]["TextEditStyle"]["properties"]) == {"sourceFont", "fontName", "fontSize", "fontSubstituted", "reason"}
    file_response = schema["paths"]["/documents/{document_id}/file"]["get"]["responses"]["200"]
    assert file_response["content"]["application/pdf"]["schema"]["type"] == "string"
    assert file_response["content"]["application/pdf"]["schema"]["format"] == "binary"
    assert schema["paths"]["/jobs/{job_id}"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/JobResponse")
    page_operation_response = schema["paths"]["/documents/{document_id}/page-operations"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]
    assert page_operation_response["$ref"].endswith("/JobResponse")
    job_properties = schema["components"]["schemas"]["JobResponse"]["properties"]
    for field in (
        "operation",
        "pageMap",
        "document",
        "splitDocument",
        "splitPageMap",
        "additionalPageMaps",
        "bytesId",
        "heartbeatAt",
        "retryable",
        "stale",
        "engine",
        "mode",
        "applied",
        "rejected",
        "warnings",
    ):
        assert field in job_properties
    # Lease and delivery generations are durable worker coordination details,
    # not part of the public API contract consumed by H5.
    assert "leaseToken" not in job_properties
    assert "deliveryToken" not in job_properties
    file_response = schema["paths"]["/documents/{document_id}/file"]["get"]["responses"]["200"]
    assert set(file_response["content"]) == {"application/pdf"}


def test_document_lifecycle(client):
    upload = upload_pdf(client)
    document_id = upload["documentId"]
    assert upload["id"] == document_id
    assert upload["revision"] == 1
    assert len(upload["contentVersion"]) == 64
    assert upload["capabilities"]["export"] is True
    assert upload["readUrl"].endswith(f"/documents/{document_id}/file")

    metadata = client.get(f"/documents/{document_id}")
    assert metadata.status_code == 200
    assert metadata.json()["downloadUrl"].endswith(f"/documents/{document_id}/file")

    file_response = client.get(f"/documents/{document_id}/file")
    assert file_response.status_code == 200
    assert file_response.headers["content-type"].startswith("application/pdf")
    assert file_response.headers["content-length"] == str(len(b"%PDF-1.4\n%%EOF\n"))


def test_text_extraction_returns_source_spans_in_pdf_coordinates(client):
    document = upload_valid_pdf(client)
    document_id = document["documentId"]

    response = client.get(f"/documents/{document_id}/text")
    assert response.status_code == 200
    body = response.json()
    assert body["documentId"] == document_id
    assert body["pageCount"] == 1
    assert body["editable"] is False
    assert body["replacementSupported"] is False
    span = body["pages"][0]["spans"][0]
    assert span["text"] == "Hello"
    assert span["font"]
    assert span["fontSize"] == pytest.approx(12)
    assert span["pdfX"] == pytest.approx(36)
    assert span["pdfY"] == pytest.approx(160.412, abs=0.01)
    assert span["pdfW"] > 20
    assert span["pdfH"] > 10

    page_response = client.get(f"/documents/{document_id}/text?page=1")
    assert page_response.status_code == 200
    assert page_response.json()["pageCount"] == 1

    missing_page = client.get(f"/documents/{document_id}/text?page=2")
    assert missing_page.status_code == 404


def test_text_layout_is_versioned_and_text_edit_job_returns_result_document(client):
    uploaded = upload_valid_pdf(client)
    document_id = uploaded["documentId"]
    layout_response = client.get(f"/documents/{document_id}/text-layout?mode=chars")
    assert layout_response.status_code == 200
    layout = layout_response.json()
    run = layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    assert layout["contentVersion"] == uploaded["contentVersion"]
    assert layout["layoutVersion"] == "text-layout-v1"
    assert run["text"] == "Hello"
    assert run["editable"] is True
    assert run["chars"]
    repeated = client.get(f"/documents/{document_id}/text-layout?page=1").json()
    assert repeated["pages"][0]["blocks"][0]["lines"][0]["runs"][0]["id"] == run["id"]

    job_response = client.post(
        f"/documents/{document_id}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "replace-hello-once",
            "operations": [{
                "operationId": "op-1",
                "op": "replace",
                "spanId": run["id"],
                "expectedText": run["text"],
                "expectedTextHash": run["textHash"],
                "replacementText": "Hi",
                "mode": "fixed-line",
            }],
        },
    )
    assert job_response.status_code == 200
    job = wait_for_job(client, job_response)
    assert job["status"] == "succeeded", job.get("error") or job
    assert job["mode"] == "fixed-line-visual-replacement"
    assert job["engine"] == "pymupdf-redaction-and-redraw"
    assert job["resultDocumentId"]
    result = client.get(f"/documents/{job['resultDocumentId']}/text")
    assert result.status_code == 200
    result_text = " ".join(span["text"] for page in result.json()["pages"] for span in page["spans"])
    assert "Hi" in result_text
    assert "Hello" not in result_text
    assert job["document"]["name"] == "sample-edited.pdf"

    second_layout = client.get(f"/documents/{job['resultDocumentId']}/text-layout?mode=chars").json()
    second_run = second_layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    second_response = client.post(
        f"/documents/{job['resultDocumentId']}/text-edits",
        json={
            "sourceRevision": job["document"]["revision"],
            "contentVersion": second_layout["contentVersion"],
            "layoutVersion": second_layout["layoutVersion"],
            "requestId": "replace-hi-twice",
            "operations": [{
                "operationId": "op-2",
                "op": "replace",
                "spanId": second_run["id"],
                "expectedText": second_run["text"],
                "expectedTextHash": second_run["textHash"],
                "replacementText": "Hey",
                "mode": "fixed-line",
                "allowHorizontalExpansion": True,
            }],
        },
    )
    second_job = wait_for_job(client, second_response)
    assert second_job["status"] == "succeeded", second_job.get("error") or second_job
    assert second_job["document"]["name"] == "sample-edited.pdf"


def test_native_text_edit_job_rewrites_simple_text_operator(client):
    uploaded = upload_valid_pdf(client, pdf_bytes=make_native_text_pdf_bytes())
    document_id = uploaded["documentId"]
    layout = client.get(f"/documents/{document_id}/text-layout?mode=chars").json()
    run = layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    assert run["text"] == "Hello"
    assert run["fontProfile"]["previewFamily"]
    assert "native-content-stream" in run["editModes"]
    assert layout["capabilities"]["nativeContentStream"] is True

    response = client.post(
        f"/documents/{document_id}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "native-replace-hello",
            "operations": [{
                "operationId": "native-op-1",
                "op": "replace",
                "spanId": run["id"],
                "expectedText": run["text"],
                "expectedTextHash": run["textHash"],
                "replacementText": "Hi",
                "mode": "native-content-stream",
            }],
        },
    )
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "succeeded", job.get("error") or job
    assert job["engine"] == "pikepdf-qpdf-content-stream"
    assert job["mode"] == "native-content-stream"
    assert job["fontProfile"]["previewFamily"]
    result_text = client.get(f"/documents/{job['resultDocumentId']}/text").json()
    assert result_text["pages"][0]["spans"][0]["text"] == "Hi"
    source_text = client.get(f"/documents/{document_id}/text").json()
    assert source_text["pages"][0]["spans"][0]["text"] == "Hello"


def test_fixed_line_text_edit_accepts_multiple_spans_from_one_visual_line(client):
    uploaded = upload_valid_pdf(client, pdf_bytes=make_multi_span_line_pdf_bytes())
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    line = layout["pages"][0]["blocks"][0]["lines"][0]
    runs = line["runs"]
    assert len(runs) >= 2
    assert line["editTarget"]["lineId"] == line["id"]
    assert line["editTarget"]["spanIds"] == [run["id"] for run in runs]
    assert "fixed-line" in line["editTarget"]["editModes"]
    assert all("fixed-line" in run["editModes"] for run in runs)
    expected_text = "".join(run["text"] for run in runs)

    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "replace-multi-span-line",
            "operations": [{
                "operationId": "multi-span-op-1",
                "op": "replace",
                "spanId": f"line:{line['id']}",
                "lineId": line["id"],
                "spanIds": [run["id"] for run in runs],
                "expectedText": expected_text,
                "replacementText": "Hi",
                "mode": "fixed-line",
            }],
        },
    )
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "succeeded", job.get("error") or job
    result = client.get(f"/documents/{job['resultDocumentId']}/text").json()
    result_text = " ".join(span["text"] for page in result["pages"] for span in page["spans"])
    assert "Hi" in result_text
    assert "Hello" not in result_text


def test_text_edit_batch_writes_one_result_for_multiple_operations(client):
    with fitz.open() as document:
        for page_index in range(2):
            page = document.new_page(width=300, height=200)
            page.insert_text((36, 60), "Hello", fontsize=12)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    runs = [
        page["blocks"][0]["lines"][0]["runs"][0]
        for page in layout["pages"]
    ]
    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "batch-two-pages",
            "operations": [
                {
                    "operationId": "batch-op-1",
                    "spanId": runs[0]["id"],
                    "pageNum": 1,
                    "expectedText": runs[0]["text"],
                    "expectedTextHash": runs[0]["textHash"],
                    "replacementText": "One",
                    "mode": "fixed-line",
                    "allowHorizontalExpansion": True,
                },
                {
                    "operationId": "batch-op-2",
                    "spanId": runs[1]["id"],
                    "pageNum": 2,
                    "expectedText": runs[1]["text"],
                    "expectedTextHash": runs[1]["textHash"],
                    "replacementText": "Two",
                    "mode": "fixed-line",
                    "allowHorizontalExpansion": True,
                },
            ],
        },
    )
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "succeeded", job.get("error") or job
    assert job["mode"] == "batched-text-edit"
    assert len(job["applied"]) == 2
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    with fitz.open(stream=result_bytes, filetype="pdf") as result:
        assert "One" in result[0].get_text()
        assert "Two" in result[1].get_text()

def test_visual_text_edit_is_blocked_when_artwork_overlaps(client):
    uploaded = upload_valid_pdf(client, pdf_bytes=make_artwork_text_pdf_bytes())
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    run = layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    assert run["editModes"] == []
    assert "artwork overlaps" in run["editReason"]

    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "reject-artwork-overlap",
            "operations": [{
                "spanId": run["id"],
                "expectedText": run["text"],
                "replacementText": "Hi",
                "mode": "fixed-line",
            }],
        },
    )
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "failed"
    assert job["errorCode"] == "text_edit_mode_unsupported"


def submit_expanding_text(client, uploaded, replacement, *, expand=True, mode="fixed-line", page_num=None, expected_text="Hello"):
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    run = next(
        run for page in layout["pages"] for block in page["blocks"]
        for line in block["lines"] for run in line["runs"] if run["text"] == expected_text
    )
    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"], "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"], "requestId": f"expand-{expand}-{mode}-{replacement}-{page_num}",
            "operations": [{
                "spanId": run["id"], "expectedText": run["text"], "expectedTextHash": run["textHash"],
                "replacementText": replacement, "mode": mode, "allowHorizontalExpansion": expand, "pageNum": page_num,
            }],
        },
    )
    assert response.status_code == 200
    return wait_for_job(client, response), run


@pytest.mark.parametrize("page_num", [None, 1])
def test_text_job_uses_page_hint_but_preserves_legacy_lookup_and_other_pages(client, monkeypatch, page_num):
    with fitz.open() as document:
        for page_index in range(3):
            page = document.new_page(width=300, height=200)
            page.insert_text((36, 60), "Hello", fontsize=12)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    observed_pages = []
    original_extract = main.extract_text_layout

    def tracked_extract(document_id, page_number=None, **kwargs):
        observed_pages.append(page_number)
        return original_extract(document_id, page_number, **kwargs)

    monkeypatch.setattr(main, "extract_text_layout", tracked_extract)
    job, _ = submit_expanding_text(client, uploaded, "Hi", page_num=page_num)
    assert job["status"] == "succeeded", job.get("error")
    assert observed_pages == [None, page_num]
    assert job["payload"]["operations"][0]["pageNum"] == page_num
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    with fitz.open(stream=source_bytes, filetype="pdf") as source, fitz.open(stream=result_bytes, filetype="pdf") as result:
        assert "Hi" in result[0].get_text()
        assert "Hello" not in result[0].get_text()
        for page_index in (1, 2):
            assert "Hello" in result[page_index].get_text()
            assert source[page_index].get_pixmap().samples == result[page_index].get_pixmap().samples


@pytest.mark.parametrize("page_num", [2, 3])
def test_text_job_does_not_trust_a_wrong_page_hint(client, page_num):
    with fitz.open() as document:
        for page_index in range(2):
            page = document.new_page(width=300, height=200)
            page.insert_text((36, 60), "Hello", fontsize=12)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, _ = submit_expanding_text(client, uploaded, "Hi", page_num=page_num)
    assert job["status"] == "failed"
    if page_num == 2:
        assert job["errorCode"] == "stale_text_span"
    assert not job["resultDocumentId"]
    assert client.get(f"/documents/{uploaded['documentId']}/file").content == source_bytes


@pytest.mark.parametrize("page_num", [0, -1, "not-a-page"])
def test_text_edit_page_hint_has_a_validated_api_type(client, page_num):
    uploaded = upload_valid_pdf(client, pdf_bytes=make_pdf_bytes())
    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"], "contentVersion": uploaded["contentVersion"],
            "layoutVersion": main.TEXT_LAYOUT_VERSION, "requestId": "invalid-page-hint",
            "operations": [{"spanId": "untrusted", "expectedText": "Hello", "replacementText": "Hi", "pageNum": page_num}],
        },
    )
    assert response.status_code == 422
    assert any(error["loc"] == ["body", "operations", 0, "pageNum"] for error in response.json()["detail"])


def test_visual_text_can_expand_into_white_space_without_changing_other_content(client):
    source_bytes = make_white_background_text_pdf_bytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    replacement = "Hello expanded ASCII text"
    refused, _ = submit_expanding_text(client, uploaded, replacement, expand=False)
    assert refused["status"] == "failed"
    assert refused["errorCode"] == "replacement_overflow"
    job, run = submit_expanding_text(client, uploaded, replacement)
    assert job["status"] == "succeeded", job.get("error")
    assert any("extended into verified empty space" in warning for warning in job["warnings"])
    assert client.get(f"/documents/{uploaded['documentId']}/file").content == source_bytes
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    with fitz.open(stream=source_bytes, filetype="pdf") as source, fitz.open(stream=result_bytes, filetype="pdf") as result:
        assert replacement in result[0].get_text()
        assert "Unchanged" in result[0].get_text()
        original = main.get_edit_rect(run, source[0])
        allowed = fitz.Rect(original.x0 - 2, original.y0 - 2, original.x0 + fitz.get_text_length(replacement, fontsize=12) + 2, original.y1 + 2)
        allowed *= fitz.Matrix(2, 2)
        before = source[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        after = result[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        before_samples, after_samples = before.samples, after.samples
        for row in range(before.height):
            start = row * before.stride
            end = start + before.stride
            if allowed.y0 <= row <= allowed.y1:
                left = start + max(0, int(allowed.x0)) * before.n
                right = start + min(before.width, int(allowed.x1) + 1) * before.n
                assert before_samples[start:left] == after_samples[start:left]
                assert before_samples[right:end] == after_samples[right:end]
            else:
                assert before_samples[start:end] == after_samples[start:end]


@pytest.mark.parametrize("barrier", ["text", "artwork", "image", "widget", "annotation", "page-edge", "rotation", "direction", "crop-edge"])
def test_visual_text_expansion_cannot_cover_neighbors_or_leave_page(client, barrier):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_text((36, 60), "Hello", fontsize=12, rotate=90 if barrier == "direction" else 0)
        occupied = fitz.Rect(85, 45, 100, 65)
        if barrier == "text":
            page.insert_text((85, 60), "Neighbor", fontsize=12)
        elif barrier == "artwork":
            page.draw_rect(occupied, fill=(1, 0, 0), color=None)
        elif barrier == "image":
            pixmap = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 2, 2), False)
            pixmap.clear_with(64)
            page.insert_image(occupied, stream=pixmap.tobytes("png"))
        elif barrier == "widget":
            widget = fitz.Widget()
            widget.field_name = "neighbor"
            widget.field_type = fitz.PDF_WIDGET_TYPE_TEXT
            widget.rect = occupied
            page.add_widget(widget)
        elif barrier == "annotation":
            page.add_rect_annot(occupied).update()
        elif barrier == "rotation":
            page.set_rotation(90)
        elif barrier == "crop-edge":
            page.set_cropbox(fitz.Rect(20, 20, 90, 180))
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, _ = submit_expanding_text(client, uploaded, "W" * 100 if barrier == "page-edge" else "Hello expanded ASCII text")
    assert job["status"] == "failed", job
    assert job["errorCode"] == "replacement_overflow", job
    assert not job["resultDocumentId"]
    assert client.get(f"/documents/{uploaded['documentId']}/file").content == source_bytes


def test_text_width_uses_the_font_selected_for_insertion(client, monkeypatch):
    monkeypatch.setattr(main, "select_replacement_font", lambda page, source_name, text, fallback: ReplacementFont(fitz.Font("cour"), {"fontname": "cour"}, source_name, True, "test font"))
    uploaded = upload_valid_pdf(client, pdf_bytes=make_pdf_bytes())
    replacement = "........"
    assert fitz.get_text_length(replacement, fontname="helv", fontsize=12) < fitz.get_text_length("Hello", fontsize=12)
    refused, _ = submit_expanding_text(client, uploaded, replacement, expand=False)
    assert refused["status"] == "failed"
    assert refused["errorCode"] == "replacement_overflow"
    job, _ = submit_expanding_text(client, uploaded, replacement)
    assert job["status"] == "succeeded", job.get("error")


@pytest.mark.parametrize("font_name", ["helv", "hebo", "heit", "hebi", "cour", "cobo", "coit", "cobi", "tiro", "tibo", "tiit", "tibi"])
def test_visual_edit_preserves_standard_font_point_size_and_baseline(client, font_name):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_text((36, 60), "Hello", fontname=font_name, fontsize=13.75)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, run = submit_expanding_text(client, uploaded, "Hi", page_num=1)
    assert job["status"] == "succeeded", job.get("error")
    assert job["textStyle"]["fontSubstituted"] is False
    assert job["textStyle"]["fontSize"] == 13.75
    assert run["fontSize"] == 13.75
    assert run["baselinePdfX"] == 36
    assert run["baselinePdfY"] == 140
    with fitz.open(stream=client.get(f"/documents/{job['resultDocumentId']}/file").content, filetype="pdf") as result:
        span = next(span for block in result[0].get_text("dict")["blocks"] for line in block["lines"] for span in line["spans"] if span["text"] == "Hi")
        assert span["font"] == run["font"]
        assert span["size"] == pytest.approx(13.75)
        assert span["origin"] == pytest.approx((36, 60))


@pytest.mark.parametrize("subset,replacement,substituted", [(False, "Help", False), (True, "Ho", False), (True, "Hip", True)])
def test_embedded_font_reuse_checks_subset_character_coverage(client, subset, replacement, substituted):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_font(fontname="EmbeddedFixture", fontbuffer=fitz.Font("cour").buffer)
        page.insert_text((36, 60), "Hello", fontname="EmbeddedFixture", fontsize=9.25)
        if subset:
            document.subset_fonts()
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, run = submit_expanding_text(client, uploaded, replacement, page_num=1)
    assert job["status"] == "succeeded", job.get("error")
    assert job["textStyle"]["fontSubstituted"] is substituted
    assert job["textStyle"]["fontSize"] == 9.25
    if substituted:
        assert any("已替换为默认字体" in warning for warning in job["warnings"])
        assert "覆盖" in job["textStyle"]["reason"]
    with fitz.open(stream=client.get(f"/documents/{job['resultDocumentId']}/file").content, filetype="pdf") as result:
        span = next(span for block in result[0].get_text("dict")["blocks"] for line in block["lines"] for span in line["spans"] if span["text"] == replacement)
        assert span["size"] == pytest.approx(9.25)
        assert span["origin"] == pytest.approx((36, 60))
        if not substituted:
            assert span["font"] == run["font"]


def test_embedded_font_with_non_direct_cmap_is_reembedded_without_substitution(client):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_font(fontname="EmbeddedFixture", fontfile="C:/Windows/Fonts/cour.ttf")
        page.insert_text((36, 60), "Hello", fontname="EmbeddedFixture", fontsize=12)
        source_bytes = document.tobytes()
    with pikepdf.Pdf.open(io.BytesIO(source_bytes)) as document:
        for resource in document.objects:
            if isinstance(resource, pikepdf.Dictionary) and resource.get("/Type") == pikepdf.Name("/Font") and resource.get("/Subtype") == pikepdf.Name("/Type0"):
                resource["/Encoding"] = pikepdf.Stream(
                    document,
                    b"/CIDInit /ProcSet findresource begin\n"
                    b"12 dict begin\n"
                    b"begincmap\n"
                    b"/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def\n"
                    b"/CMapName /Identity-H def\n"
                    b"/CMapType 1 def\n"
                    b"1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n"
                    b"1 begincidrange\n<0000> <ffff> 0\nendcidrange\n"
                    b"endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n",
                    Type=pikepdf.Name("/CMap"),
                    CMapName=pikepdf.Name("/Identity-H"),
                    CMapType=1,
                )
        output = io.BytesIO()
        document.save(output)
        source_bytes = output.getvalue()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, run = submit_expanding_text(client, uploaded, "Help", page_num=1)
    assert job["status"] == "succeeded", job.get("error")
    assert job["textStyle"]["fontSubstituted"] is False
    assert "Courier" in job["textStyle"]["fontName"]
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    with fitz.open(stream=result_bytes, filetype="pdf") as result:
        span = next(span for block in result[0].get_text("dict")["blocks"] for line in block["lines"] for span in line["spans"] if span["text"] == "Help")
        assert span["font"] == run["font"]
        assert span["size"] == pytest.approx(12)


def test_repeated_visual_edits_reuse_embedded_font_resources(client):
    font_file = Path("C:/Windows/Fonts/cour.ttf")
    if not font_file.is_file():
        pytest.skip("The original Courier New system font is not installed")
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_font(fontname="Fixture", fontfile=str(font_file))
        page.insert_text((36, 60), "Hello", fontname="Fixture", fontsize=12)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    first, _ = submit_expanding_text(client, uploaded, "Hi")
    assert first["status"] == "succeeded", first.get("error") or first
    first_bytes = client.get(f"/documents/{first['resultDocumentId']}/file").content
    assert len(first_bytes) <= len(source_bytes)
    second, _ = submit_expanding_text(client, first["document"], "Hey", expected_text="Hi")
    assert second["status"] == "succeeded", second.get("error") or second
    second_bytes = client.get(f"/documents/{second['resultDocumentId']}/file").content
    assert len(second_bytes) <= len(first_bytes) + 8192
    with pikepdf.Pdf.open(io.BytesIO(second_bytes)) as document:
        assert len(document.pages) == 1
    with fitz.open(stream=second_bytes, filetype="pdf") as document:
        assert "Hey" in document[0].get_text()


def test_unavailable_original_font_is_explicitly_replaced_without_resizing(client):
    with fitz.open() as source:
        page = source.new_page(width=300, height=200)
        page.insert_font(fontname="EmbeddedFixture", fontbuffer=fitz.Font("cour").buffer)
        page.insert_text((36, 60), "Hello", fontname="EmbeddedFixture", fontsize=12)
        source_bytes = source.tobytes()
    with pikepdf.Pdf.open(io.BytesIO(source_bytes)) as document:
        for resource in document.objects:
            if isinstance(resource, pikepdf.Dictionary) and resource.get("/Type") == pikepdf.Name("/FontDescriptor"):
                for key in ("/FontFile", "/FontFile2", "/FontFile3"):
                    if key in resource:
                        del resource[key]
        output = io.BytesIO()
        document.save(output)
    uploaded = upload_valid_pdf(client, pdf_bytes=output.getvalue())
    job, run = submit_expanding_text(client, uploaded, "Hi", page_num=1)
    assert job["status"] == "succeeded", job.get("error")
    assert job["textStyle"]["sourceFont"] == run["font"]
    assert job["textStyle"]["fontSubstituted"] is True
    assert job["textStyle"]["fontSize"] == run["fontSize"]
    assert any("已替换为默认字体" in warning for warning in job["warnings"])


def test_known_original_family_can_use_a_complete_system_font(client):
    font_file = Path("C:/Windows/Fonts/cour.ttf")
    if not font_file.is_file():
        pytest.skip("The original Courier New system font is not installed")
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_font(fontname="Fixture", fontfile=str(font_file))
        page.insert_text((36, 60), "Hello", fontname="Fixture", fontsize=12)
        source_bytes = document.tobytes()
    with pikepdf.Pdf.open(io.BytesIO(source_bytes)) as document:
        for resource in document.objects:
            if isinstance(resource, pikepdf.Dictionary) and resource.get("/Type") == pikepdf.Name("/FontDescriptor"):
                for key in ("/FontFile", "/FontFile2", "/FontFile3"):
                    if key in resource:
                        del resource[key]
        output = io.BytesIO()
        document.save(output)
        source_bytes = output.getvalue()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    replacement = "Help 111"
    job, _ = submit_expanding_text(client, uploaded, replacement, page_num=1)
    assert job["status"] == "succeeded", job.get("error")
    assert job["textStyle"]["fontSubstituted"] is False
    assert "Courier" in job["textStyle"]["fontName"]
    assert job["textStyle"]["fontSize"] == 12
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    assert len(result_bytes) < 100_000
    with fitz.open(stream=result_bytes, filetype="pdf") as result:
        assert replacement in result[0].get_text()


def test_reused_font_resource_does_not_overwrite_existing_page_font(client):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_font(fontname="PdfTextEdit0", fontbuffer=fitz.Font("cour").buffer)
        page.insert_text((36, 120), "Unchanged text", fontname="PdfTextEdit0", fontsize=12)
        page.insert_font(fontname="Fixture", fontbuffer=fitz.Font("cour").buffer)
        page.insert_text((36, 60), "Hello", fontname="Fixture", fontsize=9.25)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, _ = submit_expanding_text(client, uploaded, "Help", page_num=1)
    assert job["status"] == "succeeded", job.get("error")
    assert job["textStyle"]["fontSubstituted"] is False
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    with fitz.open(stream=source_bytes, filetype="pdf") as source, fitz.open(stream=result_bytes, filetype="pdf") as result:
        region = fitz.Rect(25, 100, 180, 140)
        assert source[0].get_text(clip=region) == result[0].get_text(clip=region)
        assert "Unchanged text" in result[0].get_text()
        assert source[0].get_pixmap(clip=region, matrix=fitz.Matrix(2, 2)).samples == result[0].get_pixmap(clip=region, matrix=fitz.Matrix(2, 2)).samples
    assert client.get(f"/documents/{uploaded['documentId']}/file").content == source_bytes


def test_mixed_point_sizes_cannot_be_silently_normalized_in_a_line_edit(client):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_text((36, 60), "Hello", fontsize=12)
        page.insert_text((65, 60), " world", fontsize=8)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    target = next(line["editTarget"] for block in layout["pages"][0]["blocks"] for line in block["lines"] if line.get("editTarget"))
    assert "fixed-line" not in target["editModes"]
    assert "不同字号" in target["editReason"]


def test_native_text_expansion_is_explicitly_rejected(client):
    uploaded = upload_valid_pdf(client, pdf_bytes=make_native_text_pdf_bytes())
    job, _ = submit_expanding_text(client, uploaded, "Hi", mode="native-content-stream")
    assert job["status"] == "failed"
    assert job["errorCode"] == "native_expansion_unsupported"


def test_expansion_uses_glyph_bounds_instead_of_font_line_spacing(client):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_text((36, 45), "Header", fontname="cour", fontsize=12)
        page.insert_text((36, 60), "Hello", fontname="cour", fontsize=12)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, _ = submit_expanding_text(client, uploaded, "Hello expanded ASCII text")
    assert job["status"] == "succeeded", job.get("error")
    with fitz.open(stream=client.get(f"/documents/{job['resultDocumentId']}/file").content, filetype="pdf") as result:
        assert "Header" in result[0].get_text()
        assert "Hello expanded ASCII text" in result[0].get_text()


def test_cjk_expansion_measures_and_embeds_the_same_font(client):
    if not main.resolve_cjk_font_path():
        pytest.skip("A CJK font is required for this integration test")
    uploaded = upload_valid_pdf(client, pdf_bytes=make_pdf_bytes())
    replacement = "中文文字扩宽测试"
    refused, _ = submit_expanding_text(client, uploaded, replacement, expand=False)
    assert refused["status"] == "failed"
    assert refused["errorCode"] == "replacement_overflow"
    job, _ = submit_expanding_text(client, uploaded, replacement)
    assert job["status"] == "succeeded", job.get("error")
    with fitz.open(stream=client.get(f"/documents/{job['resultDocumentId']}/file").content, filetype="pdf") as result:
        assert replacement in result[0].get_text()


def test_expansion_preserves_nonzero_cropbox_coordinates(client):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.insert_text((36, 60), "Hello", fontsize=12)
        page.set_cropbox(fitz.Rect(20, 20, 280, 180))
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    job, _ = submit_expanding_text(client, uploaded, "Hello expanded ASCII text")
    assert job["status"] == "succeeded", job.get("error")
    with fitz.open(stream=client.get(f"/documents/{job['resultDocumentId']}/file").content, filetype="pdf") as result:
        assert result[0].cropbox == fitz.Rect(20, 20, 280, 180)
        assert "Hello expanded ASCII text" in result[0].get_text()


@pytest.mark.parametrize("white_background", [False, True])
def test_visual_replacement_remains_editable_and_does_not_block_neighboring_lines(client, white_background):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        if white_background:
            page.draw_rect(fitz.Rect(0, 45, 300, 66), color=None, fill=(1, 1, 1))
        for text, baseline in (("Above", 42), ("Hello", 60), ("Below", 78)):
            page.insert_text((36, baseline), text, fontsize=12)
        source_bytes = document.tobytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    current = uploaded
    for expected, replacement in (("Hello", "Changed"), ("Changed", "Second"), ("Above", "Upper"), ("Below", "Lower"), ("Second", "Third")):
        job, _ = submit_expanding_text(client, current, replacement, expected_text=expected, page_num=1)
        assert job["status"] == "succeeded", job.get("error")
        current = job["document"]
        layout = client.get(f"/documents/{current['documentId']}/text-layout").json()
        runs = [run for block in layout["pages"][0]["blocks"] for line in block["lines"] for run in line["runs"]]
        assert all("fixed-line" in run["editModes"] for run in runs), [(run["text"], run["editReason"]) for run in runs]
        result_bytes = client.get(f"/documents/{current['documentId']}/file").content
        with fitz.open(stream=result_bytes, filetype="pdf") as result:
            assert replacement in result[0].get_text()
            assert expected not in result[0].get_text()
            assert all(drawing["type"] == "f" and drawing["color"] is None for drawing in result[0].get_drawings())
    assert client.get(f"/documents/{uploaded['documentId']}/file").content == source_bytes


def make_legacy_backend_text_result(client, monkeypatch, *, second_page=False):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        for text, baseline in (("Above", 42), ("Hello", 60), ("Below", 78)):
            page.insert_text((36, baseline), text, fontsize=12)
        if second_page:
            document.new_page(width=400, height=300).insert_text((36, 60), "Other page", fontsize=12)
        uploaded = upload_valid_pdf(client, pdf_bytes=document.tobytes())
    original_draw = fitz.Page.draw_rect

    def legacy_draw(page, rect, **options):
        if options.get("fill") == (1, 1, 1) and options.get("color") is None:
            options["color"] = (1, 1, 1)
        return original_draw(page, rect, **options)

    with monkeypatch.context() as patch:
        patch.setattr(fitz.Page, "draw_rect", legacy_draw)
        job, _ = submit_expanding_text(client, uploaded, "Changed", page_num=1)
        assert job["status"] == "succeeded", job.get("error")
        metadata = main.load_document_metadata(job["resultDocumentId"])
        metadata.pop("_legacyTextEditMaskProof", None)
        main.write_json(main.metadata_key(job["resultDocumentId"]), metadata)
        second, _ = submit_expanding_text(client, job["document"], "Upper", expected_text="Above", page_num=1)
        assert second["status"] == "succeeded", second.get("error")
        metadata = main.load_document_metadata(second["resultDocumentId"])
        metadata.pop("_legacyTextEditMaskProof", None)
        main.write_json(main.metadata_key(second["resultDocumentId"]), metadata)
    return second


def test_legacy_backend_masks_allow_reediting_but_uploaded_white_strokes_stay_blocked(client, monkeypatch):
    legacy = make_legacy_backend_text_result(client, monkeypatch)
    current = legacy["document"]
    legacy_bytes = client.get(f"/documents/{current['documentId']}/file").content
    layout = client.get(f"/documents/{current['documentId']}/text-layout").json()
    assert "_legacyTextEditMasks" not in layout
    runs = [run for block in layout["pages"][0]["blocks"] for line in block["lines"] for run in line["runs"]]
    assert all("fixed-line" in run["editModes"] for run in runs)
    assert "_legacyTextEditMaskProof" not in client.get(f"/documents/{current['documentId']}").json()
    with monkeypatch.context() as patch:
        def reject_history_scan(storage, prefix):
            raise AssertionError("A verified mask must not rescan job history")

        patch.setattr(type(main.get_storage()), "list_keys", reject_history_scan)
        cached = client.get(f"/documents/{current['documentId']}/text-layout").json()
        assert all("fixed-line" in run["editModes"] for block in cached["pages"][0]["blocks"] for line in block["lines"] for run in line["runs"])
    for expected, replacement in (("Changed", "Second"), ("Below", "Lower"), ("Second", "Third")):
        job, _ = submit_expanding_text(client, current, replacement, expected_text=expected, page_num=1)
        assert job["status"] == "succeeded", job.get("error")
        assert "_legacyTextEditMaskProof" not in job["document"]
        current = job["document"]
    imported = upload_valid_pdf(client, pdf_bytes=legacy_bytes)
    uploaded_layout = client.get(f"/documents/{imported['documentId']}/text-layout").json()
    assert any("artwork overlaps" in (run["editReason"] or "") for block in uploaded_layout["pages"][0]["blocks"] for line in block["lines"] for run in line["runs"])
    assert client.get(f"/documents/{legacy['resultDocumentId']}/file").content == legacy_bytes


def test_verified_legacy_masks_are_carried_when_editing_another_page(client, monkeypatch):
    legacy = make_legacy_backend_text_result(client, monkeypatch, second_page=True)
    client.get(f"/documents/{legacy['resultDocumentId']}/text-layout?page=1")
    job, _ = submit_expanding_text(client, legacy["document"], "Different page", expected_text="Other page", page_num=2)
    assert job["status"] == "succeeded", job.get("error")
    with monkeypatch.context() as patch:
        def reject_history_scan(storage, prefix):
            raise AssertionError("Editing another page must retain the verified mask proof")

        patch.setattr(type(main.get_storage()), "list_keys", reject_history_scan)
        layout = client.get(f"/documents/{job['resultDocumentId']}/text-layout?page=1").json()
        assert all("fixed-line" in run["editModes"] for block in layout["pages"][0]["blocks"] for line in block["lines"] for run in line["runs"])


@pytest.mark.parametrize("invalid_provenance", ["missing-job", "failed-job", "result-version", "source-version", "source-text", "duplicate-job", "cache-version", "cached-geometry"])
def test_legacy_mask_exception_requires_verified_unique_completed_job(client, monkeypatch, invalid_provenance):
    legacy = make_legacy_backend_text_result(client, monkeypatch)
    key = main.job_key(legacy["jobId"])
    stored_job = main.read_json(key)
    if invalid_provenance == "missing-job":
        main.get_storage().delete(key)
    elif invalid_provenance == "duplicate-job":
        main.write_json(main.job_key("duplicate-legacy-job"), stored_job)
    elif invalid_provenance == "cached-geometry":
        metadata = main.load_document_metadata(legacy["resultDocumentId"])
        metadata["_legacyTextEditMaskProof"] = {"contentVersion": metadata["contentVersion"], "pages": {"1": [[0, 0, 1, 1]]}}
        main.write_json(main.metadata_key(legacy["resultDocumentId"]), metadata)
    else:
        if invalid_provenance == "failed-job":
            stored_job["status"] = "failed"
        elif invalid_provenance == "result-version":
            stored_job["document"]["contentVersion"] = "changed"
        elif invalid_provenance == "source-version":
            stored_job["payload"]["contentVersion"] = "changed"
        elif invalid_provenance == "source-text":
            stored_job["payload"]["operations"][0]["expectedText"] = "changed"
        elif invalid_provenance == "cache-version":
            client.get(f"/documents/{legacy['resultDocumentId']}/text-layout")
            metadata = main.load_document_metadata(legacy["resultDocumentId"])
            metadata["_legacyTextEditMaskProof"]["contentVersion"] = "changed"
            main.write_json(main.metadata_key(legacy["resultDocumentId"]), metadata)
            stored_job["payload"]["contentVersion"] = "changed"
        main.write_json(key, stored_job)
    layout = client.get(f"/documents/{legacy['resultDocumentId']}/text-layout").json()
    assert any("artwork overlaps" in (run["editReason"] or "") for block in layout["pages"][0]["blocks"] for line in block["lines"] for run in line["runs"])


@pytest.mark.parametrize("overrides", [
    {"fill": (0.99, 0.99, 0.99)}, {"color": (0, 0, 0)},
    {"fill_opacity": 0.5}, {"stroke_opacity": 0.5}, {"width": 2},
    {"level": 1}, {"layer": "optional-mask"}, {"seqno": 999},
])
def test_legacy_mask_whitelist_still_requires_exact_opaque_unscoped_white_rectangle(monkeypatch, overrides):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        rect = fitz.Rect(36, 47, 65, 64)
        page.draw_rect(rect, color=(1, 1, 1), fill=(1, 1, 1))
        drawing = {**page.get_drawings(extended=True)[0], **overrides}
        monkeypatch.setattr(fitz.Page, "get_drawings", lambda source_page, **options: [drawing])
        blockers, error = main._visual_replacement_blockers(page, [rect])
        assert error is None
        assert len(blockers) == 2


def test_visual_text_edit_accepts_plain_white_background_without_changing_other_content(client):
    source_bytes = make_white_background_text_pdf_bytes()
    uploaded = upload_valid_pdf(client, pdf_bytes=source_bytes)
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    run = layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    assert "fixed-line" in run["editModes"], run["editReason"]
    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "replace-on-white-background",
            "operations": [{
                "spanId": run["id"], "expectedText": run["text"],
                "expectedTextHash": run["textHash"], "replacementText": "Hi", "mode": "fixed-line",
            }],
        },
    )
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "succeeded", job.get("error")
    assert job["mode"] == "fixed-line-visual-replacement"
    result_bytes = client.get(f"/documents/{job['resultDocumentId']}/file").content
    with fitz.open(stream=source_bytes, filetype="pdf") as source, fitz.open(stream=result_bytes, filetype="pdf") as result:
        assert "Hi" in result[0].get_text()
        assert "Hello" not in result[0].get_text()
        assert "Unchanged" in result[0].get_text()
        before = source[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        after = result[0].get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        target = main.get_edit_rect(run, source[0])
        target += (-2, -2, 2, 2)
        target *= fitz.Matrix(2, 2)
        assert (before.width, before.height, before.stride) == (after.width, after.height, after.stride)
        before_samples = before.samples
        after_samples = after.samples
        for row in range(before.height):
            row_start = row * before.stride
            row_end = row_start + before.stride
            if target.y0 <= row <= target.y1:
                left_end = row_start + max(0, int(target.x0)) * before.n
                right_start = row_start + min(before.width, int(target.x1) + 1) * before.n
                assert before_samples[row_start:left_end] == after_samples[row_start:left_end]
                assert before_samples[right_start:row_end] == after_samples[right_start:row_end]
            else:
                assert before_samples[row_start:row_end] == after_samples[row_start:row_end]


@pytest.mark.parametrize("options", [
    {"fill": (0.99, 0.99, 0.99)},
    {"opacity": 0.5},
    {"stroke": (0, 0, 0)},
    {"stroke": (1, 1, 1)},
    {"polygon": True},
])
def test_visual_text_edit_keeps_ambiguous_white_backgrounds_blocked(client, options):
    uploaded = upload_valid_pdf(client, pdf_bytes=make_white_background_text_pdf_bytes(**options))
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    run = layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    assert run["editModes"] == []
    assert "artwork overlaps" in run["editReason"]


@pytest.mark.parametrize("overrides", [
    {"level": 1},
    {"layer": "optional-background"},
    {"seqno": 999},
    {"rect": fitz.Rect(0, 0, 10, 10)},
])
def test_white_background_whitelist_requires_unscoped_exact_drawing_match(monkeypatch, overrides):
    with fitz.open() as document:
        page = document.new_page(width=300, height=200)
        page.draw_rect(fitz.Rect(0, 42, 300, 64), color=None, fill=(1, 1, 1))
        drawing = {**page.get_drawings(extended=True)[0], **overrides}
        monkeypatch.setattr(fitz.Page, "get_drawings", lambda source_page, **options: [drawing])
        blockers, error = main._visual_replacement_blockers(page)
        assert error is None
        assert len(blockers) == 1
        assert "artwork overlaps" in blockers[0][1]


def test_cjk_text_uses_configured_font_for_visual_replacement(client, monkeypatch):
    font_path = r"C:\Windows\Fonts\msyh.ttc"
    if not Path(font_path).exists():
        pytest.skip("CJK font fixture is unavailable")
    monkeypatch.setenv("PDF_SERVICE_CJK_FONT", font_path)
    uploaded = upload_valid_pdf(client, pdf_bytes=make_cjk_text_pdf_bytes())
    layout = client.get(f"/documents/{uploaded['documentId']}/text-layout").json()
    run = layout["pages"][0]["blocks"][0]["lines"][0]["runs"][0]
    assert run["text"] == "你好"
    assert "fixed-line" in run["editModes"]
    assert run["editReason"] is None

    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": layout["contentVersion"],
            "layoutVersion": layout["layoutVersion"],
            "requestId": "replace-cjk",
            "operations": [{
                "spanId": run["id"],
                "expectedText": run["text"],
                "replacementText": "世界",
                "mode": "fixed-line",
            }],
        },
    )
    job = wait_for_job(client, response)
    assert job["status"] == "succeeded", job.get("error") or job
    assert job["mode"] == "fixed-line-visual-replacement"
    result = client.get(f"/documents/{job['resultDocumentId']}/text").json()
    assert "世界" in " ".join(span["text"] for page in result["pages"] for span in page["spans"])


def test_text_edit_rejects_stale_content_version(client):
    uploaded = upload_valid_pdf(client)
    response = client.post(
        f"/documents/{uploaded['documentId']}/text-edits",
        json={
            "sourceRevision": uploaded["revision"],
            "contentVersion": "stale",
            "layoutVersion": "text-layout-v1",
            "requestId": "replace-stale",
            "operations": [{
                "spanId": "unknown",
                "expectedText": "Hello",
                "replacementText": "Hi",
            }],
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "stale_content_version"


def test_missing_draft_returns_404(client):
    document_id = upload_pdf(client)["documentId"]

    response = client.get(f"/documents/{document_id}/draft")
    assert response.status_code == 404


def test_draft_lifecycle(client):
    document_id = upload_pdf(client)["documentId"]
    draft = {
        "schemaVersion": 1,
        "edits": {
            "annotations": [{"pageNum": 1}],
            "formFields": [],
            "editAreas": [],
        },
    }

    save_response = client.post(f"/documents/{document_id}/draft", json=draft)
    assert save_response.status_code == 200
    assert save_response.json()["status"] == "saved"
    assert save_response.json()["sourceRevision"] == 1
    assert save_response.json()["draftRevision"] == 1

    get_response = client.get(f"/documents/{document_id}/draft")
    assert get_response.status_code == 200
    body = get_response.json()
    assert body["documentId"] == document_id
    assert body["edits"]["annotations"][0]["pageNum"] == 1

    list_response = client.get(f"/documents/{document_id}/drafts")
    assert list_response.status_code == 200
    list_body = list_response.json()
    assert list_body["documentId"] == document_id
    assert list_body["hasDraft"] is True
    assert list_body["drafts"][0]["id"] == document_id
    assert list_body["drafts"][0]["annotationCount"] == 1
    assert list_body["drafts"][0]["formFieldCount"] == 0


def test_stale_revisions_are_rejected(client):
    document_id = upload_pdf(client)["documentId"]
    first = client.post(
        f"/documents/{document_id}/draft",
        json={"sourceRevision": 1, "edits": {"annotations": []}},
    )
    assert first.status_code == 200
    stale_source = client.post(
        f"/documents/{document_id}/draft",
        json={"sourceRevision": 2, "edits": {"annotations": []}},
    )
    assert stale_source.status_code == 409
    stale_draft = client.post(
        f"/documents/{document_id}/draft",
        json={"sourceRevision": 1, "draftRevision": 99, "edits": {"annotations": []}},
    )
    assert stale_draft.status_code == 409


def test_job_request_id_is_idempotent_and_records_revisions(client):
    document_id = upload_valid_pdf(client)["documentId"]
    payload = {"sourceRevision": 1, "draftRevision": 3, "requestId": "export-1", "edits": {"annotations": []}}
    first = client.post(f"/documents/{document_id}/export", json=payload)
    second = client.post(f"/documents/{document_id}/export", json=payload)
    assert first.status_code == second.status_code == 200
    assert first.json()["jobId"] == second.json()["jobId"]
    assert first.json()["sourceRevision"] == 1
    assert first.json()["draftRevision"] == 3
    assert first.json()["requestId"] == "export-1"


def test_page_operation_uses_shared_async_job_runner_and_is_idempotent(client):
    document = fitz.open()
    for index in range(3):
        page = document.new_page(width=300, height=200)
        page.insert_text((36, 36), f"page-{index + 1}")
    pdf_bytes = document.tobytes()
    document.close()
    upload = client.post(
        "/documents",
        data={"fileName": "pages.pdf"},
        files={"file": ("pages.pdf", pdf_bytes, "application/pdf")},
    )
    assert upload.status_code == 200
    document_id = upload.json()["documentId"]
    payload = {
        "operation": "delete",
        "options": {"startPage": 2, "count": 1},
        "sourceRevision": 1,
        "requestId": "page-op-1",
        "edits": {"annotations": [{"pageNum": 1}, {"pageNum": 2}, {"pageNum": 3}]},
    }
    first = client.post(f"/documents/{document_id}/page-operations", json=payload)
    assert first.status_code == 200
    assert first.json()["kind"] == "page_operation"
    assert first.json()["status"] in {"queued", "running", "succeeded"}
    second = client.post(f"/documents/{document_id}/page-operations", json=payload)
    assert second.status_code == 200
    assert second.json()["jobId"] == first.json()["jobId"]

    job = wait_for_job(client, first)
    assert job["status"] == "succeeded"
    assert job["pageMap"] == [1, None, 2]
    assert job["resultDocumentId"]
    assert job["document"]["readUrl"].endswith(f"/documents/{job['resultDocumentId']}/file")
    assert client.get(f"/documents/{job['resultDocumentId']}/file").status_code == 200


def test_draft_summary_empty_for_document_without_draft(client):
    document_id = upload_pdf(client)["documentId"]

    response = client.get(f"/documents/{document_id}/drafts")
    assert response.status_code == 200
    assert response.json() == {"documentId": document_id, "drafts": [], "hasDraft": False}


def test_delete_draft_is_idempotent(client):
    document_id = upload_pdf(client)["documentId"]
    draft = {"schemaVersion": 1, "edits": {"annotations": [{"pageNum": 1}]}}

    save_response = client.post(f"/documents/{document_id}/draft", json=draft)
    assert save_response.status_code == 200

    delete_response = client.delete(f"/documents/{document_id}/draft")
    assert delete_response.status_code == 200
    assert delete_response.json() == {"documentId": document_id, "status": "deleted"}

    get_response = client.get(f"/documents/{document_id}/draft")
    assert get_response.status_code == 404

    list_response = client.get(f"/documents/{document_id}/drafts")
    assert list_response.status_code == 200
    assert list_response.json()["drafts"] == []

    second_delete_response = client.delete(f"/documents/{document_id}/draft")
    assert second_delete_response.status_code == 200
    assert second_delete_response.json()["status"] == "deleted"


def test_export_job_and_download_url(client):
    document_id = upload_pdf(client)["documentId"]

    export_response = client.post(
        f"/documents/{document_id}/export",
        json={"schemaVersion": 1, "edits": {"annotations": []}},
    )
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    assert "leaseToken" not in job
    assert "deliveryToken" not in job
    exported_document_id = job["exportedDocumentId"]
    assert exported_document_id != document_id
    assert job["downloadUrl"].endswith(f"/documents/{exported_document_id}/file")
    assert job["readUrl"].endswith(f"/documents/{exported_document_id}/file")

    job_response = client.get(f"/jobs/{job['jobId']}")
    assert job_response.status_code == 200
    assert job_response.json()["kind"] == "export"
    assert job_response.json()["exportedDocumentId"] == exported_document_id

    exported_metadata = client.get(f"/documents/{exported_document_id}")
    assert exported_metadata.status_code == 200
    assert exported_metadata.json()["sourceDocumentId"] == document_id

    download_response = client.get(f"/documents/{document_id}/download")
    assert download_response.status_code == 200
    assert download_response.json()["downloadUrl"].endswith(f"/documents/{document_id}/file")


def test_export_applies_edit_area_text(client):
    document_id = upload_valid_pdf(client)["documentId"]
    payload = {
        "schemaVersion": 1,
        "edits": {
            "editAreas": [
                {
                    "pageNum": 1,
                    "pdfX": 40,
                    "pdfY": 60,
                    "pdfW": 160,
                    "pdfH": 40,
                    "text": "Backend export text",
                    "fontSize": 12,
                    "color": "#000000",
                }
            ]
        },
    }

    export_response = client.post(f"/documents/{document_id}/export", json=payload)
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    exported_document_id = job["exportedDocumentId"]

    file_response = client.get(f"/documents/{exported_document_id}/file")
    assert file_response.status_code == 200
    exported = fitz.open(stream=file_response.content, filetype="pdf")
    try:
        text = exported[0].get_text()
        text_blocks = [
            block
            for block in exported[0].get_text("blocks")
            if "Backend export text" in block[4]
        ]
    finally:
        exported.close()
    assert "Backend export text" in text
    assert text_blocks
    x0, y0, x1, y1, *_ = text_blocks[0]
    assert 35 <= x0 <= 45
    assert 95 <= y0 <= 105
    assert x1 <= 210
    assert y1 <= 125


def test_export_uses_original_edit_area_size_for_mask(client):
    document_id = upload_valid_pdf(client)["documentId"]
    payload = {
        "schemaVersion": 1,
        "edits": {
            "editAreas": [
                {
                    "pageNum": 1,
                    "pdfX": 40,
                    "pdfY": 60,
                    "pdfW": 160,
                    "pdfH": 40,
                    "originalPdfX": 40,
                    "originalPdfY": 60,
                    "originalPdfW": 50,
                    "originalPdfH": 20,
                    "text": "Resized edit area",
                    "fontSize": 12,
                }
            ]
        },
    }

    export_response = client.post(f"/documents/{document_id}/export", json=payload)
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    exported_document_id = job["exportedDocumentId"]

    file_response = client.get(f"/documents/{exported_document_id}/file")
    assert file_response.status_code == 200
    exported = fitz.open(stream=file_response.content, filetype="pdf")
    try:
        drawings = exported[0].get_drawings()
    finally:
        exported.close()

    white_fills = [
        drawing["rect"]
        for drawing in drawings
        if drawing.get("type") == "f" and drawing.get("fill") == (1.0, 1.0, 1.0)
    ]
    assert any(
        rect.x0 == 40 and rect.y0 == 120 and rect.x1 == 90 and rect.y1 == 140
        for rect in white_fills
    )
    assert not any(
        rect.x0 == 40 and rect.y0 == 100 and rect.x1 == 200 and rect.y1 == 140
        for rect in white_fills
    )


def test_export_draws_annotations_in_pdf_coordinates(client):
    document_id = upload_valid_pdf(client)["documentId"]
    payload = {
        "edits": {
            "annotations": [
                {
                    "type": "brush",
                    "pageNum": 1,
                    "pointsPdf": [[30, 150], [60, 120]],
                    "sizePdf": 2,
                    "color": "#ff0000",
                },
                {
                    "type": "highlight",
                    "pageNum": 1,
                    "rectPdf": [[80, 150], [120, 150], [80, 130], [120, 130]],
                    "color": "#ffff00",
                    "opacity": 0.4,
                },
                {
                    "type": "underline",
                    "pageNum": 1,
                    "pointsPdf": [[130, 130], [190, 130]],
                    "sizePdf": 1,
                    "color": "#0000ff",
                },
            ]
        },
        "options": {"flatten": True, "preserveForms": False},
    }

    export_response = client.post(f"/documents/{document_id}/export", json=payload)
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    exported_id = job["exportedDocumentId"]
    response = client.get(f"/documents/{exported_id}/file")
    assert response.status_code == 200
    exported = fitz.open(stream=response.content, filetype="pdf")
    try:
        drawings = exported[0].get_drawings()
    finally:
        exported.close()

    assert len(drawings) >= 3
    assert any(drawing.get("fill") == (1.0, 1.0, 0.0) for drawing in drawings)
    assert any(drawing.get("color") == (1.0, 0.0, 0.0) for drawing in drawings)
    assert any(drawing.get("color") == (0.0, 0.0, 1.0) for drawing in drawings)


def test_export_draws_annotations_on_rotated_pages(client):
    document = fitz.open()
    page = document.new_page(width=300, height=200)
    page.set_rotation(90)
    rotated_pdf = document.tobytes()
    document.close()
    upload_response = client.post(
        "/documents",
        data={"fileName": "rotated.pdf"},
        files={"file": ("rotated.pdf", rotated_pdf, "application/pdf")},
    )
    assert upload_response.status_code == 200
    document_id = upload_response.json()["documentId"]
    payload = {
        "edits": {
            "annotations": [{
                "type": "brush", "pageNum": 1,
                "pointsPdf": [[30, 150], [60, 120]], "sizePdf": 2, "color": "#ff0000",
            }]
        },
        "options": {"flatten": True},
    }

    export_response = client.post(f"/documents/{document_id}/export", json=payload)
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    exported_id = job["exportedDocumentId"]
    response = client.get(f"/documents/{exported_id}/file")
    assert response.status_code == 200
    exported = fitz.open(stream=response.content, filetype="pdf")
    try:
        page = exported[0]
        drawings = page.get_drawings()
        line_rects = [drawing["rect"] for drawing in drawings if drawing.get("color") == (1.0, 0.0, 0.0)]
        rotation = page.rotation
    finally:
        exported.close()

    assert rotation == 90
    assert any(rect.x0 <= 30 and rect.x1 >= 60 and rect.y0 <= 50 and rect.y1 >= 80 for rect in line_rects)


def test_export_updates_and_flattens_forms_and_draws_new_fields(client):
    file_name = "forms.pdf"
    upload_response = client.post(
        "/documents",
        data={"fileName": file_name},
        files={"file": (file_name, make_pdf_with_text_widget(), "application/pdf")},
    )
    assert upload_response.status_code == 200
    document_id = upload_response.json()["documentId"]
    payload = {
        "edits": {
            "formFields": [
                {"id": "customer_name", "pageNum": 1, "type": "text", "value": "Updated value", "isNew": False},
                {
                    "id": "new_text", "pageNum": 1, "type": "text", "value": "Added field",
                    "isNew": True, "pdfX": 40, "pdfY": 100, "pdfW": 120, "pdfH": 24,
                    "fontSizePdf": 12, "color": "#000000", "hasBorder": True, "borderColor": "#000000",
                },
                {
                    "id": "new_check", "pageNum": 1, "type": "checkbox", "value": "Yes",
                    "isNew": True, "pdfX": 200, "pdfY": 100, "pdfW": 18, "pdfH": 18,
                    "hasBorder": True, "borderColor": "#000000",
                },
            ]
        },
        "options": {"flatten": True, "preserveForms": False},
    }

    export_response = client.post(f"/documents/{document_id}/export", json=payload)
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    exported_id = job["exportedDocumentId"]
    response = client.get(f"/documents/{exported_id}/file")
    assert response.status_code == 200
    exported = fitz.open(stream=response.content, filetype="pdf")
    try:
        page = exported[0]
        text = page.get_text()
        widgets = list(page.widgets() or [])
        drawings = page.get_drawings()
    finally:
        exported.close()

    assert "Updated value" in text
    assert "Added field" in text
    assert widgets == []
    assert drawings


def test_export_applies_cjk_edit_area_text(client, monkeypatch):
    font_path = find_test_cjk_font()
    if not font_path:
        pytest.skip("No CJK font available in the test environment")
    monkeypatch.setenv(main.CJK_FONT_ENV, font_path)

    document_id = upload_valid_pdf(client)["documentId"]
    cjk_text = "后端中文导出"
    payload = {
        "schemaVersion": 1,
        "edits": {
            "editAreas": [
                {
                    "pageNum": 1,
                    "pdfX": 40,
                    "pdfY": 60,
                    "pdfW": 180,
                    "pdfH": 40,
                    "text": cjk_text,
                    "fontSize": 12,
                    "color": "#000000",
                }
            ]
        },
    }

    export_response = client.post(f"/documents/{document_id}/export", json=payload)
    assert export_response.status_code == 200
    job = wait_for_job(client, export_response)
    assert job["status"] == "succeeded"
    exported_document_id = job["exportedDocumentId"]

    file_response = client.get(f"/documents/{exported_document_id}/file")
    assert file_response.status_code == 200
    exported = fitz.open(stream=file_response.content, filetype="pdf")
    try:
        text = exported[0].get_text()
    finally:
        exported.close()
    assert cjk_text in text


def test_job_records_queued_running_and_succeeded(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    started = threading.Event()
    release = threading.Event()

    def blocking_ocr(pdf_bytes, payload):
        started.set()
        assert release.wait(3)
        return ocr.OCRResult(pdf_bytes=make_pdf_bytes("Recognized text"), result_text="Recognized text")

    monkeypatch.setattr(main, "run_ocr", blocking_ocr)
    response = client.post(f"/documents/{document_id}/ocr", json={"scope": "full"})
    assert response.status_code == 200
    initial = response.json()
    assert initial["status"] == "queued"
    assert initial["startedAt"] is None
    assert started.wait(2)

    running = client.get(f"/jobs/{initial['jobId']}").json()
    assert running["status"] == "running"
    assert running["startedAt"]
    release.set()
    job = wait_for_job(client, initial)
    assert job["status"] == "succeeded"
    assert job["completedAt"]
    assert job["resultText"] == "Recognized text"
    assert job["ocrDocumentId"]
    result_metadata = client.get(f"/documents/{job['ocrDocumentId']}").json()
    assert result_metadata["sourceDocumentId"] == document_id
    assert result_metadata["name"] == "sample-ocr.pdf"
    assert result_metadata["revision"] == 1
    assert result_metadata["contentVersion"]
    assert isinstance(result_metadata["capabilities"], dict)
    ocr_file = client.get(f"/documents/{job['ocrDocumentId']}/file")
    assert ocr_file.status_code == 200
    assert ocr_file.headers["content-type"].startswith("application/pdf")


def test_ocr_job_fails_clearly_without_runtime(client, monkeypatch):
    document_id = upload_pdf(client)["documentId"]
    monkeypatch.setattr(ocr.shutil, "which", lambda _: None)
    monkeypatch.delenv(ocr.OCR_ENGINE_ENV, raising=False)
    response = client.post(f"/documents/{document_id}/ocr", json={"scope": "region", "pageNum": 1})
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "failed"
    assert job["completedAt"]
    assert "No OCR engine is installed" in job["error"]
    assert job["resultText"] is None
    assert job["retryable"] is False


def test_ocr_execution_failure_is_retryable(client, monkeypatch):
    document_id = upload_pdf(client)["documentId"]

    def fail_ocr(pdf_bytes, payload):
        raise ocr.OCRExecutionError("Tesseract region OCR exceeded the 1s timeout.")

    monkeypatch.setattr(main, "run_ocr", fail_ocr)
    response = client.post(f"/documents/{document_id}/ocr", json={"scope": "full"})
    assert response.status_code == 200
    job = wait_for_job(client, response)
    assert job["status"] == "failed"
    assert job["retryable"] is True
    assert "timeout" in job["error"]


def test_ocr_engine_detection_never_returns_success_without_runtime(monkeypatch):
    monkeypatch.setattr(ocr.shutil, "which", lambda _: None)
    monkeypatch.delenv(ocr.OCR_ENGINE_ENV, raising=False)

    with pytest.raises(ocr.OCRRuntimeUnavailable, match="No OCR engine is installed"):
        ocr.run_ocr(b"not a pdf", {"scope": "full"})


def test_rq_backend_enqueues_without_running_in_api_process(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    calls = []

    def fake_enqueue(job_id, base_url):
        calls.append((job_id, base_url))

    monkeypatch.setenv(main.JOB_BACKEND_ENV, "rq")
    monkeypatch.setenv(main.REDIS_URL_ENV, "redis://localhost:6379/0")
    monkeypatch.setattr(main, "enqueue_rq_job", fake_enqueue)
    response = client.post(f"/documents/{document_id}/ocr", json={"scope": "full"})
    assert response.status_code == 200
    job = response.json()
    assert job["status"] == "queued"
    assert calls == [(job["jobId"], "http://testserver")]


def test_enqueue_rq_job_pings_redis_before_enqueue(monkeypatch):
    calls = []

    class FakeConnection:
        def ping(self):
            calls.append("ping")

    class FakeRedis:
        @staticmethod
        def from_url(url):
            calls.append(("connect", url))
            return FakeConnection()

    class FakeRedisModule:
        Redis = FakeRedis

    class FakeQueue:
        def __init__(self, *, name, connection):
            calls.append(("queue", name, connection.__class__.__name__))

        def enqueue(self, *args, **kwargs):
            calls.append(("enqueue", args, kwargs))

    class FakeRQ:
        Queue = FakeQueue

    monkeypatch.setenv(main.REDIS_URL_ENV, "redis://localhost:6379/0")
    monkeypatch.setattr(main, "get_rq_dependencies", lambda: (FakeRQ, FakeRedisModule))

    main.enqueue_rq_job("job-1", "http://testserver")

    assert calls[0] == ("connect", "redis://localhost:6379/0")
    assert calls[1] == "ping"
    assert calls[-1][0] == "enqueue"


def test_rq_delivery_carries_current_delivery_generation(monkeypatch):
    job_id = "delivery-generation-job"
    token = "delivery-generation-token"
    main.write_json(
        main.job_key(job_id),
        {"id": job_id, "jobId": job_id, "deliveryToken": token},
    )
    calls = []

    class FakeConnection:
        def ping(self):
            pass

    class FakeRedis:
        @staticmethod
        def from_url(url):
            return FakeConnection()

    class FakeRedisModule:
        Redis = FakeRedis

    class FakeQueue:
        def __init__(self, *, name, connection):
            pass

        def enqueue(self, *args, **kwargs):
            calls.append((args, kwargs))

    class FakeRQ:
        Queue = FakeQueue

    monkeypatch.setenv(main.REDIS_URL_ENV, "redis://localhost:6379/0")
    monkeypatch.setattr(main, "get_rq_dependencies", lambda: (FakeRQ, FakeRedisModule))

    main.enqueue_rq_job(job_id, "http://testserver")

    assert calls == [
        (
            ("app.main.run_queued_job", job_id, "http://testserver", token),
            {"job_id": job_id},
        )
    ]


def test_delayed_delivery_generation_cannot_run_after_request_retry(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    request_id = "delivery-generation-request"
    monkeypatch.setenv(main.JOB_BACKEND_ENV, "rq")
    monkeypatch.setenv(main.REDIS_URL_ENV, "redis://localhost:6379/0")
    deliveries = []
    monkeypatch.setattr(
        main,
        "enqueue_rq_job",
        lambda job_id, base_url: deliveries.append((job_id, base_url)),
    )

    first_response = client.post(
        f"/documents/{document_id}/ocr",
        json={"scope": "full", "requestId": request_id},
    )
    assert first_response.status_code == 200
    job_id = first_response.json()["jobId"]
    old_token = main.read_json(main.job_key(job_id))["deliveryToken"]

    # Simulate stale reconciliation, then let the same requestId explicitly
    # requeue the durable job with a fresh delivery generation.
    retried = main.read_json(main.job_key(job_id))
    retried.update(status="failed", stale=True, retryable=True, leaseToken=None)
    main.write_json(main.job_key(job_id), retried)
    second_response = client.post(
        f"/documents/{document_id}/ocr",
        json={"scope": "full", "requestId": request_id},
    )
    assert second_response.status_code == 200
    assert second_response.json()["status"] == "queued"
    new_token = main.read_json(main.job_key(job_id))["deliveryToken"]
    assert new_token != old_token

    calls = []

    def fake_ocr(pdf_bytes, payload):
        calls.append("executed")
        return ocr.OCRResult(None, "recognized")

    monkeypatch.setattr(main, "run_ocr", fake_ocr)

    # The stale queue item from the previous attempt is ignored before it can
    # claim the queued job or reconcile any result document.
    main.run_queued_job(job_id, "http://testserver", old_token)
    assert calls == []
    assert client.get(f"/jobs/{job_id}").json()["status"] == "queued"

    # The delivery carrying the current generation remains authorized.
    main.run_queued_job(job_id, "http://testserver", new_token)
    assert calls == ["executed"]
    assert client.get(f"/jobs/{job_id}").json()["status"] == "succeeded"


def test_worker_redelivery_reconciles_existing_result_document(client):
    source = upload_valid_pdf(client)
    result = upload_valid_pdf(client, "result.pdf")
    job_id = "redelivered-job"
    main.write_json(
        main.job_key(job_id),
        {
            "id": job_id,
            "jobId": job_id,
            "documentId": source["documentId"],
            "kind": "export",
            "status": "running",
            "createdAt": main.now_iso(),
            "startedAt": main.now_iso(),
            "completedAt": None,
            "error": None,
            "payload": {},
            "resultDocumentId": result["documentId"],
        },
    )

    main.run_queued_job(job_id, "http://testserver")

    persisted = client.get(f"/jobs/{job_id}").json()
    assert persisted["status"] == "succeeded"
    assert persisted["resultDocumentId"] == result["documentId"]


def test_rq_backend_missing_configuration_persists_failure(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    monkeypatch.setenv(main.JOB_BACKEND_ENV, "rq")
    monkeypatch.delenv(main.REDIS_URL_ENV, raising=False)
    response = client.post(f"/documents/{document_id}/ocr", json={"scope": "full"})
    assert response.status_code == 200
    job = response.json()
    assert job["status"] == "failed"
    assert main.REDIS_URL_ENV in job["error"]


def test_retryable_queue_failure_can_requeue_same_request_id(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    request_id = "retryable-queue-request"
    monkeypatch.setenv(main.JOB_BACKEND_ENV, "rq")
    monkeypatch.delenv(main.REDIS_URL_ENV, raising=False)

    first_response = client.post(
        f"/documents/{document_id}/ocr",
        json={"scope": "full", "requestId": request_id},
    )
    assert first_response.status_code == 200
    first = first_response.json()
    assert first["status"] == "failed"
    assert first["retryable"] is True

    calls = []

    def fake_enqueue(job_id, base_url):
        calls.append((job_id, base_url))

    monkeypatch.setenv(main.REDIS_URL_ENV, "redis://localhost:6379/0")
    monkeypatch.setattr(main, "enqueue_rq_job", fake_enqueue)
    second_response = client.post(
        f"/documents/{document_id}/ocr",
        json={"scope": "full", "requestId": request_id},
    )
    assert second_response.status_code == 200
    second = second_response.json()
    assert second["status"] == "queued"
    assert second["jobId"] == first["jobId"]
    assert calls == [(first["jobId"], "http://testserver")]


def test_stale_retryable_job_can_requeue_same_request_id(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    job_id = "stale-retry-job"
    request_id = "stale-retry-request"
    _write_test_job(
        job_id,
        document_id,
        status="failed",
        requestId=request_id,
        stale=True,
        retryable=True,
    )
    monkeypatch.setenv(main.JOB_BACKEND_ENV, "rq")
    monkeypatch.setenv(main.REDIS_URL_ENV, "redis://localhost:6379/0")
    calls = []
    monkeypatch.setattr(main, "enqueue_rq_job", lambda job, base: calls.append((job, base)))

    response = client.post(
        f"/documents/{document_id}/ocr",
        json={"scope": "full", "requestId": request_id},
    )
    assert response.status_code == 200
    job = response.json()
    assert job["jobId"] == job_id
    assert job["status"] == "queued"
    assert job["stale"] is None
    assert job["retryable"] is None
    assert calls == [(job_id, "http://testserver")]


def test_duplicate_running_delivery_does_not_execute_twice(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    job_id = "duplicate-running-job"
    _write_test_job(job_id, document_id, status="running")

    def should_not_run(*args, **kwargs):
        raise AssertionError("duplicate delivery executed a running job")

    monkeypatch.setattr(main, "run_ocr", should_not_run)
    main.run_queued_job(job_id, "http://testserver")

    persisted = client.get(f"/jobs/{job_id}").json()
    assert persisted["status"] == "running"


def test_unknown_job_backend_persists_failure(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    monkeypatch.setenv(main.JOB_BACKEND_ENV, "not-a-backend")
    response = client.post(f"/documents/{document_id}/ocr", json={"scope": "full"})
    assert response.status_code == 200
    job = response.json()
    assert job["status"] == "failed"
    assert "Unsupported" in job["error"]


def _write_test_job(job_id, document_id, *, status="queued", **overrides):
    now = datetime.now(timezone.utc)
    job = {
        "id": job_id,
        "jobId": job_id,
        "documentId": document_id,
        "kind": "ocr",
        "status": status,
        "createdAt": (now - timedelta(seconds=120)).isoformat(),
        "startedAt": (now - timedelta(seconds=120)).isoformat() if status == "running" else None,
        "heartbeatAt": None,
        "completedAt": None,
        "error": None,
        "payload": {},
        "retryable": None,
        "resultDocumentId": None,
    }
    job.update(overrides)
    main.write_json(main.job_key(job_id), job)
    return job


def test_stale_timeout_is_disabled_by_default(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    monkeypatch.delenv(main.JOB_STALE_SECONDS_ENV, raising=False)
    _write_test_job("stale-disabled", document_id)

    response = client.get("/jobs/stale-disabled")
    assert response.status_code == 200
    assert response.json()["status"] == "queued"
    assert response.json().get("retryable") is None


def test_stale_queued_job_is_failed_and_retryable(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    monkeypatch.setenv(main.JOB_STALE_SECONDS_ENV, "30")
    _write_test_job("stale-queued", document_id)

    response = client.get("/jobs/stale-queued")
    assert response.status_code == 200
    job = response.json()
    assert job["status"] == "failed"
    assert job["retryable"] is True
    assert job["stale"] is True
    assert "without a worker heartbeat" in job["error"]

    # The reconciliation is idempotent and does not change the terminal job.
    second = client.get("/jobs/stale-queued").json()
    assert second["status"] == "failed"
    assert second["completedAt"] == job["completedAt"]


def test_running_job_heartbeat_prevents_false_stale_failure(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    monkeypatch.setenv(main.JOB_STALE_SECONDS_ENV, "30")
    now = datetime.now(timezone.utc)
    _write_test_job(
        "long-ocr",
        document_id,
        status="running",
        startedAt=(now - timedelta(minutes=10)).isoformat(),
        heartbeatAt=now.isoformat(),
    )

    response = client.get("/jobs/long-ocr")
    assert response.status_code == 200
    job = response.json()
    assert job["status"] == "running"
    assert job.get("retryable") is None


def test_delayed_worker_does_not_execute_stale_job(client, monkeypatch):
    document_id = upload_valid_pdf(client)["documentId"]
    monkeypatch.setenv(main.JOB_STALE_SECONDS_ENV, "30")
    _write_test_job("stale-delivery", document_id, status="failed", stale=True, retryable=True)

    def should_not_run(*args, **kwargs):
        raise AssertionError("stale job was executed")

    monkeypatch.setattr(main, "run_ocr", should_not_run)
    main.run_queued_job("stale-delivery", "http://testserver")

    job = client.get("/jobs/stale-delivery").json()
    assert job["status"] == "failed"
    assert job["stale"] is True
    assert job["retryable"] is True


def test_stale_worker_cannot_overwrite_retried_state(client, monkeypatch):
    """A worker that loses its lease must not publish a late success/failure."""
    document_id = upload_pdf(client)["documentId"]
    monkeypatch.setenv(main.JOB_STALE_SECONDS_ENV, "0.01")
    job_id = "stale-worker-cas"
    _write_test_job(job_id, document_id)
    started = threading.Event()
    release = threading.Event()

    def slow_ocr(pdf_bytes, payload):
        started.set()
        assert release.wait(3)
        return ocr.OCRResult(None, "late result")

    monkeypatch.setattr(main, "run_ocr", slow_ocr)
    worker = threading.Thread(target=main.run_queued_job, args=(job_id, "http://testserver"))
    worker.start()
    assert started.wait(3)
    # Let the short lease expire, then reconcile it from the polling path.
    time.sleep(0.05)
    stale = client.get(f"/jobs/{job_id}").json()
    assert stale["status"] == "failed"
    assert stale["stale"] is True
    assert stale["retryable"] is True

    release.set()
    worker.join(3)
    assert not worker.is_alive()
    final = client.get(f"/jobs/{job_id}").json()
    assert final["status"] == "failed"
    assert final["stale"] is True
    assert final["retryable"] is True
    assert final.get("resultText") is None


def test_invalid_stale_timeout_is_disabled(monkeypatch):
    monkeypatch.setenv(main.JOB_STALE_SECONDS_ENV, "not-a-duration")
    assert main.configured_job_stale_seconds() is None
    monkeypatch.setenv(main.JOB_STALE_SECONDS_ENV, "0")
    assert main.configured_job_stale_seconds() is None


def test_region_ocr_job(client, monkeypatch):
    document_id = upload_pdf(client)["documentId"]
    payload = {
        "scope": "region",
        "pageNum": 1,
        "rectPdf": {"x1": 0, "y1": 0, "x2": 100, "y2": 100},
    }

    monkeypatch.setattr(main, "run_ocr", lambda pdf_bytes, payload: ocr.OCRResult(None, "recognized region"))
    ocr_response = client.post(f"/documents/{document_id}/ocr", json=payload)
    assert ocr_response.status_code == 200
    job = wait_for_job(client, ocr_response)
    assert job["kind"] == "ocr"
    assert job["status"] == "succeeded"
    assert job["resultText"] == "recognized region"


def test_ocr_engine_selection_respects_scope_and_configuration(monkeypatch):
    monkeypatch.delenv(ocr.OCR_ENGINE_ENV, raising=False)
    monkeypatch.setattr(
        ocr.shutil,
        "which",
        lambda name: {"ocrmypdf": "/bin/ocrmypdf", "tesseract": "/bin/tesseract"}.get(name),
    )
    assert ocr._configured_engine("full") == ("ocrmypdf", "/bin/ocrmypdf")
    assert ocr._configured_engine("region") == ("tesseract", "/bin/tesseract")

    monkeypatch.setenv(ocr.OCR_ENGINE_ENV, "ocrmypdf")
    with pytest.raises(ocr.OCRRuntimeUnavailable, match="full-document OCR only"):
        ocr._configured_engine("region")


def test_region_ocr_converts_pdf_coordinates_and_clips_to_page(monkeypatch):
    captured = {}
    monkeypatch.setenv(ocr.OCR_ENGINE_ENV, "tesseract")
    monkeypatch.setattr(ocr.shutil, "which", lambda name: "/bin/tesseract" if name == "tesseract" else None)

    def capture_render(page, image_path, *, clip=None):
        captured["clip"] = clip

    def capture_run(command, *, timeout, description):
        captured["command"] = command
        captured["timeout"] = timeout
        return ocr.subprocess.CompletedProcess(command, 0, stdout=b"region text", stderr=b"")

    monkeypatch.setattr(ocr, "_render_page", capture_render)
    monkeypatch.setattr(ocr, "_run", capture_run)
    result = ocr.run_ocr(
        make_pdf_bytes(),
        {
            "scope": "region",
            "pageNum": 1,
            # PDF user-space origin is at bottom-left; PyMuPDF page space is
            # top-left, so this maps to x=10..110 and y=80..180 on the
            # 300x200 fixture page.
            "rectPdf": {"x1": 10, "y1": 20, "x2": 110, "y2": 120},
        },
    )

    assert result.pdf_bytes is None
    assert result.result_text == "region text"
    assert captured["clip"] == fitz.Rect(10, 80, 110, 180)
    assert captured["timeout"] == ocr._timeout_seconds()
