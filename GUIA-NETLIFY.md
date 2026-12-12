# Despertar do Pesadelo — Neon + Netlify (passo a passo)

## Como ficou

```
Navegador ──► Netlify ─┬─ site (pasta pwa/)
                       └─ funções (netlify/functions): dados, login, avisos push ──► Neon (Postgres)
Navegador ──► Ably  (chamadas de voz e combate em tempo real)
```

* **Neon** guarda todos os dados (tabela `catalogo_kv`).
* **Netlify** entrega o site e roda a API como *funções* (mesmo endereço do site, sem configurar nada de CORS).
* **Ably** faz só o tempo real (chamadas e combate). O Netlify não mantém conexão WebSocket aberta, por isso esse serviço à parte. Tem plano grátis, sem cartão.

Você já criou o Neon e copiou os dados do Supabase (`npm run migrate`). Falta publicar.

> Funções do Netlify **não funcionam arrastando a pasta** no site. O jeito é publicar pelo **GitHub** (passos abaixo).

---

## Passo 1 — Ably (tempo real)

1. Crie a conta em <https://ably.com> (grátis).
2. Crie um app (qualquer nome, ex.: `pesadelo`).
3. No app, abra **API Keys** e copie a chave (`xxxxxx.yyyyyy:zzzzzzzz`). Ela é o seu `ABLY_API_KEY`.

## Passo 2 — Colocar o projeto no GitHub

1. **Apague a pasta `node_modules`** de dentro do projeto (se existir), senão o upload fica enorme.
2. Em <https://github.com>, crie um repositório novo (pode ser **privado**).
3. Na página do repositório: **uploading an existing file** e arraste **o conteúdo** do projeto (as pastas `pwa`, `server`, `netlify`, `scripts`, `sql`, `test` e os arquivos soltos, como `netlify.toml` e `package.json`). Confirme com **Commit changes**.

   O `netlify.toml` e o `package.json` precisam ficar na **raiz** do repositório, não dentro de uma subpasta.

## Passo 3 — Criar o site no Netlify

> Crie um site **novo**. O seu site atual continua funcionando até você decidir trocar.

1. No Netlify: **Add new site → Import an existing project → GitHub** e escolha o repositório.
2. Ele lê o `netlify.toml` sozinho (publica a pasta `pwa`, funções em `netlify/functions`). Não precisa preencher comando de build.
3. **Antes de dar Deploy**, abra **Environment variables** e cadastre:

| Variável | Valor |
|---|---|
| `DATABASE_URL` | a connection string do Neon (a "pooled") |
| `JWT_SECRET` | um texto longo e aleatório (40+ caracteres) |
| `ADMIN_EMAIL` | o e-mail com que você entra como administrador |
| `ADMIN_PASSWORD` | a senha de administrador |
| `ABLY_API_KEY` | a chave do Ably (Passo 1) |

4. Clique em **Deploy**. Se você cadastrar variáveis depois, faça **Deploys → Trigger deploy → Deploy site**.

## Passo 4 — Conferir

Abra, trocando pelo endereço do seu site:

* `https://SEU-SITE.netlify.app/healthz?db=1` deve mostrar `{"ok":true}` (a API está de pé e falando com o Neon).
* `https://SEU-SITE.netlify.app/api/config` deve mostrar `"realtime":"ably"`.

Depois use o app: entre como **Administrador**, como **jogador**, mande uma mensagem no chat, faça uma **chamada** entre dois aparelhos e um **combate**.

## Passo 5 — Avisos push (opcional)

```bash
npm install
npm run vapid
```
Cadastre `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT` nas variáveis do Netlify e faça um novo deploy. Cada jogador passa a receber os avisos na próxima vez que abrir o app.

## Passo 6 — Trocar o site antigo pelo novo

1. Rode `npm run migrate` de novo para pegar o que foi gravado desde a primeira cópia.
2. Para manter o endereço antigo: no Netlify, renomeie ou apague o site antigo e coloque o nome antigo no novo (*Site configuration → Change site name*). Ou passe o endereço novo ao grupo.
3. Quem tinha o app instalado precisa instalar de novo se o endereço mudou.

---

## Limites que você precisa conhecer

* **Tamanho de cada gravação/leitura: cerca de 6 MB** (limite do Netlify). Imagens do mapa muito grandes podem não salvar. Para ver o tamanho dos maiores registros, rode no **SQL Editor do Neon**:
  `select key, pg_column_size(value) as bytes from catalogo_kv order by 2 desc limit 5;`
  Se algum passar de uns 4 MB (4000000), me avise.
* **Tempo de cada função: ~10 s** no plano grátis. O primeiro acesso depois de um tempo parado pode demorar um pouco (o Neon acorda).
* **Uso do Netlify** é medido em créditos no plano grátis. Cada jogador com o app aberto faz algumas consultas por minuto. Para um grupo pequeno costuma sobrar, mas acompanhe em *Team → Usage* nas primeiras semanas.
* **Ably grátis:** 6 milhões de mensagens/mês e 500 conexões ao mesmo tempo. Sobra para o grupo.
* Chamada de voz (WebRTC) e combate exigem conexão com a internet; as credenciais do Ably vêm do `/api/rt/token`.

## Regras de permissão (antes eram políticas "RLS" no Supabase)

Estão em `server/perms.js`:

* Todos leem tudo, menos os avisos push (`chat_push_`).
* **Administrador** lê, cria, altera e apaga qualquer coisa.
* **Jogadores** só **criam** `chat_…` e `jogador_…`, e criam/alteram `habilidades_…`, `estado_…`, `marcador_…` e `anotacoes_…`. Ninguém sem login de administrador apaga nada.
* Jogador promovido a administrador continua funcionando (o servidor confere a senha dele); se for despromovido, perde o acesso na hora.

## Se algo der errado

| Sintoma | Causa provável |
|---|---|
| `/healthz?db=1` dá erro | `DATABASE_URL` errada ou faltando. Corrija e faça novo deploy |
| "Page not found" no site | o `netlify.toml` não está na raiz do repositório, ou o deploy ainda não terminou |
| Não consigo entrar como administrador | confira `ADMIN_EMAIL` e `ADMIN_PASSWORD` e faça novo deploy |
| Admin sai da sessão sempre | `JWT_SECRET` não definido |
| Chamada/combate mostram "sem conexão" | `ABLY_API_KEY` errada ou faltando (confira `/api/config`) |
| Primeiro acesso demora | o Neon "acorda" depois de parado |

## Testar no computador (opcional)

`npm install` e `npm start` sobem o servidor local em <http://localhost:3000> (com WebSocket próprio, sem precisar do Ably). Veja `.env.example`.
`npm run test:api` roda os testes da API (precisa de `npm install` com as dependências de desenvolvimento).

## Observação de segurança

As contas de jogador (`jogador_…`) guardam senha com hash e são legíveis por todos, porque o app confere a senha no navegador. Já era assim no Supabase. Para endurecer depois, o próximo passo é mover essa conferência para o servidor.


## Se você mudar algo na pasta `server/`
A API roda no Netlify a partir de um arquivo já pronto: `netlify/lib/server.bundle.mjs`.
Depois de mudar qualquer coisa em `server/`, rode `npm run build:netlify` e envie o arquivo novo ao GitHub.
