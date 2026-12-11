'use strict';
const { Pool } = require('pg');
const config = require('./config');

let pool = null;

function buildPool() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL não definida. Cole a connection string do Neon.');
  const u = new URL(config.databaseUrl);
  // Parâmetros que o driver "pg" não usa (o Neon os inclui na string de conexão).
  const sslmode = u.searchParams.get('sslmode');
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  const useSsl = !local && sslmode !== 'disable';

  const p = new Pool({
    connectionString: u.toString(),
    ssl: useSsl ? { rejectUnauthorized: true } : false,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: config.serverless ? 7000 : 20000,   // o Neon pode levar alguns segundos para "acordar"
    keepAlive: true,
    statement_timeout: 30000
  });
  // Conexões ociosas podem ser derrubadas pelo Neon; isso não pode derrubar o servidor.
  p.on('error', err => console.warn('[db] conexão ociosa encerrada:', err.message));
  return p;
}

function getPool() {
  if (!pool) pool = buildPool();
  return pool;
}

const TRANSIENT = new Set(['57P01', '57P02', '57P03', '08000', '08003', '08006', '08001', '08004']);
function isTransient(err) {
  if (!err) return false;
  if (err.code && TRANSIENT.has(err.code)) return true;
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(err.code)) return true;
  return /Connection terminated|terminating connection|timeout exceeded when trying to connect/i.test(err.message || '');
}

// Consulta simples, com uma nova tentativa se o Neon tiver acabado de acordar/derrubar a conexão.
async function query(text, params) {
  try {
    return await getPool().query(text, params);
  } catch (err) {
    if (!isTransient(err)) throw err;
    await new Promise(r => setTimeout(r, 400));
    return await getPool().query(text, params);
  }
}

// Várias consultas na mesma transação (tudo ou nada).
async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    try { await client.query('rollback'); } catch (e) { /* conexão já caiu */ }
    throw err;
  } finally {
    client.release();
  }
}

async function ensureSchema() {
  await query(`create table if not exists catalogo_kv (
    key        text collate "C" primary key,
    value      jsonb not null,
    updated_at timestamptz not null default now()
  )`);
  await query(`create table if not exists admin_users (
    email         text primary key,
    password_hash text not null,
    created_at    timestamptz not null default now()
  )`);
}

async function close() {
  if (pool) { const p = pool; pool = null; await p.end().catch(() => {}); }
}

// Escapa um texto para usar literalmente dentro de LIKE.
const likeEscape = s => String(s).replace(/[\\%_]/g, m => '\\' + m);

module.exports = { query, tx, ensureSchema, close, likeEscape };
