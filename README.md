# Nine Men's Morris AI

Play nine men's morris against a built-in engine or your own AI. Every AI move is validated against the legal moves for the position, so a weak model can never make an illegal move.

**Live:** https://jctansg.github.io/ninemensmorris-ai/

## Features
- Built-in local engine (negamax + mill/blocking/mobility evaluation) as a zero-setup fallback — fully playable offline
- Optional AI opponent on any OpenAI-compatible endpoint (BYOK), with configurable model, temperature and API key
- Automatic move validation: illegal AI moves are refused and the model is re-asked (up to 3 attempts); captures after a mill are always chosen by the engine
- Tap controls on the classic 24-point board, mill highlights, capture rings, slide/fly targets, undo, new game and score display
- Works as a PWA — installable and cached for offline play
- Twelve languages, picked from the language selector in the topbar

## Languages

English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt — pick a language in the topbar.

## Play

- Works instantly against the built-in local engine — no setup needed
- Optional AI opponent: OpenAI-compatible endpoint in settings; every AI move is validated against the legal moves for the position
- Key stays in this browser's localStorage (`ninemensmorris-ai.v1`)

## Run locally

Any static server from the repo root or this folder:

```bash
python3 -m http.server 8000
# → http://localhost:8000/ninemensmorris-ai/index.html
```

## Structure

```
ninemensmorris-ai/
├── index.html … vn.html   # one page per language
├── style.css              # all styles
├── app.js                 # game engine + AI logic (ES module)
├── i18n.js                # dictionaries + t()/applyStaticI18n()
├── sw.js                  # service worker (PWA offline cache)
├── manifest.webmanifest   # PWA manifest
└── icon.svg / og-image.png
```

## License

MIT
