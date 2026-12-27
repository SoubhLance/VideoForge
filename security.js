/**
 * security.js - Only this app may use the server.
 *
 *   Desktop: main.js creates a random token and adds it to every request.
 *   Browser mode (npm start): no token, so other websites are refused by
 *   their Host, Origin and Sec-Fetch-Site headers.
 *
 * And a video is only a video: see isFileList().
 */
const fs = require('fs');

const TOKEN_HEADER = 'x-videoforge-token';

const CONTENT_POLICY = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
].join('; ');

/** access is { port, token }, filled in when the server starts. */
function createGuard(access) {
    return (req, res, next) => {
        const hosts = [`localhost:${access.port}`, `127.0.0.1:${access.port}`];
        const { host, origin } = req.headers;
        const site = req.headers['sec-fetch-site'];

        const allowed = hosts.includes(host)
            && (!origin || hosts.some(h => origin === `http://${h}`))
            && !(req.path.startsWith('/api/') && (site === 'cross-site' || site === 'same-site'))
            && (!access.token || req.headers[TOKEN_HEADER] === access.token);
        if (!allowed) return res.status(403).json({ error: 'Access denied' });

        res.setHeader('Content-Security-Policy', CONTENT_POLICY);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        next();
    };
}

// ─── Lists of other files ───────────────────────────────────────────
const PROBE_BYTES = 1024 * 1024; // as much as FFmpeg looks at to find out what a file is
const LISTS = [/^\s*#EXTM3U/i, /^\s*ffconcat/i, /<MPD[\s>]/i, /<(?:\w+:)?(?:CompositionPlaylist|AssetMap|PackingList|SmoothStreamingMedia)[\s>]/i, /^v=0\r?\n/, /^\[(?:playlist|reference)\]/i];

/**
 * FFmpeg opens some small text files as a list of other files, whatever their name is. A "video" from somebody else
 * could so make it read files that nobody chose, or contact another computer with the name of the user.
 */
function isFileList(file) {
    const handle = fs.openSync(file, 'r');
    try {
        const head = Buffer.alloc(10);
        let start = 0;
        // FFmpeg skips ID3 tags first
        while (fs.readSync(handle, head, 0, 10, start) === 10 && head.toString('latin1', 0, 3) === 'ID3') {
            start += 10 + ((head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | (head[9] & 127)) + (head[5] & 0x10 ? 10 : 0);
        }
        const data = Buffer.alloc(PROBE_BYTES);
        const text = data.toString('latin1', 0, fs.readSync(handle, data, 0, PROBE_BYTES, start)).split('\0', 1)[0]; // a real video has a zero very early
        return LISTS.some(list => list.test(text.replace(/^\xEF\xBB\xBF/, '')));
    } finally {
        fs.closeSync(handle);
    }
}

module.exports = { TOKEN_HEADER, createGuard, isFileList };
