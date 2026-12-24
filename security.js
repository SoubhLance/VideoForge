/**
 * security.js - Only this app may use the server.
 *
 *   Desktop: main.js creates a random token and adds it to every request.
 *   Browser mode (npm start): no token, so other websites are refused by
 *   their Host, Origin and Sec-Fetch-Site headers.
 */
const TOKEN_HEADER = 'x-videoforge-token';

const CONTENT_POLICY = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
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

module.exports = { TOKEN_HEADER, createGuard };
