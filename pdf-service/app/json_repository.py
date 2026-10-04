"""Small locked JSON repository used by metadata, draft, and job services."""

from __future__ import annotations

import json
from collections.abc import Callable
from threading import RLock
from typing import Any

from fastapi import HTTPException


class JsonRepository:
    def __init__(self, storage_provider: Callable[[], Any], lock: RLock):
        self._storage_provider = storage_provider
        self._lock = lock

    def read(self, key: str) -> dict[str, Any]:
        with self._lock:
            storage = self._storage_provider()
            if not storage.exists(key):
                raise HTTPException(status_code=404, detail="Not found")
            return json.loads(storage.read(key).decode("utf-8"))

    def write(self, key: str, payload: dict[str, Any]) -> None:
        with self._lock:
            self._storage_provider().put(
                key,
                json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
                content_type="application/json",
            )
