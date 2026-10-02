import json
from pathlib import Path

import fitz
import pytest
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


def make_mixed_geometry_pdf():
    document = fitz.open()
    first = document.new_page(width=400, height=600)
    first.set_cropbox(fitz.Rect(50, 70, 350, 520))
    first.set_rotation(90)
    first.insert_text((80, 100), "rotated-crop")
    second = document.new_page(width=612, height=792)
    second.set_cropbox(fitz.Rect(20, 30, 580, 740))
    second.insert_text((40, 60), "letter-crop")
    data = document.tobytes()
    document.close()
    return data


def make_widget_pdf(field_name: str, field_type: int, value: str, *, pages: int = 1):
    document = fitz.open()
    for index in range(pages):
        page = document.new_page(width=300, height=200)
        widget = fitz.Widget()
        widget.field_name = f"{field_name}_{index + 1}" if pages > 1 else field_name
        widget.field_type = field_type
        widget.rect = fitz.Rect(20, 20, 140, 45)
        widget.field_value = value
        page.add_widget(widget)
    data = document.tobytes()
    document.close()
    return data


def page_widget_values(document):
    return [
        (widget.field_name, widget.field_type, widget.field_value)
        for page in document
        for widget in (page.widgets() or [])
    ]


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


def test_rotate_preserves_cropbox_and_mediabox_geometry():
    source = make_mixed_geometry_pdf()
    original = open_pdf(source)
    first = original[0]
    original_cropbox = first.cropbox
    original_mediabox = first.mediabox
    original.close()

    rotated = apply_page_operation(source, "rotate", {"pageNum": 1, "degrees": 270})
    rotated_pdf = open_pdf(rotated["documentBytes"])
    try:
        page = rotated_pdf[0]
        assert page.rotation == 0  # 90 + 270 wraps to a full turn.
        assert page.cropbox == original_cropbox
        assert page.mediabox == original_mediabox
    finally:
        rotated_pdf.close()


def test_merge_preserves_mixed_page_geometry_and_additional_page_map():
    source = make_mixed_geometry_pdf()
    additional = make_mixed_geometry_pdf()
    source_pdf = open_pdf(source)
    additional_pdf = open_pdf(additional)
    expected_geometry = [
        (page.cropbox, page.mediabox, page.rotation)
        for document in (source_pdf, additional_pdf)
        for page in document
    ]
    source_pdf.close()
    additional_pdf.close()

    merged = apply_page_operation(source, "merge", additional_sources=[additional])
    assert merged["pageMap"] == [1, 2]
    assert merged["additionalPageMaps"] == [[3, 4]]
    merged_pdf = open_pdf(merged["documentBytes"])
    try:
        actual_geometry = [
            (page.cropbox, page.mediabox, page.rotation)
            for page in merged_pdf
        ]
    finally:
        merged_pdf.close()
    assert actual_geometry == expected_geometry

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


def test_merge_and_split_preserve_acroform_widgets_and_merge_maps():
    source = make_widget_pdf("source", fitz.PDF_WIDGET_TYPE_TEXT, "source", pages=2)
    additional = make_widget_pdf("extra", fitz.PDF_WIDGET_TYPE_CHECKBOX, "Yes")

    merged = apply_page_operation(source, "merge", additional_sources=[additional])
    assert merged["pageMap"] == [1, 2]
    assert merged["additionalPageMaps"] == [[3]]
    merged_pdf = open_pdf(merged["documentBytes"])
    try:
        values = page_widget_values(merged_pdf)
    finally:
        merged_pdf.close()
    assert [(name, value) for name, _type, value in values] == [
        ("source_1", "source"),
        ("source_2", "source"),
        ("extra", "Yes"),
    ]

    split = apply_page_operation(source, "split", {"startPage": 1, "count": 1})
    remaining_pdf = open_pdf(split["documentBytes"])
    extracted_pdf = open_pdf(split["splitDocumentBytes"])
    try:
        assert page_widget_values(remaining_pdf) == [
            ("source_2", fitz.PDF_WIDGET_TYPE_TEXT, "source")
        ]
        assert page_widget_values(extracted_pdf) == [
            ("source_1", fitz.PDF_WIDGET_TYPE_TEXT, "source")
        ]
    finally:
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


