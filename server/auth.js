'use strict';
/*
  Login de administrador (substitui o Supabase Auth). O app usa três chamadas:
    POST /auth/v1/token?grant_type=password        { email, password }
    POST /auth/v1/token?grant_type=refresh_token   { refresh_token }
    POST /auth/v1/signup                           (jogador promovido; aqui não precisa criar nada)

  Dois tipos de administrador:
   1) O administrador principal: e-mail e senha definidos em ADMIN_EMAIL / ADMIN_PASSWORD.
   2) Jogador promovido a administrador pelo painel: o app entra com o e-mail técnico
      jogador-<nick>@pesadelo-app.com e a MESMA senha do jogador. O servidor confere a senha
      direto na conta do jogador (hash PBKDF2) e se o nick está na lista 'perfil_admins'.
*/
const crypto = require('crypto');
const config = require('./config');
const { query } = require('./db');
const { HttpError, sendJson, readJson, clientIp } = require('./util');

const ACCESS_TTL = 60 * 60;               // 1 hora (o app renova sozinho)
const REFRESH_TTL = 60 * 24 * 3600;       // 60 dias
const GRANT_EMAIL_RE = /^jogador-(.+)@pesadelo-app\.com$/;

// ---------- JWT (HS256) ----------
const b64u = b => Buffer.from(b).toString('base64url');
function signJwt(payload) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', config.jwtSecret).update(head + '.' + body).digest('base64url');
  return `${head}.${body}.${sig}`;
}
function verifyJwt(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (head.alg !== 'HS256') return null;
    const expect = crypto.createHmac('sha256', config.jwtSecret).update(parts[0] + '.' + parts[1]).digest();
    const got = Buffer.from(parts[2], 'base64url');
    if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (e) { return null; }
}

