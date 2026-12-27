#!/usr/bin/env python3
"""Loopback-only SynthDub gateway for OpenAI-compatible LLM APIs and local KorvaTTS."""
from __future__ import annotations

import argparse
import array
import http.client
import io
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
import re
import secrets
import signal
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

MAX_REQUEST_BYTES = 1024 * 1024
MAX_LOG_EVENT_BYTES = 64 * 1024
MAX_LOG_EVENTS_BATCH = 50
MAX_TTS_CHARS = 2000
MAX_AUDIO_BYTES = 32 * 1024 * 1024
DEFAULT_TTS_MODEL_ID = "korvatts"
DEFAULT_TTS_LABEL = "KorvaTTS (44.1 kHz · Anh-Việt)"
DEFAULT_LLM_MODEL_ID = ""
LOCAL_TTS_ENDPOINT = "local://korvatts"
LEGACY_LOCAL_TTS_ENDPOINTS = (
    "local://zerotts",
    "local://vieneu-v3-turbo",
    "local://vieneu-v3-nano",
)
ALL_LOCAL_TTS_ENDPOINTS = (LOCAL_TTS_ENDPOINT, *LEGACY_LOCAL_TTS_ENDPOINTS)
DEFAULT_KORVA_STEPS = 12
DEFAULT_KORVA_SPEED = 1.05
ALLOWED_LOG_COMPONENTS = {"plan", "batch", "job", "playback", "sync", "site", "client"}
SECRET_KEY_RE = re.compile(r"token|key|secret|auth|password", re.I)
TRACE_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
TRACE_STAGE_RE = re.compile(r"[A-Za-z0-9._:/-]{1,64}")
TRACE_SEG_RE = re.compile(r"[0-9]{1,8}")
TRACE_EVENT_RE = re.compile(r"[A-Za-z0-9._:-]{1,64}")

LOG = logging.getLogger("synthdub")
LOG_LLM = logging.getLogger("synthdub.llm")
LOG_TTS = logging.getLogger("synthdub.tts")
LOG_CLIENT = logging.getLogger("synthdub.client")
LOG_HTTP = logging.getLogger("synthdub.http")
_COMPONENT_LOGGERS = (
    (LOG_LLM, "llm.log"),
    (LOG_TTS, "tts.log"),
    (LOG_CLIENT, "client.log"),
    (LOG_HTTP, "http.log"),
)


def _reset_logger_handlers(logger: logging.Logger) -> None:
    for handler in list(logger.handlers):
        logger.removeHandler(handler)
        try:
            handler.close()
        except OSError:
            pass


def configure_logging(path: Path, level_name: str = "INFO") -> None:
    normalized_level = level_name.upper()
    if normalized_level not in {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}:
        raise ValueError("log level must be DEBUG, INFO, WARNING, ERROR, or CRITICAL")
    level = getattr(logging, normalized_level)
    path.parent.mkdir(parents=True, exist_ok=True)
    formatter = logging.Formatter(
        "%(asctime)s %(levelname)s [%(name)s] %(threadName)s %(message)s", "%Y-%m-%d %H:%M:%S")

    _reset_logger_handlers(LOG)
    master_file = RotatingFileHandler(path, maxBytes=5_000_000, backupCount=5, encoding="utf-8")
    master_file.setFormatter(formatter)
    console = logging.StreamHandler(sys.stderr)
    console.setFormatter(formatter)
    LOG.addHandler(master_file)
    LOG.addHandler(console)
    LOG.setLevel(level)
    LOG.propagate = False

    for child_logger, filename in _COMPONENT_LOGGERS:
        _reset_logger_handlers(child_logger)
        child_file = RotatingFileHandler(
            path.parent / filename, maxBytes=5_000_000, backupCount=3, encoding="utf-8")
        child_file.setFormatter(formatter)
        child_logger.addHandler(child_file)
        child_logger.setLevel(level)
        child_logger.propagate = True


def _extract_trace_headers(headers: Any) -> dict[str, Any]:
    raw_job = str(headers.get("X-SynthDub-Job-ID", "") or "").strip()
    raw_stage = str(headers.get("X-SynthDub-Stage", "") or "").strip()
    raw_seg = str(headers.get("X-SynthDub-Segment-ID", "") or "").strip()
    raw_slot = str(headers.get("X-SynthDub-Slot-Sec", "") or "").strip()
    slot_sec: float | None = None
    if raw_slot:
        try:
            parsed = float(raw_slot)
            if math.isfinite(parsed) and 0.0 < parsed <= 3600.0:
                slot_sec = parsed
        except ValueError:
            slot_sec = None
    return {
        "job_id": raw_job if TRACE_ID_RE.fullmatch(raw_job) else "-",
        "stage": raw_stage if TRACE_STAGE_RE.fullmatch(raw_stage) else "-",
        "segment_id": raw_seg if TRACE_SEG_RE.fullmatch(raw_seg) else "-",
        "slot_sec": slot_sec,
    }


def _sanitize_log_text(value: Any, max_len: int = 160) -> str:
    text = str(value).replace("\r", " ").replace("\n", " ").strip()
    return text[:max_len]


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def validate_endpoint(value: str, label: str) -> str:
    if not isinstance(value, str) or not value or any(char.isspace() for char in value):
        raise ValueError(f"{label} endpoint must be a valid HTTP(S) URL")
    parsed = urlsplit(value)
    if parsed.scheme not in ("https", "http") or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError(f"{label} endpoint must be an HTTP(S) URL without embedded credentials")
    if parsed.scheme == "http" and parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError(f"{label} endpoint must use HTTPS unless it is loopback")
    if parsed.query or parsed.fragment:
        raise ValueError(f"{label} endpoint must not contain query or fragment")
    return value.rstrip("/")


