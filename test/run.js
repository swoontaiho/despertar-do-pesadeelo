'use strict';
/*
  Testes automáticos: sobem um Postgres de verdade (embedded-postgres) + o servidor
  e conferem API de dados, permissões, login e tempo real.
  Rode com:  npm test   (precisa do pacote de desenvolvimento: npm install)
*/
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const assert = require('assert');

const PG_PORT = 54329, APP_PORT = 38080;
let pass = 0, fail = 0;
const results = [];
async function t(name, fn) {
  try { await fn(); pass++; results.push('  ok   ' + name); }
  catch (e) { fail++; results.push('  FAIL ' + name + '\n       ' + (e && e.message || e)); }
}

(async () => {
  const EmbeddedPostgres = require('embedded-postgres').default || require('embedded-postgres');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtest-'));
  if (process.getuid && process.getuid() === 0) { const pw = require('child_process').execSync('id -u postgres').toString().trim(), gr = require('child_process').execSync('id -g postgres').toString().trim(); fs.chownSync(dir, +pw, +gr); }
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'pw', port: PG_PORT, persistent: false });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('app');

  process.env.DATABASE_URL = `postgresql://postgres:pw@localhost:${PG_PORT}/app`;
  process.env.PORT = String(APP_PORT);
  process.env.JWT_SECRET = 'segredo-de-teste-segredo-de-teste';
  process.env.ADMIN_EMAIL = 'Admin@Teste.com';
  process.env.ADMIN_PASSWORD = 'senha-forte-123';
  const vapid = require('web-push').generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.STATIC_DIR = path.join(__dirname, '..', 'pwa');

  const { start } = require('../server/index.js');
  const app = await start();
  const B = `http://localhost:${APP_PORT}`;
  const kv = '/rest/v1/catalogo_kv';
  const J = { 'Content-Type': 'application/json' };
  const post = (rows, prefer, token) => fetch(B + kv, { method: 'POST', headers: { ...J, ...(prefer ? { Prefer: prefer } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(rows) });
  const get = async (q, token) => { const r = await fetch(B + kv + q, { headers: token ? { Authorization: 'Bearer ' + token } : {} }); return { status: r.status, body: await r.json() }; };

  // ---------- login ----------
  let admin;
  await t('login de admin com senha certa', async () => {
    const r = await fetch(B + '/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: 'admin@teste.com', password: 'senha-forte-123' }) });
    assert.equal(r.status, 200);
    admin = await r.json();
    assert.ok(admin.access_token && admin.refresh_token && admin.expires_in > 60 && admin.user.email === 'admin@teste.com');
  });
  await t('login de admin com senha errada é recusado', async () => {
    const r = await fetch(B + '/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: 'admin@teste.com', password: 'errada' }) });
    assert.equal(r.status, 400);
  });
  await t('e-mail em maiúsculas também entra', async () => {
    const r = await fetch(B + '/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: 'ADMIN@TESTE.COM', password: 'senha-forte-123' }) });
    assert.equal(r.status, 200);
  });
  await t('refresh_token renova a sessão', async () => {
    const r = await fetch(B + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: J, body: JSON.stringify({ refresh_token: admin.refresh_token }) });
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.ok(d.access_token);
    admin = d;
  });
  await t('access_token não serve como refresh_token', async () => {
    const r = await fetch(B + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: J, body: JSON.stringify({ refresh_token: admin.access_token }) });
    assert.equal(r.status, 400);
  });
  const A = () => admin.access_token;

  // ---------- leitura/escrita básica ----------
  await t('admin grava item de catálogo (merge-duplicates) e visitante lê', async () => {
    const r = await post([{ key: 'catalogo:index', value: [{ id: 1, name: 'Espada' }] }], 'resolution=merge-duplicates', A());
    assert.equal(r.status, 201);
    const g = await get('?key=eq.catalogo%3Aindex&select=value');
    assert.deepEqual(g.body, [{ value: [{ id: 1, name: 'Espada' }] }]);
  });
  await t('visitante NÃO grava chave de administrador', async () => {
    const r = await post([{ key: 'catalogo:index', value: ['hack'] }], 'resolution=merge-duplicates');
    assert.equal(r.status, 403);
    const g = await get('?key=eq.catalogo%3Aindex&select=value');
    assert.equal(g.body[0].value[0].name, 'Espada');
  });
  await t('visitante com token inválido é tratado como visitante', async () => {
    const r = await post([{ key: 'catalogo:index', value: ['hack'] }], 'resolution=merge-duplicates', 'lixo.lixo.lixo');
    assert.equal(r.status, 403);
  });
  await t('upsert (merge) atualiza valor existente', async () => {
    await post([{ key: 'catalogo:index', value: ['v2'] }], 'resolution=merge-duplicates', A());
    const g = await get('?key=eq.catalogo%3Aindex&select=value');
    assert.deepEqual(g.body[0].value, ['v2']);
  });

  // ---------- chat: só criar ----------
  await t('chat: visitante cria mensagem (return=minimal)', async () => {
    const r = await post([{ key: 'chat_msg_0001700000000001_ab12cd', value: { chat: 'd|p:ana|p:bia', from: 'p:ana', text: 'oi', ts: 1700000000001 } }], 'return=minimal');
    assert.equal(r.status, 201);
  });
  await t('chat: mensagem repetida dá 409; com ignore-duplicates passa', async () => {
    const row = [{ key: 'chat_msg_0001700000000001_ab12cd', value: { chat: 'x', from: 'p:mal', text: 'sobrescreve', ts: 1 } }];
    assert.equal((await post(row, 'return=minimal')).status, 409);
    assert.equal((await post(row, 'resolution=ignore-duplicates,return=minimal')).status, 201);
    const g = await get('?key=eq.chat_msg_0001700000000001_ab12cd&select=value');
    assert.equal(g.body[0].value.text, 'oi');
  });
  await t('chat: visitante não consegue sobrescrever (merge-duplicates) chave só-criar', async () => {
    const r = await post([{ key: 'chat_msg_0001700000000001_ab12cd', value: { text: 'x' } }], 'resolution=merge-duplicates');
    assert.equal(r.status, 403);
    const g = await get('?key=eq.chat_msg_0001700000000001_ab12cd&select=value');
    assert.equal(g.body[0].value.text, 'oi');
  });
  await t('jogador_: cadastro novo 201, nick repetido 409', async () => {
    const acc = { nick: 'Ana', salt: 'aa', iter: 1000, hash: 'bb' };
    assert.equal((await post([{ key: 'jogador_ana', value: acc }], 'return=minimal')).status, 201);
    assert.equal((await post([{ key: 'jogador_ana', value: acc }], 'return=minimal')).status, 409);
  });

  // ---------- estado_ (upsert por PATCH/POST) ----------
  await t('estado_: PATCH em linha inexistente devolve [], depois POST cria, depois PATCH atualiza', async () => {
    const p1 = await fetch(B + kv + '?key=eq.estado_c1', { method: 'PATCH', headers: { ...J, Prefer: 'return=representation' }, body: JSON.stringify({ value: { xp: 1 } }) });
    assert.equal(p1.status, 200); assert.deepEqual(await p1.json(), []);
    assert.equal((await post([{ key: 'estado_c1', value: { xp: 1 } }], 'return=minimal')).status, 201);
    const p2 = await fetch(B + kv + '?key=eq.estado_c1', { method: 'PATCH', headers: { ...J, Prefer: 'return=representation' }, body: JSON.stringify({ value: { xp: 9 } }) });
    const rows = await p2.json();
    assert.equal(rows.length, 1); assert.equal(rows[0].value.xp, 9);
  });
  await t('marcador_/habilidades_/anotacoes_: visitante pode regravar (merge)', async () => {
    for (const k of ['marcador_x1', 'habilidades_c1', 'anotacoes_p:ana_c1']) {
      assert.equal((await post([{ key: k, value: { n: 1 } }], 'resolution=merge-duplicates,return=minimal')).status, 201);
      assert.equal((await post([{ key: k, value: { n: 2 } }], 'resolution=merge-duplicates,return=minimal')).status, 201);
      assert.equal((await get('?key=eq.' + encodeURIComponent(k) + '&select=value')).body[0].value.n, 2);
    }
  });
  await t('PATCH de visitante em chave de admin não altera nada', async () => {
    const p = await fetch(B + kv + '?key=eq.catalogo%3Aindex', { method: 'PATCH', headers: { ...J, Prefer: 'return=representation' }, body: JSON.stringify({ value: ['hack'] }) });
    assert.deepEqual(await p.json(), []);
    assert.deepEqual((await get('?key=eq.catalogo%3Aindex&select=value')).body[0].value, ['v2']);
  });

  // ---------- consultas do app ----------
  await t('like com * e underscore literal; order desc; limit', async () => {
    for (let i = 1; i <= 7; i++) await post([{ key: 'chat_msg_' + String(1700000001000 + i).padStart(13, '0') + '_r' + i, value: { chat: 'g1', from: 'p:ana', text: 'm' + i, ts: i } }], 'return=minimal');
    await post([{ key: 'chatXmsgX_naoCasa', value: 1 }], 'return=minimal', A());
    const g = await get('?key=like.chat_msg_*&select=key&order=key.desc&limit=3');
    assert.equal(g.body.length, 3);
    assert.ok(g.body[0].key > g.body[1].key && g.body[1].key > g.body[2].key);
    assert.ok(g.body.every(r => r.key.startsWith('chat_msg_')));
    const all = await get('?key=like.chat_msg_*&select=key&limit=1000');
    assert.ok(!all.body.some(r => r.key.startsWith('chatX')));
  });
  await t('gte + like na mesma consulta (polling do chat)', async () => {
    const g = await get('?key=gte.chat_msg_0001700000001005&key=like.chat_msg_*&order=key.asc&limit=1000&select=key,value');
    assert.ok(g.body.length >= 3);
    assert.ok(g.body.every(r => r.key >= 'chat_msg_0001700000001005'));
    assert.ok(g.body[0].key < g.body[g.body.length - 1].key);
    assert.ok(g.body[0].value && typeof g.body[0].value.text === 'string');
  });
  await t('like com coringa no meio (chat_pub_*_id)', async () => {
    await post([{ key: 'chat_pub_0001700000000005_p:ana', value: { bio: 'a' } }, { key: 'chat_pub_0001700000000009_p:ana', value: { bio: 'b' } }, { key: 'chat_pub_0001700000000007_p:bia', value: { bio: 'c' } }], 'return=minimal');
    const g = await get('?key=like.chat_pub_*_' + encodeURIComponent('p:ana') + '&select=key&order=key.desc&limit=8');
    assert.deepEqual(g.body.map(r => r.key), ['chat_pub_0001700000000009_p:ana', 'chat_pub_0001700000000005_p:ana']);
  });
  await t('select com alias e ->> (lista de contas e marcadores)', async () => {
    await post([{ key: 'jogador_bia', value: { nick: 'Bia', deleted: true } }], 'return=minimal');
    const g = await get('?key=like.jogador_*&select=key,nick:value->>nick,del:value->>deleted&limit=1000');
    const bia = g.body.find(r => r.key === 'jogador_bia'), ana = g.body.find(r => r.key === 'jogador_ana');
    assert.deepEqual(bia, { key: 'jogador_bia', nick: 'Bia', del: 'true' });
    assert.deepEqual(ana, { key: 'jogador_ana', nick: 'Ana', del: null });
    await post([{ key: 'marcador_m1', value: { id: 'm1', ts: 123, x: 1 } }], 'resolution=merge-duplicates,return=minimal');
    const m = await get('?key=eq.marcador_m1&select=ts:value->>ts');
    assert.deepEqual(m.body, [{ ts: '123' }]);
  });
  await t('in.(...) com aspas, vírgulas e dois-pontos', async () => {
    await post([{ key: 'marcador_a,b', value: 1 }, { key: 'marcador_c', value: 2 }], 'resolution=merge-duplicates,return=minimal');
    const list = '"marcador_a,b","marcador_c","nao_existe"';
    const g = await get('?key=in.(' + encodeURIComponent(list) + ')&select=key');
    assert.deepEqual(g.body.map(r => r.key).sort(), ['marcador_a,b', 'marcador_c']);
    const g2 = await get('?key=in.(marcador_c,marcador_m1)&select=value');
    assert.equal(g2.body.length, 2);
  });
  await t('valor grande (imagem de 3 MB) vai e volta intacto', async () => {
    const big = 'data:image/png;base64,' + crypto.randomBytes(2.2 * 1024 * 1024).toString('base64');
    assert.equal((await post([{ key: 'mapa_imagem', value: { image: big, ts: 5 } }], 'resolution=merge-duplicates', A())).status, 201);
    const g = await get('?key=eq.mapa_imagem&select=value');
    assert.equal(g.body[0].value.image, big);
  });
  await t('acentos e emoji preservados', async () => {
    await post([{ key: 'chat_msg_0001700000002000_zz', value: { chat: 'g1', from: 'p:João', text: 'Olá 🐉 ação', ts: 1 } }], 'return=minimal');
    const g = await get('?key=eq.chat_msg_0001700000002000_zz&select=value');
    assert.equal(g.body[0].value.text, 'Olá 🐉 ação');
  });

  // ---------- DELETE ----------
  await t('visitante não apaga; admin apaga (e representation devolve as linhas)', async () => {
    const r1 = await fetch(B + kv + '?key=eq.marcador_c', { method: 'DELETE', headers: { Prefer: 'return=representation' } });
    assert.equal(r1.status, 200); assert.deepEqual(await r1.json(), []);
    assert.equal((await get('?key=eq.marcador_c&select=key')).body.length, 1);
    const r2 = await fetch(B + kv + '?key=eq.marcador_c', { method: 'DELETE', headers: { Prefer: 'return=representation', Authorization: 'Bearer ' + A() } });
    const rows = await r2.json();
    assert.equal(rows.length, 1);
    assert.equal((await get('?key=eq.marcador_c&select=key')).body.length, 0);
    const r3 = await fetch(B + kv + '?key=in.(%22marcador_a%2Cb%22)', { method: 'DELETE', headers: { Prefer: 'return=minimal', Authorization: 'Bearer ' + A() } });
    assert.equal(r3.status, 204);
  });
  await t('DELETE/PATCH sem filtro é recusado', async () => {
    const r = await fetch(B + kv, { method: 'DELETE', headers: { Authorization: 'Bearer ' + A() } });
    assert.equal(r.status, 400);
  });
  await t('filtro/coluna desconhecidos viram 400 (e não vazam tudo)', async () => {
    const r = await fetch(B + kv + '?value=eq.1&select=key');
    assert.equal(r.status, 400);
    const r2 = await fetch(B + kv + '?select=senha');
    assert.equal(r2.status, 400);
  });
  await t('injeção em select/key não funciona', async () => {
    const r = await fetch(B + kv + '?select=' + encodeURIComponent('key;drop table catalogo_kv'));
    assert.equal(r.status, 400);
    const g = await get('?key=eq.' + encodeURIComponent("x' or '1'='1") + '&select=key');
    assert.deepEqual(g.body, []);
    assert.ok((await get('?key=eq.catalogo%3Aindex&select=key')).body.length === 1);
  });

  // ---------- push escondido ----------
  await t('chat_push_ não aparece para visitante, aparece para admin', async () => {
    await post([{ key: 'chat_push_abc123abc123_0001700000000000', value: { id: 'p:ana', sub: { endpoint: 'https://x.invalid/1', keys: { p256dh: 'a', auth: 'b' } }, ts: 1 } }], 'return=minimal');
    const pub = await get('?key=like.chat_push_*&select=key');
    assert.deepEqual(pub.body, []);
    const adm = await get('?key=like.chat_push_*&select=key', A());
    assert.equal(adm.body.length, 1);
  });

  // ---------- jogador promovido ----------
  await t('jogador promovido: só entra se estiver na lista E a senha for a dele', async () => {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync('minha-senha', Buffer.from(salt, 'hex'), 1000, 32, 'sha256').toString('hex');
    await post([{ key: 'jogador_zeca', value: { nick: 'Zeca', salt, iter: 1000, hash } }], 'return=minimal');
    const email = 'jogador-zeca@pesadelo-app.com';
    const login = pw => fetch(B + '/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email, password: pw }) });
    assert.equal((await fetch(B + '/auth/v1/signup', { method: 'POST', headers: J, body: JSON.stringify({ email, password: 'minha-senha' }) })).status, 200);
    assert.equal((await login('minha-senha')).status, 400, 'ainda não promovido');
    await post([{ key: 'perfil_admins', value: { nicks: ['zeca'] } }], 'resolution=merge-duplicates,return=minimal', A());
    assert.equal((await login('senha-errada')).status, 400);
    const ok = await login('minha-senha');
    assert.equal(ok.status, 200);
    const tok = (await ok.json()).access_token;
    assert.equal((await post([{ key: 'catalogo:index', value: ['pelo-zeca'] }], 'resolution=merge-duplicates', tok)).status, 201);
    // despromovido: perde o poder na hora
    await post([{ key: 'perfil_admins', value: { nicks: [] } }], 'resolution=merge-duplicates,return=minimal', A());
    assert.equal((await post([{ key: 'catalogo:index', value: ['de-novo'] }], 'resolution=merge-duplicates', tok)).status, 403);
  });

  // ---------- site estático ----------
  await t('site: / entrega o index.html (com compressão) e sw.js sem cache', async () => {
    const r = await fetch(B + '/', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.equal(r.headers.get('content-encoding'), 'gzip');
    const html = await r.text();
    assert.ok(html.includes('<title>') && html.length > 100000);
    const sw = await fetch(B + '/sw.js');
    assert.equal(sw.headers.get('cache-control'), 'no-cache');
    const etag = sw.headers.get('etag');
    assert.equal((await fetch(B + '/sw.js', { headers: { 'If-None-Match': etag } })).status, 304);
    assert.equal((await fetch(B + '/icons/icon-192.png')).status, 200);
    assert.equal((await fetch(B + '/maps/arena.jpg')).status, 200);
  });
  await t('site: não escapa da pasta (../) e 404 para o que não existe', async () => {
    const r = await fetch(B + '/..%2f..%2fpackage.json');
    assert.ok([403, 404].includes(r.status));
    assert.equal((await fetch(B + '/nao-existe.js')).status, 404);
    const raw = await new Promise(resolve => {
      const s = require('net').connect(APP_PORT, 'localhost', () => s.write('GET /../package.json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let d = ''; s.on('data', c => d += c); s.on('close', () => resolve(d));
    });
    assert.ok(!/"name": "despertar/.test(raw));
  });
  await t('/api/config entrega a chave pública do push; /healthz?db=1 responde', async () => {
    assert.equal((await (await fetch(B + '/api/config')).json()).vapidPublicKey, vapid.publicKey);
    assert.equal((await fetch(B + '/healthz?db=1')).status, 200);
  });

  // ---------- tempo real ----------
  const WebSocket = require('ws');
  const open = () => new Promise((resolve, reject) => { const ws = new WebSocket(`ws://localhost:${APP_PORT}/realtime/v1/websocket?apikey=x&vsn=1.0.0`); ws.msgs = []; ws.on('message', d => ws.msgs.push(JSON.parse(d))); ws.on('open', () => resolve(ws)); ws.on('error', reject); });
  const wait = async (fn, ms = 2000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 15)); } return null; };
  const TOPIC = 'realtime:catalogo-calls';
  const join = async (ws, ref) => {
    ws.send(JSON.stringify({ topic: TOPIC, event: 'phx_join', payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, postgres_changes: [], private: false } }, ref: String(ref), join_ref: String(ref) }));
    return wait(() => ws.msgs.find(m => m.event === 'phx_reply' && m.ref === String(ref)));
  };
  await t('realtime: join responde ok com o mesmo ref; heartbeat responde', async () => {
    const a = await open();
    const rep = await join(a, 1);
    assert.equal(rep.payload.status, 'ok'); assert.equal(rep.topic, TOPIC);
    a.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: '2' }));
    const hb = await wait(() => a.msgs.find(m => m.topic === 'phoenix' && m.ref === '2'));
    assert.equal(hb.payload.status, 'ok');
    a.close();
  });
  await t('realtime: broadcast chega aos outros (e não a quem enviou), no formato que o app lê', async () => {
    const a = await open(), b = await open(), c = await open();
    await join(a, 1); await join(b, 1); await join(c, 1);
    a.send(JSON.stringify({ topic: TOPIC, event: 'broadcast', payload: { type: 'broadcast', event: 'sig', payload: { t: 'join', call: 'c1', from: 'p:ana' } }, ref: '3', join_ref: '1' }));
    const got = await wait(() => b.msgs.find(m => m.event === 'broadcast'));
    assert.ok(got); assert.equal(got.topic, TOPIC);
    assert.equal(got.payload.event, 'sig'); assert.equal(got.payload.payload.from, 'p:ana');
    assert.ok(await wait(() => c.msgs.find(m => m.event === 'broadcast')));
    await new Promise(r => setTimeout(r, 150));
    assert.ok(!a.msgs.find(m => m.event === 'broadcast'), 'quem envia não recebe de volta');
    [a, b, c].forEach(w => w.close());
  });
  await t('realtime: canais separados não se misturam (chamadas x combate)', async () => {
    const a = await open(), b = await open();
    await join(a, 1);
    b.send(JSON.stringify({ topic: 'realtime:catalogo-combate', event: 'phx_join', payload: { config: {} }, ref: '1' }));
    await wait(() => b.msgs.find(m => m.event === 'phx_reply'));
    a.send(JSON.stringify({ topic: TOPIC, event: 'broadcast', payload: { type: 'broadcast', event: 'sig', payload: { x: 1 } }, ref: '4' }));
    await new Promise(r => setTimeout(r, 200));
    assert.ok(!b.msgs.find(m => m.event === 'broadcast'));
    a.close(); b.close();
  });
  await t('realtime: sem entrar no canal não dá para transmitir; lixo não derruba o servidor', async () => {
    const a = await open(), b = await open();
    await join(b, 1);
    a.send(JSON.stringify({ topic: TOPIC, event: 'broadcast', payload: { type: 'broadcast', event: 'sig', payload: {} }, ref: '1' }));
    a.send('isto não é json');
    a.send(JSON.stringify([1, 2, 3]));
    await new Promise(r => setTimeout(r, 200));
    assert.ok(!b.msgs.find(m => m.event === 'broadcast'));
    assert.equal(a.readyState, 1);
    a.close(); b.close();
  });

  console.log('\n' + results.join('\n'));
  console.log(`\n${pass} passaram, ${fail} falharam`);
  await app.stop && 0;
  try { app.hub.close(); app.server.close(); } catch (e) { /* ok */ }
  await require('../server/db').close();
  await pg.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERRO NO TESTE:', e); process.exit(2); });
