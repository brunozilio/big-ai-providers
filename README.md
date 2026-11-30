# big-ai-providers

Provedores de IA (Antigravity, ChatGPT, Claude, Copilot, Grok, Kiro, llama.cpp, MLX) em TypeScript, com as tabelas de preço que eles declaram (`providers/prices/`).

## Usar no big

    big sdk install .

A pasta é lida direto do disco: editar vale na hora. De outra máquina, `big sdk install <url do repositório>`; na nuvem, `bigcloud sdk install`.

## Canais MCP

`mcp-channels/*.ts` declara, por arquivo, os nomes de extensão MCP que um servidor de canal fala: a capacidade experimental, a notificação da mensagem e a troca de permissão (`permissionCapability`, `permissionRequest`, `permissionAnswer`). O big traz só os nomes neutros do próprio `config.toml`; com esta pasta linkada, os servidores que falam `claude/channel` são reconhecidos.

## Testar

    big sdk package node_modules/@brunozilio/sdk
    bun test

O harness em `test/` roda as funções exportadas de cada provedor como `fn(input, ctx)` com um host falso (`test/host.ts`: `FakeHttp` com respostas em fila e o registro das requisições, esperas do relógio, URLs abertas no navegador, callbacks de OAuth, `oauth`, `limits`, `catalog`, `encoding`), no mesmo formato do host do big. `test/provider.ts` carrega cada provedor como o big carrega (config declarada com os padrões aplicados, `provider()`, defaults de cada export) e repete as regras que o big aplica sobre o que o provedor devolve (validação da credencial, paginação do catálogo, formas de conexão, preços, quem é dono de cada modelo).

## Turnos

Cada provedor exporta `encode` (o turno neutro do big vira `{ url, headers, body, state, framing }`), `frame` (lotes de frames já separados pelo big viram eventos: `text`, `thinking`, `seal`, `break`, `block`, `tool_input`, `searching`, `searched`, `usage`, `stop`, `served`, `keep`, `error`, `done`) e `classify` (uma resposta recusada vira `{ kind, message, retry_after_ms? }`). Os formatos de cada API ficam em `providers/wires/` (`messages`, `responses`, `chat`, `cloud_code`, `event_stream`), compartilhados por quem fala o mesmo formato. `test/turn.ts` simula o big: chama `encode`, separa a resposta gravada (`sse`, `ndjson`, `binary`, `raw`), passa os frames em lotes para `frame` e junta os eventos na resposta; `test/wires.test.ts` cobre cada formato com as respostas gravadas em `test/fixtures/`.
