'use strict';
// Sobe um Postgres de teste + o servidor do app (usado pelos testes automáticos).
const path = require('path');
const os = require('os');
const fs = require('fs');
const cp = require('child_process');

async function startStack({ pgPort = 54330, appPort = 38081, extraEnv = {} } = {}) {
  const EmbeddedPostgres = require('embedded-postgres').default || require('embedded-postgres');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtest-'));
  if (process.getuid && process.getuid() === 0) {
    const u = cp.execSync('id -u postgres').toString().trim(), g = cp.execSync('id -g postgres').toString().trim();
    fs.chownSync(dir, +u, +g);
  }
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'pw', port: pgPort, persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('app');
  Object.assign(process.env, {
    DATABASE_URL: `postgresql://postgres:pw@localhost:${pgPort}/app`,
    PORT: String(appPort),
    JWT_SECRET: 'segredo-de-teste-segredo-de-teste',
    ADMIN_EMAIL: 'admin@teste.com',
    ADMIN_PASSWORD: 'senha-forte-123',
    STATIC_DIR: path.join(__dirname, '..', 'pwa')
  }, extraEnv);
  const { start } = require('../server/index.js');
  const app = await start();
  return {
    base: `http://localhost:${appPort}`,
    hub: app.hub,
    query: (sql, params) => require('../server/db').query(sql, params),
    async stop() {
      try { app.hub.close(); app.server.close(); } catch (e) { /* ok */ }
      await require('../server/db').close();
      await pg.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}
module.exports = { startStack };