// ---------- senha do administrador principal (scrypt) ----------
function scryptHash(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt.toString('base64')}$${key.toString('base64')}`);
    });
  });
}
function scryptVerify(password, stored) {
  return new Promise(resolve => {
    const [kind, saltB64, keyB64] = String(stored).split('$');
    if (kind !== 'scrypt' || !saltB64 || !keyB64) return resolve(false);
    const expect = Buffer.from(keyB64, 'base64');
    crypto.scrypt(password, Buffer.from(saltB64, 'base64'), expect.length, { N: 16384, r: 8, p: 1 }, (err, key) => {
      resolve(!err && key.length === expect.length && crypto.timingSafeEqual(key, expect));
    });
  });
}

// Cria/atualiza o administrador principal a partir das variáveis de ambiente.
async function bootstrapAdmin() {
  if (!config.adminEmail || !config.adminPassword) {
    console.warn('[auth] ADMIN_EMAIL / ADMIN_PASSWORD não definidos: só jogadores promovidos conseguem entrar como administrador.');
    return;
  }
  const r = await query('select password_hash from admin_users where email = $1', [config.adminEmail]);
  if (r.rows.length && await scryptVerify(config.adminPassword, r.rows[0].password_hash)) return;
  const hash = await scryptHash(config.adminPassword);
  await query(
    `insert into admin_users (email, password_hash) values ($1, $2)
     on conflict (email) do update set password_hash = excluded.password_hash`,
    [config.adminEmail, hash]
  );
  console.log('[auth] administrador principal configurado:', config.adminEmail);
}

// ---------- jogador promovido ----------
const pbkdf2 = (pw, saltHex, iter) => new Promise((resolve, reject) => {
  crypto.pbkdf2(pw, Buffer.from(saltHex, 'hex'), iter, 32, 'sha256', (e, k) => e ? reject(e) : resolve(k.toString('hex')));
});

let grantCache = { at: 0, nicks: [] };
async function grantedNicks(force) {
  if (!force && Date.now() - grantCache.at < 15000) return grantCache.nicks;
  const r = await query("select value from catalogo_kv where key = 'perfil_admins'");
  const v = r.rows[0] && r.rows[0].value;
  const nicks = Array.isArray(v && v.nicks) ? v.nicks.filter(n => typeof n === 'string').map(n => n.toLowerCase()) : [];
  grantCache = { at: Date.now(), nicks };
  return nicks;
}
function invalidateGrants() { grantCache.at = 0; }

async function playerIsGranted(nick) {
  return (await grantedNicks()).includes(nick.toLowerCase());
}

async function verifyPromotedPlayer(nick, password) {
  nick = nick.toLowerCase();
  if (!(await playerIsGranted(nick))) return false;
  const r = await query('select value from catalogo_kv where key = $1', ['jogador_' + nick]);
  const acc = r.rows[0] && r.rows[0].value;
  if (!acc || acc.deleted || typeof acc.salt !== 'string' || typeof acc.hash !== 'string') return false;
  const iter = Number(acc.iter);
  if (!/^[0-9a-f]+$/i.test(acc.salt) || acc.salt.length % 2 || !Number.isInteger(iter) || iter < 1 || iter > 2000000) return false;
  const got = Buffer.from(await pbkdf2(password, acc.salt, iter), 'hex');
  const want = Buffer.from(acc.hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ---------- emissão de tokens ----------
function issue(email, grant) {
  const now = Math.floor(Date.now() / 1000);
  const base = { iss: 'pesadelo-app', sub: email, email, role: 'authenticated' };
  if (grant) base.grant = grant;
  return {
    access_token: signJwt({ ...base, typ: 'access', iat: now, exp: now + ACCESS_TTL }),
    token_type: 'bearer',
    expires_in: ACCESS_TTL,
    refresh_token: signJwt({ ...base, typ: 'refresh', iat: now, exp: now + REFRESH_TTL }),
    user: { id: email, email, role: 'authenticated' }
  };
}

// ---------- limite de tentativas ----------
const attempts = new Map();
function throttle(key) {
  const now = Date.now();
  const a = attempts.get(key);
  if (a && a.reset > now && a.n >= 10) throw new HttpError(429, 'over_request_rate_limit', 'Muitas tentativas. Aguarde alguns minutos.');
}
function failed(key) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset <= now) attempts.set(key, { n: 1, reset: now + 15 * 60 * 1000 });
  else a.n++;
  if (attempts.size > 5000) for (const [k, v] of attempts) if (v.reset <= now) attempts.delete(k);
}

const invalid = () => new HttpError(400, 'invalid_grant', 'Invalid login credentials');

async function passwordLogin(req, body) {
  const email = String(body && body.email || '').trim().toLowerCase();
  const password = String(body && body.password || '');
  if (!email || !password || password.length > 500) throw invalid();
  const key = clientIp(req) + '|' + email;
  throttle(key);

  const m = GRANT_EMAIL_RE.exec(email);
  let ok = false, grant = null;
  if (m) {
    ok = await verifyPromotedPlayer(m[1], password);
    grant = 'player';
  } else {
    const r = await query('select password_hash from admin_users where email = $1', [email]);
    // Mesmo sem conta, gasta o mesmo tempo (evita descobrir quais e-mails existem).
    ok = r.rows.length ? await scryptVerify(password, r.rows[0].password_hash)
                       : (await scryptVerify(password, 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='), false);
  }
  if (!ok) { failed(key); throw invalid(); }
  attempts.delete(key);
  return issue(email, grant);
}

async function refreshLogin(body) {
  const claims = verifyJwt(body && body.refresh_token);
  if (!claims || claims.typ !== 'refresh') throw new HttpError(400, 'invalid_grant', 'Invalid Refresh Token');
  // Confere se a pessoa continua sendo administradora.
  if (claims.grant === 'player') {
    const m = GRANT_EMAIL_RE.exec(claims.email || '');
    if (!m || !(await playerIsGranted(m[1]))) throw new HttpError(400, 'invalid_grant', 'Invalid Refresh Token');
    const r = await query('select value from catalogo_kv where key = $1', ['jogador_' + m[1].toLowerCase()]);
    const acc = r.rows[0] && r.rows[0].value;
    if (!acc || acc.deleted) throw new HttpError(400, 'invalid_grant', 'Invalid Refresh Token');
  } else {
    const r = await query('select 1 from admin_users where email = $1', [claims.email]);
    if (!r.rows.length) throw new HttpError(400, 'invalid_grant', 'Invalid Refresh Token');
  }
  return issue(claims.email, claims.grant || null);
}

// ---------- quem está chamando (para a API de dados) ----------
// Devolve { isAdmin, claims }. Token ausente/vencido/inválido = visitante comum.
async function identify(req) {
  const h = String(req.headers['authorization'] || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return { isAdmin: false, claims: null };
  const claims = verifyJwt(m[1]);
  if (!claims || claims.typ !== 'access' || claims.role !== 'authenticated') return { isAdmin: false, claims: null };
  if (claims.grant === 'player') {
    // Quem foi "despromovido" perde a permissão na hora, sem esperar o token vencer.
    const mm = GRANT_EMAIL_RE.exec(claims.email || '');
    let still = false;
    try { still = !!mm && await playerIsGranted(mm[1]); } catch (e) { still = false; }
    if (!still) return { isAdmin: false, claims: null };
  }
  return { isAdmin: true, claims };
}

async function handle(req, res, url) {
  const p = url.pathname.replace(/\/+$/, '');
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Método não permitido.');
  if (p === '/auth/v1/token') {
    const body = await readJson(req, 64 * 1024);
    const type = url.searchParams.get('grant_type');
    if (type === 'password') return sendJson(res, 200, await passwordLogin(req, body));
    if (type === 'refresh_token') return sendJson(res, 200, await refreshLogin(body));
    throw new HttpError(400, 'unsupported_grant_type', 'grant_type não suportado.');
  }
  if (p === '/auth/v1/signup') {
    // O app chama isto antes de entrar com a conta de um jogador promovido. Não há o que criar:
    // o login confere a senha direto na conta do jogador. Resposta neutra, sem revelar nada.
    await readJson(req, 64 * 1024).catch(() => {});
    return sendJson(res, 200, {});
  }
  throw new HttpError(404, 'not_found', 'Rota não encontrada.');
}

module.exports = { handle, identify, bootstrapAdmin, invalidateGrants, signJwt, verifyJwt };
