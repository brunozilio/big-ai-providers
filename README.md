# big-ai-providers

Provedores de IA (Antigravity, ChatGPT, Claude, Copilot, Grok, Kiro, llama.cpp) em TypeScript, com as tabelas de preço que eles declaram (`providers/prices/`).

## Usar no big

    big link .

## Testar

    big sdk install node_modules/@brunozilio/sdk
    bun test

O harness em `test/` roda as funções exportadas de cada provedor como `fn(input, ctx)` com um host falso (`test/host.ts`: `FakeHttp` com respostas em fila e o registro das requisições, esperas do relógio, URLs abertas no navegador, callbacks de OAuth, `oauth`, `limits`, `catalog`, `encoding`), no mesmo formato do host do big. `test/provider.ts` carrega cada provedor como o big carrega (config declarada com os padrões aplicados, `provider()`, defaults de cada export) e repete as regras que o big aplica sobre o que o provedor devolve (validação da credencial, paginação do catálogo, formas de conexão, preços, quem é dono de cada modelo).
