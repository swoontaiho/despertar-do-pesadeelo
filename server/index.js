'use strict';
const http = require('http');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const app = require('./app');
const push = require('./push');
const realtime = require('./realtime');
const staticFiles = require('./static');
const { HttpError, sendJson, sendError } = require('./util');

const CALL_TOPIC = 'realtime:catalogo-calls';

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin || !config.corsOrigin.length) return;
  const allow = config.corsOrigin.includes('*') ? '*' : (config.corsOrigin.includes(origin) ? origin : null);
  if (!allow) return;
  res.setHeader('Access-Control-Allow-Origin', allow);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, prefer, apikey, x-client-info');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function start() {
  if (config.jwtSecretEphemeral) {
    console.warn('[aviso] JWT_SECRET não definido: usando um segredo temporário. Os administradores terão que entrar de novo a cada reinício. Defina JWT_SECRET.');
  }
  await db.ensureSchema();
  await auth.bootstrapAdmin();
  push.init();

  const hub = realtime.create({
    onBroadcast(topic, payload) {
      if (topic === CALL_TOPIC && payload && payload.event === 'sig') {
        push.notifyCall(payload.payload).catch(e => console.warn('[push] chamada:', e.message));
      }
    }
  });

  const hooks = app.makeHooks();

  const server = http.createServer(async (req, res) => {
    try {
      applyCors(req, res);
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;

      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

      if (await app.route(req, res, url, hooks)) return;
      if (p.startsWith('/realtime/')) throw new HttpError(426, 'upgrade_required', 'Use WebSocket.');

      return staticFiles.serve(req, res, url);
    } catch (err) {
      if (res.headersSent) { try { res.end(); } catch (e) { /* já encerrada */ } return; }
      sendError(res, err);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) { /* inválida */ }
    if (hub.isRealtimePath(pathname)) return hub.handleUpgrade(req, socket, head);
    socket.destroy();
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  await new Promise(resolve => server.listen(config.port, '0.0.0.0', resolve));
  console.log(`[ok] servidor no ar na porta ${config.port} — site em ${config.staticDir}`);

  const stop = async sig => {
    console.log(`[${sig}] encerrando…`);
    hub.close();
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  return { server, hub, stop };
}

if (require.main === module) {
  start().catch(err => {
    console.error('[falha ao iniciar]', err.message);
    process.exit(1);
  });
}

process.on('unhandledRejection', e => console.error('[promessa não tratada]', e && e.stack || e));

module.exports = { start };
