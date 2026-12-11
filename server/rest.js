'use strict';
/*
  API compatível com o PostgREST do Supabase, só no que o app usa:
    GET    /rest/v1/catalogo_kv?key=eq.X&select=value&order=key.desc&limit=5
    POST   /rest/v1/catalogo_kv         (Prefer: resolution=merge-duplicates | ignore-duplicates, return=minimal)
    PATCH  /rest/v1/catalogo_kv?key=eq.X
    DELETE /rest/v1/catalogo_kv?key=in.("a","b")
  Assim o app continua falando do mesmo jeito, só que agora com o Neon por trás.
*/
const { query, tx, likeEscape } = require('./db');
const config = require('./config');
const perms = require('./perms');
const { HttpError, sendJson, readJson } = require('./util');

const RESERVED = new Set(['select', 'order', 'limit', 'offset']);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const FIELD = /^[A-Za-z0-9_]{1,60}$/;

function bad(msg, details) { return new HttpError(400, 'PGRST100', msg, details); }

// "(a,b,"c d")" -> ['a','b','c d']
function parseInList(raw) {
  if (!(raw.startsWith('(') && raw.endsWith(')'))) throw bad('Lista "in" inválida.', raw);
  const s = raw.slice(1, -1);
  const out = [];
  let i = 0;
  if (!s.length) return out;
  while (i <= s.length) {
    if (s[i] === '"') {
      let v = '';
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) i++;
        v += s[i++];
      }
      if (s[i] !== '"') throw bad('Lista "in" com aspas abertas.', raw);
      i++;
      out.push(v);
      if (i < s.length && s[i] !== ',') throw bad('Lista "in" inválida.', raw);
      i++;
    } else {
      let j = s.indexOf(',', i);
      if (j === -1) j = s.length;
      out.push(s.slice(i, j));
      i = j + 1;
    }
  }
  return out;
}

// '*' vira '%' (como no PostgREST); o resto é literal.
const likePattern = v => likeEscape(v).replace(/\*/g, '%');

function buildSelect(selectRaw, params) {
  const raw = (selectRaw == null || selectRaw === '') ? '*' : selectRaw;
  const cols = [];
  for (const part of raw.split(',')) {
    const p = part.trim();
    if (!p) continue;
    let alias = null, expr = p;
    const ci = p.indexOf(':');
    if (ci > 0 && !p.startsWith('value->')) { alias = p.slice(0, ci); expr = p.slice(ci + 1); }
    if (alias && !IDENT.test(alias)) throw bad('Apelido inválido no select.', p);
    if (expr === '*') { cols.push('key', 'value', 'updated_at'); continue; }
    if (expr === 'key' || expr === 'value' || expr === 'updated_at') {
      cols.push(alias && alias !== expr ? `${expr} as "${alias}"` : expr);
      continue;
    }
    const m = /^value(->>?)([A-Za-z0-9_]+)$/.exec(expr);
    if (m && FIELD.test(m[2])) {
      params.push(m[2]);
      cols.push(`(value ${m[1]} $${params.length}::text) as "${alias || m[2]}"`);
      continue;
    }
    throw bad('Coluna não suportada no select.', p);
  }
  if (!cols.length) throw bad('select vazio.');
  return cols.join(', ');
}

function buildWhere(sp, params, isAdmin, extra) {
  const conds = [];
  let filters = 0;
  for (const [name, raw] of sp.entries()) {
    if (RESERVED.has(name)) continue;
    if (name !== 'key') throw bad(`Filtro por "${name}" não é suportado.`);
    let v = raw;
    const neg = v.startsWith('not.');
    if (neg) v = v.slice(4);
    const dot = v.indexOf('.');
    if (dot < 1) throw bad('Filtro inválido.', raw);
    const op = v.slice(0, dot);
    const val = v.slice(dot + 1);
    let cond;
    switch (op) {
      case 'eq':   params.push(val); cond = `key = $${params.length}`; break;
      case 'neq':  params.push(val); cond = `key <> $${params.length}`; break;
      case 'gt':   params.push(val); cond = `key > $${params.length}`; break;
      case 'gte':  params.push(val); cond = `key >= $${params.length}`; break;
      case 'lt':   params.push(val); cond = `key < $${params.length}`; break;
      case 'lte':  params.push(val); cond = `key <= $${params.length}`; break;
      case 'like': params.push(likePattern(val)); cond = `key like $${params.length}`; break;
      case 'ilike': params.push(likePattern(val)); cond = `key ilike $${params.length}`; break;
      case 'in': {
        const list = parseInList(val);
        params.push(list);
        cond = `key = any($${params.length}::text[])`;
        break;
      }
      default: throw bad(`Operador "${op}" não é suportado.`);
    }
    conds.push(neg ? `not (${cond})` : cond);
    filters++;
  }
  if (extra) conds.push(extra);
  return { sql: conds.length ? ' where ' + conds.join(' and ') : '', filters };
}

