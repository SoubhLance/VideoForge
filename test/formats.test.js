/**
 * Exports every format through the real server with the real FFmpeg.
 * Needs npm install and FFmpeg on the PATH. Run: npm test
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, probe } = require('./helpers');

const EXPECTED = {
    mp4: ['h264', 'aac'], avi: ['h264', 'aac'], mkv: ['h264', 'aac'], mov: ['h264', 'aac'],
    webm: ['vp9', 'opus'], flv: ['h264', 'aac'], '3gp': ['h264', 'aac'], mpeg: ['mpeg2video', 'mp2'],
    gif: ['gif'], mp3: ['mp3'], wav: ['pcm_s16le'], aac: ['aac'], flac: ['flac'],
};

let server;
before(async () => { server = await startServer(); });
after(() => server.close());

for (const [format, codecs] of Object.entries(EXPECTED)) {
    test(`exports ${format}`, async () => {
        const id = await server.upload(server.makeClip({ seconds: 2 }));
        await server.convert(id, { format, outputName: `clip-${format}` });
        const result = await server.waitFor(id, ['done', 'error']);

        assert.equal(result.status, 'done', result.error);
        const file = path.join(server.exportDir, result.outputFileName);
        assert.equal(path.basename(file), `clip-${format}.${format}`);
        const info = probe(file);
        assert.deepEqual(info.streams.map(s => s.codec_name).sort(), [...codecs].sort());
        // Raw AAC has no exact length in its header
        assert.ok(Math.abs(info.format.duration - 2) < 0.35, `length ${info.format.duration}`);
        assert.deepEqual(fs.readdirSync(server.exportDir).filter(f => f.includes('.part')), []);
    });
}