def test_edit_metadata_remapping_preserves_all_edit_collections_for_split():
    edits = {
        "annotations": [{"pageNum": 1, "id": "keep"}, {"pageNum": 2, "id": "extract"}],
        "formFields": [{"pageNum": 2, "id": "field"}],
        "editAreas": [{"pageNum": 3, "text": "keep"}],
        "custom": {"preserve": True},
    }
    assert map_edit_metadata(edits, [1, None, 2]) == {
        "annotations": [{"pageNum": 1, "id": "keep"}],
        "formFields": [],
        "editAreas": [{"pageNum": 2, "text": "keep"}],
        "custom": {"preserve": True},
    }
    assert map_edit_metadata(edits, [None, 1, None]) == {
        "annotations": [{"pageNum": 1, "id": "extract"}],
        "formFields": [{"pageNum": 1, "id": "field"}],
        "editAreas": [],
        "custom": {"preserve": True},
    }


def test_mixed_sizes_rotation_and_cropbox_survive_structure_operations():
    source = make_mixed_geometry_pdf()
    original = open_pdf(source)
    original_geometry = [
        (page.rect, page.cropbox, page.rotation, page.mediabox)
        for page in original
    ]
    original.close()

    reordered = apply_page_operation(source, "reorder", {"order": [1, 0]})
    reordered_pdf = open_pdf(reordered["documentBytes"])
    assert reordered["pageMap"] == [2, 1]
    assert reordered_pdf[0].rotation == original_geometry[1][2]
    assert reordered_pdf[0].cropbox == original_geometry[1][1]
    assert reordered_pdf[1].rotation == original_geometry[0][2]
    assert reordered_pdf[1].cropbox == original_geometry[0][1]
    reordered_pdf.close()

    split = apply_page_operation(source, "split", {"startPage": 2, "count": 1})
    remaining_pdf = open_pdf(split["documentBytes"])
    extracted_pdf = open_pdf(split["splitDocumentBytes"])
    assert remaining_pdf.page_count == 1
    assert extracted_pdf.page_count == 1
    assert extracted_pdf[0].rotation == original_geometry[1][2]
    assert extracted_pdf[0].cropbox == original_geometry[1][1]
    assert remaining_pdf[0].rotation == original_geometry[0][2]
    assert remaining_pdf[0].cropbox == original_geometry[0][1]
    remaining_pdf.close()
    extracted_pdf.close()

    inserted = apply_page_operation(source, "insert", {"afterPage": 0, "count": 1, "size": "auto"})
    inserted_pdf = open_pdf(inserted["documentBytes"])
    assert inserted["pageMap"] == [2, 3]
    # Auto insertion follows the visible (rotation-aware) page rectangle.
    assert inserted_pdf[0].rect.width == pytest.approx(original_geometry[0][0].width)
    assert inserted_pdf[0].rect.height == pytest.approx(original_geometry[0][0].height)
    inserted_pdf.close()


def test_page_range_edges_reject_empty_or_all_page_results_and_clamp_tail():
    source = make_pdf(((200, 300), (300, 200), (250, 350)))

    with pytest.raises(ValueError, match="At least one page"):
        apply_page_operation(source, "delete", {"startPage": 1, "count": 99})
    with pytest.raises(ValueError, match="At least one page"):
        apply_page_operation(source, "split", {"startPage": 1, "count": 99})
    with pytest.raises(ValueError, match="outside"):
        apply_page_operation(source, "delete", {"startPage": 0, "count": 1})
    with pytest.raises(ValueError, match="outside"):
        apply_page_operation(source, "split", {"startPage": 4, "count": 1})

    deleted = apply_page_operation(source, "delete", {"startPage": 3, "count": 99})
    deleted_pdf = open_pdf(deleted["documentBytes"])
    assert deleted_pdf.page_count == 2
    assert deleted["pageMap"] == [1, 2, None]
    deleted_pdf.close()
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
