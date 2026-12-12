// Netlify Function: a API do app (dados, login, push, credencial do tempo real).
// Responde nos mesmos endereços do site. O código vem pronto em ../lib/server.bundle.mjs
// (gerado por: npm run build:netlify), então não depende de instalar pacotes no Netlify.
import server from '../lib/server.bundle.mjs';

export default async (request) => server.handle(request);

export const config = {
  path: ['/rest/v1/*', '/auth/v1/*', '/api/*', '/healthz']
};
