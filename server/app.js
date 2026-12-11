'use strict';
/* Roteador da API, usado tanto pelo servidor Node (server/index.js) quanto pelo Netlify (netlify/functions). */
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const rest = require('./rest');
const push = require('./push');
const rt = require('./rt');
const { HttpError, sendJson, readJson } = require('./util');

// Devolve true se tratou a requisição; false se não é da API (o chamador decide, ex.: entregar arquivo).
async function route(req, res, url, hooks) {
  const p = url.pathname;
  if (p === '/healthz') {
    if (url.searchParams.has('db')) await db.query('select 1');
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (p === '/api/config') {
    sendJson(res, 200, {
      vapidPublicKey: push.isEnabled() ? config.vapidPublic : '',
      realtime: rt.enabled() ? 'ably' : 'ws'
    }, { 'Cache-Control': 'no-cache' });
    return true;
  }
  if (p === '/api/rt/token') {
    await rt.handleToken(req, res);
    return true;
  }
  if (p === '/api/notify-call') {
    // Com o Ably, quem inicia a ligação avisa o servidor para mandar o push (o canal em si não passa por aqui).
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Método não permitido.');
    const sig = await readJson(req, 64 * 1024);
    if (push.isEnabled()) await Promise.race([push.notifyCall(sig).catch(() => {}), new Promise(r => setTimeout(r, 4000))]);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (p.startsWith('/rest/v1/')) {
    const ctx = await auth.identify(req);
    await rest.handle(req, res, url, ctx, hooks);
    return true;
  }
  if (p.startsWith('/auth/v1/')) {
    await auth.handle(req, res, url);
    return true;
  }
  return false;
}

// Hooks padrão: avisos push e caches ao gravar.
function makeHooks(extra) {
  return Object.assign({
    onWrite(rows) {
      const jobs = [];
      for (const r of rows) {
        if (r.key.startsWith('chat_msg_')) jobs.push(push.notifyMessage(r.key, r.value).catch(e => console.warn('[push] mensagem:', e.message)));
        else if (r.key.startsWith('chat_push_')) push.invalidateSubs();
        else if (r.key === 'perfil_admins') auth.invalidateGrants();
      }
      return Promise.all(jobs);
    }
  }, extra || {});
}

module.exports = { route, makeHooks };
