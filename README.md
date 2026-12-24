# 🎬 VideoForge

**A local-first video conversion and AI upscaling workstation, built for footage nothing else will open.**

Developed by **[Soubhik Sadhu](https://github.com/SoubhLance)**

![Version](https://img.shields.io/badge/version-1.0.0-orange)
![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-required-007808?logo=ffmpeg&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-blue)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)

---

## Why VideoForge

Old `.dat`, `.vob`, `.flv`, `.3gp`, and `.mpeg` files — VCD rips, DVD backups, early-2000s camcorder exports — routinely fail to import into modern NLEs like **Adobe Premiere Pro** and **After Effects**. Commercial converters that handle this reliably are usually paid, subscription-gated, or bundled with bloatware.

VideoForge was built to solve that specific problem after running into it firsthand: a free, local, open-source tool that transcodes legacy formats into edit-ready modern containers, with optional AI upscaling for recovering detail from low-resolution source footage.

No uploads, no cloud processing, no subscription — everything runs on your machine.

---

## Screenshots

**Workstation UI** — dark-themed desktop layout with format selection, encoder profile, deinterlacing, and neural upscaling controls in the inspector panel:

<img width="1919" height="953" alt="image" src="https://github.com/user-attachments/assets/beb76d4f-30fd-4996-8301-af9e7cdfd5d4" />


---

## Features

- **Format Conversion** — MP4, AVI, MKV, MOV, WebM, FLV, 3GP, MPEG, GIF, and audio extraction (MP3, WAV, AAC, FLAC), including legacy DAT (VCD) and VOB (DVD) sources
- **AI Upscaling** — Neural super-resolution via Real-ESRGAN (2×, 4×, with three models)
- **Enhancement Filters** — FFmpeg-powered noise reduction (`nlmeans`) and edge sharpening (`unsharp`)
- **Deinterlacing** — YADIF filter for fixing interlacing artifacts on old DAT/VOB/VHS-sourced video
- **Honest AI Status** — AI options are disabled when Real-ESRGAN or a compatible GPU is missing, never replaced by a plain resize
- **Damaged Sources** — AI exports go on past damaged frames, stay in sync and list the damaged times in the report
- **Live Preview** — Built-in player with timeline scrubbing and timecode display
- **Native-style File Browser** — Pick output directories without leaving the app
- **Encode Queue** — FIFO job queue with real-time progress via Server-Sent Events
- **One-click Presets** — Web (720p), High Quality (1080p), 4K Master, GIF, Archive, and Audio-only
- **Five Themes** — Dark (default), Dusk, Ocean, Forest and Arctic. The choice is saved
- **Works Offline** — The font and all images are part of the app
- **Keyboard Shortcuts** — `Ctrl+O` Import, `Ctrl+E` Export, `Ctrl+N` Clear workspace
- **Metadata Probe** — FFprobe integration for codec, resolution, FPS, and bitrate inspection

---

## System Requirements

### 💻 Minimum (CPU only)

| Component | Requirement |
|---|---|
| OS | Windows 10 64-bit |
| CPU | Intel Core i3 / AMD Ryzen 3, 4 cores |
| RAM | 8 GB |
| Storage | 5 GB free space, plus space for input/output videos |
| GPU | Not required |
| Graphics | Integrated Intel/AMD graphics is sufficient for basic conversion |
| Display | 1280×720 |
| Internet | Not required |

> **⚠️ AI Upscaling on CPU-only systems:** VideoForge runs fine without a dedicated GPU for format conversion and audio extraction. Real-ESRGAN AI upscaling needs a Vulkan-compatible GPU and is disabled without one.

### 🚀 Recommended

| Component | Recommended |
|---|---|
| OS | Windows 11 64-bit |
| CPU | Intel Core i7 (5th gen+) / AMD Ryzen 7 (3rd gen+) |
| RAM | 16 GB |
| Storage | SSD, 10 GB+ free |
| GPU | NVIDIA GTX 1660 or better |
| VRAM | 6–8 GB+ |
| Display | 1920×1080 |
| Internet | Not required |

### 🤖 AI Upscaling — GPU Requirements

| | Requirement |
|---|---|
| **Minimum** | Vulkan-compatible GPU, ~2–4 GB VRAM |
| **Recommended** | NVIDIA GTX 1660 or better, 6–8 GB VRAM |
| **Verified working** | NVIDIA GeForce RTX 4060 Laptop GPU |

Real-ESRGAN NCNN Vulkan requires a Vulkan-compatible GPU. Without one, the AI options are disabled. Normal exports, Denoise and Sharpen still work.

---

## Prerequisites

| Tool | Required | Notes |
|---|---|---|
| **Node.js** | Yes — v18+ | [nodejs.org](https://nodejs.org/) |
| **FFmpeg** | Yes | Must be available on your system `PATH`. [ffmpeg.org](https://ffmpeg.org/download.html) |
| **Real-ESRGAN** | Optional | Enables AI upscaling. Installed via `node setup-tools.js` (Windows portable binary) |

---

## Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/SoubhLance/VideoForge.git
cd VideoForge

# 2. Install dependencies
npm install

# 3. (Optional) Install AI upscaling tools — Windows
node setup-tools.js

# 4. Start the server
npm run dev
```

Open **http://localhost:3000** in your browser.

> A packaged Windows installer (Electron + NSIS) is planned — see [Roadmap](#roadmap).

---

## Project Structure

```
VideoForge/
├── server.js              # Express server — API routes, FFmpeg pipeline, job queue
├── ai-upscaler.js         # Real-ESRGAN integration — GPU check, chunked upscaling, time estimate
├── paths.js               # Where exports, uploads and temp files are stored
├── storage.js             # Safe cleanup and export naming
├── settings.js            # Saved choices, such as the theme
├── job-control.js         # Tracks and stops running processes
├── encoders.js            # NVENC test and encoder choice
├── preview.js             # Direct playback or a short preview clip
├── ai-tools.js            # Real-ESRGAN download and model list
├── security.js            # Request checks and content policy
├── preload.js             # Desktop bridge: import in place, folder dialog, history file
├── setup-tools.js         # Auto-installer for the Real-ESRGAN portable binary
├── package.json
├── public/
│   ├── index.html         # Main UI — desktop shell layout
│   ├── app.js             # Frontend logic — upload, preview, convert, folder browser
│   ├── styles.css         # Layout, dialogs, animations
│   ├── themes.css         # Font and the colours of the five themes
│   ├── themes.js          # Theme buttons
│   ├── fonts/             # Hanken Grotesk and its license
│   └── splash/            # Startup screen of the desktop app
├── models/                # The Recommended AI model and the Real-ESRGAN licenses
├── tools/                 # Real-ESRGAN binary + its own models (auto-installed)
├── uploads/                # Copies of imported files in browser mode (auto-cleaned)
├── outputs/                # Exports in browser mode (never auto-cleaned)
└── temp/                    # AI pipeline temporary frames
```

---

## Configuration

**Environment variables**

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port. The desktop app uses a free port if it is taken |

**Output directory** — the desktop app saves to `Videos/VideoForge` and browser mode saves to `outputs/`. Existing files are never overwritten. To change it, click **Choose…** in Export Settings to pick any writable directory. The server validates write permissions before accepting.

**Quality presets**

| Preset | CRF (H.264) | VP9 CRF | MPEG Quality | Audio Bitrate | Encode Speed |
|---|---|---|---|---|---|
| High | 18 | 25 | qscale: 2 | 192 kbps | Medium |
| Medium | 23 | 31 | qscale: 5 | 128 kbps | Fast |
| Low | 28 | 38 | qscale: 8 | 96 kbps | Very Fast |

---

## AI Upscaling & Enhancement

VideoForge integrates **Real-ESRGAN NCNN Vulkan** for GPU-accelerated upscaling:

1. Run `node setup-tools.js` to download the portable binary and its models. The Recommended model is already in `models/`
2. Enable **Neural Super-Resolution** in Export Settings
3. Choose a mode:
   - **2× Scale** — Real-ESRGAN, double resolution
   - **4× Scale** — Real-ESRGAN, quadruple resolution
   - **AI Model** — Recommended, Animation or Best quality (see below)
   - **Light denoise** — optional, runs before the AI
   - VideoForge times a few frames first and asks before exports over 30 minutes
   - **Denoise** — `nlmeans` noise reduction
   - **Sharpen** — `unsharp` mask filter

Requires a Vulkan-compatible GPU. If Real-ESRGAN or the GPU is missing, the AI options are disabled. A model whose files are missing cannot be chosen.

**Models and measured speed**

| Model in the app | Real-ESRGAN model | 352×288 | 854×480 | 1280×720 | 1920×1080 | GPU memory |
|---|---|---|---|---|---|---|
| **Recommended** (default) | `realesr-general-x4v3` | 25 fps | 10 fps | 2.9 fps | 1.8 fps | about 0.7 GB |
| **Animation** | `realesr-animevideov3` | 70 fps | 17 fps | 7.4 fps | 3.5 fps | about 0.9 GB |
| **Best quality – very slow** | `realesrgan-x4plus` | 2.0 fps | 0.6 fps | 0.26 fps | 0.11 fps | about 2.5 GB |

These are source frames per second for 2× on an RTX 4060 Laptop GPU (8 GB) with 24 CPU threads and 16 GB of RAM. They cover the AI step only, in short tests with other programs open, so expect them to vary. A whole export is slower than the AI step alone: with Recommended, a damaged 5-minute 352×288 VCD video took 5 min 41 s (22 fps) from start to finished file.

VideoForge uses the fastest tile and thread settings from these tests. It saves fewer frames at once when free RAM is low, and switches to smaller settings for the rest of the export if the GPU fails.

**Damaged sources** — Old discs often have unreadable spots. The export goes on: FFmpeg repairs what it can, and where nothing can be read the last good frame is held, so the length and the sound stay in sync. The export report lists the damaged times.

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/upload` | Upload a copy (browser mode; the desktop app reads files in place) |
| `GET` | `/api/preview/:id` | Short preview clip for formats the player cannot open |
| `GET` | `/api/probe/:id` | Get video metadata (FFprobe) |
| `GET` | `/api/stream/:id` | Stream uploaded video for preview |
| `POST` | `/api/convert` | Start a conversion/upscaling job |
| `GET` | `/api/jobs` | Status, speed and ETA of every export |
| `POST` | `/api/cancel/:id` | Cancel a queued or running export |
| `GET` | `/api/download/:id` | Download the converted file |
| `GET` | `/api/ai-status` | Check Real-ESRGAN availability |
| `POST` | `/api/ai-check` | Look for the GPU and AI files again |
| `POST` | `/api/ai-estimate` | Time a few frames and estimate an AI export |
| `GET` | `/api/output-path` | Get the current output directory |
| `POST` | `/api/set-output-path` | Set a custom output directory |
| `GET` | `/api/settings` | Get the saved settings |
| `POST` | `/api/settings` | Change settings, for example `{"theme":"ocean"}` |
| `GET` | `/api/browse-dirs` | Browse folders (browser mode only) |

The server only accepts connections from this computer. In the desktop app, every request also needs a token that is created at each start.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + O` | Import media file |
| `Ctrl + E` | Start export/conversion |
| `Ctrl + N` | Clear workspace |
| `Escape` | Close menus/dialogs |

---

## Supported Formats

**Input:** `.mp4` `.avi` `.mkv` `.mov` `.flv` `.webm` `.mpeg` `.mpg` `.3gp` `.dat` `.vob` `.mp3` `.wav` `.aac` `.flac`

**Output:** `MP4` `AVI` `MKV` `MOV` `WebM` `FLV` `3GP` `MPEG` `GIF` `MP3` `WAV` `AAC` `FLAC`

DAT and VOB files (VCD/DVD) are auto-detected and decoded as raw video/audio streams.

---

## Troubleshooting

| Issue | Solution |
|---|---|
| `FFmpeg not found` | Install FFmpeg and add it to your system PATH |
| `AI upscaler unavailable` | Run `node setup-tools.js`, or install Real-ESRGAN manually into `tools/` |
| `Port already in use` | Run on a different port: `PORT=3001 npm run dev` |
| `Lost connection to server` | Check the terminal for errors; the server recovers from most crashes automatically |
| `Conversion fails` | Check the encode queue error message; try a different format or quality preset |

---

## Roadmap

- [x] Electron + NSIS packaged installer for Windows (`VideoForge Setup 1.0.0.exe`)
- [ ] macOS Universal DMG packaging (Coming Soon — CI workflow setup ready)
- [ ] Linux AppImage / Deb packaging (Coming Soon)
- [ ] Batch conversion queue improvements


---

## Contributing

VideoForge is free and open source, and contributions are genuinely welcome. If you hit a bug or want to add a feature:

1. Fork the repository
2. Create a branch (`git checkout -b fix/your-fix`)
3. Commit your changes with a clear message
4. Open a pull request describing what changed and why

Please open an issue first for larger changes so we can align on approach before you put in the work.

---

## License & Attribution

VideoForge is released under the **[MIT License](LICENSE)**. In short: you're free to use, modify, and distribute this software, including commercially, provided the original copyright notice and license text are retained in any copy or substantial portion of the code.

**On forks that misrepresent authorship:** the MIT license requires the original copyright notice to remain intact in any redistributed copy — removing it and claiming the work as your own is a license violation, not a legal gray area. If you come across a fork or republished copy that strips attribution:

- Git commit history and repository timestamps on the [original repo](https://github.com/SoubhLance/VideoForge) serve as evidence of authorship and are preserved by GitHub even after forking.
- Violations on GitHub can be reported through [GitHub's DMCA takedown process](https://github.com/contact/dmca), citing the original repository and commit history.
- Genuine forks that credit the original project are exactly what MIT licensing is meant to encourage — this only applies to copies that erase attribution entirely.

```
Copyright (c) 2026 Soubhik Sadhu
```

---

## Acknowledgments

Built on [FFmpeg](https://ffmpeg.org/) and [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) (BSD 3-Clause). The license notices are in [models/THIRD-PARTY-LICENSES.txt](models/THIRD-PARTY-LICENSES.txt). The font is [Hanken Grotesk](public/fonts/OFL-LICENSE.txt) (SIL Open Font License).
