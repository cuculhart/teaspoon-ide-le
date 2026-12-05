# Project conventions

Teaspoon IDE Local Edition - a Japanese-only, offline/local-only fork of
teaspoon-ide. The only AI backend is Ollama on `localhost:11434`.

## Writing

- `CHANGELOG.md` and `readme.md` are Japanese. There is no separate
  `README.ja.md` - `readme.md` is the single documentation file.
- Never write backlog item numbers (L16, A-1, T32, ...) in
  `CHANGELOG.md`, `readme.md`, or GitHub release notes - they are
  internal IDs that end users cannot interpret. Describe the feature
  itself instead.

## Verification

- `npx tsc --noEmit -p .` — type check
- `npm run build:vite` — production build (large-chunk warning is expected)
