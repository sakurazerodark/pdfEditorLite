from pathlib import Path

from app import config


def test_load_environment_reads_explicit_file_without_overriding_process_env(tmp_path, monkeypatch):
    env_file = tmp_path / "service.env"
    env_file.write_text(
        "PDF_SERVICE_TEST_CONFIG=file-value\nPDF_SERVICE_TEST_FILE_ONLY=loaded\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("PDF_SERVICE_TEST_CONFIG", "process-value")
    monkeypatch.delenv("PDF_SERVICE_TEST_FILE_ONLY", raising=False)

    resolved = config.load_environment(env_file)

    assert resolved == env_file
    assert config.os.environ["PDF_SERVICE_TEST_CONFIG"] == "process-value"
    assert config.os.environ["PDF_SERVICE_TEST_FILE_ONLY"] == "loaded"


def test_environment_file_uses_service_default_when_unconfigured(monkeypatch):
    monkeypatch.delenv(config.ENV_FILE_ENV, raising=False)
    assert config.environment_file() == config.DEFAULT_ENV_FILE
