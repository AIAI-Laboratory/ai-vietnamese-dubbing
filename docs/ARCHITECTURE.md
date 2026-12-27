# SynthDub — Technical Architecture & Observability

<p><a href="../README.md">English README</a> · <a href="../README.vi.md">Tiếng Việt README</a> · <a href="../local-runtime/README.md">Server Guide</a></p>

This document describes the end-to-end architecture, synchronization algorithms, audio post-processing, split logging pipeline, and debugging workflows for **SynthDub** (Chrome MV3 extension + local KorvaTTS loopback gateway).

---

## 1. System Architecture & Security Boundary

All external LLM calls and local TTS synthesis route through a single loopback-only gateway (`127.0.0.1:18765`). Content scripts never call external providers directly, and LLM API keys never touch server disk or logs.

```mermaid
flowchart TB
    subgraph Browser["Chrome Extension (MV3)"]
        Page["Video Page (Coursera / YouTube)"]
        Content["content/content.js (Overlay, Subtitles, 80 ms Sync)"]
        Pool["Sliding-Window audio Pool (max 4 live elements)"]
        Cache["IndexedDB Cache (128 MB, max 12 videos)"]
        Options["options/options.js (Setup 01-04 & Preview)"]
        Popup["popup/popup.js (Status, Volume, Cache)"]
        Storage["chrome.storage.local (Settings, API Key, Voice Rates)"]
        SW["background.js (Job Orchestrator, Prefetch, Adaptive Speed)"]

        Page <--> Content
        Content <--> Pool
        Content <--> Cache
        Content <-->|"Runtime Port: dub-job"| SW
        Options <--> Storage
        Popup <--> Storage
        SW <--> Storage
    end

    subgraph Boundary["Loopback Boundary (127.0.0.1:18765)"]
        Auth["Bearer Pairing Token + Extension Origin CORS"]
    end

    subgraph Server["local-runtime/server.py"]
        Router["HTTP ThreadingServer & Trace Header Parser"]
        LLMPool["Keep-Alive Connection Pool (HTTP/HTTPS)"]
        Korva["KorvaTTS (Supertonic 3 ONNX, 44.1 kHz, steps=12, threads=6)"]
        PostProc["postprocess_tts_waveform (30 ms trim, 5 ms fade, 0.98 peak)"]
        LogRouter["Split Logger Router (RotatingFileHandler)"]

        Router --> LLMPool
        Router --> Korva
        Korva --> PostProc
        Router --> LogRouter
        LLMPool --> LogRouter
        Korva --> LogRouter
    end

    subgraph Logs["/logs Volume (5 MB rotation)"]
        LRun["runtime.log (master)"]
        LLlm["llm.log"]
        LTts["tts.log"]
        LClient["client.log"]
        LHttp["http.log"]
    end

    LLMAPI["OpenAI-Compatible LLM API (HTTPS)"]

    SW -->|"POST /v1/chat/completions, /v1/audio/speech, /logs/events, /cancel"| Auth
    Options -->|"POST /config/llm/models, GET /health"| Auth
    Popup -->|"GET /health, /v1/models"| Auth
    Auth --> Router
    LLMPool -->|"X-SynthDub-LLM-Key per request (never persisted)"| LLMAPI
    LogRouter --> LRun
    LogRouter --> LLlm
    LogRouter --> LTts
    LogRouter --> LClient
    LogRouter --> LHttp
```

---

## 2. Subtitle → Timeline → Translation → TTS Pipeline

