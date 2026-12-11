'use strict';
/* Entrega o site (pasta pwa/): HTML, scripts, ícones e mapas, com compressão e cache correto. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const config = require('./config');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.woff2': 'font/woff2'
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg']);

const cache = new Map(); // arquivo -> { mtimeMs, size, buf, etag, gzip, br }

function load(file, st, ext) {
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
  const buf = fs.readFileSync(file);
  const entry = { mtimeMs: st.mtimeMs, size: st.size, buf, etag: '"' + crypto.createHash('sha1').update(buf).digest('base64url') + '"', gzip: null, br: null };
  if (COMPRESSIBLE.has(ext) && buf.length > 1024) {
    entry.br = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } });
    entry.gzip = zlib.gzipSync(buf, { level: 6 });
  }
  cache.set(file, entry);
  return entry;
}

function serve(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (rel.includes('\0')) { res.writeHead(400); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(config.staticDir, rel));
  if (file !== config.staticDir && !file.startsWith(config.staticDir + path.sep)) { res.writeHead(403); return res.end(); }

  let st;
  try { st = fs.statSync(file); } catch (e) { st = null; }
  if (!st || !st.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Não encontrado');
  }
  const ext = path.extname(file).toLowerCase();
  const entry = load(file, st, ext);
  const base = path.basename(file);
  // Página, scripts e service worker: sempre conferem se há versão nova. Imagens: cache de 1 dia.
  const revalidate = ['.html', '.js', '.webmanifest', '.json'].includes(ext) || base === 'sw.js';
  const headers = {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'ETag': entry.etag,
    'Cache-Control': revalidate ? 'no-cache' : 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept-Encoding'
  };
  if (base === 'sw.js') headers['Service-Worker-Allowed'] = '/';
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); return res.end(); }

  let body = entry.buf;
  const ae = String(req.headers['accept-encoding'] || '');
  if (entry.br && /\bbr\b/.test(ae)) { body = entry.br; headers['Content-Encoding'] = 'br'; }
  else if (entry.gzip && /\bgzip\b/.test(ae)) { body = entry.gzip; headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

module.exports = { serve };
