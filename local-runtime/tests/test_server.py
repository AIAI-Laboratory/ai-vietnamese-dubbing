import argparse
import io
import json
import struct
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import wave
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402


class FakeTTS:
    sample_rate = 44100

    def __init__(self):
        self.calls = []

    def list_preset_voices(self):
        return ["khanh_vy", "quang_huy"]

    def infer(self, text, voice, speed=1.05):
        self.calls.append((text, voice, speed))
        return [0.0, 0.5, -0.5, 0.0]


class FakeResponse:
    status = 200
    headers = {"Content-Type": "application/json"}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self, _limit=-1):
        return b'{"choices":[]}'


class RuntimeTests(unittest.TestCase):
    def runtime(self):
        return server.LocalRuntime(
            token="test-token",
            extension_id="a" * 32,
            llm_url="http://127.0.0.1:8766/v1",
            tts=FakeTTS(),
            llm_model_id="test-llm",
            tts_model_id="korvatts",
            voices={"khanh_vy", "quang_huy"},
            request_timeout=1,
        )

    def test_speech_returns_mono_44khz_wav_and_validates_model_voice_speed(self):
        runtime = self.runtime()
        body = runtime.synthesize({
            "model": "korvatts",
            "input": "Xin chào.",
            "voice": "khanh_vy",
            "response_format": "wav",
            "speed": 1.0,
        })
        with wave.open(io.BytesIO(body), "rb") as audio:
            self.assertEqual(audio.getnchannels(), 1)
            self.assertEqual(audio.getframerate(), 44100)
            self.assertEqual(audio.getsampwidth(), 2)
            self.assertEqual(audio.getnframes(), 4)
        self.assertEqual(runtime.tts.calls, [("Xin chào.", "khanh_vy", 1.05)])

        runtime.synthesize({
            "model": "korvatts",
            "input": "Nhanh hơn.",
            "voice": "quang_huy",
            "speed": 1.2,
        })
        self.assertEqual(runtime.tts.calls[-1], ("Nhanh hơn.", "quang_huy", 1.2))

        invalid_requests = [
            {"model": "wrong", "input": "Xin chào.", "voice": "khanh_vy"},
            {"model": "korvatts", "input": "Xin chào.", "voice": "unknown"},
            {"model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy", "speed": 0.4},
            {"model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy", "speed": 2.5},
            {"model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy", "speed": float("nan")},
            {"model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy", "speed": True},
            {"model": "korvatts", "input": "x" * 2001, "voice": "khanh_vy"},
            {"model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy", "response_format": "mp3"},
        ]
        for payload in invalid_requests:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    runtime.synthesize(payload)

    def test_configured_endpoint_urls_reject_plaintext_remote_and_credentials(self):
        self.assertEqual(server.validate_endpoint("https://llm.example/v1/chat/completions", "LLM"),
                         "https://llm.example/v1/chat/completions")
        self.assertEqual(server.validate_endpoint("http://127.0.0.1:9000/v1", "TTS"),
                         "http://127.0.0.1:9000/v1")
        for value in ("http://remote.example/v1", "https://user:pass@host/v1", "https://host/v1?key=x"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                server.validate_endpoint(value, "endpoint")

    def test_llm_and_tts_are_forwarded_to_separate_configured_endpoints(self):
        runtime = server.LocalRuntime(
            token="gateway-token", extension_id="a" * 32,
            llm_url="", tts=None, llm_model_id="cloud-llm",
            tts_model_id="cloud-tts", voices={"vi"}, request_timeout=1,
            llm_endpoint="https://llm.example/v1/chat/completions",
            tts_endpoint="https://tts.example/v1/audio/speech", tts_token="tts-secret",
        )
        calls = []

        def fake_request(endpoint, body, headers, timeout, cancellation, max_bytes):
            calls.append({"endpoint": endpoint, "headers": headers, "body": body})
            if endpoint.startswith("https://tts.example"):
                return 200, b"RIFF-audio", "audio/wav"
            return 200, b'{"choices":[]}', "application/json"

        with patch.object(server, "provider_http_request", fake_request):
            runtime.chat({"model": "cloud-llm", "messages": [{"role": "user", "content": "hi"}]})
            audio = runtime.synthesize({"model": "cloud-tts", "input": "Xin chào", "voice": "vi"})
        self.assertEqual(calls[0]["endpoint"], "https://llm.example/v1/chat/completions")
        self.assertNotIn("Authorization", calls[0]["headers"])
        self.assertEqual(calls[1]["endpoint"], "https://tts.example/v1/audio/speech")
        self.assertEqual(calls[1]["headers"]["Authorization"], "Bearer tts-secret")
        self.assertEqual(audio, b"RIFF-audio")

    def test_provider_model_discovery_uses_extension_key_and_returns_safe_ids(self):
        runtime = self.runtime()
        calls = []

        class ModelsResponse(FakeResponse):
            def read(self, _limit=-1):
                return b'{"data":[{"id":"gpt-4.1-mini"},{"id":"ollama:latest"},{"id":"bad model"}]}'

        def fake_urlopen(request, timeout):
            calls.append(request)
            return ModelsResponse()

        with patch.object(server.urllib.request, "urlopen", fake_urlopen):
            status, body, _mime = runtime.list_provider_models(
                "https://provider.example/v1/chat/completions", "extension-only-secret")

        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["data"], [{"id": "gpt-4.1-mini"}, {"id": "ollama:latest"}])
        self.assertEqual(calls[0].full_url, "https://provider.example/v1/models")
        self.assertEqual(calls[0].headers["Authorization"], "Bearer extension-only-secret")

    def test_extension_supplied_llm_endpoint_and_key_are_forwarded_without_server_profile(self):
        runtime = self.runtime()
        calls = []
        payload = {"model": "custom/chat-model", "messages": [{"role": "user", "content": "hi"}]}

        def fake_request(endpoint, body, headers, timeout, cancellation, max_bytes):
            calls.append({"endpoint": endpoint, "headers": headers, "body": body})
            return 200, b'{"choices":[]}', "application/json"

        with patch.object(server, "provider_http_request", fake_request):
            runtime.chat(payload, provider_endpoint="https://provider.example/v1/chat/completions",
                         provider_key="extension-only-secret")

        self.assertEqual(calls[0]["endpoint"], "https://provider.example/v1/chat/completions")
        self.assertEqual(calls[0]["headers"]["Authorization"], "Bearer extension-only-secret")
        self.assertEqual(json.loads(calls[0]["body"])["model"], "custom/chat-model")
        self.assertFalse(any(row.get("token") == "extension-only-secret" for row in runtime.endpoint_profiles))

    def test_llm_profile_token_is_rejected_and_legacy_file_is_sanitized(self):
        llm_profile = {
            "id": "llm", "label": "LLM", "service": "llm",
            "endpoint": "https://llm.example/v1/chat/completions", "model": "cloud-llm",
            "token": "provider-secret",
        }
        with self.assertRaisesRegex(ValueError, "supplied by the extension per request"):
            server.validate_endpoint_profile(llm_profile)

        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "endpoints.json"
            config.write_text(json.dumps({"endpoints": [
                llm_profile,
                {"id": "tts", "label": "KorvaTTS", "service": "tts",
                 "endpoint": "local://korvatts", "model": "korvatts",
                 "token": "", "voices": "khanh_vy"},
            ]}), encoding="utf-8")
            profiles = server.load_endpoint_profiles(config)

            self.assertEqual(profiles[0]["token"], "")
            self.assertNotIn("provider-secret", config.read_text(encoding="utf-8"))
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)

    def test_validate_endpoint_profile_accepts_only_korvatts_as_native_local_tts(self):
        profile = server.validate_endpoint_profile({
            "id": "local-tts", "label": "KorvaTTS", "service": "tts",
            "endpoint": "local://korvatts", "model": "korvatts", "voices": "khanh_vy,quang_huy",
        })
        self.assertEqual(profile["endpoint"], "local://korvatts")
        self.assertEqual(profile["voices"], "khanh_vy,quang_huy")

        for legacy in ("local://zerotts", "local://vieneu-v3-turbo", "local://vieneu-v3-nano"):
            with self.subTest(endpoint=legacy), self.assertRaises(ValueError):
                server.validate_endpoint_profile({
                    "id": "old", "label": "Old", "service": "tts",
                    "endpoint": legacy, "model": "old", "voices": "v1",
                })

    def test_start_without_llm_enters_setup_mode_with_single_korvatts_profile(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "endpoints.json"
            args = argparse.Namespace(
                endpoint_config_file=str(config), llm_endpoint="",
                tts_endpoint="", tts_endpoint_token="", tts_voices="",
                llm_model_id="", tts_model_id="korvatts",
                extension_id="a" * 32, request_timeout=2,
            )
            with patch.object(server, "load_local_tts", return_value=FakeTTS()):
                runtime = server.LocalRuntime.start(args, "pairing-token")
                reloaded = server.LocalRuntime.start(args, "pairing-token")

            self.assertEqual([row["service"] for row in runtime.endpoint_profiles], ["tts"])
            self.assertEqual([row["id"] for row in runtime.models()], ["korvatts"])
            self.assertFalse(runtime.llm_endpoint)
            self.assertEqual([row["id"] for row in reloaded.models()], ["korvatts"])
            with self.assertRaisesRegex(ValueError, "No LLM endpoint is configured"):
                runtime.chat({"model": "any-model", "messages": [{"role": "user", "content": "hi"}]})

    def test_start_migrates_and_deduplicates_legacy_local_profiles_to_single_korvatts(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "endpoints.json"
            config.write_text(json.dumps({"endpoints": [
                {"id": "llm", "label": "LLM", "service": "llm",
                 "endpoint": "https://llm.example/v1/chat/completions", "model": "cloud-llm", "token": "old-secret"},
                {"id": "old-zero", "label": "ZeroTTS", "service": "tts",
                 "endpoint": "local://zerotts", "model": "zerotts-onnx", "token": "", "voices": "huuduc"},
                {"id": "old-turbo", "label": "VieNeu Turbo", "service": "tts",
                 "endpoint": "local://vieneu-v3-turbo", "model": "vieneu-v3-turbo", "token": "", "voices": "Mai Anh"},
                {"id": "old-nano", "label": "VieNeu Nano", "service": "tts",
                 "endpoint": "local://vieneu-v3-nano", "model": "vieneu-v3-nano", "token": "", "voices": "Minh Quân"},
            ]}), encoding="utf-8")
            args = argparse.Namespace(endpoint_config_file=str(config), extension_id="a" * 32, request_timeout=2)
            with patch.object(server, "load_local_tts", return_value=FakeTTS()):
                runtime = server.LocalRuntime.start(args, "pairing-token")

            tts_profiles = [row for row in runtime.endpoint_profiles if row["service"] == "tts"]
            self.assertEqual(len(tts_profiles), 1)
            self.assertEqual(tts_profiles[0]["endpoint"], "local://korvatts")
            self.assertEqual(tts_profiles[0]["model"], "korvatts")
            self.assertEqual(set(tts_profiles[0]["voices"].split(",")), {"khanh_vy", "quang_huy"})
            self.assertNotIn("old-secret", config.read_text(encoding="utf-8"))
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)

    def test_start_persists_remote_profiles_and_reloads_without_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "endpoints.json"
            args = argparse.Namespace(
                endpoint_config_file=str(config), llm_endpoint="https://llm.example/v1/chat/completions",
                tts_endpoint="https://tts.example/v1/audio/speech",
                tts_endpoint_token="tts-secret", tts_voices="vi", llm_model_id="cloud-llm",
                tts_model_id="cloud-tts", extension_id="a" * 32, request_timeout=2,
            )
            runtime = server.LocalRuntime.start(args, "pairing-token")
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)
            self.assertEqual([row["id"] for row in runtime.models()], ["cloud-llm", "cloud-tts"])
            public = server.public_endpoint_profiles(runtime.endpoint_profiles)
            self.assertNotIn("token", public[0])

            args.llm_endpoint = ""
            args.tts_endpoint = ""
            reloaded = server.LocalRuntime.start(args, "pairing-token")
            self.assertEqual(reloaded.llm_endpoint, "https://llm.example/v1/chat/completions")
            self.assertEqual(reloaded.endpoint_profiles[0]["token"], "")

    def test_chat_proxy_is_pinned_to_loopback_and_rejects_unknown_model(self):
        runtime = self.runtime()
        captured = {}

        def fake_request(endpoint, body, headers, timeout, cancellation, max_bytes):
            captured["url"] = endpoint
            captured["headers"] = headers
            captured["timeout"] = timeout
            captured["payload"] = json.loads(body)
            return 200, b'{"choices":[]}', "application/json"

        with patch.object(server, "provider_http_request", fake_request):
            status, body, mime = runtime.chat({
                "model": "test-llm",
                "messages": [{"role": "user", "content": "Xin chào"}],
                "max_tokens": 64,
            })

        self.assertEqual(status, 200)
        self.assertIn(b"choices", body)
        self.assertEqual(mime, "application/json")
        self.assertEqual(captured["url"], "http://127.0.0.1:8766/v1/chat/completions")
        self.assertNotIn("Authorization", captured["headers"])
        self.assertEqual(captured["payload"]["model"], "test-llm")
        self.assertFalse(captured["payload"]["stream"])
        for invalid in (
            {"model": "wrong", "messages": [{"role": "user", "content": "hi"}]},
            {"messages": [{"role": "user", "content": "hi"}], "max_tokens": True},
            {"messages": [{"role": "user", "content": "hi"}], "stream": True},
        ):
            with self.assertRaises(ValueError):
                runtime.chat(invalid)

    def test_cancelling_provider_request_closes_the_upstream_connection(self):
        cancellation = server.CancellationSignal()
        started = threading.Event()
        closed = threading.Event()
        failures = []

        class BlockingConnection:
            def __init__(self, *_args, **_kwargs):
                pass

            def request(self, *_args, **_kwargs):
                started.set()
                closed.wait(2)
                raise OSError("connection closed")

            def close(self):
                closed.set()

        def run_request():
            try:
                server.provider_http_request(
                    "https://provider.example/v1/chat/completions", b"{}", {}, 2,
                    cancellation, 1024)
            except Exception as error:
                failures.append(error)

        with patch.object(server.http.client, "HTTPSConnection", BlockingConnection):
            thread = threading.Thread(target=run_request)
            thread.start()
            self.assertTrue(started.wait(1))
            cancellation.cancel()
            thread.join(timeout=2)

        self.assertFalse(thread.is_alive())
        self.assertTrue(closed.is_set())
        self.assertIsInstance(failures[0], server.RequestCancelled)

    def test_cancelled_local_tts_waiter_does_not_start_another_inference(self):
        runtime = self.runtime()
        cancellation = server.CancellationSignal()
        waiting = threading.Event()
        failures = []

        class BusyLock:
            def acquire(self, timeout=None):
                waiting.set()
                time.sleep(min(timeout or 0, 0.1))
                return False

            def release(self):
                raise AssertionError("cancelled waiter must not release a lock it never acquired")

        runtime.tts_lock = BusyLock()

        def synthesize():
            try:
                runtime.synthesize({
                    "model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy",
                    "response_format": "wav", "speed": 1.0,
                }, cancellation=cancellation)
            except Exception as error:
                failures.append(error)

        thread = threading.Thread(target=synthesize)
        thread.start()
        self.assertTrue(waiting.wait(1))
        cancellation.cancel()
        thread.join(timeout=1)

        self.assertFalse(thread.is_alive())
        self.assertIsInstance(failures[0], server.RequestCancelled)
        self.assertEqual(runtime.tts.calls, [])

    def test_endpoint_profile_crud_labels_order_and_private_persistence(self):
        with tempfile.TemporaryDirectory() as directory:
            config_path = Path(directory) / "endpoints.json"
            runtime = self.runtime()
            runtime.endpoint_config_file = config_path
            runtime.endpoint_profiles = [
                {"id": "llm-1", "label": "LLM chính", "service": "llm",
                 "endpoint": "https://llm.example/v1/chat/completions", "model": "llm-a", "token": ""},
                {"id": "tts-1", "label": "TTS chính", "service": "tts",
                 "endpoint": "https://tts.example/v1/audio/speech", "model": "tts-a", "token": "tts-secret", "voices": "vi"},
            ]
            httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(runtime))
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            root = f"http://127.0.0.1:{httpd.server_port}"
            headers = {"Authorization": "Bearer test-token", "Origin": "chrome-extension://" + "a" * 32}

            def request(method, path, body=None):
                data = json.dumps(body).encode() if body is not None else None
                req_headers = {**headers, "Content-Type": "application/json"} if body is not None else headers
                request_obj = urllib.request.Request(root + path, data=data, headers=req_headers, method=method)
                with urllib.request.urlopen(request_obj, timeout=2) as response:
                    return response.status, json.loads(response.read()) if response.readable() else {}

            try:
                status, created = request("POST", "/config/endpoints", {
                    "label": "LLM phụ", "service": "llm",
                    "endpoint": "https://backup.example/v1/chat/completions", "model": "llm-b",
                })
                self.assertEqual(status, 201)
                profile_id = created["endpoint"]["id"]
                self.assertFalse(any(key == "token" for key in created["endpoint"]))
                self.assertFalse(created["endpoint"]["has_token"])
                request("PUT", f"/config/endpoints/{profile_id}", {"label": "LLM dự phòng"})
                request("PUT", "/config/endpoints/order", {"ids": ["tts-1", profile_id, "llm-1"]})
                _, listed = request("GET", "/config/endpoints")
                self.assertEqual([row["label"] for row in listed["endpoints"]], ["TTS chính", "LLM dự phòng", "LLM chính"])
                self.assertEqual(request("DELETE", f"/config/endpoints/{profile_id}")[0], 200)
                self.assertEqual([row["model"] for row in server.load_endpoint_profiles(config_path)], ["tts-a", "llm-a"])
                self.assertEqual(config_path.stat().st_mode & 0o777, 0o600)
                status, _ = request("DELETE", "/config/endpoints/llm-1")
                self.assertEqual(status, 200)
                self.assertEqual([row["service"] for row in server.load_endpoint_profiles(config_path)], ["tts"])
            finally:
                httpd.shutdown()
                httpd.server_close()
                thread.join(timeout=2)

    def test_server_requires_token_and_scopes_cors_to_chrome_extension(self):
        runtime = self.runtime()
        httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(runtime))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{httpd.server_port}/health"
        origin = "chrome-extension://" + "a" * 32
        try:
            request = urllib.request.Request(url, headers={
                "Authorization": "Bearer test-token",
                "Origin": origin,
            })
            with urllib.request.urlopen(request, timeout=2) as response:
                self.assertEqual(json.loads(response.read())["ok"], True)
                self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), origin)

            model_request = urllib.request.Request(
                f"http://127.0.0.1:{httpd.server_port}/v1/models",
                headers={"Authorization": "Bearer test-token", "Origin": origin},
            )
            with urllib.request.urlopen(model_request, timeout=2) as response:
                self.assertEqual([item["id"] for item in json.loads(response.read())["data"]],
                                 ["test-llm", "korvatts"])

            with self.assertLogs("synthdub", level="WARNING") as log:
                unauthorized = urllib.request.Request(url, headers={"Origin": origin})
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(unauthorized, timeout=2)
                self.assertEqual(error.exception.code, 401)
                self.assertEqual(error.exception.headers.get("Access-Control-Allow-Origin"), origin)

                unicode_token = urllib.request.Request(url, headers={
                    "Authorization": "Bearer é",
                    "Origin": origin,
                })
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(unicode_token, timeout=2)
                self.assertEqual(error.exception.code, 401)
            self.assertEqual(len(log.records), 2)

            cancellation = runtime.begin_request("cancel-integration")
            cancel_request = urllib.request.Request(
                f"http://127.0.0.1:{httpd.server_port}/cancel",
                data=json.dumps({"request_id": "cancel-integration"}).encode(),
                headers={"Authorization": "Bearer test-token", "Origin": origin,
                         "Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(cancel_request, timeout=2) as response:
                self.assertEqual(response.status, 202)
                self.assertTrue(json.loads(response.read())["accepted"])
            self.assertTrue(cancellation.cancelled)
            runtime.finish_request("cancel-integration", cancellation)

            hostile = urllib.request.Request(url, headers={"Origin": "https://example.com"})
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(hostile, timeout=2)
            self.assertEqual(error.exception.code, 403)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

    def test_swagger_openapi_and_extension_auth_work_without_a_configured_extension_id(self):
        runtime = self.runtime()
        runtime.extension_id = ""
        httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(runtime))
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        root = f"http://127.0.0.1:{httpd.server_port}"
        try:
            with urllib.request.urlopen(root + "/docs", timeout=2) as response:
                self.assertIn(b"swagger-ui", response.read())
            with urllib.request.urlopen(root + "/openapi.json", timeout=2) as response:
                spec = json.loads(response.read())
                self.assertIn("/v1/chat/completions", spec["paths"])
                self.assertIn("/cancel", spec["paths"])
                self.assertIn("/config/llm/models", spec["paths"])
                self.assertIn("X-SynthDub-LLM-Key", str(spec))

            extension_origin = "chrome-extension://" + "b" * 32
            request = urllib.request.Request(root + "/health", headers={
                "Authorization": "Bearer test-token", "Origin": extension_origin,
            })
            with urllib.request.urlopen(request, timeout=2) as response:
                self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), extension_origin)

            preflight = urllib.request.Request(root + "/config/llm/models", method="OPTIONS", headers={
                "Origin": extension_origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type,x-synthdub-llm-endpoint,x-synthdub-llm-key,x-synthdub-request-id",
            })
            with urllib.request.urlopen(preflight, timeout=2) as response:
                allowed_headers = response.headers.get("Access-Control-Allow-Headers", "")
                self.assertIn("X-SynthDub-LLM-Key", allowed_headers)
                self.assertIn("X-SynthDub-Request-ID", allowed_headers)

            docs_origin_request = urllib.request.Request(root + "/health", headers={
                "Authorization": "Bearer test-token", "Origin": root,
            })
            with urllib.request.urlopen(docs_origin_request, timeout=2) as response:
                self.assertEqual(response.headers.get("Access-Control-Allow-Origin"), root)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

    def test_encode_pcm16_handles_lists_numpy_and_non_finite_values(self):
        samples = [0.0, 0.5, -0.5, 2.0, -2.0, float("nan"), float("inf"), float("-inf")]
        pcm = server.encode_pcm16(samples)
        values = struct.unpack(f"<{len(samples)}h", pcm)
        self.assertEqual(values, (0, 16384, -16384, 32767, -32767, 0, 32767, -32767))

        import numpy as np
        arr = np.array(samples, dtype=np.float32).reshape(2, 4)
        self.assertEqual(server.encode_pcm16(arr), pcm)
        self.assertEqual(server.encode_pcm16([]), b"")

    def test_korva_adapter_caches_voice_style_and_defaults_to_natural_speed(self):
        class FakeKorva:
            sample_rate = 44100

            def __init__(self):
                self.get_voice_calls = []
                self.synth_calls = []

            def list_voices(self):
                return ["khanh_vy", "quang_huy"]

            def get_voice(self, name):
                self.get_voice_calls.append(name)
                return {"style_for": name}

            def synthesize(self, text, voice, lang="vi", total_steps=12, speed=1.05):
                self.synth_calls.append((text, voice, lang, total_steps, speed))
                return [0.0, 0.1, -0.1, 0.0], 0.1

        adapter = object.__new__(server.KorvaTtsAdapter)
        adapter.total_steps = 12
        adapter.num_threads = 6
        adapter._tts = FakeKorva()
        adapter.sample_rate = 44100
        adapter._voice_cache = {}

        adapter.infer("Câu một.", "khanh_vy")
        adapter.infer("Câu hai.", "khanh_vy")
        self.assertEqual(adapter._tts.get_voice_calls, ["khanh_vy"])
        self.assertEqual(adapter._tts.synth_calls[0][1], {"style_for": "khanh_vy"})
        self.assertEqual(adapter._tts.synth_calls[0][4], 1.05)

    def test_provider_pool_reuses_keep_alive_connection_and_retries_stale(self):
        created = []

        class FakeResp:
            def __init__(self, payload, will_close=False):
                self.status = 200
                self.will_close = will_close
                self._payload = payload

            def read(self, _limit=-1):
                return self._payload

            def getheader(self, _name, default=""):
                return "application/json"

        class FakeConn:
            def __init__(self, *_args, **_kwargs):
                self.idx = len(created)
                self.requests = 0
                self.closed = False
                self.sock = None
                created.append(self)

            def request(self, *_args, **_kwargs):
                self.requests += 1
                if self.idx == 0 and self.requests == 2:
                    raise server.http.client.RemoteDisconnected("stale")

            def getresponse(self):
                return FakeResp(b'{"ok":true}', will_close=False)

            def close(self):
                self.closed = True

        pool = server._ConnectionPool()
        with patch.object(server, "_PROVIDER_POOL", pool), \
             patch.object(server.http.client, "HTTPConnection", FakeConn):
            s1, b1, _ = server.provider_http_request(
                "http://127.0.0.1:9999/v1/chat/completions", b"{}", {}, 2, None, 1024)
            self.assertEqual((s1, b1, len(created)), (200, b'{"ok":true}', 1))
            s2, b2, _ = server.provider_http_request(
                "http://127.0.0.1:9999/v1/chat/completions", b"{}", {}, 2, None, 1024)
            self.assertEqual((s2, b2, len(created)), (200, b'{"ok":true}', 2))
            self.assertTrue(created[0].closed)
            s3, b3, _ = server.provider_http_request(
                "http://127.0.0.1:9999/v1/chat/completions", b"{}", {}, 2, None, 1024)
            self.assertEqual((s3, b3, len(created)), (200, b'{"ok":true}', 2))
            self.assertEqual(created[1].requests, 2)

    def test_configure_logging_splits_component_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            server.configure_logging(root / "runtime.log", "INFO")
            try:
                server.LOG.info("master-entry")
                server.LOG_LLM.info("llm-entry")
                server.LOG_TTS.info("tts-entry")
                server.LOG_CLIENT.info("client-entry")
                server.LOG_HTTP.info("http-entry")
                for name in ("runtime.log", "llm.log", "tts.log", "client.log", "http.log"):
                    self.assertTrue((root / name).exists(), f"missing {name}")
                self.assertIn("llm-entry", (root / "llm.log").read_text(encoding="utf-8"))
                self.assertNotIn("tts-entry", (root / "llm.log").read_text(encoding="utf-8"))
                self.assertIn("tts-entry", (root / "tts.log").read_text(encoding="utf-8"))
                self.assertIn("client-entry", (root / "client.log").read_text(encoding="utf-8"))
                self.assertIn("http-entry", (root / "http.log").read_text(encoding="utf-8"))
                master_text = (root / "runtime.log").read_text(encoding="utf-8")
                for token in ("master-entry", "llm-entry", "tts-entry", "client-entry", "http-entry"):
                    self.assertIn(token, master_text)
            finally:
                for lg in (server.LOG, server.LOG_LLM, server.LOG_TTS, server.LOG_CLIENT, server.LOG_HTTP):
                    server._reset_logger_handlers(lg)

    def test_logs_events_endpoint_requires_auth_sanitizes_and_validates(self):
        runtime = self.runtime()
        http_server = server.ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(runtime))
        port = http_server.server_address[1]
        thread = threading.Thread(target=http_server.serve_forever, daemon=True)
        thread.start()
        try:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(urllib.request.Request(
                    f"http://127.0.0.1:{port}/logs/events",
                    data=json.dumps({"events": []}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                ), timeout=2)
            self.assertEqual(ctx.exception.code, 401)

            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                server.configure_logging(root / "runtime.log", "INFO")
                try:
                    payload = {
                        "events": [
                            {
                                "component": "playback",
                                "level": "warn",
                                "event": "window_cut_tail",
                                "job_id": "job-abc",
                                "fields": {"seg": 12, "remaining_sec": 0.42, "api_key": "SECRET"},
                            },
                        ],
                    }
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/logs/events",
                        data=json.dumps(payload).encode("utf-8"),
                        headers={
                            "Authorization": "Bearer test-token",
                            "Content-Type": "application/json",
                        },
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=2) as resp:
                        self.assertEqual(resp.status, 202)
                        self.assertEqual(json.loads(resp.read())["accepted"], 1)
                    client_text = (root / "client.log").read_text(encoding="utf-8")
                    self.assertIn("[playback]", client_text)
                    self.assertIn("job=job-abc", client_text)
                    self.assertIn("event=window_cut_tail", client_text)
                    self.assertIn("seg=12", client_text)
                    self.assertNotIn("SECRET", client_text)
                    self.assertNotIn("api_key", client_text)
                finally:
                    for lg in (server.LOG, server.LOG_LLM, server.LOG_TTS, server.LOG_CLIENT, server.LOG_HTTP):
                        server._reset_logger_handlers(lg)

            with self.assertRaises(ValueError):
                runtime.record_client_events("not-a-list")
            with self.assertRaises(ValueError):
                runtime.record_client_events([{"event": "x"}] * (server.MAX_LOG_EVENTS_BATCH + 1))
        finally:
            http_server.shutdown()
            http_server.server_close()

    def test_synthesize_logs_slot_metrics_and_overflow_warning(self):
        runtime = self.runtime()
        # FakeTTS returns 4 samples; patch sample_rate so 4 samples = 2.0s audio.
        runtime.tts.sample_rate = 2
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            server.configure_logging(root / "runtime.log", "INFO")
            try:
                runtime.synthesize(
                    {"model": "korvatts", "input": "Xin chào.", "voice": "khanh_vy", "speed": 1.2},
                    trace={"job_id": "job-42", "segment_id": "7", "slot_sec": 1.0},
                )
                tts_text = (root / "tts.log").read_text(encoding="utf-8")
                self.assertIn("job=job-42", tts_text)
                self.assertIn("seg=7", tts_text)
                self.assertIn("slot=1.00s", tts_text)
                self.assertIn("audio=2.00s", tts_text)
                self.assertIn("ratio=2.00", tts_text)
                self.assertIn("overflow=1.00s", tts_text)
                self.assertIn("speed=1.20", tts_text)
                self.assertIn("TTS overflow job=job-42 seg=7", tts_text)
            finally:
                for lg in (server.LOG, server.LOG_LLM, server.LOG_TTS, server.LOG_CLIENT, server.LOG_HTTP):
                    server._reset_logger_handlers(lg)

    def test_postprocess_tts_waveform_trims_leading_silence_and_limits_peak(self):
        import numpy as np

        sr = 1000
        # 200ms leading silence, then 100ms speech with peak 1.2
        silence = np.zeros(200, dtype=np.float32)
        speech = np.full(100, 1.2, dtype=np.float32)
        raw = np.concatenate([silence, speech])

        processed = server.postprocess_tts_waveform(raw, sr)
        # Should keep ~30ms leading silence + 100ms speech = 130 samples
        self.assertEqual(len(processed), 130)
        self.assertLessEqual(float(np.max(np.abs(processed))), 0.9801)
        self.assertAlmostEqual(float(np.max(np.abs(processed))), 0.98, places=3)
        # First sample of fade-in should be 0.0 (no DC click)
        self.assertEqual(float(processed[0]), 0.0)


if __name__ == "__main__":
    unittest.main()
