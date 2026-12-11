'use strict';
/*
  Ponte entre o Netlify Functions (Request/Response da web) e a API do app (que usa req/res do Node).
  Assim a MESMA API roda no servidor Node e no Netlify, sem duplicar código.
*/
const { Readable } = require('stream');
const app = require('./app');
const db = require('./db');
const auth = require('./auth');
const push = require('./push');
const { HttpError, sendError } = require('./util');

const hooks = app.makeHooks({ awaitWrites: true });

let booted = null;
function boot() {
  if (!booted) {
    booted = (async () => { await db.ensureSchema(); push.init(); })().catch(e => { booted = null; throw e; });
  }
  return booted;
}
let adminReady = null;
function ensureAdmin() {
  if (!adminReady) adminReady = auth.bootstrapAdmin().catch(e => { adminReady = null; throw e; });
  return adminReady;
}

class FakeRes {
  constructor() { this.statusCode = 200; this.headers = {}; this.chunks = []; this.headersSent = false; this.finished = false; }
  setHeader(k, v) { this.headers[String(k).toLowerCase()] = String(v); }
  getHeader(k) { return this.headers[String(k).toLowerCase()]; }
  writeHead(code, h) { this.statusCode = code; if (h) for (const k of Object.keys(h)) this.setHeader(k, h[k]); this.headersSent = true; return this; }
  write(d) { if (d != null) this.chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); return true; }
  end(d) { if (d != null && d !== '') this.write(d); this.headersSent = true; this.finished = true; }
}

const NO_BODY = new Set([204, 205, 304]);
const BIG = 3 * 1024 * 1024;

async function handle(request) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  if (headers['x-nf-client-connection-ip']) headers['x-forwarded-for'] = headers['x-nf-client-connection-ip'];
  const body = (method === 'GET' || method === 'HEAD') ? Buffer.alloc(0) : Buffer.from(await request.arrayBuffer());

  const req = Readable.from(body.length ? [body] : []);
  req.method = method;
  req.url = url.pathname + url.search;
  req.headers = headers;
  req.socket = { remoteAddress: headers['x-forwarded-for'] || '' };
  const res = new FakeRes();

  try {
    if (url.pathname !== '/healthz' || url.searchParams.has('db')) await boot();
    if (url.pathname.startsWith('/auth/v1/')) await ensureAdmin();
    const handled = await app.route(req, res, url, hooks);
    if (!handled) throw new HttpError(404, 'not_found', 'Rota não encontrada.');
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else console.error('[erro após resposta]', err && err.message);
  }

  const payload = Buffer.concat(res.chunks);
  const h = new Headers();
  for (const k of Object.keys(res.headers)) { if (k !== 'content-length') h.set(k, res.headers[k]); }
  if (NO_BODY.has(res.statusCode) || method === 'HEAD') return new Response(null, { status: res.statusCode, headers: h });
  if (payload.length > BIG) {
    // Respostas grandes (imagens do mapa) vão em "streaming": o limite sobe de 6 MB para 20 MB.
    const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(payload)); c.close(); } });
    return new Response(stream, { status: res.statusCode, headers: h });
  }
  return new Response(payload, { status: res.statusCode, headers: h });
}

module.exports = { handle };
