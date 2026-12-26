/**
 * Stands in for realesrgan-ncnn-vulkan. It lists GPUs, or enlarges frames with FFmpeg.
 * Files next to the program switch on problems that the real one has.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const mode = (name) => fs.existsSync(path.join(process.cwd(), name));
/** True once, then the file is gone. */
function once(name) {
    if (!mode(name)) return false;
    fs.unlinkSync(path.join(process.cwd(), name));
    return true;
}

if (process.argv.includes('-v')) {
    if (mode('no-gpu')) {
        console.error('vkEnumeratePhysicalDevices failed -3');
        process.exit(0);
    }
    if (mode('silent-hang')) setInterval(() => {}, 1000);
    else {
        // "gpus" lists other cards. A name that starts with "!" fails its test.
        const names = mode('gpus') ? fs.readFileSync('gpus', 'utf8').split('\n') : ['Intel(R) UHD Graphics 770', 'NVIDIA GeForce Test'];
        names.forEach((name, id) => console.error(`[${id} ${name.replace('!', '')}]  queueC=2[8]`));
        const id = process.argv.includes('-g') ? Number(arg('-g')) : 0;
        console.error(names[id].startsWith('!') ? 'vkCreateDevice failed -3' : '0.00%');
        if (mode('slow-gpu')) setInterval(() => {}, 1000);
    }
} else if (mode('fail')) {
    console.error('out of memory');
    process.exit(1);
} else {
    // Like the real program: problems still end with exit code 0
    const gpuFailed = once('gpu-fails-once');
    if (gpuFailed) console.error('vkWaitForFences failed -4');
    const skipOnce = once('skip-once');
    const filter = gpuFailed || mode('negate') ? 'negate,' : '';
    const frames = fs.readdirSync(arg('-i'))
        .filter((frame, i) => !(skipOnce && i === 3) && !(mode('skip-frame-5') && frame === '00000005.png'));
    const next = () => {
        const frame = frames.shift();
        if (!frame) return;
        execFile('ffmpeg', ['-v', 'error', '-y', '-threads', '1', '-i', path.join(arg('-i'), frame),
            '-vf', `${filter}scale=iw*${arg('-s')}:ih*${arg('-s')}:flags=neighbor`, path.join(arg('-o'), frame)], next);
    };
    for (let i = 0; i < 3; i++) next();
}
