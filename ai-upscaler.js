/**
 * ai-upscaler.js — Real-ESRGAN CLI integration for video upscaling
 * 
 * Pipeline:
 *   1. Auto-detect discrete GPU (NVIDIA / AMD) for maximum performance
 *   2. Extract frames from video (FFmpeg with safe FPS handling)
 *   3. Enhance frames with Real-ESRGAN CLI using GPU acceleration
 *   4. Reconstruct video from enhanced frames & mux audio from source (FFmpeg)
 *   5. Cleanup temp files
 */

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const ffmpeg = require('fluent-ffmpeg');
const control = require('./job-control');

const TEMP_DIR = require('./paths').tempDir;
const EXE_NAME = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';

function getCandidateToolsDirs() {
  const dirs = [];
  if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, 'tools'));
  if (process.env.PORTABLE_EXECUTABLE_DIR) dirs.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'tools'));
  dirs.push(path.join(__dirname, 'tools'));
  dirs.push(path.join(process.cwd(), 'tools'));
  return dirs;
}

// Cached GPU info
let detectedGpu = { id: 0, name: 'Auto/Default' };

// ─── Find Real-ESRGAN executable ────────────────────────────────────
function findExe(dir) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === EXE_NAME) return fullPath;
    if (entry.isDirectory()) {
      const found = findExe(fullPath);
      if (found) return found;
    }
  }
  return null;
}

// ─── Detect Best GPU (NVIDIA / AMD discrete GPU over Intel iGPU) ─────
function detectBestGpu(exePath) {
  try {
    const dummyImg = path.join(__dirname, 'public', 'favicon.ico');
    const testOut = path.join(TEMP_DIR, '_gputest.png');
    if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

    const args = ['-i', dummyImg, '-o', testOut, '-v'];

    const res = spawn(exePath, args, { cwd: path.dirname(exePath) });
    let output = '';
    
    return new Promise((resolve) => {
      res.stdout.on('data', (d) => output += d.toString());
      res.stderr.on('data', (d) => output += d.toString());
      
      const timeout = setTimeout(() => {
        try { res.kill(); } catch (e) {}
        const fallbackRes = {
          gpuDetected: false,
          gpus: [],
          id: null,
          name: 'No compatible GPU detected',
          selectedGpu: null,
          status: 'Unavailable',
          fallback: 'CPU',
          warning: 'Using CPU: No compatible GPU detected. Rendering videos may take longer.'
        };
        detectedGpu = fallbackRes;
        resolve(fallbackRes);
      }, 6000);

      res.on('close', () => {
        clearTimeout(timeout);
        try { if (fs.existsSync(testOut)) fs.unlinkSync(testOut); } catch (e) {}

        const gpuLines = output.split('\n').filter(l => l.includes('[') && l.includes(']'));
        const gpus = [];

        for (const line of gpuLines) {
          const match = line.match(/\[(\d+)\s+([^\]]+)\]/);
          if (match) {
            const id = parseInt(match[1], 10);
            const name = match[2].trim();
            if (!gpus.some(g => g.id === id)) {
              const isDiscrete = ['nvidia', 'geforce', 'rtx', 'gtx', 'radeon', 'amd', 'arc'].some(kw => name.toLowerCase().includes(kw));
              gpus.push({ id, name, isDiscrete, status: 'Detected ✓' });
            }
          }
        }

        if (gpus.length > 0) {
          // Prefer discrete GPUs (NVIDIA / GeForce / RTX / GTX / Radeon / AMD / Arc)
          const discreteGpu = gpus.find(g => g.isDiscrete);
          const selected = discreteGpu || gpus[gpus.length - 1];
          gpus.forEach(g => g.selected = (g.id === selected.id));

          console.log(`[GPU Setup] Verified ${gpus.length} GPU(s). Selected GPU ${selected.id}: "${selected.name}"`);
          detectedGpu = {
            gpuDetected: true,
            gpus: gpus,
            id: selected.id,
            name: selected.name,
            selectedGpu: selected,
            status: 'Detected ✓',
            fallback: null,
            warning: null
          };
          resolve(detectedGpu);
        } else {
          console.warn('[GPU Setup] No Vulkan-compatible GPU detected. Switching to CPU fallback.');
          detectedGpu = {
            gpuDetected: false,
            gpus: [],
            id: null,
            name: 'No compatible GPU detected',
            selectedGpu: null,
            status: 'Unavailable',
            fallback: 'CPU',
            warning: 'Using CPU: No compatible GPU detected. Rendering videos may take longer.'
          };
          resolve(detectedGpu);
        }
      });
    });
  } catch (err) {
    const fallbackRes = {
      gpuDetected: false,
      gpus: [],
      id: null,
      name: 'No compatible GPU detected',
      selectedGpu: null,
      status: 'Unavailable',
      fallback: 'CPU',
      warning: 'Using CPU: No compatible GPU detected. Rendering videos may take longer.'
    };
    detectedGpu = fallbackRes;
    return Promise.resolve(fallbackRes);
  }
}

