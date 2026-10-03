# PDF Service

Development FastAPI service for the H5 editor.

```bash
cd pdf-service
uv sync --extra dev --extra s3
uv run uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

Dependency metadata is maintained in `pyproject.toml` and pinned in `uv.lock`.
The `dev` extra installs test tools, and the `s3` extra installs the optional
S3-compatible storage client.

Configuration is loaded from `pdf-service/.env` for local development. Copy
`.env.example` to `.env` and edit the local copy; `.env` is ignored by Git.
Process environment variables take precedence. Set `PDF_SERVICE_ENV_FILE` to
use a different dotenv file. The template lists storage, queue, OCR, and CJK
font settings; no database adapter is currently implemented by this service.

Optional CJK font override for export:

```bash
set PDF_SERVICE_CJK_FONT=C:\Windows\Fonts\NotoSansSC-VF.ttf
```

Storage defaults to local files under `pdf-service/.data/`. The service uses a
storage backend interface for documents, metadata, drafts, and jobs. To use an
S3-compatible object store, install the `boto3` dependency and configure:

```bash
set PDF_SERVICE_STORAGE_BACKEND=s3
set PDF_SERVICE_S3_BUCKET=pdf-editor
set PDF_SERVICE_S3_PREFIX=pdf-editor-lite
set PDF_SERVICE_S3_ENDPOINT_URL=https://s3.example.com
set AWS_DEFAULT_REGION=us-east-1
```

The endpoint URL is optional for AWS S3 and useful for MinIO, COS, and other
S3-compatible providers. API download URLs remain served by this service, so
the bucket can stay private.

Run smoke tests:

```bash
uv run pytest
```

Jobs are still synchronous. Export currently creates a separate result document
and applies `editAreas` text with PyMuPDF; OCR remains a stub until the
production OCR pipeline is added.
