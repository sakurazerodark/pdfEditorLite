"""Storage backends used by the PDF service.

The service stores PDFs, metadata, drafts, and jobs as objects addressed by a
stable key.  Local development uses the filesystem while production can use
an S3-compatible bucket without changing the API layer.
"""

from __future__ import annotations

import io
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO, Mapping, Protocol


@dataclass(frozen=True)
class StoredObject:
    key: str
    size: int


class StorageBackend(Protocol):
    def put(self, key: str, data: BinaryIO | bytes, *, content_type: str | None = None) -> StoredObject:
        ...

    def read(self, key: str) -> bytes:
        ...

    def exists(self, key: str) -> bool:
        ...

    def delete(self, key: str) -> None:
        ...

    def copy(self, source_key: str, target_key: str) -> StoredObject:
        ...

    def size(self, key: str) -> int:
        ...


def _normalise_key(key: str) -> str:
    normalised = key.replace("\\", "/").lstrip("/")
    if not normalised or any(part in {"", ".", ".."} for part in normalised.split("/")):
        raise ValueError(f"Invalid storage key: {key!r}")
    return normalised


class LocalFileStorage:
    """Filesystem storage with separate directories for service namespaces."""

    def __init__(self, namespace_dirs: Mapping[str, Path]):
        self.namespace_dirs = {name: Path(path) for name, path in namespace_dirs.items()}
        for directory in self.namespace_dirs.values():
            directory.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        normalised = _normalise_key(key)
        namespace, _, relative = normalised.partition("/")
        if namespace not in self.namespace_dirs or not relative:
            raise ValueError(f"Unknown storage namespace: {key!r}")
        root = self.namespace_dirs[namespace].resolve()
        path = (root / relative).resolve()
        if root != path and root not in path.parents:
            raise ValueError(f"Storage key escapes namespace: {key!r}")
        return path

    def put(self, key: str, data: BinaryIO | bytes, *, content_type: str | None = None) -> StoredObject:
        path = self._path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
        with temporary.open("wb") as output:
            if isinstance(data, bytes):
                output.write(data)
            else:
                shutil.copyfileobj(data, output)
        temporary.replace(path)
        return StoredObject(_normalise_key(key), path.stat().st_size)

    def read(self, key: str) -> bytes:
        return self._path(key).read_bytes()

    def exists(self, key: str) -> bool:
        return self._path(key).is_file()

    def delete(self, key: str) -> None:
        path = self._path(key)
        try:
            path.unlink()
        except FileNotFoundError:
            return

    def copy(self, source_key: str, target_key: str) -> StoredObject:
        source = self._path(source_key)
        target = self._path(target_key)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        return StoredObject(_normalise_key(target_key), target.stat().st_size)

    def size(self, key: str) -> int:
        return self._path(key).stat().st_size


class S3Storage:
    """S3-compatible object storage backed by boto3.

    The import is deferred so local development does not need cloud SDKs.
    Set `PDF_SERVICE_STORAGE_BACKEND=s3`, `PDF_SERVICE_S3_BUCKET`, and the
    usual AWS credentials. `PDF_SERVICE_S3_ENDPOINT_URL` supports MinIO,
    COS, and other S3-compatible services.
    """

    def __init__(
        self,
        *,
        bucket: str,
        prefix: str = "",
        endpoint_url: str | None = None,
        region_name: str | None = None,
    ):
        try:
            import boto3
        except ImportError as exc:  # pragma: no cover - exercised in deployments
            raise RuntimeError("S3 storage requires the optional boto3 dependency") from exc
        self.client = boto3.client("s3", endpoint_url=endpoint_url, region_name=region_name)
        self.bucket = bucket
        self.prefix = prefix.strip("/")

    def _key(self, key: str) -> str:
        normalised = _normalise_key(key)
        return f"{self.prefix}/{normalised}" if self.prefix else normalised

    def put(self, key: str, data: BinaryIO | bytes, *, content_type: str | None = None) -> StoredObject:
        body = io.BytesIO(data) if isinstance(data, bytes) else data
        kwargs = {"Bucket": self.bucket, "Key": self._key(key), "Fileobj": body}
        if content_type:
            kwargs["ExtraArgs"] = {"ContentType": content_type}
        self.client.upload_fileobj(**kwargs)
        return StoredObject(_normalise_key(key), self.size(key))

    def read(self, key: str) -> bytes:
        return self.client.get_object(Bucket=self.bucket, Key=self._key(key))["Body"].read()

    def exists(self, key: str) -> bool:
        try:
            self.client.head_object(Bucket=self.bucket, Key=self._key(key))
        except self.client.exceptions.ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
                return False
            raise
        return True

    def delete(self, key: str) -> None:
        self.client.delete_object(Bucket=self.bucket, Key=self._key(key))

    def copy(self, source_key: str, target_key: str) -> StoredObject:
        self.client.copy_object(
            Bucket=self.bucket,
            Key=self._key(target_key),
            CopySource={"Bucket": self.bucket, "Key": self._key(source_key)},
        )
        return StoredObject(_normalise_key(target_key), self.size(target_key))

    def size(self, key: str) -> int:
        return int(self.client.head_object(Bucket=self.bucket, Key=self._key(key))["ContentLength"])


def build_storage(
    *,
    backend_name: str | None = None,
    namespace_dirs: Mapping[str, Path] | None = None,
) -> StorageBackend:
    backend = (backend_name or os.environ.get("PDF_SERVICE_STORAGE_BACKEND", "local")).strip().lower()
    if backend in {"local", "filesystem", "file"}:
        if namespace_dirs is None:
            root = Path(os.environ.get("PDF_SERVICE_STORAGE_ROOT", ".data"))
            namespace_dirs = {name: root / name for name in ("documents", "drafts", "jobs")}
        return LocalFileStorage(namespace_dirs)
    if backend in {"s3", "object", "object-storage"}:
        bucket = os.environ.get("PDF_SERVICE_S3_BUCKET")
        if not bucket:
            raise RuntimeError("PDF_SERVICE_S3_BUCKET is required for S3 storage")
        return S3Storage(
            bucket=bucket,
            prefix=os.environ.get("PDF_SERVICE_S3_PREFIX", ""),
            endpoint_url=os.environ.get("PDF_SERVICE_S3_ENDPOINT_URL") or None,
            region_name=os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or None,
        )
    raise RuntimeError(f"Unsupported PDF_SERVICE_STORAGE_BACKEND: {backend}")
