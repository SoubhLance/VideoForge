/** Stands in for realesrgan-ncnn-vulkan: lists a GPU, or copies frames slowly. */
const fs = require('fs');
const path = require('path');

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
if (process.argv.includes('-v')) {
    console.error('[0 NVIDIA GeForce Test]  queueC=1');
    process.exit(0);
}
if (fs.existsSync(path.join(process.cwd(), 'fail'))) {
    console.error('out of memory');
    process.exit(1);
}
const frames = fs.readdirSync(arg('-i'));
const timer = setInterval(() => {
    const frame = frames.shift();
    if (!frame) return clearInterval(timer);
    fs.copyFileSync(path.join(arg('-i'), frame), path.join(arg('-o'), frame));
}, 40);
