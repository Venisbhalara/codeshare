const http = require('http');
const https = require('https');
const { app } = require('../server/index');

/**
 * Vercel Serverless Entrypoint (`api/index.js`)
 * - If `RENDER_BACKEND_URL` or `PUBLIC_BACKEND_URL` is configured, proxies dynamic HTML/API
 *   requests to the Render backend while keeping the user on the Vercel frontend domain
 *   and pointing real-time WebSockets (`wss://`) directly to Render.
 * - Otherwise falls back to the Express `app` directly.
 */
module.exports = (req, res) => {
  const backendOrigin = String(
    process.env.RENDER_BACKEND_URL ||
      process.env.PUBLIC_BACKEND_URL ||
      'https://codeshare-backend-ydnn.onrender.com'
  )
    .trim()
    .replace(/\/+$/, '');

  // Serve static frontend assets directly via Express static middleware on Vercel
  if (
    !backendOrigin ||
    req.url.startsWith('/-/css/') ||
    req.url.startsWith('/-/js/') ||
    req.url.startsWith('/shared/')
  ) {
    return app(req, res);
  }

  let parsedBackend;
  try {
    parsedBackend = new URL(backendOrigin);
  } catch (_) {
    return app(req, res);
  }

  const client = parsedBackend.protocol === 'https:' ? https : http;
  const forwardHeaders = Object.assign({}, req.headers, {
    host: parsedBackend.host,
    'x-forwarded-host': req.headers.host || '',
    'x-forwarded-proto': 'https'
  });
  delete forwardHeaders['accept-encoding']; // Receive uncompressed HTML so we can inject backendUrl if needed

  const isIdempotent = req.method === 'GET' || req.method === 'HEAD';
  const sendUpstreamError = () => {
    if (res.headersSent || res.writableEnded) {
      return;
    }
    const accept = String(req.headers.accept || '');
    if (isIdempotent && accept.includes('text/html') && !req.url.startsWith('/-/api/') && !req.url.startsWith('/api/')) {
      res.writeHead(503, {
        'Content-Type': 'text/html; charset=utf-8',
        'Retry-After': '3'
      });
      res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CodeeFlow — Reconnecting to Backend</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; min-height: 100vh; margin: 0; align-items: center; justify-content: center; background: #F6F3EC; color: #14281F; }
    .card { background: #FFFDF9; border: 1px solid #E2DDD2; border-radius: 16px; padding: 28px 32px; max-width: 420px; text-align: center; box-shadow: 0 8px 30px rgba(20,40,31,.06); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #52615A; line-height: 1.5; margin: 0 0 18px; }
    button { background: #1B4332; color: #fff; border: 0; border-radius: 999px; padding: 10px 20px; font-size: 14px; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Waking up room server…</h1>
    <p>The live collaboration server is temporarily busy or waking up. Retrying automatically so you see the exact room code.</p>
    <button onclick="window.location.reload()">Retry Now</button>
  </div>
  <script>setTimeout(function () { window.location.reload(); }, 3000);</script>
</body>
</html>`);
      return;
    }
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ errors: [{ message: 'Upstream backend temporarily unavailable.' }] }));
  };

  function forwardRequest(attempt) {
    const proxyReq = client.request(
      {
        protocol: parsedBackend.protocol,
        hostname: parsedBackend.hostname,
        port: parsedBackend.port || (parsedBackend.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: req.url,
        headers: forwardHeaders,
        timeout: 25000
      },
      (proxyRes) => {
        const statusCode = proxyRes.statusCode || 200;
        const headers = Object.assign({}, proxyRes.headers);

        // Keep redirects (e.g. /new -> /:slug) on the Vercel frontend domain safely (prevents protocol-relative // open redirects)
        if (headers.location) {
          try {
            const parsedLoc = new URL(String(headers.location), parsedBackend.origin);
            if (parsedLoc.origin === parsedBackend.origin) {
              const safePath = `${parsedLoc.pathname || '/'}${parsedLoc.search || ''}${parsedLoc.hash || ''}`;
              headers.location = safePath.startsWith('//') ? '/' : safePath;
            }
          } catch (_) {
            headers.location = '/';
          }
        }

        const contentType = String(headers['content-type'] || '');
        if (contentType.includes('text/html')) {
          const chunks = [];
          proxyRes.on('data', (chunk) => chunks.push(chunk));
          proxyRes.on('end', () => {
            let html = Buffer.concat(chunks).toString('utf8');
            const safeOriginJson = JSON.stringify(parsedBackend.origin)
              .replace(/</g, '\\u003c')
              .replace(/>/g, '\\u003e')
              .replace(/&/g, '\\u0026');
            const injectScript = `<script>window.CODESHARE_BACKEND_URL = ${safeOriginJson};</script>`;
            if (html.includes('<script>window.__CODESHARE_BOOTSTRAP__')) {
              html = html.replace(
                '<script>window.__CODESHARE_BOOTSTRAP__',
                `${injectScript}\n  <script>window.__CODESHARE_BOOTSTRAP__`
              );
            }
            delete headers['content-length'];
            res.writeHead(statusCode, headers);
            res.end(html);
          });
          return;
        }

        res.writeHead(statusCode, headers);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('Upstream timeout'));
    });

    proxyReq.on('error', () => {
      if (res.headersSent || res.writableEnded) {
        return;
      }
      // Retry idempotent GET/HEAD once instead of falling back to an empty local /tmp DB (prevents split-brain rooms)
      if (isIdempotent && attempt === 0) {
        setTimeout(() => forwardRequest(1), 350);
        return;
      }
      sendUpstreamError();
    });

    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
      const bodyStr = JSON.stringify(req.body);
      proxyReq.setHeader('Content-Type', 'application/json');
      proxyReq.setHeader('Content-Length', Buffer.byteLength(bodyStr));
      proxyReq.write(bodyStr);
      proxyReq.end();
    } else if (isIdempotent) {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  }

  forwardRequest(0);
};

