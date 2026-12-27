# VideoForge 2.0.0, Dawn

VideoForge is now a video editor. It still opens old VCD, DVD and camcorder files, works offline and never changes your originals.

> **Do you have version 1.0?** It deletes videos in its `outputs` folder after about an hour. **Copy your exports to another folder before you do anything else**, then install 2.0 over it.

## New

- **Timeline.** Split, trim, delete, move and join clips, with undo
- **Layers.** Videos, photos, logos, music, titles, shapes, pen drawings and a blur box on top of the main video
- **Effects.** Fix faded colours, Light and colour, Sharpen, Steady, Warm film, Black and white, Sepia and Old tape
- **Between clips.** Dissolve, Fade to black and Slide
- **Shape.** Ratios, crop, turn and Remove black borders
- **Frame rate.** Keep the one of the video, or choose 1 to 120
- **Projects.** Save your work, and get it back after a crash
- **AI upscale.** Three models, three looks, a preview of one frame and a time estimate
- **Damaged discs.** Exports go on past damaged places and stay in sync
- **Panels** that you can move, resize and save as your own layout

## Fixed since 1.0

- Exports are never deleted and never overwritten. They go to `Videos\VideoForge`
- The installer moves the exports of version 1.0 to that folder before it removes the old version
- FFmpeg and the AI models are included, so nothing else has to be installed
- If Windows blocks a part of the app, VideoForge says which one
- Files that only look like videos, but are lists that point to other files, are refused

## Good to know

- **AI cannot bring back lost detail.** It draws detail that looks likely
- **Only tested on Windows 11 with an NVIDIA RTX 4060 Laptop GPU.** Other graphics cards may work. Without NVIDIA, exports use the processor
- **The app is not code signed.** Windows can warn about it, and Smart App Control can block it. Please leave the protection on, and see [If Windows blocks VideoForge](https://github.com/SoubhLance/VideoForge#if-windows-blocks-videoforge)
- There is no macOS or Linux version of 2.0

## Downloads

| File | What it is | Size | SHA-256 |
|---|---|---|---|
| `VideoForge.Setup.2.0.0.exe` | Installer | 228.0 MB | `f31969ea15a166baa5b0ddd9e6977d8dbdb566a82bbeebec13c682c608fad2a5` |
| `VideoForge.2.0.0.exe` | Portable, runs without installing | 211.4 MB | `15932f8a81d989f92906a59a074456e249cfa8e8b4306bffea7fd954a71f1f08` |

Check a download in PowerShell with `Get-FileHash "VideoForge.Setup.2.0.0.exe"`.

VideoForge is free under the MIT License. It includes FFmpeg 9.0.2 as a separate program under the GNU GPL v3, [source code](https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz). All licenses are in **Help > Licenses**.

---

## Warning for the 1.0 release page

Put this at the top of the notes of version 1.0:

> **Warning: version 1.0 can delete your exported videos.** It removes files in its `outputs` folder that are older than about one hour, and uninstalling it removes that folder too. **Copy your exports to another folder now.** Please use version 2.0.0 instead. It never deletes exports, and its installer moves those that are left to `Videos\VideoForge`.
