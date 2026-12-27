<p align="center"><img src="extension/icons/synthdub-logo.svg" width="72" alt="SynthDub logo"></p>
<h1 align="center">SynthDub — AI Vietnamese Dubbing</h1>
<p align="center">A Chrome extension for Vietnamese dubbing and synchronized bilingual subtitles on Coursera and YouTube.</p>
<p align="center"><a href="README.vi.md">Tiếng Việt</a> · English</p>

SynthDub runs with a single lightweight companion server that handles two jobs:
1. **LLM proxy**: forwards translation requests to any OpenAI-compatible API endpoint you configure in the extension (keys stay in Chrome storage and are never persisted or logged by the server).
2. **Local TTS**: synthesizes 44.1 kHz Vietnamese speech (with native English–Vietnamese code-switching for technical lectures) using **KorvaTTS** (Supertonic 3 ONNX, CPU-optimized, ~4× realtime).

There is no model sprawl, no silent fallback, and no direct provider call from browser content scripts.

## Quick start

1. **Prerequisites**: Docker Engine + Docker Compose v2 (or Python 3.11+ with `uv` for native mode).
2. **Start the server**:
   ```bash
   ./scripts/start-compose.sh
   # or: make up
   ```
   This generates a mode-`0600` root `.env` containing only `SYNTHDUB_LOCAL_TOKEN`, builds the slim KorvaTTS server image, and starts it at `http://127.0.0.1:18765`.
   Copy the pairing token from `.env` or `docker compose logs server`.
3. **Load the extension**:
   - Open `chrome://extensions`
   - Enable **Developer mode**
   - Click **Load unpacked** and select `extension/`
4. **Configure in Options**:
   - **01 · Connection**: keep `http://127.0.0.1:18765/v1`, paste the pairing token, click **Check connection**.
   - **02 · LLM**: choose **OpenAI-compatible API**, enter Base URL (e.g. `https://api.openai.com/v1`), Model ID (or click **Load models**), and API key, then save and test.
   - **03 · Voice**: default is **`korvatts`** / **`khanh_vy`** (10 built-in voices: 5 female, 5 male). Preview directly from Options.
   - **04 · Preferences**: toggle **Fast mode** to skip the secondary LLM review pass (~40–50% lower translation latency), adjust supported sites, initial speech rate, and theme.
5. **Watch a video** on Coursera or YouTube and click the **SynthDub** button on the player control bar.

## Key features

- **Fast-start streaming pipeline**: the first batch covers 30 seconds so playback begins quickly; subsequent 2-minute batches prefetch LLM translations in the background while the current batch synthesizes speech.
- **Natural Vietnamese + English code-switching**: built-in **KorvaTTS** (44.1 kHz, 10 preset voices) handles mixed technical terms cleanly on CPU without a GPU.
- **In-player voice switching**: switch between all 10 voices directly inside the video player control panel and re-synthesize without re-translating.
- **Automatic timeline & speech-rate sync**: measures actual WAV durations incrementally per voice (`[server, model, voice]`), calibrates future syllable budgets via EMA, fits playback speed naturally between `0.90×` and `1.15×` (pitch-preserved), and runs an 80 ms drift loop.
- **Long-video stability**: sliding-window `<audio>` DOM pool keeps at most 4 active media elements around the playhead (avoiding Chrome's media-player cap), backed by a **128 MB** IndexedDB cache.
- **Optional Fast Mode**: skips the secondary LLM review pass for maximum speed when using strong translation models.
- **Interactive API docs**: Swagger UI at `http://127.0.0.1:18765/docs` and OpenAPI JSON at `/openapi.json`.

## Built-in voices (`korvatts`)

| Gender | Voice IDs |
| :--- | :--- |
| Female (5) | `khanh_vy` *(default)*, `bao_kim`, `ngoc_huyen`, `phuong_linh`, `quynh_nhu` |
| Male (5) | `gia_bao`, `hoang_nam`, `huu_dat`, `quang_huy`, `thanh_phong` |

## Documentation & tuning

See the [server guide](local-runtime/README.md) for native `uv` execution, environment variables (`SYNTHDUB_KORVA_STEPS`, `SYNTHDUB_TTS_THREADS`, `SYNTHDUB_PORT`, `SYNTHDUB_LOG_LEVEL`), benchmarks, Docker volumes, logs, and API endpoints.

## Development

```bash
npm ci --ignore-scripts
make check
```

`make check` runs JS/shell/Python syntax checks, TypeScript `checkJs`, Node unit tests, and Python server tests (all mocked, zero paid API calls). `make start` runs checks and opens an isolated Chrome profile.

## Privacy & security

- Server binds strictly to loopback (`127.0.0.1:18765`) and requires Bearer pairing token authentication.
- Root `.env` stores only the pairing token (mode `0600`). LLM API keys stay in Chrome extension storage (unencrypted — protect your browser profile) and are forwarded per request without being persisted or logged by the gateway.
- Non-loopback upstream endpoints must use HTTPS. Original video/audio is never uploaded.

## License

[Apache-2.0](LICENSE). Third-party provider APIs and models have their own terms.