Batch 0 covers only the first **30 seconds** for fast playback start. While Batch `N` synthesizes TTS audio sequentially (`TTS_CONCURRENCY = 1`, matching the gateway's `tts_lock`), Batch `N+1` (120 seconds) prefetches LLM translations in parallel in the background.

```mermaid
flowchart TD
    A["Extract Cues (sites.js & vtt.js)"] -->|"Priority: VTT track src -> transcript panel (scrollTop=0, 20s) -> live textTracks"| B["Monotonic Same-Second Distribution"]
    B --> C["cuesToSentences (plan.js)"]
    C -->|"Boundary scanner preserves decimals, filenames, code, U.S., Dr., Ph.D."| D["Normalize Non-Increasing Starts & Filter windowEnd > start"]
    D --> E["chunkByDuration (Batch 0: 30s, Batch 1+: 120s)"]
    E --> F["Terminology Extraction (cached per videoId)"]
    F --> G["Translate Chunk (baseline 3.3 syl/s, reject empty vi)"]
    G --> H{"Fast Mode enabled?"}
    H -->|"No"| I["LLM Review (semantic, numeric, term, overflow risks)"]
    H -->|"Yes"| J["Enforce Kept Terms (guard empty/punct overwrites)"]
    I --> J
    J --> K["Compact Overflow (guard empty/punct & syl >= 1)"]
    K --> L["Compute Adaptive KorvaTTS Speed (1.05x to 1.32x)"]
    L --> M["Synthesize WAV via /v1/audio/speech (+ trace headers)"]
    M --> N["Waveform Post-Process (30 ms lead trim, 5 ms fade-in, 0.98 peak cap)"]
    N --> O["Stream WINDOW (+ WAV durationSec, segmentId) to content.js"]
    N --> P["Normalize Duration to Base Speed & Update EMA Rate (alpha=0.45)"]
    P --> Q["rebalanceSegments() for Future Unprefetched Batches"]
```

### Key Timing & Budget Constants

| Constant | Value | File | Purpose |
| :--- | :---: | :--- | :--- |
| `DEFAULT_RATE` | `3.3` syl/s | [plan.js](../extension/lib/plan.js) | Matches real measured KorvaTTS Vietnamese rates (`3.10–3.50 syl/s`). |
| `RATE_ALPHA` | `0.45` | [plan.js](../extension/lib/plan.js) | Smooth yet responsive EMA learning per `[server, model, voice]`. |
| `planVersion` | `shared-api-gateway-v4` | [config.js](../extension/lib/config.js) | Forces cache & storage migration when timing baselines change. |
| `firstBatchSeconds` | `30` s | [background.js](../extension/background.js) | Minimizes time-to-first-audio. |
| `TTS_BASE_SPEED` / `TTS_MAX_SPEED` | `1.05` / `1.32` | [background.js](../extension/background.js) | Native KorvaTTS duration scaling for dense sentences. |
| `FIT_RATE_MIN` / `FIT_RATE_MAX` | `0.90` / `1.35` | [content.js](../extension/content/content.js) | Pitch-preserved playback fitting in the browser. |
| `MAX_GAP_TAIL_SEC` | `2.0` s | [content.js](../extension/content/content.js) | Lets sentences finish speaking into following silence gaps. |
| `MAX_SPILLOVER_SEC` / `MAX_SPILLOVER_NEXT_FRACTION` | `0.65` s / `0.30` | [content.js](../extension/content/content.js) | Finishes last few words into the next sentence, which then restarts cleanly at `0`. |
| `POOL_HYDRATE_THRESHOLD` | `4` elements | [content.js](../extension/content/content.js) | Keeps `1` lookbehind + active + `2` lookahead `<audio>` nodes live. |

---

## 3. Playback Synchronization & Tail-Protection State Machine

The 80 ms sync loop in [content.js](../extension/content/content.js) coordinates window transitions, synthesis holds, drift correction, and tail completion so long sentences are not clipped prematurely and skipped sentences are prevented.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> SynthesisHold: User clicks Dub / pending segment
    SynthesisHold --> PlayingWindow: Audio window ready at playhead (resets hold flag)
    SynthesisHold --> Idle: User presses Play ({once:true} removes listener)
    PlayingWindow --> PlayingWindow: 80 ms tickSync (readyState >= 2 drift trim/seek)
    PlayingWindow --> GapTailCompletion: At endSec, wanted=null, rem <= 2.0s
    GapTailCompletion --> PlayingWindow: Window ended or next window starts
    PlayingWindow --> ForwardSpillover: At endSec, rem <= 0.65s and <= 30% next slot
    ForwardSpillover --> PlayingWindow: Previous ended -> next starts from 0 with refit rate
    PlayingWindow --> SynthesisHold: Enters unsynthesized segment
    PlayingWindow --> SeekReset: seeking / seeked event
    SeekReset --> PlayingWindow: Clear effectiveStartSec & hardResync()
    PlayingWindow --> Idle: Video ended / navigation teardown
```

### Nested / Zero-Width Window Protection

- [sites.js](../extension/lib/sites.js) distributes consecutive YouTube transcript rows sharing the same integer timestamp evenly across `[runStart, nextDistinct)`.
- [plan.js](../extension/lib/plan.js) sorts bounded cues, normalizes any remaining non-increasing sentence starts (recorded in `stats.adjustedOverlaps`), and drops degenerate segments where `windowEnd <= start`.
- [windows.js](../extension/lib/windows.js) runs an `O(log n)` binary search in `DUB.windows.pick()`, then falls back to a backward scan if the candidate window does not cover `seconds` (protecting against nested or overlapping windows).

---

## 4. Observability & Split Logging Flow

Every request and client event carries correlation metadata so any issue (slow LLM, overflowing TTS, cut tail, hold release, or `play()` rejection) can be traced to its exact `job` and `seg`.

```mermaid
flowchart LR
    subgraph Ext["Extension"]
        BG["background.js"]
        CS["content.js (batched trace queue)"]
    end

    subgraph Headers["Correlation & Telemetry"]
        H["Headers: X-SynthDub-Job-ID, Stage, Segment-ID, Slot-Sec"]
        E["POST /logs/events (max 50 events / 64 KB, secret-stripped)"]
    end

    subgraph Loggers["Python Loggers (server.py)"]
        LL["synthdub.llm -> llm.log"]
        LT["synthdub.tts -> tts.log"]
        LC["synthdub.client -> client.log"]
        LH["synthdub.http -> http.log"]
        LM["synthdub -> runtime.log + stderr"]
    end

    CS -->|"LOG_CLIENT_EVENTS"| BG
    BG --> H
    BG --> E
    H --> LL
    H --> LT
    E --> LC
    LL --> LM
    LT --> LM
    LC --> LM
    LH --> LM
```

---

## 5. Module Inventory

| Path | Responsibility |
| :--- | :--- |
| [extension/background.js](../extension/background.js) | Service worker orchestrating jobs, LLM proxy calls, prefetch batches, adaptive KorvaTTS speed, normalized EMA rate calibration, and trace forwarding. |
| [extension/content/content.js](../extension/content/content.js) | Player overlay, bilingual subtitles, drag positioning, 80 ms sync loop, gap/spillover tail protection, sliding-window `<audio>` pool, and live voice switching. |
| [extension/lib/plan.js](../extension/lib/plan.js) | Cue-to-sentence boundary scanner, overlap normalization, syllable estimation (VI/EN/numbers/acronyms), prompt builders, JSON parser, and plan verifier. |
| [extension/lib/sites.js](../extension/lib/sites.js) | Coursera and YouTube adapters, transcript panel auto-scroll reader, and same-second cue distributor. |
| [extension/lib/vtt.js](../extension/lib/vtt.js) | VTT parser, `<track src>` fetcher, and live `textTracks` fallback. |
| [extension/lib/windows.js](../extension/lib/windows.js) | Binary-search + fallback window lookup, `fitRate`, ducking envelope decoder, and offset math. |
| [extension/lib/cache.js](../extension/lib/cache.js) | 128 MB / 12-video IndexedDB cache keyed by video, voice, rate, and model versions. |
| [extension/lib/config.js](../extension/lib/config.js) | Shared `planVersion` and `translationPromptVersion` contract. |
| [extension/options/options.js](../extension/options/options.js) | 4-section setup UI (Connection, LLM, Voice preview, Preferences). |
| [extension/popup/popup.js](../extension/popup/popup.js) | Toolbar status, volume controls, subtitle toggles, and cache manager. |
| [local-runtime/server.py](../local-runtime/server.py) | Loopback HTTP gateway, Bearer/CORS enforcement, HTTP keep-alive pool, KorvaTTS adapter, `postprocess_tts_waveform`, split loggers, and Swagger/OpenAPI. |

---

## 6. Troubleshooting by Log File

| Symptom | Primary Log | What to Inspect |
| :--- | :--- | :--- |
| Long sentence clips last words | `/logs/tts.log` & `/logs/client.log` | `TTS overflow` (`ratio > 1.35`, `overflow`) and `[playback] event=window_cut_tail` (`seg`, `remaining_sec`, `fit_rate`). |
| Sentence skipped or silent | `/logs/client.log` & `/logs/tts.log` | `[plan] event=plan_built` (`raw_cues`, `segments`, `adjusted_overlaps`), `[playback] event=play_error`, or missing `seg=` in `tts.log`. |
| Slow translation or retries | `/logs/llm.log` | `stage`, `seconds`, `status`, `bytes` per chunk/review/compact call. |
| Video runs past unsynthesized audio | `/logs/client.log` | `[sync] event=hold_start` and `hold_user_release` with `video_t`. |
| Auth / CORS / connection error | `/logs/http.log` & `/logs/runtime.log` | `status=401/403`, `bad-key`, or upstream connectivity errors. |
