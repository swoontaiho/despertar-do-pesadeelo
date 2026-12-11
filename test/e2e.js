'use strict';
// Teste de ponta a ponta: o site de verdade num navegador, falando com o servidor + Postgres.
const assert = require('assert');
const { startStack } = require('./harness');
const { chromium } = require('playwright');
let pass = 0, fail = 0;
const t = async (n, f) => { try { await f(); pass++; console.log('  ok   ' + n); } catch (e) { fail++; console.log('  FAIL ' + n + '\n       ' + (e.message || e)); } };
(async () => {
  const s = await startStack({ pgPort: 54331, appPort: 38082 });
  const browser = await chromium.launch();
  const pages = [];
  const mk = async () => { const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const p = await ctx.newPage(); p.errs = []; p.on('pageerror', e => p.errs.push(e.message.slice(0, 200))); p.on('console', m => { if (m.type() === 'error' && !/ERR_TUNNEL|Failed to load resource/.test(m.text())) p.errs.push(m.text().slice(0, 200)); }); pages.push(p); return p; };
  const reg = async nick => { const a = await mk(); await a.goto(s.base + '/'); await a.waitForSelector('#authGate:not(.hidden)'); await a.click('.ag-mode[data-mode="register"]'); await a.fill('#agNick', nick); await a.fill('#agPass', 'segredo123'); await a.fill('#agPass2', 'segredo123'); await a.click('#agPlayerSubmit'); await a.waitForSelector('#authGate.hidden', { state: 'attached' }); await a.waitForTimeout(1200); await a.click('#wnClose').catch(() => {}); return a; };

  const ana = await reg('Ana'), caio = await reg('Caio');
  await t('jogadores criam conta e entram; contas ficam no Neon', async () => {
    assert.match(await ana.textContent('#sessionChip'), /Jogador: Ana/);
    const r = await s.query("select key from catalogo_kv where key like 'jogador\\_%' order by key");
    assert.deepEqual(r.rows.map(x => x.key), ['jogador_ana', 'jogador_caio']);
  });
  await t('recarregar a página mantém a sessão do jogador', async () => {
    await ana.reload(); await ana.waitForTimeout(2500);
    assert.match(await ana.textContent('#sessionChip'), /Jogador: Ana/);
  });
  await t('login de jogador em outro navegador (conta vinda do servidor)', async () => {
    const p = await mk(); await p.goto(s.base + '/'); await p.waitForSelector('#authGate:not(.hidden)');
    await p.fill('#agNick', 'Caio'); await p.fill('#agPass', 'segredo123'); await p.click('#agPlayerSubmit');
    await p.waitForSelector('#authGate.hidden', { state: 'attached', timeout: 10000 });
    assert.match(await p.textContent('#sessionChip'), /Jogador: Caio/);
  });
  await t('senha errada é recusada', async () => {
    const p = await mk(); await p.goto(s.base + '/'); await p.waitForSelector('#authGate:not(.hidden)');
    await p.fill('#agNick', 'Caio'); await p.fill('#agPass', 'errada'); await p.click('#agPlayerSubmit');
    await p.waitForFunction(() => /incorretos/.test(document.getElementById('agMsg').textContent), null, { timeout: 8000 });
  });

  const adm = await mk();
  await adm.goto(s.base + '/'); await adm.waitForSelector('#authGate:not(.hidden)');
  await adm.click('.ag-role[data-role="admin"]');
  await adm.fill('#agEmail', 'admin@teste.com'); await adm.fill('#agAdminPass', 'senha-forte-123'); await adm.click('#agAdminSubmit');
  await adm.waitForSelector('#authGate.hidden', { state: 'attached' }); await adm.waitForTimeout(1200); await adm.click('#wnClose').catch(() => {});
  await t('administrador entra pelo servidor e ganha o modo admin', async () => {
    assert.ok(await adm.evaluate(() => document.body.classList.contains('is-admin')));
  });
  await t('admin cria um item; vai para o Neon e jogador vê após recarregar', async () => {
    await adm.click('#openPanelBtn');
    await adm.fill('#itemName', 'Espada Teste'); await adm.fill('#itemContent', 'Corta bem'); await adm.locator('.seg-btn', { hasText: 'Arma' }).first().click(); await adm.click('.seg-btn.grau-1');
    await adm.click('#saveBtn');
    await adm.waitForTimeout(2000);
    const r = await s.query("select value::text v from catalogo_kv where key = 'catalogo:index'");
    assert.ok(r.rows.length && /Espada Teste/.test(r.rows[0].v), 'item não chegou ao banco');
    await ana.reload(); await ana.waitForTimeout(3000);
    const n = await ana.evaluate(() => document.body.innerText);
    assert.ok(/Espada Teste/.test(n) || /ITENS\s*1/.test(n), 'jogador não viu o item');
  });
  await t('sessão do admin sobrevive ao recarregar (refresh token)', async () => {
    await adm.reload(); await adm.waitForTimeout(3000);
    assert.ok(await adm.evaluate(() => document.body.classList.contains('is-admin')));
  });
  await t('2 WebSockets por pessoa conectados (chamadas + combate)', async () => {
    const st = s.hub.stats();
    assert.ok(st.sockets >= 6 && st.topics === 2, JSON.stringify(st));
  });
  await t('chat: Ana manda mensagem para Caio e Caio recebe', async () => {
    await ana.click('#chatFab'); await ana.click('#chatNewDm');
    await ana.locator('.chat-pick-row', { hasText: 'Caio' }).click();
    await ana.waitForSelector('#chatMain textarea, #chatMain [contenteditable], #chatMain input[type=text]', { timeout: 8000 });
    const box = ana.locator('#chatMain textarea, #chatMain input[type=text]').first();
    await box.fill('Olá Caio, teste do Neon 🐉');
    await box.press('Enter');
    await ana.waitForTimeout(1000);
    const r = await s.query("select value from catalogo_kv where key like 'chat\\_msg\\_%'");
    assert.ok(r.rows.some(x => x.value.text === 'Olá Caio, teste do Neon 🐉'), 'mensagem não está no banco');
    await caio.click('#chatFab');
    await caio.waitForSelector('#chatList button, #chatList .chat-row, #chatList [data-chat]', { timeout: 20000 });
    const row = caio.locator('#chatList button, #chatList .chat-row').first();
    await row.click();
    await caio.waitForFunction(() => /Olá Caio, teste do Neon/.test(document.getElementById('chatMain').innerText), null, { timeout: 15000 });
  });
  await t('nenhum erro de JavaScript em nenhuma página', async () => {
    const all = pages.flatMap(p => p.errs).filter(e => !/AudioContext/.test(e));
    assert.deepEqual(all, []);
  });

  console.log(`\n${pass} passaram, ${fail} falharam`);
  await browser.close(); await s.stop(); process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
