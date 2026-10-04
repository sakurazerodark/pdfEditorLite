"""Document version and optimistic concurrency helpers."""

from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from typing import Any


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def content_version(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def revision_value(value: Any, *, default: int | None = None) -> int | None:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def document_revision(metadata: dict[str, Any]) -> int:
    return revision_value(metadata.get("revision"), default=1) or 1
