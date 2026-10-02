import sys
from types import SimpleNamespace
from pathlib import Path

import pytest

from app.storage import LocalFileStorage, S3Storage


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


def test_local_storage_opens_objects_as_incremental_stream(tmp_path: Path):
    storage = LocalFileStorage({"documents": tmp_path / "documents"})
    payload = b"pdf payload"
    storage.put("documents/sample.pdf", payload, content_type="application/pdf")

    stream = storage.open_stream("documents/sample.pdf")
    try:
        assert stream.read(3) == b"pdf"
        assert stream.read() == b" payload"
    finally:
        stream.close()
    assert storage.presigned_get_url("documents/sample.pdf") is None


def test_s3_presigned_get_url_uses_short_expiry_and_object_key(monkeypatch):
    calls = []

    class FakeClient:
        def generate_presigned_url(self, operation, *, Params, ExpiresIn):
            calls.append((operation, Params, ExpiresIn))
            return "https://s3.example/signed"

    fake_client = FakeClient()
    monkeypatch.setitem(sys.modules, "boto3", SimpleNamespace(client=lambda *args, **_: fake_client))
    storage = S3Storage(bucket="bucket", prefix="tenant", presign_expires_seconds=90)

    assert storage.presigned_get_url("documents/sample.pdf") == "https://s3.example/signed"
    assert calls == [
        (
            "get_object",
            {"Bucket": "bucket", "Key": "tenant/documents/sample.pdf"},
            90,
        )
    ]


def test_s3_presigned_get_url_returns_none_when_signing_fails(monkeypatch):
    class FailingClient:
        def generate_presigned_url(self, *args, **kwargs):
            raise RuntimeError("provider signing unavailable")

    monkeypatch.setitem(
        sys.modules,
        "boto3",
        SimpleNamespace(client=lambda *args, **_: FailingClient()),
    )
    storage = S3Storage(bucket="bucket", presign_expires_seconds=90)

    assert storage.presigned_get_url("documents/sample.pdf") is None


@pytest.mark.parametrize("prefix", ["../drafts/", "drafts/../../documents/", "unknown/"])
def test_local_storage_rejects_unsafe_or_unknown_prefix(tmp_path: Path, prefix: str):
    storage = LocalFileStorage({"drafts": tmp_path / "drafts"})
    with pytest.raises(ValueError):
        storage.list_keys(prefix)
