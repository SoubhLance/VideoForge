/**
 * encoders.js - Chooses the video encoder for H.264 exports.
 *
 * NVENC is used only after a real test encode worked. One side above 4096 px
 * needs HEVC. The CPU encoder is always last, in case the GPU encode fails.
 */
const { spawn } = require('child_process');
const control = require('./job-control');

const H264_MAX_SIDE = 4096;
const HEVC_MAX_SIDE = 8192;
const HEVC_FORMATS = ['mp4', 'mkv', 'mov'];

const LABELS = {
    h264_nvenc: 'NVENC H.264',
    hevc_nvenc: 'NVENC HEVC',
    libx264: 'CPU H.264',
    'libvpx-vp9': 'CPU VP9',
    mpeg2video: 'CPU MPEG-2',
};

/** Encode a few frames and see if it works. */
function testEncoder(ffmpegPath, name, size = '256x256') {
    return new Promise((resolve) => {
        const proc = spawn(ffmpegPath, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `color=s=${size}:d=0.2`,
            '-c:v', name, '-pix_fmt', 'yuv420p', '-f', 'null', '-'], { stdio: 'ignore', windowsHide: true });
        const kill = () => proc.kill('SIGKILL');
        const untrack = control.track({}, kill);
        const timer = setTimeout(kill, 10000);
        const end = (works) => { clearTimeout(timer); untrack(); resolve(works); };
        proc.on('error', () => end(false));
        proc.on('close', code => end(code === 0));
    });
}

async function findWorkingEncoders(ffmpegPath) {
    const names = ['h264_nvenc', 'hevc_nvenc'];
    const works = await Promise.all(names.map(name => testEncoder(ffmpegPath, name)));
    return names.filter((_, i) => works[i]);
}

/** Encoders to try, best first. maxSide is the longest side of the exported video. */
function chooseEncoders(format, maxSide, working) {
    const list = [];
    if (maxSide <= H264_MAX_SIDE) list.push('h264_nvenc');
    else if (maxSide <= HEVC_MAX_SIDE && HEVC_FORMATS.includes(format)) list.push('hevc_nvenc');
    return [...list.filter(name => working.includes(name)), 'libx264'];
}

/** FFmpeg options for one encoder. settings comes from getCodecSettings(). */
function encoderOptions(name, format, settings) {
    switch (name) {
        case 'h264_nvenc':
        case 'hevc_nvenc': {
            const options = ['-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', `${settings.nvencCq}`, '-b:v', '0', '-pix_fmt', 'yuv420p'];
            // Apple players only accept HEVC with this tag
            if (name === 'hevc_nvenc' && format !== 'mkv') options.push('-tag:v', 'hvc1');
            return options;
        }
        // 8-bit 4:2:0 is what players and editors expect
        case 'libx264': return ['-crf', `${settings.crf}`, '-preset', settings.preset, '-pix_fmt', 'yuv420p'];
        case 'libvpx-vp9': return ['-crf', `${settings.vp9Crf}`, '-b:v', '0'];
        case 'mpeg2video': return ['-q:v', `${settings.mpegQ}`];
        default: return [];
    }
}

module.exports = { LABELS, testEncoder, findWorkingEncoders, chooseEncoders, encoderOptions };