def validate_endpoint_profile(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        raise ValueError("endpoint profile must be an object")
    service = value.get("service")
    if service not in ("llm", "tts"):
        raise ValueError("service must be llm or tts")
    label = value.get("label")
    model = value.get("model")
    if not isinstance(label, str) or not label.strip() or len(label.strip()) > 60:
        raise ValueError("label must contain 1–60 characters")
    if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9._:/+-]{1,120}", model):
        raise ValueError("model ID must contain 1–120 safe characters")
    endpoint = value.get("endpoint", "")
    native_tts = service == "tts" and endpoint == LOCAL_TTS_ENDPOINT
    if not native_tts:
        endpoint = validate_endpoint(endpoint, service.upper())
        expected = "/chat/completions" if service == "llm" else "/audio/speech"
        if not endpoint.endswith(expected):
            raise ValueError(f"{service.upper()} endpoint must end with {expected}")
    profile_id = value.get("id") or uuid.uuid4().hex
    if not isinstance(profile_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", profile_id):
        raise ValueError("endpoint profile ID is invalid")
    token = value.get("token", "")
    if not isinstance(token, str) or any(char.isspace() for char in token):
        raise ValueError("endpoint token must be a string without whitespace")
    if service == "llm" and token:
        raise ValueError("LLM API keys must be supplied by the extension per request and are not stored by the gateway")
    result = {"id": profile_id, "label": label.strip(), "service": service,
              "endpoint": endpoint, "model": model, "token": token}
    voices = value.get("voices", "")
    if service == "tts":
        if not isinstance(voices, str) or not voices.strip():
            raise ValueError("TTS profile requires a comma-separated voice list")
        result["voices"] = ",".join(dict.fromkeys(v.strip() for v in voices.split(",") if v.strip()))
        if not result["voices"]:
            raise ValueError("TTS profile requires at least one voice")
    return result


def load_endpoint_profiles(path: Path) -> list[dict[str, str]]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        rows = value.get("endpoints") if isinstance(value, dict) else None
        if not isinstance(rows, list):
            raise ValueError("endpoint config must contain an endpoints array")
        dirty = False
        sanitized_rows = []
        for row in rows:
            if isinstance(row, dict) and row.get("service") == "llm" and row.get("token"):
                row = {**row, "token": ""}
                dirty = True
            sanitized_rows.append(row)
        profiles = [validate_endpoint_profile(row) for row in sanitized_rows]
        validate_profile_collection(profiles)
        if dirty:
            save_endpoint_profiles(path, profiles)
        return profiles
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError("endpoint config file cannot be read") from error


def save_endpoint_profiles(path: Path, profiles: list[dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    safe_profiles = [({**row, "token": ""} if row.get("service") == "llm" else row)
                     for row in profiles]
    temp = path.with_name(path.name + ".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump({"endpoints": safe_profiles}, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    os.chmod(temp, 0o600)
    os.replace(temp, path)


class RequestCancelled(RuntimeError):
    """Raised when the extension explicitly cancels a gateway inference request."""


class CancellationSignal:
    def __init__(self) -> None:
        self.event = threading.Event()
        self._lock = threading.Lock()
        self._closer: Any = None

    @property
    def cancelled(self) -> bool:
        return self.event.is_set()

    def cancel(self) -> None:
        self.event.set()
        with self._lock:
            closer = self._closer
        if closer:
            try:
                closer()
            except OSError:
                pass

    def attach(self, closer: Any) -> None:
        with self._lock:
            self._closer = closer
            cancelled = self.event.is_set()
        if cancelled:
            closer()

    def detach(self, closer: Any) -> None:
        with self._lock:
            if self._closer is closer:
                self._closer = None

    def raise_if_cancelled(self) -> None:
        if self.cancelled:
            raise RequestCancelled("inference request cancelled")


class _ConnectionPool:
    """Thread-safe HTTP/HTTPS keep-alive connection pool for upstream providers."""

    def __init__(self, max_per_host: int = 4, idle_ttl: float = 45.0) -> None:
        self._lock = threading.Lock()
        self._idle: dict[tuple[str, str, int | None], list[tuple[Any, float]]] = {}
        self._max_per_host = max_per_host
        self._idle_ttl = idle_ttl

    def acquire(self, scheme: str, hostname: str, port: int | None) -> Any | None:
        key = (scheme, hostname, port)
        now = time.monotonic()
        with self._lock:
            bucket = self._idle.get(key)
            while bucket:
                conn, ts = bucket.pop()
                if now - ts <= self._idle_ttl:
                    return conn
                try:
                    conn.close()
                except OSError:
                    pass
        return None

    def release(self, scheme: str, hostname: str, port: int | None, conn: Any) -> None:
        key = (scheme, hostname, port)
        now = time.monotonic()
        stale: list[Any] = []
        with self._lock:
            bucket = self._idle.setdefault(key, [])
            kept: list[tuple[Any, float]] = []
            for old_conn, ts in bucket:
                if now - ts <= self._idle_ttl:
                    kept.append((old_conn, ts))
                else:
                    stale.append(old_conn)
            if len(kept) < self._max_per_host:
                kept.append((conn, now))
            else:
                stale.append(conn)
            self._idle[key] = kept
        for old_conn in stale:
            try:
                old_conn.close()
            except OSError:
                pass


_PROVIDER_POOL = _ConnectionPool()
_RETRYABLE_STALE_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.BadStatusLine,
    ConnectionResetError,
    BrokenPipeError,
)


def _new_provider_connection(parsed: Any, timeout: float) -> Any:
    connection_type = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    return connection_type(
        parsed.hostname, parsed.port, timeout=timeout,
        **({"context": ssl.create_default_context()} if parsed.scheme == "https" else {}),
    )


def provider_http_request(endpoint: str, body: bytes, headers: dict[str, str],
                          timeout: float, cancellation: CancellationSignal | None,
                          max_bytes: int) -> tuple[int, bytes, str]:
    parsed = urlsplit(endpoint)
    hostname = parsed.hostname or ""
    req_headers = dict(headers)
    if not any(k.lower() == "connection" for k in req_headers):
        req_headers["Connection"] = "keep-alive"
    request_path = parsed.path or "/"
    if parsed.query:
        request_path += "?" + parsed.query

    for attempt in range(2):
        pooled = _PROVIDER_POOL.acquire(parsed.scheme, hostname, parsed.port) if attempt == 0 else None
        from_pool = pooled is not None
        connection = pooled if from_pool else _new_provider_connection(parsed, timeout)
        if from_pool and hasattr(connection, "sock") and getattr(connection, "sock", None) is not None:
            try:
                connection.sock.settimeout(timeout)
            except OSError:
                pass
        closer = connection.close
        if cancellation:
            cancellation.attach(closer)
        keep_conn = False
        try:
            if cancellation:
                cancellation.raise_if_cancelled()
            connection.request("POST", request_path, body=body, headers=req_headers)
            if cancellation:
                cancellation.raise_if_cancelled()
            response = connection.getresponse()
            response_body = response.read(max_bytes + 1)
            if cancellation:
                cancellation.raise_if_cancelled()
            keep_conn = (
                getattr(response, "will_close", True) is False
                and (not cancellation or not cancellation.cancelled)
            )
            return response.status, response_body, response.getheader("Content-Type", "application/json")
        except _RETRYABLE_STALE_ERRORS as error:
            if cancellation and cancellation.cancelled:
                raise RequestCancelled("inference request cancelled") from error
            if from_pool and attempt == 0:
                continue
            raise
        except (OSError, http.client.HTTPException) as error:
            if cancellation and cancellation.cancelled:
                raise RequestCancelled("inference request cancelled") from error
            raise
        finally:
            if cancellation:
                cancellation.detach(closer)
            if keep_conn:
                _PROVIDER_POOL.release(parsed.scheme, hostname, parsed.port, connection)
            else:
                connection.close()
    raise RuntimeError("provider HTTP request failed unexpectedly")


def _migrate_local_tts_profiles(raw_rows: list[Any], available_voices: set[str]) -> tuple[list[dict[str, str]], bool]:
    """Collapse any legacy local TTS profiles into a single local://korvatts profile."""
    migrated: list[dict[str, str]] = []
    local_seen = False
    changed = False
    voices_csv = ",".join(sorted(available_voices))
    for row in raw_rows:
        if not isinstance(row, dict):
            migrated.append(row)
            continue
        if row.get("service") == "llm" and row.get("token"):
            row = {**row, "token": ""}
            changed = True
        is_local = row.get("service") == "tts" and row.get("endpoint") in ALL_LOCAL_TTS_ENDPOINTS
        if is_local:
            if local_seen:
                changed = True
                continue
            local_seen = True
            updated = {
                "id": "default-tts" if row.get("endpoint") in LEGACY_LOCAL_TTS_ENDPOINTS else (row.get("id") or "default-tts"),
                "label": DEFAULT_TTS_LABEL,
                "service": "tts",
                "endpoint": LOCAL_TTS_ENDPOINT,
                "model": DEFAULT_TTS_MODEL_ID,
                "token": "",
                "voices": voices_csv,
            }
            if updated != row:
                changed = True
            migrated.append(validate_endpoint_profile(updated))
        else:
            migrated.append(validate_endpoint_profile(row))
    return migrated, changed


class LocalRuntime:
    def __init__(self, *, token: str, extension_id: str,
                 llm_url: str, tts: Any, llm_model_id: str, tts_model_id: str, voices: set[str],
                 request_timeout: float = 120.0, llm_endpoint: str = "", tts_endpoint: str = "",
                 tts_token: str = "", endpoint_profiles: list[dict[str, str]] | None = None,
                 endpoint_config_file: Path | None = None) -> None:
        if not token:
            raise ValueError("local runtime token must not be empty")
        self.token = token
        self.extension_id = extension_id
        self.llm_url = llm_url.rstrip("/")
        self.tts = tts
        self.llm_model_id = llm_model_id
        self.tts_model_id = tts_model_id
        self.voices = voices
        self.request_timeout = request_timeout
        self.llm_endpoint = llm_endpoint
        self.tts_endpoint = tts_endpoint
        self.tts_token = tts_token
        self.endpoint_profiles = endpoint_profiles or []
        self.endpoint_config_file = endpoint_config_file
        self.tts_lock = threading.Lock()
        self._request_lock = threading.Lock()
        self._active_requests: dict[str, CancellationSignal] = {}
        self._cancelled_requests: dict[str, float] = {}

    def begin_request(self, request_id: str) -> CancellationSignal:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_id):
            raise ValueError("request ID is invalid")
        now = time.monotonic()
        with self._request_lock:
            self._cancelled_requests = {
                key: expiry for key, expiry in self._cancelled_requests.items() if expiry > now
            }
            if request_id in self._active_requests:
                raise ValueError("request ID is already active")
            cancellation = CancellationSignal()
            if request_id in self._cancelled_requests:
                cancellation.cancel()
            self._active_requests[request_id] = cancellation
            return cancellation

    def finish_request(self, request_id: str, cancellation: CancellationSignal) -> None:
        with self._request_lock:
            if self._active_requests.get(request_id) is cancellation:
                del self._active_requests[request_id]
            self._cancelled_requests.pop(request_id, None)

    def cancel_request(self, request_id: str) -> bool:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request_id):
            raise ValueError("request ID is invalid")
        now = time.monotonic()
        with self._request_lock:
            self._cancelled_requests = {
                key: expiry for key, expiry in self._cancelled_requests.items() if expiry > now
            }
            cancellation = self._active_requests.get(request_id)
            self._cancelled_requests[request_id] = now + 300
            if len(self._cancelled_requests) > 256:
                oldest = min(self._cancelled_requests, key=self._cancelled_requests.get)
                self._cancelled_requests.pop(oldest, None)
        if cancellation:
            cancellation.cancel()
        return cancellation is not None

    @classmethod
    def start(cls, args: argparse.Namespace, token: str) -> "LocalRuntime":
        config_path = Path(args.endpoint_config_file).expanduser()
        tts = None
        if config_path.exists():
            try:
                raw_data = json.loads(config_path.read_text(encoding="utf-8"))
                raw_rows = raw_data.get("endpoints") if isinstance(raw_data, dict) else None
                if not isinstance(raw_rows, list):
                    raise ValueError("endpoint config must contain an endpoints array")
            except (OSError, json.JSONDecodeError) as error:
                raise ValueError("endpoint config file cannot be read") from error

            has_local_tts = any(
                isinstance(row, dict) and row.get("service") == "tts"
                and row.get("endpoint") in ALL_LOCAL_TTS_ENDPOINTS
                for row in raw_rows
            )
            if has_local_tts:
                tts = load_local_tts()
                available = normalize_voice_ids(tts.list_preset_voices())
                profiles, changed = _migrate_local_tts_profiles(raw_rows, available)
                validate_profile_collection(profiles)
                if changed:
                    save_endpoint_profiles(config_path, profiles)
                voices = available
            else:
                profiles = load_endpoint_profiles(config_path)
                primary_tts = next(row for row in profiles if row["service"] == "tts")
                voices = set(primary_tts["voices"].split(","))

            primary_llm = next((row for row in profiles if row["service"] == "llm"), None)
            primary_tts = next(row for row in profiles if row["service"] == "tts")
            llm_endpoint = primary_llm["endpoint"] if primary_llm else ""
            llm_model_id = primary_llm["model"] if primary_llm else getattr(args, "llm_model_id", DEFAULT_LLM_MODEL_ID)
            tts_endpoint = primary_tts["endpoint"]
            tts_model_id = primary_tts["model"]
        else:
            profiles = []
            if args.llm_endpoint:
                llm_endpoint = validate_endpoint(args.llm_endpoint, "LLM")
                llm_model_id = args.llm_model_id
                profiles.append({
                    "id": "default-llm", "label": "LLM mặc định", "service": "llm",
                    "endpoint": llm_endpoint, "model": llm_model_id, "token": "",
                })
            else:
                llm_endpoint = ""
                llm_model_id = args.llm_model_id
            if args.tts_endpoint:
                tts_endpoint = validate_endpoint(args.tts_endpoint, "TTS")
                voices = set(args.tts_voices.split(","))
                tts_token = args.tts_endpoint_token
                tts_label = "TTS mặc định"
                tts_model_id = args.tts_model_id
            else:
                tts = load_local_tts()
                voices = normalize_voice_ids(tts.list_preset_voices())
                tts_endpoint = LOCAL_TTS_ENDPOINT
                tts_token = ""
                tts_label = DEFAULT_TTS_LABEL
                tts_model_id = DEFAULT_TTS_MODEL_ID
            profiles.append({
                "id": "default-tts",
                "label": tts_label,
                "service": "tts", "endpoint": tts_endpoint, "model": tts_model_id,
                "token": tts_token, "voices": ",".join(sorted(voices)),
            })
            profiles = [validate_endpoint_profile(row) for row in profiles]
            validate_profile_collection(profiles)
            save_endpoint_profiles(config_path, profiles)
        return cls(
            token=token, extension_id=args.extension_id,
            llm_url="", tts=tts, llm_model_id=llm_model_id, tts_model_id=tts_model_id,
            voices=voices, request_timeout=args.request_timeout, llm_endpoint=llm_endpoint,
            tts_endpoint="" if tts_endpoint == LOCAL_TTS_ENDPOINT else tts_endpoint,
            endpoint_profiles=profiles, endpoint_config_file=config_path,
        )

    def close(self) -> None:
        return None

    def models(self) -> list[dict[str, str]]:
        if self.endpoint_profiles:
            return [{"id": row["model"], "object": "model", "service": row["service"]}
                    for row in self.endpoint_profiles]
        items: list[dict[str, str]] = []
        if self.llm_model_id:
            items.append({"id": self.llm_model_id, "object": "model", "service": "llm"})
        items.append({"id": self.tts_model_id, "object": "model", "service": "tts"})
        return items

    def list_provider_models(self, provider_endpoint: str, provider_key: str) -> tuple[int, bytes, str]:
        endpoint = validate_endpoint(provider_endpoint, "LLM")
        if not endpoint.endswith("/chat/completions"):
            raise ValueError("LLM endpoint must end with /chat/completions")
        if any(char in provider_key for char in "\r\n"):
            raise ValueError("LLM API key contains an invalid newline")
        models_url = endpoint[:-len("/chat/completions")].rstrip("/") + "/models"
        headers = {"Accept": "application/json"}
        if provider_key:
            headers["Authorization"] = f"Bearer {provider_key}"
        request = urllib.request.Request(models_url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=min(self.request_timeout, 30)) as response:
                body = response.read(1024 * 1024 + 1)
                if len(body) > 1024 * 1024:
                    raise RuntimeError("LLM model list exceeded the 1 MB limit")
                try:
                    payload = json.loads(body)
                except (json.JSONDecodeError, UnicodeDecodeError) as error:
                    raise RuntimeError("LLM provider returned an invalid model list") from error
                rows = payload.get("data") if isinstance(payload, dict) else None
                ids = [row["id"] for row in rows if isinstance(row, dict)
                       and isinstance(row.get("id"), str)
                       and re.fullmatch(r"[A-Za-z0-9._:/+-]{1,120}", row["id"])] if isinstance(rows, list) else []
                return 200, json_bytes({"data": [{"id": model_id} for model_id in ids]}), "application/json; charset=utf-8"
        except urllib.error.HTTPError as error:
            return error.code, error.read(64 * 1024), "application/json"
        except urllib.error.URLError as error:
            raise RuntimeError("LLM provider endpoint is unavailable") from error

    def record_client_events(self, events: Any) -> int:
        if not isinstance(events, list):
            raise ValueError("events must be an array")
        if len(events) > MAX_LOG_EVENTS_BATCH:
            raise ValueError(f"events batch must contain at most {MAX_LOG_EVENTS_BATCH} items")
        accepted = 0
        level_map = {
            "debug": logging.DEBUG,
            "info": logging.INFO,
            "warn": logging.WARNING,
            "warning": logging.WARNING,
            "error": logging.ERROR,
        }
        for item in events:
            if not isinstance(item, dict):
                continue
            raw_comp = str(item.get("component", "client") or "client").strip().lower()
            component = raw_comp if raw_comp in ALLOWED_LOG_COMPONENTS else "client"
            raw_level = str(item.get("level", "info") or "info").strip().lower()
            level = level_map.get(raw_level, logging.INFO)
            raw_event = str(item.get("event", "") or "").strip()
            event = raw_event if TRACE_EVENT_RE.fullmatch(raw_event) else "event"
            raw_job = str(item.get("job_id", "-") or "-").strip()
            job_id = raw_job if TRACE_ID_RE.fullmatch(raw_job) else "-"
            raw_fields = item.get("fields")
            pairs: list[str] = []
            if isinstance(raw_fields, dict):
                for k, v in raw_fields.items():
                    if len(pairs) >= 16:
                        break
                    key = _sanitize_log_text(k, 48)
                    if not key or SECRET_KEY_RE.search(key):
                        continue
                    if isinstance(v, (bool, int, float, str)) or v is None:
                        val = _sanitize_log_text(v, 160)
                        pairs.append(f"{key}={val}")
            suffix = " " + " ".join(pairs) if pairs else ""
            LOG_CLIENT.log(level, "[%s] job=%s event=%s%s", component, job_id, event, suffix)
            accepted += 1
        return accepted

    def chat(self, payload: dict[str, Any], *, provider_endpoint: str = "",
             provider_key: str = "", cancellation: CancellationSignal | None = None,
             trace: dict[str, Any] | None = None) -> tuple[int, bytes, str]:
        trace = trace or {}
        job_id = trace.get("job_id", "-")
        stage = trace.get("stage", "-")
        requested_model = payload.get("model")
        if not isinstance(requested_model, str) or not re.fullmatch(r"[A-Za-z0-9._:/+-]{1,120}", requested_model):
            raise ValueError("model ID must contain 1–120 safe characters")
        if provider_endpoint:
            llm_endpoint = validate_endpoint(provider_endpoint, "LLM")
            if not llm_endpoint.endswith("/chat/completions"):
                raise ValueError("LLM endpoint must end with /chat/completions")
            llm_token = provider_key
            selected_model = requested_model
        else:
            profile = next((row for row in self.endpoint_profiles
                            if row["service"] == "llm" and row["model"] == requested_model), None)
            if self.endpoint_profiles and profile is None:
                if not any(row["service"] == "llm" for row in self.endpoint_profiles):
                    raise ValueError("No LLM endpoint is configured. Configure an LLM in the extension Options.")
                raise ValueError("requested LLM model is not configured")
            if not self.endpoint_profiles and requested_model != self.llm_model_id:
                raise ValueError("requested LLM model is not loaded")
            llm_endpoint = profile["endpoint"] if profile else (self.llm_endpoint or f"{self.llm_url}/chat/completions")
            llm_token = ""
            selected_model = profile["model"] if profile else self.llm_model_id
        messages = payload.get("messages")
        if not isinstance(messages, list) or not messages:
            raise ValueError("messages must be a non-empty array")
        max_tokens = payload.get("max_tokens", 1024)
        if isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or not 1 <= max_tokens <= 8192:
            raise ValueError("max_tokens must be between 1 and 8192")
        if payload.get("stream") is True:
            raise ValueError("streaming chat is not supported by this extension")
        request_body = dict(payload)
        request_body["model"] = selected_model
        request_body["stream"] = False
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if llm_token:
            headers["Authorization"] = f"Bearer {llm_token}"
        started = time.monotonic()
        LOG_LLM.info("LLM started job=%s stage=%s model=%s max_tokens=%d",
                     job_id, stage, selected_model, max_tokens)
        try:
            status, body, content_type = provider_http_request(
                llm_endpoint, json_bytes(request_body), headers, self.request_timeout,
                cancellation, 4 * 1024 * 1024)
            if len(body) > 4 * 1024 * 1024:
                raise RuntimeError("LLM provider response exceeded the 4 MB limit")
            LOG_LLM.info("LLM finished job=%s stage=%s status=%d seconds=%.2f bytes=%d",
                         job_id, stage, status, time.monotonic() - started, len(body))
            return status, body, content_type
        except RequestCancelled:
            LOG_LLM.info("LLM cancelled job=%s stage=%s model=%s seconds=%.2f",
                         job_id, stage, selected_model, time.monotonic() - started)
            raise
        except (OSError, http.client.HTTPException) as error:
            LOG_LLM.error("LLM provider unavailable job=%s stage=%s seconds=%.2f",
                          job_id, stage, time.monotonic() - started)
            raise RuntimeError("LLM provider endpoint is unavailable") from error

    def synthesize(self, payload: dict[str, Any], cancellation: CancellationSignal | None = None,
                   trace: dict[str, Any] | None = None) -> bytes:
        trace = trace or {}
        job_id = trace.get("job_id", "-")
        seg_id = trace.get("segment_id", "-")
        slot_sec = trace.get("slot_sec")
        slot_label = f"{slot_sec:.2f}s" if isinstance(slot_sec, (int, float)) and slot_sec > 0 else "-"
        profile = next((row for row in self.endpoint_profiles
                        if row["service"] == "tts" and row["model"] == payload.get("model")), None)
        if self.endpoint_profiles and profile is None:
            raise ValueError("requested TTS model is not configured")
        tts_endpoint = profile["endpoint"] if profile else self.tts_endpoint
        is_local = tts_endpoint == LOCAL_TTS_ENDPOINT or (not tts_endpoint and profile is None)
        if not is_local and tts_endpoint:
            text = payload.get("input")
            if not isinstance(text, str) or not text.strip() or len(text) > MAX_TTS_CHARS:
                raise ValueError(f"input must contain 1–{MAX_TTS_CHARS} characters")
            expected_model = profile["model"] if profile else self.tts_model_id
            if payload.get("model") != expected_model:
                raise ValueError("requested TTS model is not configured")
            available_voices = set(profile.get("voices", "").split(",")) if profile else self.voices
            if not isinstance(payload.get("voice"), str) or payload["voice"] not in available_voices:
                raise ValueError("unknown voice ID; check server TTS voices")
            tts_token = profile["token"] if profile else self.tts_token
            headers = {"Content-Type": "application/json", "Accept": "audio/*"}
            if tts_token:
                headers["Authorization"] = f"Bearer {tts_token}"
            try:
                status, audio, raw_content_type = provider_http_request(
                    tts_endpoint, json_bytes(payload), headers, self.request_timeout,
                    cancellation, MAX_AUDIO_BYTES)
                if status < 200 or status >= 300:
                    raise RuntimeError(f"TTS endpoint returned HTTP {status}")
                if len(audio) > MAX_AUDIO_BYTES:
                    raise RuntimeError("TTS endpoint response exceeded the 32 MB limit")
                content_type = raw_content_type.split(";", 1)[0].strip().lower()
                if not content_type.startswith("audio/") and content_type != "application/octet-stream":
                    raise RuntimeError("TTS endpoint did not return audio")
                return audio
            except RequestCancelled:
                raise
            except (OSError, http.client.HTTPException) as error:
                raise RuntimeError("TTS endpoint is unavailable") from error

        if self.tts is None:
            raise RuntimeError("Local KorvaTTS is not loaded; restart the server")
        text = payload.get("input")
        voice = payload.get("voice")
        model = payload.get("model")
        speed = payload.get("speed", 1.0)
        response_format = payload.get("response_format", "wav")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TTS_CHARS:
            raise ValueError(f"input must contain 1–{MAX_TTS_CHARS} characters")
        expected_model = profile["model"] if profile else self.tts_model_id
        if model != expected_model:
            raise ValueError("requested TTS model is not loaded")
        allowed_voices = set(profile.get("voices", "").split(",")) if profile else self.voices
        if not isinstance(voice, str) or voice not in self.voices or voice not in allowed_voices:
            raise ValueError("unknown voice ID; check the KorvaTTS voice list")
        if response_format != "wav":
            raise ValueError("local KorvaTTS supports WAV output only")
        if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not math.isfinite(float(speed)):
            raise ValueError("speed must be a finite number")
        speed_val = float(speed)
        if not 0.5 <= speed_val <= 2.0:
            raise ValueError("speed must be between 0.5 and 2.0")

        used_speed = speed_val if abs(speed_val - 1.0) > 0.001 else DEFAULT_KORVA_SPEED
        started = time.monotonic()
        LOG_TTS.info("TTS started job=%s seg=%s model=%s voice=%s speed=%.2f chars=%d slot=%s",
                     job_id, seg_id, expected_model, voice, used_speed, len(text), slot_label)
        acquired = False
        try:
            while not acquired:
                if cancellation:
                    cancellation.raise_if_cancelled()
                    acquired = self.tts_lock.acquire(timeout=0.1)
                else:
                    self.tts_lock.acquire()
                    acquired = True
            if cancellation:
                cancellation.raise_if_cancelled()
            if abs(speed_val - 1.0) > 0.001:
                audio = self.tts.infer(text, voice=voice, speed=speed_val)
            else:
                audio = self.tts.infer(text, voice=voice)
        finally:
            if acquired:
                self.tts_lock.release()
        if cancellation:
            cancellation.raise_if_cancelled()
        pcm = encode_pcm16(audio)
        if not pcm:
            raise RuntimeError("KorvaTTS returned empty audio")
        if len(pcm) > MAX_AUDIO_BYTES:
            raise ValueError("generated audio exceeds the 32 MB limit")
        sample_rate = int(self.tts.sample_rate)
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(sample_rate)
            output.writeframes(pcm)
        result = buffer.getvalue()
        if len(result) > MAX_AUDIO_BYTES:
            raise ValueError("generated audio exceeds the 32 MB limit")
        audio_sec = (len(pcm) / (2.0 * sample_rate)) if sample_rate > 0 else 0.0
        synth_sec = time.monotonic() - started
        rtf = (synth_sec / audio_sec) if audio_sec > 0 else 0.0
        if isinstance(slot_sec, (int, float)) and slot_sec > 0:
            ratio = audio_sec / slot_sec
            overflow = max(0.0, audio_sec - slot_sec)
            ratio_label = f"{ratio:.2f}"
            overflow_label = f"{overflow:.2f}s"
        else:
            ratio = None
            ratio_label = "-"
            overflow_label = "-"
        LOG_TTS.info(
            "TTS finished job=%s seg=%s voice=%s speed=%.2f chars=%d slot=%s audio=%.2fs ratio=%s overflow=%s synth=%.2fs rtf=%.2f bytes=%d",
            job_id, seg_id, voice, used_speed, len(text), slot_label, audio_sec,
            ratio_label, overflow_label, synth_sec, rtf, len(result),
        )
        if ratio is not None and ratio > 1.35:
            LOG_TTS.warning(
                "TTS overflow job=%s seg=%s audio=%.2fs slot=%.2fs ratio=%.2f speed=%.2f",
                job_id, seg_id, audio_sec, slot_sec, ratio, used_speed,
            )
        return result


def postprocess_tts_waveform(wav: Any, sample_rate: int) -> Any:
    """Trim excess leading silence and softly limit peaks above 0.98 to avoid PCM16 clipping."""
    try:
        import numpy as np
    except ImportError:
        return wav
    arr = np.asarray(wav, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
    sr = max(1, int(sample_rate))
    frame = max(1, int(0.02 * sr))
    keep_samples = int(0.03 * sr)
    nframes = arr.size // frame
    if nframes > 0:
        rms = np.sqrt(np.mean(arr[: nframes * frame].reshape(nframes, frame) ** 2, axis=1))
        active = np.flatnonzero(rms >= 0.01)
        if active.size > 0:
            speech_start = int(active[0]) * frame
            if speech_start > keep_samples:
                cut = speech_start - keep_samples
                arr = arr[cut:].copy()
                fade_n = min(arr.size, int(0.005 * sr))
                if fade_n > 0:
                    arr[:fade_n] *= np.linspace(0.0, 1.0, fade_n, dtype=np.float32)
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    if peak > 0.98:
        arr = arr * (0.98 / peak)
    return arr


def encode_pcm16(chunk: Any) -> bytes:
    try:
        import numpy as np
    except ImportError:
        np = None
    if np is not None:
        arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
        if arr.size == 0:
            return b""
        arr = np.nan_to_num(arr, nan=0.0, posinf=1.0, neginf=-1.0)
        np.clip(arr, -1.0, 1.0, out=arr)
        return np.rint(arr * 32767.0).astype("<i2").tobytes()
    flat = chunk.reshape(-1) if hasattr(chunk, "reshape") else flatten_samples(chunk)
    pcm = array.array("h")
    for value in flat:
        sample = float(value)
        if not math.isfinite(sample):
            sample = 0.0
        pcm.append(round(max(-1.0, min(1.0, sample)) * 32767.0))
    if sys.byteorder != "little":
        pcm.byteswap()
    return pcm.tobytes()


def flatten_samples(value: Any) -> list[float]:
    if isinstance(value, (list, tuple)):
        result: list[float] = []
        for item in value:
            result.extend(flatten_samples(item))
        return result
    return [float(value)]


def normalize_voice_ids(items: Any) -> set[str]:
    result: set[str] = set()
    if not isinstance(items, (list, tuple, set)):
        return result
    for item in items:
        if isinstance(item, str):
            result.add(item)
        elif isinstance(item, (list, tuple)) and len(item) > 1 and isinstance(item[1], str):
            result.add(item[1])
        elif isinstance(item, dict) and isinstance(item.get("id"), str):
            result.add(item["id"])
    return result


def _parse_steps_env(name: str = "SYNTHDUB_KORVA_STEPS", default: int = DEFAULT_KORVA_STEPS) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as error:
        raise ValueError(f"{name} must be an integer between 4 and 32") from error
    return max(4, min(32, value))


def _parse_threads_env(name: str = "SYNTHDUB_TTS_THREADS") -> int:
    raw = os.environ.get(name, "").strip()
    if raw:
        try:
            value = int(raw)
        except ValueError as error:
            raise ValueError(f"{name} must be a positive integer") from error
        return max(1, min(16, value))
    return min(max((os.cpu_count() or 8) // 2, 1), 6)


class KorvaTtsAdapter:
    """Thin cached wrapper around KorvaTTS (Supertonic 3 ONNX)."""

    def __init__(self, total_steps: int = DEFAULT_KORVA_STEPS, num_threads: int | None = None) -> None:
        try:
            from korvatts import TTS
        except ImportError as error:
            raise RuntimeError("Thiếu KorvaTTS. Cài bằng: uv sync --project local-runtime") from error
        self.total_steps = max(4, min(32, int(total_steps)))
        self.num_threads = num_threads if num_threads is not None else _parse_threads_env()
        self._tts = TTS(auto_download=True, num_threads=self.num_threads)
        self.sample_rate = int(self._tts.sample_rate)
        self._voice_cache: dict[str, Any] = {}

    def list_preset_voices(self) -> list[str]:
        return list(self._tts.list_voices())

    def _get_voice_style(self, voice: str) -> Any:
        style = self._voice_cache.get(voice)
        if style is None:
            style = self._tts.get_voice(voice)
            self._voice_cache[voice] = style
        return style

    def infer(self, text: str, voice: str, speed: float = DEFAULT_KORVA_SPEED) -> Any:
        style = self._get_voice_style(voice)
        wav, _duration = self._tts.synthesize(
            text, voice=style, lang="vi", total_steps=self.total_steps, speed=speed)
        return postprocess_tts_waveform(wav, self.sample_rate)


def load_local_tts() -> Any:
    steps = _parse_steps_env()
    threads = _parse_threads_env()
    LOG.info("Loading KorvaTTS (Supertonic 3 ONNX, steps=%d, threads=%d)", steps, threads)
    try:
        model = KorvaTtsAdapter(total_steps=steps, num_threads=threads)
        voices = normalize_voice_ids(model.list_preset_voices())
        if not voices:
            raise RuntimeError("KorvaTTS không trả danh sách preset voice hợp lệ")
    except Exception as error:
        raise RuntimeError(
            "Không tải được KorvaTTS. Kiểm tra kết nối mạng lần đầu và Hugging Face cache."
        ) from error
    LOG.info("KorvaTTS ready; sample_rate=%s voices=%d", model.sample_rate, len(voices))
    return model


def public_endpoint_profiles(profiles: list[dict[str, str]]) -> list[dict[str, Any]]:
    return [{key: value for key, value in row.items() if key != "token"} | {"has_token": bool(row.get("token"))}
            for row in profiles]


def validate_profile_collection(profiles: list[dict[str, str]]) -> None:
    ids: set[str] = set()
    model_keys: set[tuple[str, str]] = set()
    services: set[str] = set()
    for profile in profiles:
        if profile["id"] in ids:
            raise ValueError("endpoint profile IDs must be unique")
        key = (profile["service"], profile["model"])
        if key in model_keys:
            raise ValueError("model IDs must be unique within each service")
        ids.add(profile["id"])
        model_keys.add(key)
        services.add(profile["service"])
    if "tts" not in services:
        raise ValueError("at least one TTS endpoint must remain configured")


OPENAPI_SPEC = {
    "openapi": "3.0.3",
    "info": {
        "title": "SynthDub Local Gateway",
        "version": "1.0.0",
        "description": "Local gateway for OpenAI-compatible LLM APIs (credentials supplied per request) and built-in KorvaTTS (44.1 kHz ONNX).",
    },
    "servers": [{"url": "/"}],
    "components": {
        "securitySchemes": {"pairingToken": {"type": "http", "scheme": "bearer", "description": "Pairing token generated by the local server; see .env or Docker logs."}},
        "schemas": {
            "ChatRequest": {"type": "object", "required": ["model", "messages"], "properties": {"model": {"type": "string"}, "messages": {"type": "array", "items": {"type": "object"}}, "max_tokens": {"type": "integer", "minimum": 1, "maximum": 8192}, "stream": {"type": "boolean"}}},
            "SpeechRequest": {"type": "object", "required": ["model", "input", "voice"], "properties": {"model": {"type": "string"}, "input": {"type": "string", "maxLength": MAX_TTS_CHARS}, "voice": {"type": "string"}, "response_format": {"type": "string"}, "speed": {"type": "number", "minimum": 0.5, "maximum": 2.0}}},
        },
    },
    "security": [{"pairingToken": []}],
    "paths": {
        "/health": {"get": {"summary": "Gateway health", "responses": {"200": {"description": "Service status"}}}},
        "/cancel": {"post": {"summary": "Cancel an in-flight inference request by request ID", "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object", "required": ["request_id"], "properties": {"request_id": {"type": "string"}}}}}}, "responses": {"202": {"description": "Cancellation accepted"}}}},
        "/logs/events": {"post": {"summary": "Record structured client telemetry events into client.log", "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object", "required": ["events"], "properties": {"events": {"type": "array", "maxItems": MAX_LOG_EVENTS_BATCH}}}}}}, "responses": {"202": {"description": "Events accepted"}}}},
        "/v1/models": {"get": {"summary": "List server-side models", "responses": {"200": {"description": "Model list"}}}},
        "/config/llm/models": {"post": {"summary": "List models from the extension-configured OpenAI-compatible provider", "parameters": [{"in": "header", "name": "X-SynthDub-LLM-Endpoint", "required": True, "schema": {"type": "string"}}, {"in": "header", "name": "X-SynthDub-LLM-Key", "required": False, "schema": {"type": "string"}}], "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object"}}}}, "responses": {"200": {"description": "Provider model IDs"}, "502": {"description": "Provider unavailable or model listing unsupported"}}}},
        "/v1/chat/completions": {"post": {"summary": "Proxy an OpenAI-compatible chat completion", "parameters": [{"in": "header", "name": "X-SynthDub-LLM-Endpoint", "required": True, "schema": {"type": "string"}}, {"in": "header", "name": "X-SynthDub-LLM-Key", "required": False, "schema": {"type": "string"}}], "requestBody": {"required": True, "content": {"application/json": {"schema": {"$ref": "#/components/schemas/ChatRequest"}}}}, "responses": {"200": {"description": "Provider response"}, "400": {"description": "Invalid request"}, "502": {"description": "Provider unavailable"}}}},
        "/v1/audio/speech": {"post": {"summary": "Synthesize Vietnamese/code-switched speech with KorvaTTS", "requestBody": {"required": True, "content": {"application/json": {"schema": {"$ref": "#/components/schemas/SpeechRequest"}}}}, "responses": {"200": {"description": "44.1 kHz mono WAV audio", "content": {"audio/wav": {"schema": {"type": "string", "format": "binary"}}}}}}},
        "/config/endpoints": {"get": {"summary": "List endpoint profiles", "responses": {"200": {"description": "Profiles"}}}, "post": {"summary": "Create endpoint profile", "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object"}}}}, "responses": {"201": {"description": "Created"}}}},
        "/config/endpoints/{profileId}": {"put": {"summary": "Update endpoint profile", "parameters": [{"in": "path", "name": "profileId", "required": True, "schema": {"type": "string"}}], "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object"}}}}, "responses": {"200": {"description": "Updated"}}}, "delete": {"summary": "Delete endpoint profile", "parameters": [{"in": "path", "name": "profileId", "required": True, "schema": {"type": "string"}}], "responses": {"200": {"description": "Deleted"}}}},
        "/config/endpoints/order": {"put": {"summary": "Reorder endpoint profiles", "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object", "required": ["ids"], "properties": {"ids": {"type": "array", "items": {"type": "string"}}}}}}}, "responses": {"200": {"description": "Reordered"}}}},
    },
}

