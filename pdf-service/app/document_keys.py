"""Storage key conventions for durable PDF service objects."""


def document_key(document_id: str) -> str:
    return f"documents/{document_id}.pdf"


def metadata_key(document_id: str) -> str:
    return f"documents/{document_id}.json"


def draft_key(document_id: str) -> str:
    return f"drafts/{document_id}.json"


def job_key(job_id: str) -> str:
    return f"jobs/{job_id}.json"
