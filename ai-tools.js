/**
 * ai-tools.js - Which Real-ESRGAN and FFmpeg files are needed, and where they come from.
 * Used by the app, by setup-tools.js and by the builds.
 */
const fs = require('fs');
const path = require('path');

const EXE_NAME = process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan';

// Models that come with the program. realesr-general-x4v3 is in our own models folder.
const REQUIRED_MODELS = ['realesr-animevideov3-x2', 'realesr-animevideov3-x4', 'realesrgan-x4plus'];

// The 20220424 zips include the models. The separate v0.2.0 release does not.
const RELEASE = 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0';
const DOWNLOADS = {
    win32: { url: `${RELEASE}/realesrgan-ncnn-vulkan-20220424-windows.zip`, size: 45474481 },
    darwin: { url: `${RELEASE}/realesrgan-ncnn-vulkan-20220424-macos.zip`, size: 51817124 },
    linux: { url: `${RELEASE}/realesrgan-ncnn-vulkan-20220424-ubuntu.zip`, size: 46931474 },
};

// Windows build by Gyan Doshi. Its license and source are in licenses/ffmpeg-SOURCE.txt.
const FFMPEG = {
    version: '9.0.2',
    url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip',
    size: 114768076,
    sha256: '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba',
    /** Name in tools/ → place in the zip */
    files: {
        'ffmpeg.exe': 'bin/ffmpeg.exe',
        'ffprobe.exe': 'bin/ffprobe.exe',
        'ffmpeg-LICENSE.txt': 'LICENSE',
        'ffmpeg-README.txt': 'README.txt',
    },
};

function isFilled(file) {
    try {
        return fs.statSync(file).size > 0;
    } catch (e) {
        return false;
    }
}

/** Names of model files that are missing or empty next to the program. */
function missingModels(toolsDir) {
    return REQUIRED_MODELS
        .flatMap(name => [`${name}.param`, `${name}.bin`])
        .filter(file => !isFilled(path.join(toolsDir, 'models', file)));
}

/** The first folder that has the .param and .bin file of every named model, or null. */
function findModelDir(names, dirs) {
    const files = names.flatMap(name => [`${name}.param`, `${name}.bin`]);
    return dirs.find(dir => files.every(file => isFilled(path.join(dir, file)))) || null;
}

module.exports = { EXE_NAME, DOWNLOADS, FFMPEG, isFilled, missingModels, findModelDir };
