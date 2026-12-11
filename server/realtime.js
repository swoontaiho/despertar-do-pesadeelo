'use strict';
/*
  Tempo real (substitui o Supabase Realtime) — só o "broadcast":
  quem manda uma mensagem num canal, todos os outros inscritos no mesmo canal recebem.
  É o que as chamadas de voz (sinalização WebRTC) e o combate (movimento de tokens) usam.

  Fala o mesmo protocolo (Phoenix, vsn 1.0.0) que o app já usa, então o código do app
  quase não muda: só o endereço do WebSocket.
*/
const { WebSocketServer } = require('ws');

const PATH = '/realtime/v1/websocket';
const MAX_TOPICS_PER_SOCKET = 6;
const MAX_BUFFERED = 4 * 1024 * 1024;
const RATE_BURST = 400;        // mensagens em rajada
const RATE_PER_SEC = 120;      // mensagens por segundo, em média

function create(opts) {
  const onBroadcast = (opts && opts.onBroadcast) || (() => {});
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  const topics = new Map(); // topic -> Set<ws>

  function leave(ws, topic) {
    ws.topics.delete(topic);
    const set = topics.get(topic);
    if (set) { set.delete(ws); if (!set.size) topics.delete(topic); }
  }

  function reply(ws, m, status, response) {
    safeSend(ws, JSON.stringify({ topic: m.topic, event: 'phx_reply', payload: { status, response: response || {} }, ref: m.ref == null ? null : m.ref, join_ref: m.ref == null ? null : m.ref }));
  }

  function safeSend(ws, data) {
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); return; }
    try { ws.send(data); } catch (e) { /* conexão caiu */ }
  }

  function allow(ws) {
    const now = Date.now();
    ws.tokens = Math.min(RATE_BURST, ws.tokens + (now - ws.tokenAt) / 1000 * RATE_PER_SEC);
    ws.tokenAt = now;
    if (ws.tokens < 1) return false;
    ws.tokens -= 1;
    return true;
  }

  wss.on('connection', ws => {
    ws.topics = new Map();      // topic -> { self }
    ws.alive = true;
    ws.tokens = RATE_BURST;
    ws.tokenAt = Date.now();
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      ws.alive = true;
      if (isBinary || !allow(ws)) return;
      let m;
      try { m = JSON.parse(data.toString('utf8')); } catch (e) { return; }
      if (!m || typeof m !== 'object' || typeof m.topic !== 'string' || typeof m.event !== 'string') return;
      switch (m.event) {
        case 'heartbeat':
          return reply(ws, m, 'ok');
        case 'phx_join': {
          if (!m.topic.startsWith('realtime:') || m.topic.length > 100) return reply(ws, m, 'error', { reason: 'tópico inválido' });
          if (!ws.topics.has(m.topic) && ws.topics.size >= MAX_TOPICS_PER_SOCKET) return reply(ws, m, 'error', { reason: 'canais demais' });
          const cfg = m.payload && m.payload.config && m.payload.config.broadcast;
          ws.topics.set(m.topic, { self: !!(cfg && cfg.self) });
          if (!topics.has(m.topic)) topics.set(m.topic, new Set());
          topics.get(m.topic).add(ws);
          return reply(ws, m, 'ok', { postgres_changes: [] });
        }
        case 'phx_leave':
          leave(ws, m.topic);
          return reply(ws, m, 'ok');
        case 'access_token':
          return;
        case 'broadcast': {
          const mine = ws.topics.get(m.topic);
          const set = topics.get(m.topic);
          if (!mine || !set || !m.payload || typeof m.payload !== 'object') return;
          const frame = JSON.stringify({ topic: m.topic, event: 'broadcast', payload: m.payload, ref: null });
          set.forEach(peer => { if (peer !== ws || mine.self) safeSend(peer, frame); });
          try { onBroadcast(m.topic, m.payload); } catch (e) { /* o aviso push nunca derruba o canal */ }
          return;
        }
        default:
          return;
      }
    });
    ws.on('close', () => { Array.from(ws.topics.keys()).forEach(t => leave(ws, t)); });
  });

  // Derruba conexões "mortas" (celular que perdeu sinal sem avisar).
  const sweep = setInterval(() => {
    wss.clients.forEach(ws => {
      if (!ws.alive) return ws.terminate();
      ws.alive = false;
      try { ws.ping(); } catch (e) { /* ignora */ }
    });
  }, 30000);
  sweep.unref();

  return {
    isRealtimePath: pathname => pathname === PATH,
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    },
    close() {
      clearInterval(sweep);
      wss.clients.forEach(ws => ws.terminate());
      wss.close();
    },
    stats: () => ({ sockets: wss.clients.size, topics: topics.size })
  };
}

module.exports = { create, PATH };
