// Netlify Function: a API do app (dados, login, push, credencial do tempo real).
// Responde nos mesmos endereços que o servidor Node, então o site não muda nada.
import netlify from '../../server/netlify.js';

export default async (request) => netlify.handle(request);

export const config = {
  path: ['/rest/v1/*', '/auth/v1/*', '/api/*', '/healthz']
};
