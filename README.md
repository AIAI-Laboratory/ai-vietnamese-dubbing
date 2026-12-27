<p align="center"><img src="extension/icons/synthdub-logo.svg" width="72" alt="SynthDub logo"></p>
<h1 align="center">SynthDub — AI Vietnamese Dubbing</h1>
<p align="center">A Chrome extension for Vietnamese dubbing and synchronized bilingual subtitles on Coursera and YouTube.</p>
<p align="center"><a href="README.vi.md">Tiếng Việt</a> · English · <a href="docs/ARCHITECTURE.md">Architecture</a> · <a href="local-runtime/README.md">Server Guide</a></p>

SynthDub runs with a single lightweight companion server that handles two jobs:
1. **LLM proxy**: forwards translation requests to any OpenAI-compatible API endpoint you configure in the extension (API keys stay in Chrome storage and are never persisted or logged by the server).
2. **Local TTS**: synthesizes 44.1 kHz Vietnamese speech (with native English–Vietnamese code-switching for technical lectures) using **KorvaTTS** (Supertonic 3 ONNX, CPU-optimized, **~5× realtime**).

There is no model sprawl, no silent fallback, and no direct provider call from browser content scripts.

## System architecture

```mermaid
flowchart LR
    Page["Coursera / YouTube Video"] <--> CS["content.js (Overlay, Subtitles, 80 ms Sync)"]
    CS <-->|"dub-job port"| SW["background.js (Prefetch, Adaptive Speed)"]
    SW <-->|"127.0.0.1:18765 (Bearer Token)"| GW["local-runtime/server.py"]
    GW -->|"Keep-Alive HTTPS"| LLM["OpenAI-Compatible LLM API"]
    GW -->|"ONNX CPU (steps=12, threads=6)"| TTS["KorvaTTS 44.1 kHz + Post-Process"]
    GW --> LOGS["Split Logs: runtime / llm / tts / client / http"]
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full pipeline diagram, sync state machine, module inventory, and troubleshooting guide.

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
   - **04 · Preferences**: toggle **Fast mode** to skip the secondary LLM review pass (~40–50% lower translation latency), adjust supported sites, initial speech rate (`3.3 syl/s`), and theme.
5. **Watch a video** on Coursera or YouTube and click the **SynthDub** button on the player control bar.

## End-to-end streaming & sync flow

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant CS as content.js
    participant SW as background.js
    participant GW as server.py
    participant LLM as LLM API
    participant TTS as KorvaTTS

    User->>CS: Click SynthDub
    CS->>SW: START (videoId, durationSec, normalized cues)
    SW->>GW: POST /v1/chat/completions (Batch 0: 30s + trace headers)
    GW->>LLM: Forward translation request
    LLM-->>GW: Translated JSON
    GW-->>SW: Batch 0 segments
    par Prefetch Batch 1 (120s)
        SW->>GW: POST /v1/chat/completions (Batch 1)
    and Synthesize Batch 0 (adaptive speed 1.05x-1.32x)
        SW->>GW: POST /v1/audio/speech (segment, slotSec)
        GW->>TTS: Synthesize + trim 30ms lead silence + 0.98 peak cap
        TTS-->>GW: 44.1 kHz mono WAV
        GW-->>SW: WAV + metrics logged to tts.log
        SW-->>CS: WINDOW (base64, durationSec, segmentId)
        CS->>CS: Start playback, 80ms sync, tail spillover
    end
    CS-->>SW: Batched playback/sync trace events
    SW-->>GW: POST /logs/events -> client.log
```

## Key features

- **Fast-start streaming pipeline**: Batch 0 covers **30 seconds** so playback starts quickly; subsequent **2-minute** batches prefetch LLM translations in the background while the current batch synthesizes speech.
- **Natural Vietnamese + English code-switching**: built-in **KorvaTTS** (44.1 kHz, 10 preset voices) handles mixed technical terms cleanly on CPU without a GPU, with `30 ms` leading-silence trim, `5 ms` fade-in, and `0.98` soft peak limiting to prevent clipping.
- **Overlap-safe cue & sentence pipeline**: distributes same-second YouTube transcript rows evenly, preserves decimals/filenames/code/abbreviations (`0.01`, `v2.5`, `server.py`, `Dr.`, `U.S.`), filters zero-width windows, and guards against empty or punctuation-only LLM overwrites.
- **Automatic timeline sync & tail protection**: calibrates per-voice speed (`3.3 syl/s` baseline, `RATE_ALPHA = 0.45`, normalized for adaptive speed) across `[server, model, voice]`, scales KorvaTTS natively (`1.05×–1.32×`) and playback (`0.90×–1.35×`, pitch-preserved), lets endings complete into silence gaps (up to `2.0 s`), and allows brief forward spillover (`<= 0.65 s` / `<= 30%` of next slot) without cutting words.
- **Long-video stability**: sliding-window `<audio>` DOM pool keeps at most **4 active media elements** around the playhead, backed by a **128 MB** IndexedDB cache.
- **In-player voice switching & Fast Mode**: switch voices directly in the player without re-translating, or skip the secondary LLM review pass for faster translation.
- **Split service logging & Swagger UI**: traces separated into `/logs/{runtime,llm,tts,client,http}.log`, plus interactive API docs at `http://127.0.0.1:18765/docs`.

## Built-in voices (`korvatts`)

Measured natural rates on CPU at `speed=1.05`, `steps=12` (before adaptive scaling):

| Gender | Voice ID (Measured Rate) |
| :--- | :--- |
| Female (5) | `khanh_vy` *(default, 3.16 syl/s)*, `bao_kim` *(3.30 syl/s)*, `ngoc_huyen` *(3.32 syl/s)*, `phuong_linh` *(3.19 syl/s)*, `quynh_nhu` *(3.22 syl/s)* |
| Male (5) | `gia_bao` *(3.50 syl/s)*, `hoang_nam` *(3.23 syl/s)*, `huu_dat` *(3.10 syl/s)*, `quang_huy` *(3.17 syl/s)*, `thanh_phong` *(3.49 syl/s)* |

## Documentation map

| Document | Contents |
| :--- | :--- |
| [README.md](README.md) | English overview, quick start, features, and voice table. |
| [README.vi.md](README.vi.md) | Vietnamese mirror of this guide. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Detailed Mermaid diagrams, pipeline constants, sync state machine, module map, and troubleshooting. |
| [local-runtime/README.md](local-runtime/README.md) | Docker & native `uv` setup, env vars, benchmarks, split logs, and REST/OpenAPI reference. |

## Development

```bash
npm ci --ignore-scripts
make check
```

`make check` runs JS/shell/Python syntax checks, TypeScript `checkJs`, **143** Node unit tests, and **23** Python server tests (all mocked, zero paid API calls). `make start` runs checks and opens an isolated Chrome profile.

## Privacy & security

- Server binds strictly to loopback (`127.0.0.1:18765`) and requires Bearer pairing token authentication.
- Root `.env` stores only the pairing token (mode `0600`). LLM API keys stay in Chrome extension storage (unencrypted — protect your browser profile) and are forwarded per request without being persisted or logged by the gateway.
- Client telemetry sent to `POST /logs/events` automatically strips any field matching secret/token/key/auth/password patterns.
- Non-loopback upstream endpoints must use HTTPS. Original video/audio is never uploaded.

## License

[Apache-2.0](LICENSE). Third-party provider APIs and models have their own terms.