SWAGGER_HTML = """<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>SynthDub API</title><link rel=\"stylesheet\" href=\"https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css\"></head><body><div id=\"swagger-ui\"></div><script src=\"https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js\"></script><script>window.ui=SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',deepLinking:true,persistAuthorization:false,validatorUrl:null,displayRequestDuration:true});</script></body></html>"""


def make_handler(runtime: LocalRuntime) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "SynthDubLocal/2"
        protocol_version = "HTTP/1.1"

        def log_request(self, code: Any = "-", size: Any = "-") -> None:
            route = self.path.split("?", 1)[0]
            quiet = (route == "/health" and str(code) == "200") or (route == "/logs/events" and str(code) == "202")
            log_fn = LOG_HTTP.debug if quiet else LOG_HTTP.info
            log_fn("HTTP client=%s method=%s route=%s status=%s bytes=%s",
                   self.client_address[0], self.command, route, code, size)

        def log_message(self, format: str, *args: Any) -> None:
            LOG_HTTP.debug("HTTP client=%s route=%s detail=%s", self.client_address[0],
                           self.path.split("?", 1)[0], format % args if args else format)

        def _origin(self) -> str | None:
            origin = self.headers.get("Origin")
            if origin is None:
                return None
            if len(origin) > 160:
                self._json(403, {"error": {"message": "origin not allowed"}}, cors=False)
                return ""
            if origin.startswith("chrome-extension://"):
                match = re.fullmatch(r"chrome-extension://([a-p]{32})", origin)
                if not match or (runtime.extension_id and match.group(1) != runtime.extension_id):
                    self._json(403, {"error": {"message": "origin not allowed"}}, cors=False)
                    return ""
                return origin
            parsed = urlsplit(origin)
            host = self.headers.get("Host", "")
            if parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1") and origin == f"http://{host}":
                return origin
            self._json(403, {"error": {"message": "origin not allowed"}}, cors=False)
            return ""

        def _cors(self, origin: str | None) -> None:
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, X-SynthDub-LLM-Endpoint, X-SynthDub-LLM-Key, X-SynthDub-Request-ID, X-SynthDub-Job-ID, X-SynthDub-Stage, X-SynthDub-Segment-ID, X-SynthDub-Slot-Sec")
                self.send_header("Access-Control-Max-Age", "300")

        def _headers(self, status: int, content_type: str, length: int, origin: str | None) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(length))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self._cors(origin)
            self.end_headers()

        def _json(self, status: int, value: Any, *, origin: str | None = None, cors: bool = True) -> None:
            body = json_bytes(value)
            self._headers(status, "application/json; charset=utf-8", len(body), origin if cors else None)
            self.wfile.write(body)

        def _html(self, body: str) -> None:
            encoded = body.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'none'; style-src https://cdn.jsdelivr.net 'unsafe-inline'; script-src https://cdn.jsdelivr.net 'unsafe-inline'; connect-src 'self'; img-src data: https://validator.swagger.io; font-src https://cdn.jsdelivr.net")
            self.end_headers()
            self.wfile.write(encoded)

        def _authorized(self, origin: str | None) -> bool:
            supplied = self.headers.get("Authorization", "").encode("utf-8")
            expected = f"Bearer {runtime.token}".encode("utf-8")
            if not secrets.compare_digest(supplied, expected):
                LOG.warning("Request rejected route=%s reason=bad-key", self.path)
                self._json(401, {"error": {"message": "local pairing token required"}}, origin=origin)
                return False
            return True

        def _read_payload(self, origin: str | None, max_bytes: int = MAX_REQUEST_BYTES) -> dict[str, Any] | None:
            raw_length = self.headers.get("Content-Length", "")
            try:
                length = int(raw_length)
            except ValueError:
                self._json(411, {"error": {"message": "Content-Length required"}}, origin=origin)
                return None
            if length < 1 or length > max_bytes:
                self._json(413, {"error": {"message": "request body size is invalid"}}, origin=origin)
                return None
            try:
                payload = json.loads(self.rfile.read(length))
            except (json.JSONDecodeError, UnicodeDecodeError):
                self._json(400, {"error": {"message": "request body must be valid JSON"}}, origin=origin)
                return None
            if not isinstance(payload, dict):
                self._json(400, {"error": {"message": "request body must be a JSON object"}}, origin=origin)
                return None
            return payload

        def do_OPTIONS(self) -> None:
            origin = self._origin()
            if origin == "":
                return
            if origin is None:
                self._json(403, {"error": {"message": "extension origin required"}})
                return
            self._headers(204, "text/plain", 0, origin)

        def do_GET(self) -> None:
            route = self.path.split("?", 1)[0]
            if route == "/docs" or route == "/docs/":
                self._html(SWAGGER_HTML)
                return
            if route == "/openapi.json":
                self._json(200, OPENAPI_SPEC)
                return
            origin = self._origin()
            if origin == "":
                return
            if not self._authorized(origin):
                return
            if self.path == "/health":
                LOG.debug("Health check passed")
                self._json(200, {
                    "ok": True,
                    "status": "ready",
                    "services": {
                        "llm": bool(runtime.llm_endpoint or runtime.llm_url),
                        "tts": bool(runtime.tts_endpoint or runtime.tts),
                    },
                }, origin=origin)
                return
            if self.path == "/v1/models":
                models = runtime.models()
                LOG.info("Model check passed count=%d", len(models))
                self._json(200, {"object": "list", "data": models}, origin=origin)
                return
            if self.path == "/config/endpoints":
                self._json(200, {"endpoints": public_endpoint_profiles(runtime.endpoint_profiles)}, origin=origin)
                return
            self._json(404, {"error": {"message": "route not found"}}, origin=origin)

        def do_PUT(self) -> None:
            origin = self._origin()
            if origin == "":
                return
            if not self._authorized(origin):
                return
            payload = self._read_payload(origin)
            if payload is None:
                return
            if self.path == "/config/endpoints/order":
                order = payload.get("ids")
                if (not isinstance(order, list) or not all(isinstance(item, str) for item in order)
                    or len(order) != len(runtime.endpoint_profiles)
                    or set(order) != {row["id"] for row in runtime.endpoint_profiles}):
                    self._json(400, {"error": {"message": "order must include each endpoint ID exactly once"}}, origin=origin)
                    return
                candidate = [next(row for row in runtime.endpoint_profiles if row["id"] == item) for item in order]
                if runtime.endpoint_config_file:
                    save_endpoint_profiles(runtime.endpoint_config_file, candidate)
                runtime.endpoint_profiles = candidate
                LOG.info("Endpoint profiles reordered count=%d", len(candidate))
                self._json(200, {"endpoints": public_endpoint_profiles(candidate)}, origin=origin)
                return
            prefix = "/config/endpoints/"
            if not self.path.startswith(prefix):
                self._json(404, {"error": {"message": "route not found"}}, origin=origin)
                return
            profile_id = self.path[len(prefix):]
            old = next((row for row in runtime.endpoint_profiles if row["id"] == profile_id), None)
            if old is None:
                self._json(404, {"error": {"message": "endpoint profile not found"}}, origin=origin)
                return
            merged = {**old, **payload, "id": profile_id}
            if not payload.get("token"):
                merged["token"] = old.get("token", "")
            try:
                updated = validate_endpoint_profile(merged)
                candidate = [updated if row["id"] == profile_id else row for row in runtime.endpoint_profiles]
                validate_profile_collection(candidate)
                if runtime.endpoint_config_file:
                    save_endpoint_profiles(runtime.endpoint_config_file, candidate)
                runtime.endpoint_profiles = candidate
                LOG.info("Endpoint profile updated id=%s service=%s model=%s",
                         updated["id"], updated["service"], updated["model"])
                self._json(200, {"endpoint": public_endpoint_profiles([updated])[0]}, origin=origin)
            except ValueError as error:
                self._json(400, {"error": {"message": str(error)}}, origin=origin)

        def do_DELETE(self) -> None:
            origin = self._origin()
            if origin == "":
                return
            if not self._authorized(origin):
                return
            prefix = "/config/endpoints/"
            if not self.path.startswith(prefix):
                self._json(404, {"error": {"message": "route not found"}}, origin=origin)
                return
            profile_id = self.path[len(prefix):]
            candidate = [row for row in runtime.endpoint_profiles if row["id"] != profile_id]
            if len(candidate) == len(runtime.endpoint_profiles):
                self._json(404, {"error": {"message": "endpoint profile not found"}}, origin=origin)
                return
            try:
                validate_profile_collection(candidate)
                if runtime.endpoint_config_file:
                    save_endpoint_profiles(runtime.endpoint_config_file, candidate)
                runtime.endpoint_profiles = candidate
                LOG.info("Endpoint profile deleted id=%s", profile_id)
                self._json(200, {"endpoints": public_endpoint_profiles(candidate)}, origin=origin)
            except ValueError as error:
                self._json(400, {"error": {"message": str(error)}}, origin=origin)

        def do_POST(self) -> None:
            origin = self._origin()
            if origin == "":
                return
            if not self._authorized(origin):
                return
            max_bytes = MAX_LOG_EVENT_BYTES if self.path == "/logs/events" else MAX_REQUEST_BYTES
            payload = self._read_payload(origin, max_bytes=max_bytes)
            if payload is None:
                return
            try:
                if self.path == "/logs/events":
                    accepted = runtime.record_client_events(payload.get("events"))
                    self._json(202, {"accepted": accepted}, origin=origin)
                    return
                if self.path == "/cancel":
                    request_id = payload.get("request_id")
                    if not isinstance(request_id, str):
                        raise ValueError("request ID is required")
                    active = runtime.cancel_request(request_id)
                    self._json(202, {"accepted": True, "active": active}, origin=origin)
                    return
                if self.path == "/config/llm/models":
                    provider_endpoint = self.headers.get("X-SynthDub-LLM-Endpoint", "").strip()
                    provider_key = self.headers.get("X-SynthDub-LLM-Key", "")
                    status, body, mime = runtime.list_provider_models(provider_endpoint, provider_key)
                    self._headers(status, mime, len(body), origin)
                    self.wfile.write(body)
                    return
                if self.path == "/config/endpoints":
                    profile = validate_endpoint_profile(payload)
                    if any(row["id"] == profile["id"] for row in runtime.endpoint_profiles):
                        raise ValueError("endpoint profile ID already exists")
                    candidate = [*runtime.endpoint_profiles, profile]
                    validate_profile_collection(candidate)
                    if runtime.endpoint_config_file:
                        save_endpoint_profiles(runtime.endpoint_config_file, candidate)
                    runtime.endpoint_profiles = candidate
                    LOG.info("Endpoint profile created id=%s service=%s model=%s",
                             profile["id"], profile["service"], profile["model"])
                    self._json(201, {"endpoint": public_endpoint_profiles([profile])[0]}, origin=origin)
                    return
                if self.path in ("/v1/chat/completions", "/v1/audio/speech"):
                    request_id = self.headers.get("X-SynthDub-Request-ID", "").strip()
                    trace = _extract_trace_headers(self.headers)
                    cancellation = runtime.begin_request(request_id) if request_id else None
                    try:
                        if self.path == "/v1/chat/completions":
                            provider_endpoint = self.headers.get("X-SynthDub-LLM-Endpoint", "").strip()
                            provider_key = self.headers.get("X-SynthDub-LLM-Key", "")
                            status, body, mime = runtime.chat(
                                payload, provider_endpoint=provider_endpoint, provider_key=provider_key,
                                cancellation=cancellation, trace=trace)
                            self._headers(status, mime, len(body), origin)
                            self.wfile.write(body)
                            return
                        audio = runtime.synthesize(payload, cancellation=cancellation, trace=trace)
                        self._headers(200, "audio/wav", len(audio), origin)
                        self.wfile.write(audio)
                        return
                    finally:
                        if request_id and cancellation:
                            runtime.finish_request(request_id, cancellation)
                self._json(404, {"error": {"message": "route not found"}}, origin=origin)
            except RequestCancelled:
                LOG.info("Inference cancelled route=%s", self.path.split("?", 1)[0])
            except ValueError as error:
                self._json(400, {"error": {"message": str(error)}}, origin=origin)
            except Exception as error:  # Keep internals out of the extension response.
                LOG.error("Inference failed route=%s exception=%s", self.path.split("?", 1)[0],
                          type(error).__name__)
                self._json(502, {"error": {"message": "local inference failed; inspect local runtime logs"}}, origin=origin)

    return Handler


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the SynthDub gateway with API LLM + local KorvaTTS (44.1 kHz ONNX).")
    parser.add_argument("--llm-endpoint", default=os.environ.get("SYNTHDUB_LLM_ENDPOINT", ""),
                        help="Optional default upstream LLM chat-completions endpoint")
    parser.add_argument("--tts-endpoint", default=os.environ.get("SYNTHDUB_TTS_ENDPOINT", ""),
                        help="Optional upstream TTS speech endpoint; omitted means local KorvaTTS")
    parser.add_argument("--tts-endpoint-token", default=os.environ.get("SYNTHDUB_TTS_TOKEN", ""))
    parser.add_argument("--tts-voices", default=os.environ.get("SYNTHDUB_TTS_VOICES", ""),
                        help="Comma-separated voice IDs required for an upstream TTS endpoint")
    parser.add_argument("--endpoint-config-file", default=str(Path(__file__).resolve().parent / "endpoints.json"),
                        help="Private JSON file for endpoint config (mode 0600)")
    parser.add_argument("--extension-id", default=os.environ.get("SYNTHDUB_EXTENSION_ID", ""),
                        help="Optional exact Chrome extension ID; pairing token remains required")
    parser.add_argument("--llm-model-id", default=os.environ.get("SYNTHDUB_LLM_MODEL_ID", DEFAULT_LLM_MODEL_ID))
    parser.add_argument("--tts-model-id", default=os.environ.get("SYNTHDUB_TTS_MODEL_ID", DEFAULT_TTS_MODEL_ID))
    parser.add_argument("--bind-host", default=os.environ.get("SYNTHDUB_BIND_HOST", "127.0.0.1"),
                        help="Listen address; use 0.0.0.0 only inside a container with loopback-only port publishing")
    parser.add_argument("--port", type=int, default=18765)
    parser.add_argument("--request-timeout", type=float, default=120.0)
    log_dir = Path(__file__).resolve().parent / "logs"
    parser.add_argument("--log-file", default=str(log_dir / "runtime.log"))
    parser.add_argument("--log-level", default=os.environ.get("SYNTHDUB_LOG_LEVEL", "INFO"))
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        configure_logging(Path(args.log_file).expanduser(), args.log_level)
    except (OSError, ValueError) as error:
        print(f"Cannot configure server logging: {error}", file=sys.stderr)
        return 2
    if not 1 <= args.port <= 65535:
        print("Port must be between 1 and 65535.", file=sys.stderr)
        return 2
    if not math.isfinite(args.request_timeout) or args.request_timeout <= 0:
        print("Request timeout must be finite and positive.", file=sys.stderr)
        return 2
    if any(model_id and not re.fullmatch(r"[A-Za-z0-9._:/+-]{1,120}", model_id)
           for model_id in (args.llm_model_id, args.tts_model_id)):
        print("Model IDs must use 1–120 safe ASCII letters, numbers, dot, underscore, colon, slash, plus, or hyphen.", file=sys.stderr)
        return 2
    if args.extension_id and not re.fullmatch(r"[a-p]{32}", args.extension_id):
        print("Extension ID must contain exactly 32 letters from a through p.", file=sys.stderr)
        return 2
    token = os.environ.get("SYNTHDUB_LOCAL_TOKEN") or secrets.token_urlsafe(32)
    if len(token) < 32 or any(char.isspace() for char in token):
        print("SYNTHDUB_LOCAL_TOKEN must contain at least 32 characters and no whitespace.", file=sys.stderr)
        return 2
    LOG.info("Starting SynthDub gateway; TTS=korvatts")
    try:
        runtime = LocalRuntime.start(args, token)
        llm_configured = bool(runtime.llm_endpoint or runtime.llm_url
                              or any(row["service"] == "llm" for row in runtime.endpoint_profiles))
        tts_configured = bool(runtime.tts or runtime.tts_endpoint
                              or any(row["service"] == "tts" for row in runtime.endpoint_profiles))
        LOG.info("Services loaded; llm=%s tts=%s", llm_configured, tts_configured)
    except (OSError, ValueError, RuntimeError) as error:
        LOG.error("Startup failed: %s", error)
        print(f"Cannot start SynthDub server: {error}", file=sys.stderr)
        return 1
    try:
        server = ThreadingHTTPServer((args.bind_host, args.port), make_handler(runtime))
    except OSError as error:
        runtime.close()
        LOG.error("Cannot bind server port: %s", error)
        print(f"Cannot bind SynthDub server port: {error}", file=sys.stderr)
        return 1
    server.daemon_threads = True
    LOG.info("Ready; gateway=%s:%d", args.bind_host, args.port)
    print(f"SynthDub server ready — http://127.0.0.1:{args.port}/v1")
    print(f"Extension pairing token: {token}")
    print(f"Logs: {Path(args.log_file).expanduser()}", flush=True)

    def request_shutdown(signum: int, _frame: Any) -> None:
        LOG.info("Shutdown requested signal=%s", signum)
        threading.Thread(target=server.shutdown, name="server-shutdown", daemon=True).start()

    signal.signal(signal.SIGTERM, request_shutdown)
    signal.signal(signal.SIGINT, request_shutdown)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()
        runtime.close()
        LOG.info("Stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
