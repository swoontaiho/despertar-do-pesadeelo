'use strict';

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details || null;
  }
}

function sendJson(res, status, obj, extraHeaders) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  }, extraHeaders || {}));
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof HttpError) {
    return sendJson(res, err.status, { code: err.code, details: err.details, hint: null, message: err.message });
  }
  console.error('[erro]', err && err.stack || err);
  return sendJson(res, 500, { code: 'XX000', details: null, hint: null, message: 'Erro interno do servidor.' });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    req.on('data', c => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, 'PGRST413', 'Conteúdo grande demais.'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
}

async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return undefined;
  try { return JSON.parse(buf.toString('utf8')); }
  catch (e) { throw new HttpError(400, 'PGRST102', 'JSON inválido no corpo da requisição.'); }
}

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return req.socket.remoteAddress || '';
}

module.exports = { HttpError, sendJson, sendError, readBody, readJson, clientIp };
