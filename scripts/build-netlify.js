'use strict';
// Empacota a API do Netlify em UM arquivo só (netlify/lib/server.bundle.mjs), com tudo dentro
// (banco, login, push, Ably). Assim a função não depende de nenhuma instalação no Netlify.
// Rode de novo (npm run build:netlify) sempre que mudar algo em server/.
const esbuild = require('esbuild');
esbuild.build({
  entryPoints: ['server/netlify.js'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: 'netlify/lib/server.bundle.mjs',
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  external: ['pg-native'],
  legalComments: 'none',
  logLevel: 'warning'
}).then(() => console.log('netlify/lib/server.bundle.mjs gerado.')).catch(() => process.exit(1));
