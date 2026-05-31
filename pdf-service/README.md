# PDF Service

Development FastAPI service for the H5 editor.

```bash
cd pdf-service
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

Run smoke tests:

```bash
pytest
```

Files are stored under `.data/` for local development. This MVP keeps export and OCR jobs synchronous and returns the source PDF unchanged until the production PDF pipeline is added.
