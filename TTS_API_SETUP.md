# LLM and TTS API setup

The extension sends OpenAI-compatible chat-completion and speech requests directly to the configured HTTPS API gateway. Both use the same Base URL and API key; there is no local server or `.env` file.

## Configure

In the extension's **Options**, set:

```text
Base URL:          https://api.xah.io/v1
Shared API key:    (from your gateway account)
Translation model: deepseek-v4.1-flash
TTS model:         namth/grok-voice-latest
Voice:             alloy
Speed:             1.2
```

Save the settings and test the LLM and TTS APIs separately. Each test sends a small request and may incur a charge. The chat endpoint is `/chat/completions`; TTS uses `/audio/speech` and must return binary audio. Speech speed is adjustable from 0.7× to 1.5×. CKEY documents `language: "vi"` for `namth/grok-voice-latest` and `Speakvela/ElevenLabs-TTS`; the extension adds that field for those two model routes. CKEY does not publish a Vietnamese Voice ID catalog. The UI offers Grok voice presets (`Ara`, `Eve`, `Leo`, `Rex`, `Sal`) and `alloy`; support depends on the selected route, so preview voices with your own key. For another provider, set its OpenAI-compatible API base URL and corresponding model/voice IDs. Grant the requested host permission when saving.

Equivalent requests:

```bash
curl 'https://api.xah.io/v1/chat/completions' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"Translate this sentence."}]}'

curl 'https://api.xah.io/v1/audio/speech' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"model":"namth/grok-voice-latest","input":"Xin chào","voice":"alloy","response_format":"mp3","speed":1.2,"language":"vi"}' \
  --output speech.mp3
```

## Credential and privacy notes

The shared key is stored in Chrome's extension-local storage and sent as a Bearer token from the service worker. This removes the local proxy, but it is not server-side secret storage: users with access to the Chrome profile/extension can access the key. Use a dedicated, restricted/budget-limited key if the provider supports it, avoid shared devices, and revoke exposed keys.

Caption text is sent to the configured LLM gateway. Translated Vietnamese text is sent to the same gateway's TTS endpoint once per sentence; costs and provider data-retention policies apply. The video and its original audio are not uploaded by this extension. Real audio latency and quality need a live request with a valid API key; catalog lookup alone cannot establish them.