function buildOrder(raw) {
  if (!raw) return '';
  const parts = [];
  for (const p of raw.split(',')) {
    const [col, dir, nulls] = p.trim().split('.');
    if (col !== 'key' && col !== 'updated_at') throw bad('Ordenação só por key.', p);
    if (dir && dir !== 'asc' && dir !== 'desc') throw bad('Direção de ordenação inválida.', p);
    if (nulls) throw bad('Ordenação inválida.', p);
    parts.push(`${col} ${dir || 'asc'}`);
  }
  return parts.length ? ' order by ' + parts.join(', ') : '';
}

function parsePrefer(req) {
  const h = String(req.headers['prefer'] || '');
  const tokens = h.split(',').map(s => s.trim().toLowerCase());
  const pref = { resolution: null, ret: 'minimal' };
  for (const t of tokens) {
    if (t.startsWith('resolution=')) pref.resolution = t.slice(11);
    else if (t.startsWith('return=')) pref.ret = t.slice(7);
  }
  return pref;
}

function rls(msg) { return new HttpError(403, '42501', msg || 'new row violates row-level security policy for table "catalogo_kv"'); }

function mapPgError(err) {
  if (err instanceof HttpError) return err;
  const code = err && err.code;
  if (code === '23505') return new HttpError(409, '23505', 'duplicate key value violates unique constraint "catalogo_kv_pkey"');
  if (code === '42501') return rls();
  if (code === '23502') return new HttpError(400, '23502', 'null value in column violates not-null constraint');
  if (code && /^22/.test(code)) return new HttpError(400, code, err.message);
  return err;
}

const likeAnyUpdate = () => perms.ANON_UPDATE.map(p => likeEscape(p) + '%');

async function handleGet(req, sp, ctx, res) {
  const params = [];
  const select = buildSelect(sp.get('select'), params);
  const hide = ctx.isAdmin ? null : perms.HIDDEN_FROM_PUBLIC.map(p => `key not like '${likeEscape(p)}%'`).join(' and ');
  const where = buildWhere(sp, params, ctx.isAdmin, hide);
  const order = buildOrder(sp.get('order'));
  let limit = config.maxRows;
  if (sp.has('limit')) {
    const n = Number(sp.get('limit'));
    if (!Number.isInteger(n) || n < 0) throw bad('limit inválido.');
    limit = Math.min(n, config.maxRows);
  }
  let offset = 0;
  if (sp.has('offset')) {
    offset = Number(sp.get('offset'));
    if (!Number.isInteger(offset) || offset < 0) throw bad('offset inválido.');
  }
  // O próprio Postgres monta o JSON da resposta: valores grandes (imagens) não passam por parse/stringify aqui.
  const sql = `select coalesce(json_agg(t), '[]'::json)::text as body from (select ${select} from catalogo_kv${where.sql}${order} limit ${limit} offset ${offset}) t`;
  const r = await query(sql, params);
  sendJson(res, 200, r.rows[0].body);
}

function normalizeRows(body) {
  const arr = Array.isArray(body) ? body : (body && typeof body === 'object' ? [body] : null);
  if (!arr || !arr.length) throw bad('Envie uma linha ou uma lista de linhas.');
  if (arr.length > 2000) throw bad('Linhas demais em uma só requisição.');
  return arr.map(r => {
    if (!r || typeof r !== 'object' || typeof r.key !== 'string' || !r.key || r.key.length > 1024) throw bad('Cada linha precisa de "key" (texto).');
    if (!('value' in r) || r.value === undefined) throw bad('Cada linha precisa de "value".');
    return { key: r.key, value: r.value };
  });
}

