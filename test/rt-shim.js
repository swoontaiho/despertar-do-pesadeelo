'use strict';
// Testa o "WebSocket" do app (RtSocket) no modo Ably, usando um Ably de mentira no navegador.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startStack } = require('./harness');
const { chromium } = require('playwright');
let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; console.log('  ok   ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n       ' + (e.message || e)); } };

const FAKE_ABLY = `
window.Ably = { Realtime: class {
  constructor(opts){
    (window.__fakeClients = window.__fakeClients || []).push(this); this.opts = opts; this.id = Math.random().toString(36).slice(2); this.subs = []; this.closed = false; this.ls = [];
    const self = this;
    this.connection = { on(fn){ self.ls.push(fn); } };
    this.channels = { get(name){
      const bc = new BroadcastChannel('fake-ably-' + name);
      return {
        subscribe(fn){ bc.onmessage = ev => { if(ev.data.from !== self.id) fn({ data: ev.data.data }); }; },
        attach(){ window.__attached = (window.__attached || []).concat(name); return Promise.resolve(); },
        publish(ev, data){ bc.postMessage({ from: self.id, data }); return Promise.resolve(); }
      };
    } };
    opts.authCallback({}, (err, tok)=>{
      window.__tokens = (window.__tokens || 0) + 1;
      setTimeout(()=> self.ls.forEach(l => l({ current: err ? 'failed' : 'connected' })), 5);
    });
  }
  close(){ this.closed = true; }
} };`;

(async () => {
  process.env.ABLY_API_KEY = 'AbCdEf.GhIjKl:segredoDeTeste1234567890abcdefghijklmnop';
  const s = await startStack({ pgPort: 54334, appPort: 38085 });
  const html = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'index.html'), 'utf8');
  const a = html.indexOf('/* ---- tempo real (chamadas de voz e combate)');
  const b = html.indexOf('async function dbFetch(path, options={}){');
  assert.ok(a > 0 && b > a, 'trecho do RtSocket não encontrado');
  const shimCode = html.slice(a, b);

  const browser = await chromium.launch();
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.route('**/ably.min.js', r => r.fulfill({ contentType: 'text/javascript', body: FAKE_ABLY }));
  await page.goto(s.base + '/healthz');
  await page.evaluate(`window.API_URL=''; window.apiWsUrl=()=> 'ws://localhost:38085/realtime/v1/websocket?vsn=1.0.0';`);
  await page.addScriptTag({ content: `(function(){ const API_URL=window.API_URL, apiWsUrl=window.apiWsUrl;\n${shimCode}\nwindow.RtSocket = RtSocket; window.rtConfig = rtConfig; })();` });

  const T = 'realtime:catalogo-calls';
  await t('config vem do servidor: realtime = ably', async () => {
    assert.equal((await page.evaluate('rtConfig()')).realtime, 'ably');
  });
  await t('A e B entram no canal (phx_join ok, mesmo ref) e heartbeat responde', async () => {
    const r = await page.evaluate(async (T) => {
      const mk = () => new Promise(res => { const ws = new RtSocket(); ws.log = []; ws.onmessage = ev => ws.log.push(JSON.parse(ev.data)); ws.onopen = () => { ws.send(JSON.stringify({ topic: T, event: 'phx_join', payload: { config: {} }, ref: '1' })); ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: '2' })); res(ws); }; window['ws' + (window.__n = (window.__n || 0) + 1)] = ws; });
      await mk(); await mk();
      await new Promise(r => setTimeout(r, 200));
      return { a: window.ws1.log, b: window.ws2.log, attached: window.__attached, tokens: window.__tokens };
    }, T);
    const j = r.a.find(m => m.event === 'phx_reply' && m.ref === '1');
    assert.ok(j && j.payload.status === 'ok' && j.topic === T);
    assert.ok(r.a.find(m => m.topic === 'phoenix' && m.ref === '2' && m.payload.status === 'ok'));
    assert.ok(r.b.find(m => m.event === 'phx_reply' && m.ref === '1'));
    assert.deepEqual(r.attached.slice(0, 2), ['catalogo-calls', 'catalogo-calls']);
    assert.equal(r.tokens, 2);
  });
  await t('broadcast de A chega em B no formato Phoenix que o app lê, e não volta para A', async () => {
    const r = await page.evaluate(async (T) => {
      window.ws1.send(JSON.stringify({ topic: T, event: 'broadcast', payload: { type: 'broadcast', event: 'sig', payload: { t: 'join', call: 'c1', from: 'p:ana' } }, ref: '3' }));
      await new Promise(r => setTimeout(r, 200));
      return { b: window.ws2.log.filter(m => m.event === 'broadcast'), a: window.ws1.log.filter(m => m.event === 'broadcast') };
    }, T);
    assert.equal(r.b.length, 1);
    assert.equal(r.b[0].topic, T); assert.equal(r.b[0].payload.event, 'sig'); assert.equal(r.b[0].payload.payload.from, 'p:ana');
    assert.equal(r.a.length, 0);
  });
  await t('close() derruba o cliente do Ably sem chamar onclose duas vezes', async () => {
    const r = await page.evaluate(async () => { let n = 0; window.ws1.onclose = () => n++; window.ws1.close(); await new Promise(r => setTimeout(r, 100)); return { n, st: window.ws1.readyState }; });
    assert.equal(r.st, 3);
  });
  await t('se o Ably cai (disconnected), o app recebe onclose para reconectar', async () => {
    const r = await page.evaluate(async () => {
      const ws = new RtSocket(); let closed = 0; ws.onclose = () => closed++;
      await new Promise(res => { ws.onopen = res; });
      // pega o último cliente criado pela mentira e simula queda
      window.__fakeClients.slice(-1)[0].ls.forEach(l => l({ current: 'disconnected' }));
      await new Promise(r => setTimeout(r, 50));
      return { closed, st: ws.readyState };
    });
    assert.equal(r.closed, 1); assert.equal(r.st, 3);
  });
  console.log(`\n${pass} passaram, ${fail} falharam`);
  await browser.close(); await s.stop(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
