# llama.cpp

Roda modelos GGUF num `llama-server` externo, sem nada de llama.cpp dentro do big.

- Ao entrar (Hugging Face, código de dispositivo), o provedor escolhe os arquivos GGUF do modelo pedido e baixa cada um com `ctx.install`, conferido pelo SHA-256 que o Hugging Face publica, para a pasta de dados dele (`<dados>/plugins/providers/llamacpp-local/<dono>--<repo>--<quant>/`).
- O `llama-server` vem de `server` em `[llm.llamacpp]`, do PATH ou, sem nenhum dos dois, do build oficial mais recente em `releases` (o `build` escolhe a variante; vazio pega CPU/Metal da máquina), também por `ctx.install` com o SHA-256 do release.
- Cada turno sobe o `llama-server` do modelo com `ctx.process.start` (porta livre, espera `/health`, para depois de `idle_minutes` sem uso; um turno em andamento conta como uso até o fim da resposta) e fala com ele pelo codec de chat de `providers/wires`. Chamadas de ferramenta escritas no texto (`<tool_call>`, `<function=…>`) são lidas em `calls.ts`.
- Um modelo de cada vez fica na memória: o turno de outro modelo para o que está sem uso e nunca o que está respondendo. `when_busy` em `[llm.llamacpp]` diz o que fazer enquanto o outro responde: `wait` (padrão) espera até `busy_seconds` e, passado isso, o turno falha dizendo qual modelo ainda responde; `together` roda os dois juntos, com memória para os dois. Num big sem `ctx.process.list`, nenhum outro modelo é parado e cada um sai por `idle_minutes`.
- Com `base_url` na conta, o turno vai para esse servidor e nada é iniciado.
- O catálogo é a lista de instalações (`ctx.install.list`), com o progresso dos downloads.
