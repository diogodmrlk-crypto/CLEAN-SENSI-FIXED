# Patch da API Discloud: exclusão em lote

`discloud-delete-batch.patch` adiciona `POST /api/delete-batch`, protegido pelo middleware de escrita `requireSync`, validando IDs únicos e limitando cada pedido a 1.000 IDs. A exclusão é transacional e a resposta informa `success`, quantidade processada (`count`) e quantidade efetivamente removida (`deleted`). Também restringe CORS público a leitura GET/OPTIONS; as gravações permanecem backend-a-backend autenticadas.

## Antes de aplicar

- Faça backup privado do banco SQLite e do código atualmente implantado na Discloud.
- Confirme que a cópia do `index.js` corresponde ao contexto do patch. O patch foi conferido por dry-run apenas contra a fonte sanitizada disponibilizada para esta tarefa; não foi aplicado nem implantado.
- Revise o middleware `requireSync`: ele deve comparar `x-api-key` com o segredo privado escolhido. Use o mesmo valor configurado como `CLEAN_SENSI_SYNC_TOKEN` no backend CLEAN SENSI e na Discloud, sem colocar o valor em código, arquivo público ou logs. Se o middleware usa outro nome de variável, ajuste apenas o mapeamento do nome, preservando o mesmo segredo.

## Aplicação sugerida

Na cópia de trabalho do servidor Discloud, após conferir o backup:

```bash
patch --dry-run -p1 -i /caminho/seguro/discloud-delete-batch.patch
patch -p1 -i /caminho/seguro/discloud-delete-batch.patch
git diff --check
git diff -- index.js
```

Revise e publique a alteração pelo processo normal do servidor. Não aplique este patch no repositório CLEAN SENSI: ele destina-se ao código independente da API na Discloud.

## Validação operacional

Em ambiente controlado e sem keys reais, confirme: OPTIONS não autoriza preflight de métodos de escrita; GET continua legível; POST sem token válido é recusado; POST autenticado rejeita lista vazia, mais de 1.000 IDs, IDs duplicados ou inválidos; uma lista válida retorna confirmação consistente; uma falha de transação não deixa exclusão parcial. Não habilite o cron de CLEAN SENSI nem use Reset all até a rota estar implantada e validada.

O arquivo do patch não contém credenciais. O projeto CLEAN SENSI não executa deploy da Discloud automaticamente.