// ─── Models used by enhanceFrames ───────────────────────────────────
const REQUIRED_MODELS = ['realesr-animevideov3-x2', 'realesrgan-x4plus'];

function hasModels(exePath) {
  const dir = path.join(path.dirname(exePath), 'models');
  return REQUIRED_MODELS.every(name =>
    ['.param', '.bin'].every(ext => fs.existsSync(path.join(dir, name + ext))));
}

// ─── Check if AI upscaler is available ──────────────────────────────
async function checkAIAvailability() {
  let exePath = null;
  for (const dir of getCandidateToolsDirs()) {
    exePath = findExe(dir);
    if (exePath) break;
  }
  if (!exePath || !hasModels(exePath)) {
    return {
      available: false,
      installed: false,
      exeAvailable: Boolean(exePath),
      path: null,
      gpuDetected: false,
      gpu: null,
      gpus: [],
      fallback: null,
      warning: exePath
        ? 'AI not installed: the Real-ESRGAN model files are missing.'
        : 'AI not installed: Real-ESRGAN was not found.'
    };
  }

  if (!detectedGpu || !detectedGpu.gpuDetected || detectedGpu.name === 'Default GPU' || detectedGpu.name === 'Auto/Default') {
    detectedGpu = await detectBestGpu(exePath);
  }

  const isGpuReady = detectedGpu && detectedGpu.gpuDetected === true;

  return {
    available: isGpuReady,
    installed: true,
    exeAvailable: true,
    path: exePath,
    gpuDetected: isGpuReady,
    gpu: isGpuReady ? detectedGpu.selectedGpu || { id: detectedGpu.id, name: detectedGpu.name, status: 'Detected ✓' } : null,
    gpus: detectedGpu.gpus || [],
    fallback: null,
    warning: isGpuReady ? null : 'AI upscaling needs a Vulkan-compatible GPU, and none was found.'
  };
}

// ─── Safe FPS parser ────────────────────────────────────────────────
function parseFps(fpsStr) {
  if (!fpsStr) return 30;
  try {
    if (typeof fpsStr === 'number') return fpsStr > 0 ? fpsStr : 30;
    const parts = String(fpsStr).split('/');
    if (parts.length === 2) {
      const num = parseFloat(parts[0]);
      const den = parseFloat(parts[1]);
      if (den > 0 && num > 0) return num / den;
    }
    const val = parseFloat(fpsStr);
    return isNaN(val) || val <= 0 ? 30 : val;
  } catch (e) {
    return 30;
  }
}

// ─── Temp folder name for a job (cleanup uses this to protect it) ───
function getTempJobId(inputPath) {
  return path.basename(inputPath, path.extname(inputPath));
}

// ─── Ensure temp directories exist ──────────────────────────────────
function ensureTempDirs(jobId) {
  const jobTempDir = path.join(TEMP_DIR, jobId);
  const framesInput = path.join(jobTempDir, 'frames_input');
  const framesOutput = path.join(jobTempDir, 'frames_output');

  [framesInput, framesOutput].forEach(d => {
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  });

  return { jobTempDir, framesInput, framesOutput };
}

// ─── Cleanup temp directories ───────────────────────────────────────
function cleanupTemp(jobId) {
  const jobTempDir = path.join(TEMP_DIR, jobId);
  if (fs.existsSync(jobTempDir)) {
    try {
      fs.rmSync(jobTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      console.warn(`[Cleanup] Non-fatal cleanup warning for ${jobId}: ${e.message}`);
    }
  }
}

// ─── Step 1: Extract frames from video ──────────────────────────────
function extractFrames(inputPath, framesDir, fps, job) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(inputPath, (err, metadata) => {
      if (err) return reject(new Error(`Probe failed: ${err.message}`));
      if (job.cancelRequested) return reject(new control.CancelledError());

      const videoStream = metadata.streams.find(s => s.codec_type === 'video');
      const duration = parseFloat(metadata.format.duration || 0);
      const sourceFps = videoStream ? parseFps(videoStream.r_frame_rate || videoStream.avg_frame_rate) : 30;

      const targetFps = fps || sourceFps;
      const outputPattern = path.join(framesDir, 'frame_%06d.jpg');

      const cmd = ffmpeg(inputPath)
        .outputOptions([
          '-vf', `fps=${targetFps}`,
          '-q:v', '2'  // High-quality JPEG for fast GPU I/O
        ])
        .output(outputPattern);
      control.trackCommand(job, cmd);

      cmd.on('end', () => {
        const files = fs.readdirSync(framesDir).filter(f => f.endsWith('.jpg'));
        resolve({
          frameCount: files.length,
          fps: targetFps,
          duration
        });
      });

      cmd.on('error', (err) => {
        reject(new Error(`Frame extraction failed: ${err.message}`));
      });

      cmd.run();
    });
  });
}

