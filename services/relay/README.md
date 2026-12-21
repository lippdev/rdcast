# services/relay

`vellcast-relay`: servidor de mídia de produção (salas, autorização, fan-out). **Etapa 3** — não iniciado.
O protótipo de distribuição da Etapa 0 está em `services/stage0-server`.

## Canal privado com link fixo

O servidor sem chave de criação ou controle de planos oferece `POST /api/channels` por HTTPS. O cliente envia no cabeçalho Authorization um Bearer aleatório de 32 bytes em base64url sem padding, diferente de qualquer convite. O servidor devolve `viewerToken` para o link `/canal#canal=<viewerToken>` e `publisherToken` temporário para publicar por WSS em `/ws`. Somente o segundo autoriza consultar o número de espectadores em `GET /api/channels`. Nunca registre esses cabeçalhos ou respostas.

Mantenha o segredo do relay estável. O token de espectador é determinístico e continua válido enquanto a chave de assinatura for aceita. A sala ocupa memória apenas a partir da primeira conexão autenticada e fica sujeita aos limites de salas, espectadores, taxa e ociosidade. Trocar a chave privada da instalação gera outro canal. Só quem tem a chave privada pode solicitar uma nova credencial de publicação para o mesmo canal. Um link encaminhado permite assistir às lives futuras.

O build do player (`npm run build` em `apps/discord-activity`) gera também `dist/channel`. Sirva o diretório `dist` inteiro em `VELLCAST_STATIC_DIR` atrás de HTTPS com upgrade WebSocket.
