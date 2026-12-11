'use strict';
/*
  Tempo real no Netlify: o Netlify não mantém WebSocket aberto, então o tempo real (chamadas de voz e combate)
  passa pelo Ably (serviço com plano grátis). Aqui o servidor só entrega ao navegador uma credencial
  temporária que permite falar nos dois canais do app, e nada mais. A chave secreta do Ably nunca sai daqui.
*/
const config = require('./config');
const { HttpError, sendJson } = require('./util');

const CHANNELS = ['catalogo-calls', 'catalogo-combate'];
let rest = null;

function enabled() { return !!config.ablyKey; }

async function tokenRequest() {
  if (!enabled()) throw new HttpError(503, 'rt_disabled', 'Tempo real não configurado (ABLY_API_KEY).');
  if (!rest) {
    const Ably = require('ably');
    rest = new Ably.Rest({ key: config.ablyKey });
  }
  const capability = {};
  CHANNELS.forEach(c => { capability[c] = ['publish', 'subscribe']; });
  return rest.auth.createTokenRequest({ capability, ttl: 60 * 60 * 1000 });
}

async function handleToken(req, res) {
  sendJson(res, 200, await tokenRequest(), { 'Cache-Control': 'no-store' });
}

module.exports = { enabled, handleToken, CHANNELS };