// ─── Step 2: Enhance frames with Real-ESRGAN ───────────────────────
function enhanceFrames(exePath, framesInputDir, framesOutputDir, scale, job, gpuId = 0) {
  return new Promise((resolve, reject) => {
    const totalFrames = fs.readdirSync(framesInputDir).filter(f => f.endsWith('.jpg')).length;
    if (totalFrames === 0) {
      return reject(new Error('No frames to enhance'));
    }

    // Determine scale and model
    const scaleNum = scale === '4x' || scale === 'ai-enhance' ? 4 : 2;
    // Use realesr-animevideov3 for 2x, realesrgan-x4plus for 4x/ai-enhance
    const modelName = scaleNum === 2 ? 'realesr-animevideov3' : 'realesrgan-x4plus';

    const args = [
      '-i', framesInputDir,
      '-o', framesOutputDir,
      '-s', String(scaleNum),
      '-n', modelName,
      '-g', String(gpuId), // Explicit GPU ID (e.g. 1 for NVIDIA RTX 4060)
      '-f', 'jpg',
      '-j', '1:2:2'
    ];

    job.stage = `Enhancing frames (0/${totalFrames})`;
    job.progress = 10;

    const proc = spawn(exePath, args, {
      cwd: path.dirname(exePath),
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const untrack = control.track(job, () => proc.kill('SIGKILL'));
    const stopWatching = watchFrames(framesOutputDir, totalFrames, job);

    let stderrBuffer = '';
    proc.stdout.resume();
    proc.stderr.on('data', (data) => {
      stderrBuffer = (stderrBuffer + data).slice(-2000);
    });

    proc.on('close', (code) => {
      untrack();
      stopWatching();
      job.speed = job.eta = null;
      if (job.cancelRequested) return reject(new control.CancelledError());

      const outputFrames = fs.existsSync(framesOutputDir)
        ? fs.readdirSync(framesOutputDir).filter(f => f.endsWith('.jpg'))
        : [];

      if (code !== 0 && outputFrames.length < totalFrames * 0.85) {
        reject(new Error(
          `Real-ESRGAN failed (exit code ${code}). ` +
          `Processed ${outputFrames.length}/${totalFrames} frames. ` +
          `Error: ${stderrBuffer.slice(-500)}`
        ));
      } else {
        resolve({ enhancedCount: outputFrames.length, totalFrames });
      }
    });

    proc.on('error', (err) => {
      untrack();
      stopWatching();
      reject(new Error(`Failed to spawn Real-ESRGAN: ${err.message}`));
    });
  });
}

// Real-ESRGAN only prints progress per tile, so count the finished frames instead
function watchFrames(framesOutputDir, totalFrames, job) {
  const started = Date.now();
  let stopped = false;
  const timer = setInterval(async () => {
    const files = await fs.promises.readdir(framesOutputDir).catch(() => []);
    const done = Math.min(files.length, totalFrames);
    if (done === 0 || stopped) return;
    const framesPerSecond = done / ((Date.now() - started) / 1000);
    job.stage = `Enhancing frames (${done}/${totalFrames})`;
    job.progress = Math.round(10 + (done / totalFrames) * 75);
    job.speed = `${framesPerSecond.toFixed(1)} fps`;
    job.eta = Math.round((totalFrames - done) / framesPerSecond);
  }, 1000);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// ─── Step 3: Rebuild video from enhanced frames & Mux Source Audio ──
function rebuildVideo(framesDir, inputPath, outputPath, fps, formatSettings, job) {
  return new Promise((resolve, reject) => {
    const framePattern = path.join(framesDir, 'frame_%06d.jpg');

    const frameFiles = fs.readdirSync(framesDir).filter(f => f.endsWith('.jpg'));
    if (frameFiles.length === 0) {
      return reject(new Error('No enhanced frames found for video reconstruction'));
    }

    // Input 0: Enhanced frames
    // Input 1: Original video file (for audio muxing)
    let cmd = ffmpeg()
      .input(framePattern)
      .inputFPS(fps)
      .input(inputPath);

    // Video encoding
    if (formatSettings.vcodec) {
      cmd = cmd.videoCodec(formatSettings.vcodec);
    }

    const outputOpts = [];

    if (formatSettings.crf !== undefined) {
      outputOpts.push('-crf', String(formatSettings.crf));
    }

    if (formatSettings.vcodec === 'libx264' || formatSettings.vcodec === 'libx265') {
      outputOpts.push('-preset', formatSettings.preset || 'fast');
    }

    outputOpts.push('-pix_fmt', 'yuv420p');

    if (formatSettings.extraArgs && formatSettings.extraArgs.length > 0) {
      outputOpts.push(...formatSettings.extraArgs);
    }

    // Map video stream from frames (0:v:0) and audio stream from input file if exists (1:a:0?)
    outputOpts.push('-map', '0:v:0', '-map', '1:a:0?', '-shortest');

    if (formatSettings.acodec) {
      cmd = cmd.audioCodec(formatSettings.acodec);
    }
    if (formatSettings.audioBitrate) {
      cmd = cmd.audioBitrate(formatSettings.audioBitrate);
    }

    cmd.outputOptions(outputOpts);
    cmd.output(outputPath);
    control.trackCommand(job, cmd);

    cmd.on('end', () => resolve());
    cmd.on('error', (err) => reject(new Error(`Video rebuild failed: ${err.message}`)));
    cmd.run();
  });
}

// ─── Main orchestrator: processVideoWithAI ──────────────────────────
async function processVideoWithAI(job, options) {
  const {
    inputPath,
    outputPath,
    format,
    quality,
    scale,
    formatSettings
  } = options;

  const jobId = getTempJobId(inputPath);
  const aiCheck = await checkAIAvailability();
  if (!aiCheck.available) {
    throw new Error(`AI upscaler not available: ${aiCheck.warning}`);
  }

  try {
    control.throwIfCancelled(job);
    const { framesInput, framesOutput } = ensureTempDirs(jobId);

    // ── Step 1: Extract frames ──
    job.stage = 'Extracting frames from video...';
    job.progress = 2;
    console.log(`[AI] Extracting frames from: ${inputPath}`);

    const frameInfo = await extractFrames(inputPath, framesInput, null, job);
    control.throwIfCancelled(job);
    console.log(`[AI] Extracted ${frameInfo.frameCount} frames at ${frameInfo.fps.toFixed(2)} FPS`);

    job.stage = `Extracted ${frameInfo.frameCount} frames`;
    job.progress = 10;

    // ── Step 2: AI enhancement ──
    const gpuInfo = detectedGpu || { id: 0, name: 'Default GPU' };
    console.log(`[AI] Starting Real-ESRGAN on GPU ${gpuInfo.id} (${gpuInfo.name}), Scale: ${scale}, ${frameInfo.frameCount} frames...`);

    const enhanceResult = await enhanceFrames(
      aiCheck.path,
      framesInput,
      framesOutput,
      scale,
      job,
      gpuInfo.id
    );
    console.log(`[AI] Enhanced ${enhanceResult.enhancedCount}/${enhanceResult.totalFrames} frames`);

    control.throwIfCancelled(job);
    job.stage = 'Rebuilding video';
    job.progress = 88;

    // ── Step 3: Rebuild video ──
    console.log(`[AI] Rebuilding video: ${outputPath}`);
    await rebuildVideo(framesOutput, inputPath, outputPath, frameInfo.fps, formatSettings, job);

    job.stage = 'Finalizing...';
    job.progress = 98;

    console.log(`[AI] ✅ AI upscale complete: ${outputPath}`);

  } finally {
    console.log(`[AI] Cleaning up temp files for job ${jobId}`);
    cleanupTemp(jobId);
  }
}

// ─── Initialize GPU detection on module load ─────────────────────────
(async () => {
  let exePath = null;
  for (const dir of getCandidateToolsDirs()) {
    exePath = findExe(dir);
    if (exePath) break;
  }
  if (exePath) {
    detectedGpu = await detectBestGpu(exePath);
  }
})();

// ─── Exports ────────────────────────────────────────────────────────
module.exports = {
  checkAIAvailability,
  extractFrames,
  enhanceFrames,
  rebuildVideo,
  processVideoWithAI,
  cleanupTemp,
  getTempJobId,
  TEMP_DIR
};
