from pathlib import Path

import pytest

from app.storage import LocalFileStorage


def test_local_storage_lists_logical_keys_under_namespace_prefix(tmp_path: Path):
    storage = LocalFileStorage({
        "documents": tmp_path / "documents",
        "drafts": tmp_path / "drafts",
        "jobs": tmp_path / "jobs",
    })
    storage.put("drafts/doc-a.json", b"a")
    storage.put("drafts/archive/doc-b.json", b"b")
    storage.put("documents/doc-a.json", b"metadata")

    assert storage.list_keys("drafts/") == ["drafts/archive/doc-b.json", "drafts/doc-a.json"]
    assert storage.list_keys("drafts/archive/") == ["drafts/archive/doc-b.json"]
    assert storage.list_keys("jobs/") == []


def test_local_storage_hides_interrupted_atomic_write_files(tmp_path: Path):
    storage = LocalFileStorage({"drafts": tmp_path / "drafts"})
    storage.put("drafts/kept.json", b"ok")
    (tmp_path / "drafts" / ".kept.json.leftover.tmp").write_bytes(b"partial")

    assert storage.list_keys("drafts/") == ["drafts/kept.json"]


@pytest.mark.parametrize("prefix", ["../drafts/", "drafts/../../documents/", "unknown/"])
def test_local_storage_rejects_unsafe_or_unknown_prefix(tmp_path: Path, prefix: str):
    storage = LocalFileStorage({"drafts": tmp_path / "drafts"})
    with pytest.raises(ValueError):
        storage.list_keys(prefix)
