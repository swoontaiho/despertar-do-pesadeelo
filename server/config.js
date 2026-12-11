'use strict';
const path = require('path');
const crypto = require('crypto');

const env = process.env;

const config = {
  port: parseInt(env.PORT, 10) || 3000,
  databaseUrl: (env.DATABASE_URL || '').trim(),
  // Em função serverless (Netlify) cada instância usa poucas conexões; o Neon agrupa o resto.
  serverless: !!(env.AWS_LAMBDA_FUNCTION_NAME || env.NETLIFY),
  dbPoolMax: parseInt(env.DB_POOL_MAX, 10) || ((env.AWS_LAMBDA_FUNCTION_NAME || env.NETLIFY) ? 2 : 10),

  // Segredo que assina os logins de administrador. Defina um valor longo e aleatório.
  jwtSecret: env.JWT_SECRET || '',
  adminEmail: (env.ADMIN_EMAIL || '').trim().toLowerCase(),
  adminPassword: env.ADMIN_PASSWORD || '',

  // Notificações push (opcional). Gere o par com: npm run vapid
  vapidPublic: (env.VAPID_PUBLIC_KEY || '').trim(),
  vapidPrivate: (env.VAPID_PRIVATE_KEY || '').trim(),
  vapidSubject: (env.VAPID_SUBJECT || 'mailto:admin@example.com').trim(),

  // Tempo real pelo Ably (necessário no Netlify, que não aceita WebSocket próprio).
  // Formato: appId.keyId:segredo  (Ably > seu app > API Keys)
  ablyKey: (env.ABLY_API_KEY || '').trim(),

  // Só precisa se o site (HTML) ficar em OUTRO endereço que a API.
  // Ex.: CORS_ORIGIN=https://meusite.netlify.app   (vários: separe por vírgula; "*" libera todos)
  corsOrigin: (env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean),

  staticDir: path.resolve(env.STATIC_DIR || path.join(__dirname, '..', 'pwa')),

  maxBody: 25 * 1024 * 1024,      // administrador (imagem do mapa, etc.)
  maxAnonBody: 8 * 1024 * 1024,   // jogadores (fotos, áudios do chat)
  maxRows: 10000
};

if (!config.jwtSecret) {
  config.jwtSecret = crypto.randomBytes(48).toString('hex');
  config.jwtSecretEphemeral = true;
}

module.exports = config;
