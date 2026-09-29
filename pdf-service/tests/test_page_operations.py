import json
from pathlib import Path

import fitz
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app.page_operations import apply_page_operation, create_page_operations_router, map_edit_metadata
from app.storage import LocalFileStorage


def make_pdf(page_sizes=((200, 300), (300, 200), (250, 350), (350, 250))):
    document = fitz.open()
    for index, (width, height) in enumerate(page_sizes, start=1):
        page = document.new_page(width=width, height=height)
        page.insert_text((24, 40), f"page-{index}")
    data = document.tobytes()
    document.close()
    return data


def open_pdf(data):
    return fitz.open(stream=data, filetype="pdf")


def test_insert_delete_rotate_and_reorder_preserve_expected_page_maps():
    source = make_pdf()

    inserted = apply_page_operation(source, "insert", {"afterPage": 1, "count": 2, "size": "auto"})
    inserted_pdf = open_pdf(inserted["documentBytes"])
    assert inserted_pdf.page_count == 6
    assert inserted["pageMap"] == [1, 4, 5, 6]
    assert (inserted_pdf[1].rect.width, inserted_pdf[1].rect.height) == (200, 300)
    inserted_pdf.close()

    deleted = apply_page_operation(source, "delete", {"startPage": 2, "count": 2})
    deleted_pdf = open_pdf(deleted["documentBytes"])
    assert deleted_pdf.page_count == 2
    assert deleted["pageMap"] == [1, None, None, 2]
    deleted_pdf.close()

    rotated = apply_page_operation(source, "rotate", {"pageNum": 3, "degrees": 90})
    rotated_pdf = open_pdf(rotated["documentBytes"])
    assert rotated_pdf[2].rotation == 90
    assert rotated["pageMap"] == [1, 2, 3, 4]
    rotated_pdf.close()

    reordered = apply_page_operation(source, "reorder", {"order": [2, 0, 3, 1]})
    reordered_pdf = open_pdf(reordered["documentBytes"])
    assert reordered["pageMap"] == [2, 4, 1, 3]
    assert [page.get_text().strip() for page in reordered_pdf] == ["page-3", "page-1", "page-4", "page-2"]
    reordered_pdf.close()


def test_merge_and_split_return_independent_outputs_and_page_maps():
    merged = apply_page_operation(make_pdf(((210, 297), (297, 210))), "merge", additional_sources=[make_pdf(((400, 500),))])
    merged_pdf = open_pdf(merged["documentBytes"])
    assert merged_pdf.page_count == 3
    assert merged["pageMap"] == [1, 2]
    merged_pdf.close()

    split = apply_page_operation(make_pdf(), "split", {"startPage": 2, "count": 2})
    remaining_pdf = open_pdf(split["documentBytes"])
    extracted_pdf = open_pdf(split["splitDocumentBytes"])
    assert remaining_pdf.page_count == 2
    assert extracted_pdf.page_count == 2
    assert split["pageMap"] == [1, None, None, 2]
    assert split["splitPageMap"] == [None, 1, 2, None]
    assert [page.get_text().strip() for page in remaining_pdf] == ["page-1", "page-4"]
    assert [page.get_text().strip() for page in extracted_pdf] == ["page-2", "page-3"]
    remaining_pdf.close()
    extracted_pdf.close()


def test_edit_metadata_remapping_drops_deleted_pages():
    edits = {
        "annotations": [{"pageNum": 1}, {"pageNum": 2}, {"pageNum": 4}],
        "formFields": [{"pageNum": 3, "value": "yes"}],
        "editAreas": [{"pageNum": 4, "text": "updated"}],
    }
    assert map_edit_metadata(edits, [1, None, None, 2]) == {
        "annotations": [{"pageNum": 1}, {"pageNum": 2}],
        "formFields": [],
        "editAreas": [{"pageNum": 2, "text": "updated"}],
    }


def test_router_persists_result_document_job_and_mapped_draft(tmp_path: Path):
    storage = LocalFileStorage({name: tmp_path / name for name in ("documents", "drafts", "jobs")})
    source_bytes = make_pdf()
    source_id = "source-doc"
    storage.put(f"documents/{source_id}.pdf", source_bytes, content_type="application/pdf")
    source_metadata = {"id": source_id, "documentId": source_id, "name": "source.pdf"}
    storage.put(f"documents/{source_id}.json", json.dumps(source_metadata).encode("utf-8"))

    def load_metadata(document_id):
        key = f"documents/{document_id}.json"
        if not storage.exists(key) or not storage.exists(f"documents/{document_id}.pdf"):
            raise HTTPException(status_code=404, detail="Document not found")
        return json.loads(storage.read(key).decode("utf-8"))

    app = FastAPI()
    app.include_router(create_page_operations_router(
        get_storage=lambda: storage,
        load_document_metadata=load_metadata,
        public_url=lambda request, path: str(request.base_url).rstrip("/") + path,
    ))

    response = TestClient(app).post(
        f"/documents/{source_id}/page-operations",
        json={
            "operation": "delete",
            "options": {"startPage": 2, "count": 1},
            "edits": {
                "annotations": [{"pageNum": 1}, {"pageNum": 2}, {"pageNum": 4}],
                "formFields": [],
                "editAreas": [],
            },
        },
    )
    assert response.status_code == 200, response.text
    job = response.json()
    assert job["status"] == "succeeded"
    assert job["pageMap"] == [1, None, 2, 3]
    assert storage.exists(f"documents/{job['resultDocumentId']}.pdf")
    saved_draft = json.loads(storage.read(f"drafts/{job['resultDocumentId']}.json"))
    assert saved_draft["edits"]["annotations"] == [{"pageNum": 1}, {"pageNum": 3}]
