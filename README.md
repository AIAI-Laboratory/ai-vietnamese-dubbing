<p align="center"><img src="extension/icons/synthdub-logo.svg" width="72" alt="SynthDub logo"></p>
<h1 align="center">SynthDub — AI Vietnamese Dubbing</h1>
<p align="center">A Chrome extension for Vietnamese voice-over and synchronized subtitles on Coursera and YouTube.</p>
<p align="center"><a href="README.vi.md">Tiếng Việt</a> · English</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/AIAI-Laboratory/ai-vietnamese-dubbing" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/extension-v0.5.0-1b4f9c" alt="Extension version 0.5.0">
  <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-1b4f9c?logo=googlechrome&logoColor=white" alt="Chrome Manifest V3">
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/stargazers"><img src="https://img.shields.io/github/stars/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="GitHub stars"></a>
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/forks"><img src="https://img.shields.io/github/forks/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="GitHub forks"></a>
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/issues"><img src="https://img.shields.io/github/issues/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="Open issues"></a>
  <a href="https://github.com/AIAI-Laboratory/ai-vietnamese-dubbing/pulls"><img src="https://img.shields.io/github/issues-pr/AIAI-Laboratory/ai-vietnamese-dubbing?style=flat" alt="Open pull requests"></a>
</p>

SynthDub turns English captions into Vietnamese speech. Translation and speech generation use a user-configured OpenAI-compatible HTTPS gateway; there is no local server or model runtime.

## Features

- Translates and reviews caption segments with an LLM.
- Generates sentence-level speech with a configurable TTS model, voice, and speed.
- Aligns subtitles and audio to the video timeline; uses quiet gaps where available.
- Measures returned audio and limits fit acceleration to 15%; caches completed segments in IndexedDB.

## Install

1. Clone or download this repository.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Select **Load unpacked** and choose the `extension/` directory.
4. Open **Options** and configure the gateway URL, API key, models, voice, and speed.

The default settings are `https://api.xah.io/v1`, `deepseek-v4.1-flash`, `namth/grok-voice-latest`, `alloy`, and `1.2×`. Model and voice availability depends on the gateway account. API tests send real requests and may incur charges. See [TTS_API_SETUP.md](TTS_API_SETUP.md).

## How it works

![Video-to-dub pipeline and three practical cases: contextual idiom translation, long TTS timing, and IndexedDB reuse](docs/diagrams/dubbing-flow.svg)

## Use

Open a Coursera or YouTube video with English captions, enable the site in **Options → Supported pages**, then start dubbing from the video player.

## Development

```bash
npm ci --ignore-scripts
make check
```

`make check` runs syntax checks, TypeScript `checkJs`, and the Node test suite; it does not call paid APIs. `make start` runs checks and opens a dedicated Chrome profile. Chrome 137+ requires manually loading the unpacked extension through **Developer mode → Load unpacked**.

## Privacy and limitations

- Caption text is sent to the configured LLM gateway; translated text is sent to its TTS endpoint. The video and original audio are not uploaded.
- The API key is stored in `chrome.storage.local`, not in server-side secret storage. Anyone with access to the Chrome profile can access it; use a dedicated key and avoid shared profiles.
- Each sentence normally requires a TTS request. Provider pricing and data-retention policies apply.
- The gateway must permit extension requests (CORS and host permissions). Closing the video tab cancels in-flight work.

## Contributing

Contributions are welcome. Run `make check` before submitting a pull request.

## License

[Apache-2.0](LICENSE). Third-party APIs and models have separate terms.