async function handlePost(req, sp, ctx, res, hooks) {
  const body = await readJson(req, ctx.isAdmin ? config.maxBody : config.maxAnonBody);
  const rows = normalizeRows(body);
  const pref = parsePrefer(req);
  const merge = pref.resolution === 'merge-duplicates';
  const ignore = pref.resolution === 'ignore-duplicates';

  for (const r of rows) if (!perms.canInsert(r.key, ctx.isAdmin)) throw rls();

  // Mesma chave duas vezes na mesma requisição: vale a última (necessário para upsert).
  let list = rows;
  if (merge || ignore) {
    const m = new Map();
    for (const r of rows) { if (merge || !m.has(r.key)) m.set(r.key, r); }
    list = Array.from(m.values());
  }
  const keys = list.map(r => r.key);
  const vals = list.map(r => JSON.stringify(r.value));
  const params = [keys, vals];
  let conflict = '';
  if (ignore) conflict = ' on conflict (key) do nothing';
  else if (merge) {
    conflict = ' on conflict (key) do update set value = excluded.value, updated_at = now()';
    if (!ctx.isAdmin) { params.push(likeAnyUpdate()); conflict += ` where catalogo_kv.key like any ($${params.length}::text[])`; }
  }
  const wantRows = pref.ret === 'representation';
  const sql = `insert into catalogo_kv (key, value) select k, v::jsonb from unnest($1::text[], $2::text[]) as t(k, v)${conflict} returning key${wantRows ? ', value' : ''}`;

  const out = await tx(async client => {
    const r = await client.query(sql, params);
    // Upsert por cima de uma chave que o visitante não pode alterar: recusa tudo (como a RLS fazia).
    if (merge && !ctx.isAdmin && r.rowCount < list.length) throw rls('new row violates row-level security policy (USING expression) for table "catalogo_kv"');
    return r;
  }).catch(e => { throw mapPgError(e); });

  if (hooks && hooks.onWrite) {
    const written = new Set(out.rows.map(x => x.key));
    const p = hooks.onWrite(list.filter(r => written.has(r.key)));
    // Em função serverless o processo "congela" depois da resposta: espera o aviso push (no máx. 4 s).
    if (hooks.awaitWrites && p && p.then) await Promise.race([p.catch(() => {}), new Promise(r => setTimeout(r, 4000))]);
  }
  if (wantRows) return sendJson(res, 201, out.rows);
  res.writeHead(201, { 'Cache-Control': 'no-store' });
  res.end();
}

async function handlePatch(req, sp, ctx, res) {
  const body = await readJson(req, ctx.isAdmin ? config.maxBody : config.maxAnonBody);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('value' in body)) throw bad('PATCH precisa de {"value": ...}.');
  if (Object.keys(body).some(k => k !== 'value')) throw bad('PATCH só altera a coluna "value".');
  const pref = parsePrefer(req);
  const params = [JSON.stringify(body.value)];
  const extra = ctx.isAdmin ? null : (params.push(likeAnyUpdate()), `key like any ($${params.length}::text[])`);
  const where = buildWhere(sp, params, ctx.isAdmin, extra);
  if (!where.filters) throw bad('PATCH exige um filtro por key.');
  const r = await query(`update catalogo_kv set value = $1::jsonb, updated_at = now()${where.sql} returning key, value`, params).catch(e => { throw mapPgError(e); });
  if (pref.ret === 'representation') return sendJson(res, 200, r.rows);
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

async function handleDelete(req, sp, ctx, res) {
  const pref = parsePrefer(req);
  const params = [];
  const where = buildWhere(sp, params, ctx.isAdmin, null);
  if (!where.filters) throw bad('DELETE exige um filtro por key.');
  let rows = [];
  if (ctx.isAdmin) {
    const r = await query(`delete from catalogo_kv${where.sql} returning key, value`, params);
    rows = r.rows;
  }
  // Visitante: sem permissão de apagar, nada é removido (igual a uma política RLS que não existe).
  if (pref.ret === 'representation') return sendJson(res, 200, rows);
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

async function handle(req, res, url, ctx, hooks) {
  const table = url.pathname.slice('/rest/v1/'.length).replace(/\/+$/, '');
  if (table !== 'catalogo_kv') throw new HttpError(404, 'PGRST205', `Tabela "${table}" não existe.`);
  const sp = url.searchParams;
  try {
    switch (req.method) {
      case 'GET':
      case 'HEAD': return await handleGet(req, sp, ctx, res);
      case 'POST': return await handlePost(req, sp, ctx, res, hooks);
      case 'PATCH': return await handlePatch(req, sp, ctx, res);
      case 'DELETE': return await handleDelete(req, sp, ctx, res);
      default: throw new HttpError(405, 'PGRST117', 'Método não permitido.');
    }
  } catch (e) {
    throw mapPgError(e);
  }
}

module.exports = { handle, parseInList };
