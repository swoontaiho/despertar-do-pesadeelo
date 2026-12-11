'use strict';
/*
  Quem pode gravar o quê na tabela catalogo_kv.

  Estas são as mesmas regras que no Supabase eram feitas por "RLS" (políticas no banco);
  agora quem as aplica é o servidor, porque o navegador nunca fala direto com o Neon.

  - LER: qualquer visitante lê tudo (o site é público para o grupo), exceto os avisos push
    (chat_push_), que só o servidor usa.
  - ADMINISTRADOR (logado): lê, cria, altera e apaga qualquer chave.
  - VISITANTE / JOGADOR (sem login de admin):
      * CRIAR chaves com estes prefixos  -> ANON_INSERT
      * ALTERAR chaves com estes prefixos -> ANON_UPDATE
        (chat_ e jogador_ são "só criar": nunca se sobrescreve mensagem nem conta)
      * APAGAR: nunca (o app já trata isso: marca como apagado ou esconde).
*/
const ANON_INSERT = ['chat_', 'jogador_', 'habilidades_', 'estado_', 'marcador_', 'anotacoes_'];
const ANON_UPDATE = ['habilidades_', 'estado_', 'marcador_', 'anotacoes_'];
const HIDDEN_FROM_PUBLIC = ['chat_push_'];

const startsWithAny = (key, list) => list.some(p => key.startsWith(p));

module.exports = {
  ANON_INSERT, ANON_UPDATE, HIDDEN_FROM_PUBLIC,
  canInsert: (key, isAdmin) => isAdmin || startsWithAny(key, ANON_INSERT),
  canUpdate: (key, isAdmin) => isAdmin || startsWithAny(key, ANON_UPDATE)
};
