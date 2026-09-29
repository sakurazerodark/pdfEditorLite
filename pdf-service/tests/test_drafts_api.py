import json
import sys
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.drafts_api import create_drafts_router  # noqa: E402
from app.storage import LocalFileStorage  # noqa: E402


def create_client(tmp_path):
    storage = LocalFileStorage({
        "documents": tmp_path / "documents",
        "drafts": tmp_path / "drafts",
        "jobs": tmp_path / "jobs",
    })
    app = FastAPI()
    app.include_router(create_drafts_router(lambda: storage))
    return TestClient(app), storage


def save_draft(storage, document_id, *, name, timestamp, annotations=0):
    storage.put(
        f"documents/{document_id}.json",
        json.dumps({"name": name}).encode(),
        content_type="application/json",
    )
    edit_payload = {
        "schemaVersion": 1,
        "id": "private-payload-id",
        "name": name,
        "timestamp": timestamp,
        "edits": {
            "annotations": [{"secretText": "must not leak"} for _ in range(annotations)],
            "formFields": [{"value": "private form content"}],
            "editAreas": [],
        },
        "bytes": "PDF-BYTES-ARE-NOT-DRAFT-SUMMARIES",
    }
    storage.put(f"drafts/{document_id}.json", json.dumps(edit_payload).encode(), content_type="application/json")


def test_cross_document_draft_list_returns_safe_summaries_and_supports_search_and_pages(tmp_path):
    client, storage = create_client(tmp_path)
    save_draft(storage, "doc-a", name="Alpha Contract.pdf", timestamp=1000, annotations=2)
    save_draft(storage, "doc-b", name="Beta Report.pdf", timestamp=3000)
    save_draft(storage, "doc-c", name="Alpha Invoice.pdf", timestamp=2000)

    first_page = client.get("/drafts", params={"limit": 2, "offset": 0})
    assert first_page.status_code == 200
    body = first_page.json()
    assert body["total"] == 3
    assert body["hasMore"] is True
    assert [item["documentId"] for item in body["drafts"]] == ["doc-b", "doc-c"]
    assert body["drafts"][1]["name"] == "Alpha Invoice.pdf"
    assert body["drafts"][1]["annotationCount"] == 0
    assert body["drafts"][1]["formFieldCount"] == 1
    assert "edits" not in body["drafts"][1]
    assert "bytes" not in body["drafts"][1]
    assert "secretText" not in first_page.text
    assert "PDF-BYTES" not in first_page.text
    alpha = client.get("/drafts", params={"q": "Alpha Contract"}).json()["drafts"][0]
    assert alpha["annotationCount"] == 2

    second_page = client.get("/drafts", params={"limit": 2, "offset": 2})
    assert second_page.json()["hasMore"] is False
    assert len(second_page.json()["drafts"]) == 1

    search = client.get("/drafts", params={"q": "alpha"})
    assert search.status_code == 200
    assert search.json()["total"] == 2
    assert {item["documentId"] for item in search.json()["drafts"]} == {"doc-a", "doc-c"}


def test_single_delete_is_idempotent_and_bulk_delete_deduplicates_ids(tmp_path):
    client, storage = create_client(tmp_path)
    save_draft(storage, "doc-a", name="A.pdf", timestamp=1000)
    save_draft(storage, "doc-b", name="B.pdf", timestamp=2000)

    deleted = client.delete("/drafts/doc-a")
    assert deleted.status_code == 200
    assert deleted.json() == {"documentId": "doc-a", "status": "deleted"}
    assert client.delete("/drafts/doc-a").status_code == 200

    bulk = client.post("/drafts/bulk-delete", json={"documentIds": ["doc-b", "doc-b", "missing"]})
    assert bulk.status_code == 200
    assert bulk.json() == {"deletedDocumentIds": ["doc-b"], "deletedCount": 1}
    assert client.get("/drafts").json()["total"] == 0


def test_bulk_delete_rejects_path_like_ids_and_listing_caps_page_size(tmp_path):
    client, _ = create_client(tmp_path)
    invalid = client.post("/drafts/bulk-delete", json={"documentIds": ["../outside"]})
    assert invalid.status_code == 400
    too_large = client.get("/drafts", params={"limit": 1000})
    assert too_large.status_code == 422
