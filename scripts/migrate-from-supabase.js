'use strict';
/*
  Copia TODOS os dados do Supabase para o Neon (tabela catalogo_kv).
  Pode rodar mais de uma vez: ele só atualiza o que já existe, não duplica.

  Uso:
    DATABASE_URL="postgresql://...neon..." \
    SUPABASE_URL="https://xxxx.supabase.co" \
    SUPABASE_KEY="a chave anon (a mesma que estava no index.html)" \
    npm run migrate

  Só usa a LEITURA pública do Supabase (a mesma que o site já usa), então não precisa de senha.
*/
const { Pool } = require('pg');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const PAGE = parseInt(process.env.PAGE_SIZE, 10) || 100;

if (!SUPABASE_URL || !SUPABASE_KEY || !DATABASE_URL) {
  console.error('Faltam variáveis: SUPABASE_URL, SUPABASE_KEY e DATABASE_URL. Veja o topo deste arquivo.');
  process.exit(1);
}

function poolFromUrl(raw) {
  const u = new URL(raw);
  const sslmode = u.searchParams.get('sslmode');
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  return new Pool({ connectionString: u.toString(), ssl: (!local && sslmode !== 'disable') ? { rejectUnauthorized: true } : false, max: 2 });
}

async function fetchPage(afterKey) {
  // Paginação por chave (estável mesmo se alguém gravar durante a cópia).
  let url = `${SUPABASE_URL}/rest/v1/catalogo_kv?select=key,value&order=key.asc&limit=${PAGE}`;
  if (afterKey !== null) url += `&key=gt.${encodeURIComponent(afterKey)}`;
  for (let tentativa = 1; ; tentativa++) {
    try {
      const res = await fetch(url, { headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY } });
      if (!res.ok) throw new Error('Supabase respondeu ' + res.status + ': ' + (await res.text()).slice(0, 200));
      return await res.json();
    } catch (e) {
      if (tentativa >= 4) throw e;
      console.warn('  falhou (' + e.message + '), tentando de novo…');
      await new Promise(r => setTimeout(r, 1500 * tentativa));
    }
  }
}

(async () => {
  const pool = poolFromUrl(DATABASE_URL);
  await pool.query(`create table if not exists catalogo_kv (
    key text collate "C" primary key, value jsonb not null, updated_at timestamptz not null default now())`);

  let after = null, total = 0, bytes = 0;
  for (;;) {
    const rows = await fetchPage(after);
    if (!rows.length) break;
    await pool.query(
      `insert into catalogo_kv (key, value)
       select k, v::jsonb from unnest($1::text[], $2::text[]) as t(k, v)
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [rows.map(r => r.key), rows.map(r => JSON.stringify(r.value))]
    );
    total += rows.length;
    bytes += rows.reduce((n, r) => n + JSON.stringify(r.value).length, 0);
    after = rows[rows.length - 1].key;
    process.stdout.write(`\r  ${total} registros copiados (${(bytes / 1048576).toFixed(1)} MB)…`);
    if (rows.length < PAGE) break;
  }
  console.log(`\nPronto: ${total} registros no Neon.`);

  const r = await pool.query('select count(*)::int as n from catalogo_kv');
  console.log(`Conferência: o Neon agora tem ${r.rows[0].n} registros na tabela catalogo_kv.`);
  await pool.end();
})().catch(e => { console.error('\nFalhou:', e.message); process.exit(1); });
