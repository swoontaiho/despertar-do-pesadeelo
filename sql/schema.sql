-- Esquema do banco (Neon / PostgreSQL).
-- O servidor cria isto sozinho ao iniciar; este arquivo existe só para você
-- poder conferir ou rodar à mão no SQL Editor do Neon, se preferir.

-- Tabela chave-valor que o app inteiro usa (itens, fichas, chat, mapa, etc.).
-- COLLATE "C": ordem byte a byte (as chaves do chat têm hora com zeros à esquerda
-- e o app depende dessa ordem) e permite buscar por prefixo ("chat_msg_...") com índice.
create table if not exists catalogo_kv (
  key        text collate "C" primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

-- Contas de administrador (e-mail + senha com hash scrypt).
-- O servidor cria/atualiza a conta a partir de ADMIN_EMAIL e ADMIN_PASSWORD.
create table if not exists admin_users (
  email         text primary key,
  password_hash text not null,
  created_at    timestamptz not null default now()
);
