# 🎬 VideoForge 2.2.4 Dawn

**A free video editor and converter for Windows that opens old videos and works offline.**

> **Do you still have version 1.0?** It deletes videos in its `outputs` folder after about an hour. Copy your exports to another folder first, then [update](#updating-from-10).

Developed by **[Soubhik Sadhu](https://github.com/SoubhLance)**

![Version](https://img.shields.io/badge/version-2.2.4-orange)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-9.0-007808?logo=ffmpeg&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-blue)
![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)

---

## Why VideoForge

Old `.dat`, `.vob`, `.flv`, `.3gp` and `.mpeg` files, such as VCD and DVD copies or early camcorder videos, often do not open in modern editors. Programs that handle them well usually cost money.

VideoForge opens them, lets you cut and repair them, and saves them in a format that works everywhere. Nothing is uploaded, there is no account and no subscription, and your original files are never changed.

---

## Screenshots

**Editor.** Two videos and a photo with a dissolve, a logo and a title:

![The VideoForge editor with two videos, a photo, a logo and a title on the timeline](docs/editor.png)

**Effects.** Fix faded colours, before and after:

![A faded video before and after Fix faded colours](docs/effects.png)

**AI upscale.** One frame before and after, to compare before a long export:

![One frame of an old video before and after AI upscaling](docs/upscale.png)

All pictures show generated test videos.

---

## Features

**Edit**

- **Cut and join.** Split, trim, delete and move clips, with undo. Videos of another size, shape or frame rate can be joined and are never stretched
- **Layers.** Put videos, photos, logos and music on top of the main video. Move, resize, turn and fade them
- **Photos.** JPG, PNG, WebP and BMP, for as long as you want. Transparent PNGs work on layers
- **Text and shapes.** Titles in 17 fonts, also for Bengali and Hindi, with boxes, circles, arrows and a pen
- **Blur box.** Hides a face or a number plate. It does not follow what moves inside the video
- **Between clips.** Dissolve, Fade to black and Slide
- **Shape and crop.** 16:9, 1:1, 9:16 and other ratios, crop, turn, and Remove black borders
- **Projects.** Save your work in a `.vforge` file. Unsaved work is offered again after a crash (desktop app)

**Repair and improve**

- **Effects.** Fix faded colours, Light and colour, Sharpen, Steady, Warm film, Black and white, Sepia and Old tape. HDR videos cannot have effects
- **AI upscale.** 2× or 4× with Real-ESRGAN on your graphics card, see [what it can and cannot do](#ai-upscaling)
- **Old discs and tapes.** Deinterlace, reduce noise, and export damaged files with picture and sound in sync

**Export**

- **Formats.** MP4, MKV, MOV, WebM, AVI, FLV, 3GP, MPEG, GIF, MP3, WAV, AAC and FLAC
- **Frame rate.** The same as the video, or 1 to 120. Frames are repeated or left out, never blended
- **Queue.** Several exports with progress, speed and time left. Existing files are never overwritten
- **The preview shows the export.** What you see in the editor is what you get

**Works offline.** FFmpeg, the AI models and the fonts are part of the app.

---

## Limits

- **AI cannot bring back lost detail.** It draws detail that looks likely. Faces, text and number plates can look sharper and still be wrong, so do not use it as proof of anything. Use **Preview upscale** first
- **Only tested on Windows 11 with an NVIDIA card** (GeForce RTX 4060 Laptop GPU). AI upscale should also run on AMD and Intel cards with Vulkan, but nobody has checked it. Fast export needs NVIDIA. Without it, exports use the processor
- **macOS and Linux are not tested**, and there is no download for them
- **AI upscale is slow.** VideoForge measures your PC and asks before exports of more than 30 minutes
- **The app is not code signed**, so Windows can warn about it or block it, see [If Windows blocks VideoForge](#if-windows-blocks-videoforge)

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

## Install on Windows

1. Download `VideoForge.Setup.2.2.4.exe` from the [releases page](https://github.com/SoubhLance/VideoForge/releases). There is also `VideoForge.2.2.4.exe`, the portable version: it runs without installing, but it starts more slowly and shows no Windows notifications.
2. Optional: check the file. Run this in PowerShell in the download folder, and compare the result with the SHA-256 on the releases page:

   ```powershell
   Get-FileHash "VideoForge.Setup.2.2.4.exe"
   ```
3. Start the installer, choose a folder and finish. FFmpeg and the AI models are included, so nothing else is needed.
4. Open **VideoForge** from the Start menu or the desktop. The first start can take up to a minute, because Windows checks new programs.

To remove it, use **Settings > Apps > Installed apps**. Your exported videos stay in `Videos\VideoForge`. Do not install the app into that folder.

### Updating from 1.0

**First copy everything out of the `outputs` folder of version 1.0.** While version 1.0 runs, it deletes files in there that are older than one hour, and removing it deletes the rest.

Then install 2.2.4 over the old version. The installer moves what is still in `outputs` to `Videos\VideoForge` before it removes the old version, and never overwrites a file: a second `clip.mp4` becomes `clip_1.mp4`. If a video cannot be moved, the installer stops and the old version stays.

### If Windows blocks VideoForge

**The app is not code signed yet.** Windows does not know who made it, so SmartScreen can show "Windows protected your PC" with an unknown publisher. Only continue if you downloaded it from the releases page above and the SHA-256 matches.

**Smart App Control** in Windows 11 or a virus scanner may block the installer, the app, or only one of its programs. Then VideoForge says which one:

| Program | What does not work without it |
|---|---|
| FFmpeg (`ffmpeg.exe`) | Opening and exporting videos |
| FFprobe (`ffprobe.exe`) | Reading videos |
| Real-ESRGAN (`realesrgan-ncnn-vulkan.exe`) | AI upscale. The rest still works |

There is no "run anyway" for this. **Please leave the protection on.** Wait for a signed version, or use VideoForge on another PC. If VideoForge says that a program is missing or damaged, install it again.

---

## Prerequisites

These are only needed to run VideoForge from the source code.


| Tool | Required | Notes |
|---|---|---|
| **Node.js** | Yes — v22+ | [nodejs.org](https://nodejs.org/) |
| **FFmpeg** | Yes, 8 or newer | On Windows, `node setup-tools.js` installs it into `tools/`. Elsewhere it must be on your `PATH` |
| **Real-ESRGAN** | Optional | Enables AI upscaling. Installed via `node setup-tools.js` (Windows portable binary) |

---

## Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/SoubhLance/VideoForge.git
cd VideoForge

# 2. Install dependencies
npm install

# 3. Get FFmpeg (Windows) and the AI upscaling tools
node setup-tools.js

# 4. Start the server
npm run dev
```

Open **http://localhost:3000** in your browser.

To run the desktop app instead, use `npm run electron`. To build the Windows installer and the portable app, use `npm run dist`. They end up in `dist/`. GitHub also builds both, installs and tests the installer on every push to `main` and for every pull request into `main`, and attaches them to the run.

**Windows is supported. The macOS version is untested**, and its build only starts by hand.

---

## Project Structure

```
VideoForge/
├── server.js              # Express server — API routes, FFmpeg pipeline, job queue
├── ai-upscaler.js         # Real-ESRGAN integration — GPU check, chunked upscaling, time estimate
├── layer-export.js        # Draws the layers into the pictures of an export
├── text-export.js         # Lays the drawn texts on the pictures of an export
├── blur.js                # Blurs the boxes in an export
├── crop.js                # Crops and turns clips, and finds black borders
├── layer-sound.js         # Mixes the sound of all layers for an export
├── sound-copy.js          # Decoded sound of a file, for the player and the mix
├── paths.js               # Where exports, uploads and temp files are stored
├── storage.js             # Safe cleanup and export naming
├── settings.js            # The saved export folder and default encoder
├── recent.js              # Recent files of the desktop app
├── project-file.js        # Reads, checks and writes .vforge files
├── project-session.js     # The open project of the desktop app: save, open, recover
├── autosave.js            # Copies of unsaved work for after a crash
├── unfinished.js          # Remembers .part files until their export has ended
├── processes.js           # Knows every running FFmpeg, FFprobe and AI process, and says why one does not start
├── about.js               # Licenses and system info for the About popup
├── job-control.js         # Tracks and stops running processes
├── encoders.js            # NVENC test and encoder choice
├── preview.js             # Direct playback, on-demand conversion and timeline pictures
├── ai-tools.js            # Real-ESRGAN and FFmpeg downloads and file lists
├── security.js            # Request checks, content policy, and videos that are only lists of other files
├── effect-export.js       # FFmpeg filters for the effects
├── effect-study.js        # Looks at a whole clip, for Fix faded colours and Steady
├── preload.js             # Desktop bridge: import in place, folder dialog, history file
├── setup-tools.js         # Downloads Real-ESRGAN and FFmpeg into tools/
├── make-licenses.js       # Writes the licenses of all npm packages into licenses/
├── package.json
├── public/
│   ├── index.html         # Main UI — desktop shell layout
│   ├── app.js             # Import, export settings, queue, menus
│   ├── styles.css         # Colors and layout
│   ├── player.js          # Playback of the original, and before/after
│   ├── project.js         # The rules of cuts, used by the page and the server
│   ├── editor.js          # The open edit: getting ready, every change and undo
│   ├── effects.js         # What every effect does, for the preview and the export
│   ├── effect-painter.js  # Shows the effects with the graphics card
│   ├── effects-panel.js   # Effects panel, their settings, and Before and after
│   ├── joins.js           # Between clips: the tab, the buttons in the timeline, and their settings
│   ├── studies.js         # Lets the server look at whole clips, one after the other
│   ├── cut-player.js      # Plays only the kept parts, frame by frame
│   ├── layer-player.js    # Shows the layers while playing
│   ├── text.js            # Draws a text, for the preview and the export
│   ├── text-panel.js      # Words, looks, font and colours in the Properties panel
│   ├── shape.js           # Draws shapes, pen drawings and blur boxes
│   ├── tools.js           # The tools beside the picture, and the eyedropper
│   ├── paint-panel.js     # Fill, outline, shadow and background in the Properties panel
│   ├── picker.js          # The colour picker
│   ├── colours.js         # Reads and writes colours
│   ├── meter.js           # Finds out if a title is easy to read
│   ├── fonts.js           # The fonts for texts, and the letters they have
│   ├── cropper.js         # The crop bar and its frame
│   ├── sound-player.js    # Plays the mixed sound of the layers
│   ├── mix.js             # Adds sounds together, used by the page and the server
│   ├── properties.js      # Properties panel, and the frame around a clip in the picture
│   ├── timeline.js        # Timeline panel: clips, trim handles, zoom and pictures
│   ├── layout.js          # Rules of the panels: places, tabs, sizes and what fits
│   ├── panels.js          # Panels in the page: dragging, tabs, edges and menus
│   ├── viewer.js          # Bar above the picture: ratio, picture, zoom and hand
│   ├── work.js            # Projects in the page: title, questions, missing videos
│   ├── ui.js              # Menus, dialogs and messages
│   ├── fonts/             # Hanken Grotesk, the fonts for texts, and their licenses
│   └── splash/            # Startup screen of the desktop app
├── build/                 # App icon, and the installer step that saves the exports of version 1.0
├── docs/                  # Pictures for this page
├── models/                # The Recommended AI model and the Real-ESRGAN licenses
├── licenses/              # Source notice of the bundled FFmpeg, and the licenses of Electron and the npm packages
├── tools/                 # FFmpeg, Real-ESRGAN and its models (auto-installed)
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

**Output directory** — the desktop app saves to `Videos/VideoForge` and browser mode saves to `outputs/`. Existing files are never overwritten. To change it, click **Change** next to Save to and pick any writable directory. The choice is saved. The server validates write permissions before accepting.

**Quality presets**

| Preset | CRF (H.264) | VP9 CRF | MPEG Quality | Audio Bitrate | Encode Speed |
|---|---|---|---|---|---|
| High | 18 | 25 | qscale: 2 | 192 kbps | Medium |
| Medium | 23 | 31 | qscale: 5 | 128 kbps | Fast |
| Low | 28 | 38 | qscale: 8 | 96 kbps | Very Fast |

---

## AI Upscaling

Real-ESRGAN enlarges every frame on your graphics card. It removes blocks and noise and draws clean edges. **It cannot bring back detail that was lost when the video was recorded or compressed.** What it adds is a guess. The **Look** decides how much of it you see: Natural keeps the most of the original.

1. Run `node setup-tools.js` to download the portable binary and its models. The Recommended model is already in `models/`
2. In the export settings, set **AI upscale** to 2× or 4×
3. Choose a mode:
   - **2× Scale** — Real-ESRGAN, double resolution
   - **4× Scale** — Real-ESRGAN, quadruple resolution
   - **AI Model** — Recommended, Animation or Best quality (see below)
   - **Light denoise** — optional, runs before the AI
   - VideoForge times a few frames first and asks before exports over 30 minutes, with a faster model as another choice
   - **Denoise** — `hqdn3d` noise reduction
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

**Damaged sources** — Old discs often have unreadable spots. The export goes on: FFmpeg repairs what it can, and where nothing can be read the last good frame is held, so the length and the sound stay in sync. AI exports list the damaged times when they are done. Normal exports keep the right length and stay in sync too, also when the disc has wrong time stamps.

---

## API Reference

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/upload` | Upload a copy (browser mode; the desktop app reads files in place) |
| `GET` | `/api/preview/:id` | The video from `?from=seconds` on, converted while it is watched |
| `GET` | `/api/frame/:id/:index` | One of 12 small pictures for the timeline |
| `POST`, `GET` | `/api/edit/:id` | Get a file ready for cutting, and its progress |
| `POST` | `/api/edit/:id/cancel` | Stop that |
| `GET` | `/api/edit/:id/video` | What the player shows while cutting |
| `GET` | `/api/edit/:id/picture/:frame` | A small picture of a frame |
| `POST` | `/api/edit/:id/borders` | Look for black borders in a part of a file |
| `POST`, `GET` | `/api/edit/:id/sound` | Get the sound of a file ready for layers, and read it |
| `POST` | `/api/texts` | A drawn text for the next export |
| `GET` | `/api/edit/:id/wave` | The loudness of the sound, for the timeline |
| `POST` | `/api/compare` | Upscale one frame. Replies with progress lines |
| `GET` | `/api/compare/:id/:side` | The frame `before` or `after` |
| `GET` | `/api/licenses` | License texts |
| `GET` | `/api/system-info` | Version, GPU and FFmpeg, for bug reports |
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
| `GET`, `POST` | `/api/settings` | The default encoder |
| `GET` | `/api/cache` | Size of the copies and temporary files |
| `POST` | `/api/clear-cache` | Delete them. Exports always stay |
| `GET` | `/api/browse-dirs` | Browse folders (browser mode only) |

The server only accepts connections from this computer. In the desktop app, every request also needs a token that is created at each start.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + O` | Import one or more files |
| `Ctrl + E` | Start export/conversion |
| `Ctrl + N` | New project, or clear the workspace in a browser |
| `Ctrl + Shift + O` | Open a project (desktop app) |
| `Ctrl + S`, `Ctrl + Shift + S` | Save, save as (desktop app) |
| `Space` | Play or pause |
| `Left`, `Right` | Move one frame |
| `Home`, `End` | Go to the start or the end |
| `S` | Split at the playhead |
| `Delete` | Delete the selected clip and close the gap |
| `Ctrl + Left`, `Ctrl + Right` | Move the selected clip. In a layer: one frame, with `Shift` 10 frames |
| `Ctrl + Up`, `Ctrl + Down` | Bring the layer forward, or send it back |
| `T` | Add a text at the playhead. `Escape` ends typing |
| `V`, `P`, `R` | Select, pen, and shape or blur box. The pen also draws with the arrow keys, `Enter` puts it down and lifts it |
| `C` | Crop or turn the selected clip. `Escape` cancels |
| Arrows on a crop handle | Move the edge by 2 pixels, with `Shift` by 20 |
| `Alt` while dragging | Do not snap |
| Arrows on the frame in the picture | Move the clip, or resize it at a corner |
| `Delete` in Media | Remove the file from the project. It stays on your disk |
| `H` | Move the view while zoomed in. This never changes the video |
| Arrows on a panel edge | Resize the panel, with `Shift` in larger steps |
| `Left` / `Right` on a tab | Show the next panel of the group |
| `Ctrl + Z` | Undo |
| `Ctrl + Y`, `Ctrl + Shift + Z` | Redo |
| `Left`, `Right` on a trim handle | Trim one frame, with `Shift` 10 frames |
| `Escape` | Give up a drag, close menus/dialogs |

---

## Supported Formats

**Pictures:** `.jpg` `.png` `.webp` `.bmp`

**Input:** `.mp4` `.avi` `.mkv` `.mov` `.flv` `.webm` `.mpeg` `.mpg` `.3gp` `.dat` `.vob` `.mp3` `.wav` `.aac` `.flac`

**Output:** `MP4` `AVI` `MKV` `MOV` `WebM` `FLV` `3GP` `MPEG` `GIF` `MP3` `WAV` `AAC` `FLAC`

DAT and VOB files (VCD/DVD) are auto-detected and decoded as raw video/audio streams.

---

## Troubleshooting

| Issue | Solution |
|---|---|
| `FFmpeg not found` | Run `node setup-tools.js` (Windows), or install FFmpeg 8 or newer and add it to your PATH |
| `AI upscaler unavailable` | Run `node setup-tools.js`, or install Real-ESRGAN manually into `tools/` |
| `Port already in use` | Run on a different port: `PORT=3001 npm run dev` |
| `Lost connection to server` | Check the terminal for errors; the server recovers from most crashes automatically |
| Windows blocks the installer or the app, or `npm run dist:installer` stops with `spawn UNKNOWN` | They are not code signed, and Smart App Control in Windows 11 can block unsigned programs. Leave the protection on. Wait for a signed version, or use another PC, see [If Windows blocks VideoForge](#if-windows-blocks-videoforge) |
| The first start takes long | Windows checks new programs that are not code signed. The next starts are fast |
| No notification when an export ends | Only the installed app shows them, not `npm run electron` or the portable app. Check that notifications are on in Windows |
| `Conversion fails` | Check the encode queue error message; try a different format or quality preset |

---

## Roadmap

- [x] Electron + NSIS packaged installer for Windows (`VideoForge.Setup.2.2.4.exe`)
- [ ] macOS (untested, the build can be started by hand on GitHub)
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

The Windows app also contains the work of others. All license texts are in the installer and in **Help > Licenses**:

| Part | License | Where |
|---|---|---|
| FFmpeg 9.0.2 and FFprobe | **GNU GPL v3**, separate programs | [Notice with the exact source](licenses/ffmpeg-SOURCE.txt) |
| Real-ESRGAN, ncnn, libwebp, glslang | MIT, BSD 3-Clause and others | [models/THIRD-PARTY-LICENSES.txt](models/THIRD-PARTY-LICENSES.txt) |
| AI models | BSD 3-Clause | [models/THIRD-PARTY-LICENSES.txt](models/THIRD-PARTY-LICENSES.txt) |
| `vcomp140.dll` | Microsoft, not open source | [models/THIRD-PARTY-LICENSES.txt](models/THIRD-PARTY-LICENSES.txt) |
| Fonts | SIL Open Font License 1.1 | `public/fonts/` |
| Electron | MIT, with Chromium and Node.js | [licenses/electron-LICENSE.txt](licenses/electron-LICENSE.txt) |
| npm packages | MIT, ISC, BSD 3-Clause | [licenses/packages-LICENSES.txt](licenses/packages-LICENSES.txt) |

---

## Acknowledgments

Built on [FFmpeg](https://ffmpeg.org/), [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) and [Electron](https://www.electronjs.org/). The font of the app is [Hanken Grotesk](public/fonts/OFL-LICENSE.txt) (SIL Open Font License).
