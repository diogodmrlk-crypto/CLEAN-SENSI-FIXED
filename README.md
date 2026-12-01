# CLEAN SENSI

Painel web responsivo em azul-marinho com login por key, gerador de sensibilidade, histórico e favoritos, área Auxílio, Discord e painel administrativo. As licenças são centralizadas na API Purpou hospedada na Discloud; o frontend não recebe a credencial de integração.

## Desenvolver e validar

```bash
pnpm install --frozen-lockfile
pnpm dev
```

```bash
pnpm check
pnpm test
pnpm build
```

## Variáveis privadas

Configure valores reais somente nos painéis de hospedagem ou em arquivo local não versionado. Não inclua segredos em commits, issues ou ZIPs públicos.

| Variável | Onde | Finalidade |
|---|---|---|
| `RBXIS_ADMIN_KEY` | Backend CLEAN SENSI | Chave privada de login administrativo. |
| `RBXIS_SESSION_SECRET` | Backend CLEAN SENSI | Assinatura das sessões; preserve o valor existente. |
| `LICENSES_API_URL` | Backend CLEAN SENSI | URL da coleção Purpou. Padrão: `https://purpouwebdevdiscldcl.discloud.dev/licencas`. |
| `CLEAN_SENSI_SYNC_TOKEN` | Backend CLEAN SENSI e Discloud | Mesmo segredo privado nos dois serviços; o backend envia-o em `x-api-key`. Nunca exponha no frontend, JavaScript público, HTML, armazenamento do navegador ou logs. |
| `CRON_SECRET` | Vercel | Autentica a rotina diária de expiração. Preserve o valor existente. |

O backend e a API Discloud comunicam-se por HTTPS. O CORS proposto permite somente leitura pública; escritas são autenticadas backend-a-backend. A API limita importações a 100 registros por solicitação e o painel suporta até 1.000 keys no total.

## Implantação

1. Na Discloud, faça backup privado do banco e do código atuais. Aplique `deployment/discloud-delete-batch.patch` somente à versão de servidor correspondente e revise o diff. O patch adiciona `POST /api/delete-batch`, autenticado pelo middleware `requireSync`, com transação de até 1.000 IDs. Confirme no código da Discloud que `requireSync` valida o header `x-api-key` contra o segredo privado configurado como `CLEAN_SENSI_SYNC_TOKEN` (ou mapeie o nome de variável já usado pelo middleware sem mudar o valor do segredo). Implante e valide a rota em ambiente controlado antes de usar a limpeza automática.
2. Na Vercel, configure as variáveis da tabela para Production e, conforme necessário, Preview/Development. Preserve `RBXIS_ADMIN_KEY`, `RBXIS_SESSION_SECRET` e `CRON_SECRET`; não gere nem substitua credenciais automaticamente.
3. Faça deploy do CLEAN SENSI na Vercel. O cron existente permanece diário às **03:00 UTC** e usa `CRON_SECRET`.
4. Confirme por meio de teste autorizado que `GET /licencas`, atualizações individuais, importação, exclusão individual e `POST /api/delete-batch` respondem com o contrato esperado. Não use dados reais para testes destrutivos.

**Pré-condição importante:** o servidor Discloud atual não tem exclusão em lote. Até a implantação do patch, o reset total do painel e a exclusão automática de expiradas falharão de forma explícita; o backend não tenta contornar o bloqueio disparando várias exclusões individuais. Não ative o cron de limpeza antes da rota estar implantada. A exclusão individual continua usando o endpoint autenticado por ID existente.

## Migração opcional da coleção antiga

A migração não é executada automaticamente pelo app nem durante build/deploy. A ferramenta `scripts/migrate-licenses.ts` exporta primeiro a resposta integral da origem para `~/.clean-sensi-backups/` (diretório `0700`, arquivo `0600`, fora do repositório e do ZIP), valida campos, duplicatas, IDs, conflitos e capacidade, e usa lotes de até 100. O modo padrão é **dry-run**; conflitos interrompem a execução sem gravar. Dados antigos não são apagados.

```bash
pnpm migrate:licenses                 # dry-run e backup privado; sem gravação
pnpm migrate:licenses -- --dry-run    # mesmo modo, explícito
pnpm migrate:licenses -- --apply --confirm-import  # opt-in explícito para importar
```

Antes de usar `--apply`, examine o resultado do dry-run, confirme que a origem está completa e revise o backup privado. A importação não é uma transação única entre lotes: em caso de falha depois de um lote, interrompa, refaça dry-run e compare o estado antes de tentar novamente. Não exclua nem altere a origem. A ferramenta recusa chaves existentes com dados diferentes e nunca faz fallback para a fonte antiga nas operações normais do painel.

## Licenças e expiração

Campos mantidos: `id`, `key`, `username`, `used`, `device`, `expire`, `type`, `createdAt`, `activatedAt`, `expiresAt`, `status`, `onlineAt` e `history`. Os timestamps permanecem em Unix seconds. Status suportados: `active`, `revoked` e `blocked`. Planos temporários começam a contar na primeira ativação; permanentes não expiram. A limpeza agendada roda uma vez ao dia às 03:00 UTC, após a implantação do endpoint de exclusão em lote.

## Discord e ativos visuais

O botão **Discord** e a página Sobre direcionam para [discord.gg/EDBtEVWpTM](https://discord.gg/EDBtEVWpTM). A logo principal foi fornecida para este projeto; os ícones da interface são renderizados pelo pacote Lucide.

## PWA

O título, tema e manifesto de instalação estão configurados para CLEAN SENSI. Após um deploy, feche e reabra uma instalação antiga no celular; se o cache persistir, remova o atalho antigo e adicione-o novamente pelo navegador.
