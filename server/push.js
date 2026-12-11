'use strict';
/*
  Avisos push (com o app fechado). O app grava a "inscrição" do aparelho em chaves
  'chat_push_<hash>_<hora>' (o registro mais novo de cada hash vale; id:null = desligado).
  Quando chega uma mensagem de chat nova, ou começa uma ligação, o servidor avisa os aparelhos
  das pessoas daquela conversa. Só funciona se VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY estiverem definidas.
*/
const webpush = require('web-push');
const config = require('./config');
const { query, likeEscape } = require('./db');

let enabled = false;
let subsCache = { at: 0, list: [] };
const recentCalls = new Map();   // call id -> hora (para avisar só no primeiro toque)

function init() {
  if (!config.vapidPublic || !config.vapidPrivate) {
    console.log('[push] desativado (defina VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY para ligar os avisos com o app fechado).');
    return;
  }
  try {
    webpush.setVapidDetails(config.vapidSubject, config.vapidPublic, config.vapidPrivate);
    enabled = true;
    console.log('[push] ativado.');
  } catch (e) {
    console.warn('[push] chaves VAPID inválidas, push desativado:', e.message);
  }
}

const isEnabled = () => enabled;
function invalidateSubs() { subsCache.at = 0; }

async function loadSubs() {
  if (Date.now() - subsCache.at < 60000) return subsCache.list;
  const r = await query(
    `select key, value from (
       select distinct on (h) key, value
       from (select key, value, substring(key from 11 for 12) as h from catalogo_kv where key like 'chat\\_push\\_%') s
       order by h, key desc
     ) latest
     where value->>'id' is not null and value->'sub'->>'endpoint' is not null`
  );
  subsCache = { at: Date.now(), list: r.rows.map(x => ({ h: x.key.slice(10, 22), id: x.value.id, sub: x.value.sub })) };
  return subsCache.list;
}

async function latestValue(prefix, suffixLike) {
  const r = await query(
    'select value from catalogo_kv where key like $1 order by key desc limit 1',
    [likeEscape(prefix) + '%' + likeEscape(suffixLike)]
  );
  return r.rows[0] ? r.rows[0].value : null;
}

async function displayName(id) {
  if (!id) return 'Alguém';
  if (id[0] === 'a') {
    const v = await latestValue('chat_name_', '_' + id).catch(() => null);
    return v && typeof v.name === 'string' && v.name ? v.name + ' (admin)' : 'Administrador';
  }
  return id.slice(2);
}

// Mesma regra do app (chatMembers): quem entrou depois da última saída é membro.
async function membersOf(chat) {
  if (chat.startsWith('d|')) return chat.split('|').slice(1);
  const meta = await query('select value from catalogo_kv where key = $1', ['chat_meta_' + chat]);
  const m = meta.rows[0] && meta.rows[0].value;
  if (!m) return { members: [], title: '' };
  const del = await query('select 1 from catalogo_kv where key = $1', ['chat_del_' + chat]);
  if (del.rows.length) return { members: [], title: m.name || '' };
  const joined = new Map();
  (Array.isArray(m.members) ? m.members : []).forEach(x => joined.set(x, 0));
  const tsOf = (key, v) => +(v && v.ts) || (/_(\d{13})_[a-z0-9]+$/.exec(key) || [0, 0])[1] * 1 || 0;
  const adds = await query('select key, value from catalogo_kv where key like $1', ['chat\\_mem\\_' + likeEscape(chat) + '\\_%']);
  adds.rows.forEach(r => {
    const a = r.value;
    if (!a || a.chat !== chat || !Array.isArray(a.add)) return;
    const ts = tsOf(r.key, a);
    a.add.forEach(x => { if (!joined.has(x) || joined.get(x) < ts) joined.set(x, ts); });
  });
  const lefts = await query('select key, value from catalogo_kv where key like $1', ['chat\\_left\\_' + likeEscape(chat) + '\\_%']);
  const leftTs = new Map();
  lefts.rows.forEach(r => {
    const l = r.value;
    if (!l || l.chat !== chat || typeof l.user !== 'string') return;
    const ts = tsOf(r.key, l);
    if (!leftTs.has(l.user) || leftTs.get(l.user) < ts) leftTs.set(l.user, ts);
  });
  const out = [];
  joined.forEach((ts, x) => { const lv = leftTs.get(x); if (lv === undefined || lv < ts) out.push(x); });
  return { members: out, title: m.name || '' };
}

async function deliver(userIds, exceptId, payload) {
  if (!enabled) return;
  const want = new Set(userIds);
  want.delete(exceptId);
  if (!want.size) return;
  const subs = (await loadSubs()).filter(s => want.has(s.id));
  const seen = new Set();
  const body = JSON.stringify(payload);
  await Promise.all(subs.map(async s => {
    const ep = s.sub && s.sub.endpoint;
    if (!ep || seen.has(ep)) return;
    seen.add(ep);
    try {
      await webpush.sendNotification(s.sub, body, { TTL: payload.kind === 'call' ? 45 : 3600, urgency: 'high' });
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        // Aparelho não recebe mais: desliga a inscrição (mesmo formato que o app usa).
        const ts = Date.now();
        await query(
          'insert into catalogo_kv (key, value) values ($1, $2::jsonb) on conflict (key) do nothing',
          ['chat_push_' + s.h + '_' + String(ts).padStart(13, '0'), JSON.stringify({ id: null, sub: null, ts })]
        ).catch(() => {});
        invalidateSubs();
      }
    }
  }));
}

// Chamado quando uma linha 'chat_msg_...' é gravada.
async function notifyMessage(key, v) {
  if (!enabled || !v || typeof v.chat !== 'string' || typeof v.from !== 'string' || v.kind === 'sys') return;
  const info = await membersOf(v.chat);
  const isDm = v.chat.startsWith('d|');
  const members = isDm ? info : info.members;
  const sender = await displayName(v.from);
  const title = isDm ? sender : `${sender} em ${info.title || 'grupo'}`;
  const text = v.kind === 'image' ? '📷 Foto' : v.kind === 'audio' ? '🎤 Mensagem de voz' : String(v.text || '').slice(0, 140);
  await deliver(members, v.from, { title, body: text, kind: 'chat', chat: v.chat, mid: key, tag: 'chat-' + v.chat });
}

// Chamado quando o canal de chamadas recebe um sinal. Só o primeiro "ring" de cada chamada gera aviso.
async function notifyCall(sig) {
  if (!enabled || !sig || sig.t !== 'ring' || typeof sig.call !== 'string' || typeof sig.chat !== 'string') return;
  if (recentCalls.has(sig.call)) return;
  recentCalls.set(sig.call, Date.now());
  if (recentCalls.size > 200) { const cut = Date.now() - 5 * 60 * 1000; for (const [k, t] of recentCalls) if (t < cut) recentCalls.delete(k); }
  const caller = typeof sig.caller === 'string' ? sig.caller : sig.from;
  const members = Array.isArray(sig.members) ? sig.members.filter(x => typeof x === 'string') : [];
  const who = await displayName(caller);
  let title = '📞 ' + who + ' está ligando…';
  if (!sig.chat.startsWith('d|')) {
    const info = await membersOf(sig.chat);
    title = '📞 ' + who + ' chamou ' + (info.title || 'o grupo');
  }
  await deliver(members, caller, { title, body: 'Toque para atender no app.', kind: 'call', chat: sig.chat, tag: 'call-' + sig.call });
}

module.exports = { init, isEnabled, invalidateSubs, notifyMessage, notifyCall };
