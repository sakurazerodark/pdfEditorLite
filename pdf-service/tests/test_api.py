import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import main  # noqa: E402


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


def test_health(client):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_openapi_exposes_frontend_contract(client):
    response = client.get("/openapi.json")
    assert response.status_code == 200
    schema = response.json()

    assert schema["info"]["version"] == "0.2.0"
    assert schema["paths"]["/documents"]["post"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/DocumentMetadata")
    assert schema["paths"]["/documents/{document_id}/draft"]["post"]["requestBody"]["content"]["application/json"]["schema"]["$ref"].endswith("/DraftPayload")
    assert schema["paths"]["/documents/{document_id}/drafts"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/DraftListResponse")
    assert schema["paths"]["/jobs/{job_id}"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]["$ref"].endswith("/JobResponse")


def test_document_lifecycle(client):
    upload = upload_pdf(client)
    document_id = upload["documentId"]
    assert upload["id"] == document_id
    assert upload["readUrl"].endswith(f"/documents/{document_id}/file")

    metadata = client.get(f"/documents/{document_id}")
    assert metadata.status_code == 200
    assert metadata.json()["downloadUrl"].endswith(f"/documents/{document_id}/file")

    file_response = client.get(f"/documents/{document_id}/file")
    assert file_response.status_code == 200
    assert file_response.headers["content-type"].startswith("application/pdf")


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
    job = export_response.json()
    assert job["status"] == "succeeded"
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


def test_region_ocr_job(client):
    document_id = upload_pdf(client)["documentId"]
    payload = {
        "scope": "region",
        "pageNum": 1,
        "rectPdf": {"x1": 0, "y1": 0, "x2": 100, "y2": 100},
    }

    ocr_response = client.post(f"/documents/{document_id}/ocr", json=payload)
    assert ocr_response.status_code == 200
    job = ocr_response.json()
    assert job["kind"] == "ocr"
    assert job["status"] == "succeeded"
    assert "resultText" in job
