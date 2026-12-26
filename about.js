/** about.js - Texts for the About popup: licenses and system info. */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const paths = require('./paths');
const { FONTS } = require('./public/fonts');
const { version, releaseName } = require('./package.json');

/** First output of a program, or an empty text. */
const ask = (program, args) => new Promise((resolve) => {
    execFile(program, args, { windowsHide: true, timeout: 10000 }, (err, stdout) => resolve(err ? '' : stdout.trim()));
});

async function licenses(ffmpegPath) {
    const read = (file) => fs.readFileSync(file, 'utf8').trim();
    const models = paths.modelDirs().map(dir => path.join(dir, 'THIRD-PARTY-LICENSES.txt')).find(fs.existsSync);
    const [notice, license] = ['ffmpeg-SOURCE.txt', 'ffmpeg-LICENSE.txt'].map(name =>
        [path.join(__dirname, 'licenses'), path.dirname(ffmpegPath)].map(dir => path.join(dir, name)).find(fs.existsSync));
    const parts = [
        ['VideoForge', read(path.join(__dirname, 'LICENSE'))],
        ['FFmpeg', notice && license // only the bundled copy has its license next to it
            ? `${read(notice)}\n\n${read(license)}`
            : `https://ffmpeg.org\n\n${await ask(ffmpegPath, ['-hide_banner', '-L']) || 'FFmpeg was not found.'}`],
        ['Real-ESRGAN', models ? read(models) : 'The license file is missing.'],
        ['Hanken Grotesk (font)', read(path.join(__dirname, 'public', 'fonts', 'OFL-LICENSE.txt'))],
        ...Object.entries(FONTS).filter(([key]) => key !== 'hankengrotesk').map(([key, { name }]) => [`${name} (font)`, read(path.join(__dirname, 'public', 'fonts', 'text', `${key}-OFL.txt`))]),
    ];
    return parts.map(([name, text]) => `${name}\n\n${text}`).join('\n\n\n');
}

/** No names or folders, so it can be pasted into a public bug report. */
async function systemInfo(ffmpegPath, { gpu, warning, encoders }) {
    const ffmpeg = (await ask(ffmpegPath, ['-version'])).match(/^ffmpeg version (\S+)/);
    return [
        `VideoForge ${version}, ${releaseName}`,
        `System: ${os.version()} ${os.release()} ${os.arch()}`,
        `Processor: ${os.cpus()[0]?.model.trim()}, ${os.cpus().length} threads`,
        `Memory: ${Math.round(os.totalmem() / 1024 ** 3)} GB`,
        `GPU for AI: ${gpu?.name || warning || 'not checked yet'}`,
        `GPU encoders: ${encoders?.join(', ') || 'none'}`,
        `FFmpeg: ${ffmpeg ? ffmpeg[1] : 'not found'}`,
    ].join('\n');
}

module.exports = { version, releaseName, licenses, systemInfo };
