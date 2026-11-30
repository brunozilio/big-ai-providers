# MLX

Roda modelos MLX (safetensors) num Mac com Apple silicon, por um `mlx_vlm.server` externo.

- Ao entrar (Hugging Face, código de dispositivo), o provedor baixa com `ctx.install` os pesos e os arquivos de texto do modelo. Os grandes são conferidos pelo SHA-256 que o Hugging Face publica; os pequenos, pelo SHA-256 do texto lido na hora de entrar. Nenhum arquivo Python do repositório é baixado.
- Repositório com mais de um modelo: `dono/repo:NOME`, com o fim do nome da pasta (ex.: `:16GB`).
- O servidor (`runtime` em `[llm.mlx]`) é instalado com `uv` num ambiente próprio na pasta de dados do provedor, com as dependências publicadas até `runtime_before`.
- Cada turno sobe o servidor com `ctx.process.start` (porta livre, espera `/health`, para depois de `idle_minutes` sem uso), sem acesso ao Hugging Face. O primeiro pedido carrega o modelo; o servidor sobe sem pré-carga porque, durante ela, recusa pedidos com 503.
- O cache de prefixo do `mlx-vlm` fica ligado (`prefix_cache`, `prefix_cache_entries`): a mensagem seguinte lê só o que é novo. Ele também vai para o disco (`prefix_cache_disk`, até `prefix_cache_disk_gb` por modelo), numa pasta que só o dono lê e que some com o modelo, e por isso sobrevive ao modelo sair da memória.
- `big agent` carrega o modelo antes da primeira mensagem (`warm`), e com pouca memória no computador um modelo sem uso sai antes do tempo (`cools`).
