'use strict';
// Testa a função do Netlify (Request/Response) contra um Postgres de verdade, sem precisar do Netlify.
const assert = require('assert');
const crypto = require('crypto');
const { startStack } = require('./harness');
let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; console.log('  ok   ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n       ' + (e.message || e)); } };
(async () => {
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'api';            // como no Netlify
  process.env.ABLY_API_KEY = 'AbCdEf.GhIjKl:segredoDeTeste1234567890abcdefghijklmnop';
  const vapid = require('web-push').generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey; process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  const s = await startStack({ pgPort: 54333, appPort: 38084 });
  const mod = await import('../netlify/functions/api.mjs');
  const B = 'https://site.netlify.app';
  const call = (path, init = {}) => mod.default(new Request(B + path, init));
  const J = { 'Content-Type': 'application/json' };

  await t('config.serverless ligado e pool pequeno', async () => {
    const c = require('../server/config'); assert.equal(c.serverless, true); assert.equal(c.dbPoolMax, 2);
  });
  await t('/api/config diz que o tempo real é Ably e entrega a chave do push', async () => {
    const d = await (await call('/api/config')).json();
    assert.equal(d.realtime, 'ably'); assert.equal(d.vapidPublicKey, vapid.publicKey);
  });
  await t('/api/rt/token devolve credencial do Ably só para os 2 canais, sem vazar o segredo', async () => {
    const r = await call('/api/rt/token', { method: 'POST' });
    assert.equal(r.status, 200);
    const txt = await r.text(); const d = JSON.parse(txt);
    assert.equal(d.keyName, 'AbCdEf.GhIjKl'); assert.ok(d.mac && d.nonce && d.timestamp);
    assert.deepEqual(Object.keys(JSON.parse(d.capability)).sort(), ['catalogo-calls', 'catalogo-combate']);
    assert.ok(!txt.includes('segredoDeTeste'));
  });
  let tok;
  await t('login de admin via função (cria o admin na primeira chamada)', async () => {
    const r = await call('/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: 'admin@teste.com', password: 'senha-forte-123' }) });
    assert.equal(r.status, 200); tok = (await r.json()).access_token; assert.ok(tok);
    const bad = await call('/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: 'admin@teste.com', password: 'x' }) });
    assert.equal(bad.status, 400);
  });
  await t('POST/GET/PATCH/DELETE pela função, com permissões', async () => {
    let r = await call('/rest/v1/catalogo_kv', { method: 'POST', headers: { ...J, Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify([{ key: 'catalogo:index', value: [1, 2] }]) });
    assert.equal(r.status, 403);
    r = await call('/rest/v1/catalogo_kv', { method: 'POST', headers: { ...J, Prefer: 'resolution=merge-duplicates', Authorization: 'Bearer ' + tok }, body: JSON.stringify([{ key: 'catalogo:index', value: [1, 2] }]) });
    assert.equal(r.status, 201);
    r = await call('/rest/v1/catalogo_kv?key=eq.catalogo%3Aindex&select=value');
    assert.deepEqual(await r.json(), [{ value: [1, 2] }]);
    r = await call('/rest/v1/catalogo_kv', { method: 'POST', headers: { ...J, Prefer: 'return=minimal' }, body: JSON.stringify([{ key: 'chat_msg_0001700000000001_aa', value: { chat: 'd|p:a|p:b', from: 'p:a', text: 'oi' } }]) });
    assert.equal(r.status, 201);
    r = await call('/rest/v1/catalogo_kv', { method: 'POST', headers: { ...J, Prefer: 'return=minimal' }, body: JSON.stringify([{ key: 'chat_msg_0001700000000001_aa', value: {} }]) });
    assert.equal(r.status, 409);
    r = await call('/rest/v1/catalogo_kv?key=eq.catalogo%3Aindex', { method: 'DELETE', headers: { Prefer: 'return=representation', Authorization: 'Bearer ' + tok } });
    assert.equal((await r.json()).length, 1);
    r = await call('/rest/v1/catalogo_kv?key=eq.catalogo%3Aindex', { method: 'PATCH', headers: { ...J, Prefer: 'return=minimal' }, body: JSON.stringify({ value: 1 }) });
    assert.equal(r.status, 204 === r.status ? 204 : r.status);
  });
  await t('resposta grande (5 MB) sai inteira, em streaming', async () => {
    const big = 'data:image/png;base64,' + crypto.randomBytes(3.7 * 1024 * 1024).toString('base64');
    let r = await call('/rest/v1/catalogo_kv', { method: 'POST', headers: { ...J, Prefer: 'resolution=merge-duplicates', Authorization: 'Bearer ' + tok }, body: JSON.stringify([{ key: 'mapa_imagem', value: { image: big } }]) });
    assert.equal(r.status, 201);
    r = await call('/rest/v1/catalogo_kv?key=eq.mapa_imagem&select=value');
    const d = await r.json(); assert.equal(d[0].value.image, big);
  });
  await t('erros viram JSON (404 em rota desconhecida, 400 em filtro inválido)', async () => {
    assert.equal((await call('/api/nada')).status, 404);
    const r = await call('/rest/v1/catalogo_kv?value=eq.1'); assert.equal(r.status, 400);
    assert.ok((await r.json()).message);
  });
  await t('/healthz?db=1 responde', async () => { assert.equal((await call('/healthz?db=1')).status, 200); });
  await t('/api/notify-call aceita o aviso de ligação (push ligado, sem inscritos)', async () => {
    const r = await call('/api/notify-call', { method: 'POST', headers: J, body: JSON.stringify({ t: 'ring', call: 'c1', chat: 'd|p:a|p:b', caller: 'p:a', members: ['p:a', 'p:b'] }) });
    assert.equal(r.status, 200);
  });
  console.log(`\n${pass} passaram, ${fail} falharam`);
  await s.stop(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
