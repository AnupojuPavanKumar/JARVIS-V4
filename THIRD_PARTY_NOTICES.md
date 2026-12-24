# Third-Party Notices

This repository is licensed under the **MIT License** (see [LICENSE](LICENSE)). The MIT License applies only to original JARVIS source code. Third-party dependencies, vendored assets, model weights, and bundled binaries remain under their respective upstream licenses.

> **Not legal advice.** Verify exact upstream license texts and binary redistribution terms before publishing public installers (`TASKS.md` `E9-01` / `E9-02`).

## Production npm dependencies (`jarvis/package.json`)

| Package | Version | License (from `jarvis/package-lock.json`) |
|---|---|---|
| `@vladmandic/human` | `3.3.6` | `MIT` |
| `diff` | `9.0.0` | `BSD-3-Clause` |
| `dompurify` | `3.5.1` | `MPL-2.0 OR Apache-2.0` |
| `pdf-parse` | `2.4.5` | `Apache-2.0` |

## Runtime / vendored renderer assets (`jarvis/renderer/vendor/`)

| Asset | Source / Version | License |
|---|---|---|
| `human/human.js` & `human/models/*` | `@vladmandic/human` (`3.3.6`) | `MIT` (see `jarvis/renderer/vendor/human/LICENSE`) |
| `purify.min.js` | `dompurify` (`3.5.1`) | `MPL-2.0 OR Apache-2.0` |
| `highlight.min.js` & `github-dark.min.css` | `highlight.js` (`11.9.0`) | `BSD-3-Clause` |
| `marked.min.js` | `marked` (`9.1.6`) | `MIT` |
| Electron runtime (packaged app) | `electron` (`44.4.3`) | `MIT` (plus Chromium / third-party notices bundled by Electron) |

## Bundled Windows binaries & models (`jarvis/bin/`)

These binaries are tracked in the repo for the Windows build and are **not** re-licensed under MIT. Verify their exact upstream license texts and include required notices/source offers before public binary distribution:

- **`jarvis/bin/whisper/`**: `whisper-cli.exe`, `whisper.dll`, `ggml*.dll`, `models/ggml-base.en-q5_1.bin` (`whisper.cpp` / `ggml` / OpenAI Whisper model weights), plus Microsoft Visual C++ runtime DLLs (`msvcp140.dll`, `vcruntime140.dll`, `vcruntime140_1.dll`, `vcomp140.dll` — check Microsoft redistributable terms).
- **`jarvis/bin/piper/piper/`**: `piper.exe`, `piper_phonemize.dll`, `onnxruntime*.dll`, `libtashkeel_model.ort`, `models/*`, and **`espeak-ng.dll` / `espeak-ng-data/`** — **`espeak-ng` is commonly GPL-3.0 copyleft; review compliance (notice + corresponding source offer or optional external download) before distributing public installers.**
