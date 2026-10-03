"""Load local dotenv configuration while preserving process env precedence."""

from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv


SERVICE_DIR = Path(__file__).resolve().parents[1]
ENV_FILE_ENV = "PDF_SERVICE_ENV_FILE"
DEFAULT_ENV_FILE = SERVICE_DIR / ".env"


def environment_file() -> Path:
    """Resolve the configured dotenv path (or the service-local default)."""
    configured = os.environ.get(ENV_FILE_ENV, "").strip()
    if not configured:
        return DEFAULT_ENV_FILE
    path = Path(configured).expanduser()
    return path if path.is_absolute() else Path.cwd() / path


def load_environment(path: str | os.PathLike[str] | None = None) -> Path:
    """Load a dotenv file without overriding values already in the process."""
    env_path = Path(path).expanduser() if path is not None else environment_file()
    if not env_path.is_absolute():
        env_path = Path.cwd() / env_path
    load_dotenv(dotenv_path=env_path, override=False)
    return env_path


# Activates the service-local .env for direct uvicorn/python invocations.
load_environment()
