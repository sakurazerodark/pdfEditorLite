# PDF Service

Development FastAPI service for the H5 editor.

```bash
cd pdf-service
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

Optional CJK font override for export:

```bash
set PDF_SERVICE_CJK_FONT=C:\Windows\Fonts\NotoSansSC-VF.ttf
```

Run smoke tests:

```bash
pytest
```

Files are stored under `.data/` for local development. Jobs are still synchronous. Export currently creates a separate result document and applies `editAreas` text with PyMuPDF; OCR remains a stub until the production OCR pipeline is added.
