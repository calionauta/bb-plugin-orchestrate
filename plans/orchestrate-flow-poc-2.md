# POC 2 — task bundling and shared verification command

**Status:** aprovado e implementado (prompt-only), com refinamentos posteriores de review.
**Data:** 2026-12-21
**Pergunta:** os dois recortes sugeridos pelo POC de cenários — consolidar implementação+testes numa task e compartilhar um comando de verificação por suíte — melhoram o fluxo sem perder confiabilidade?

## Método

- 4 tarefas de regra de negócio em fixtures Node isolados: desconto/arredondamento/borda, frete/limite, permissão/lock/override, devolução/janelas.
- 4 braços: `baseline`, `consolidate` (só regra de task bundling), `sharedcmd` (só regra de comando compartilhado), `both`.
- 4 réplicas × 4 tarefas × 4 braços = **64 runs reais** (`pi -p --mode json`, thinking low): planner + worker(s), oráculo oculto de 37 asserções, testes do worker, red-proof contra o tree base e execução dos comandos de verificação do runner após cada task.
- Macros/prompts: `lib/config.ts` do HEAD `f8a5357` (lite prompt) + regras adicionadas; resultados brutos em `/home/deploy/tmp/orchestrate-flow-poc/combined.json` e `/home/deploy/tmp/orchestrate-flow-poc/poc.mjs`.

## Resultados agregados (16 runs por braço)

| Métrica | Baseline | Consolidate | Sharedcmd | Both |
|---|---:|---:|---:|---:|
| Tasks | 23 | 16 | 22 | 16 |
| Critérios | 115 | 113 | 109 | 101 |
| Comandos únicos | 92 | 87 | 28 | 27 |
| Chars dos comandos | 19.591 | 17.989 | 2.982 | 2.560 |
| Chars de prompt do worker | 164.738 | 124.093 | 122.823 | 88.556 |
| Tokens totais | 726.273 | 556.161 | 645.226 | 489.999 |
| — planner | 165.292 | 145.577 | 141.964 | 140.737 |
| — worker | 560.981 | 410.584 | 503.262 | 349.262 |
| Tempo total (planner+workers+runner) | 903,2 s | 684,4 s | 781,7 s | 671,7 s |
| Turnos de worker | 105 | 75 | 101 | 69 |
| Hidden (oráculo ortogonal) | 148/148 | 148/148 | 147/148 | 148/148 |
| Testes do worker passando | 172/172 | 181/181 | 217/217 | 238/238 |
| Red-proof contra o tree base | 16/16 | 16/16 | 16/16 | 16/16 |
| Tasks verificadas pelo runner | 15/16 | 16/16 | 16/16 | 16/16 |

**Vs. baseline:** consolidate −30,4% tasks, −23,4% tokens, −24,2% tempo; sharedcmd −69,6% comandos, −25,4% prompt do worker, −11,2% tokens, −13,5% tempo; both −30,4% tasks, −70,7% comandos, −46,2% prompt do worker, −32,5% tokens, −25,6% tempo. As 4 réplicas foram na mesma direção para tokens/tempo em consolidate/sharedcmd; both venceu baseline nas 4 réplicas.

**Confiabilidade:** ambos os recortes mantêm hidden/red-proof no agregado; a única falha oculta foi `sharedcmd`/discount r2 (`below threshold VIP still gets 5%`), por interpretação semântica da regra de VIP no plano (o critério dizia que pedido ≤100 não recebe desconto VIP), não pelo mecanismo de comando. `both` passou 148/148 nos 16 runs. Os testes do worker aumentaram +38% em `both`; todos passam e são red-proof, mas o custo de revisão/teste em produção deve ser monitorado. O red-proof do POC é externo (suíte global contra o tree base), não uma garantia determinística por critério no runner.

## Decisão

Implementadas as duas regras nos prompts default e nos fallbacks dos workflows:

- `lib/config.ts`: `DEFAULT_SHAPE_PROMPT`, `DEFAULT_PLAN_PROMPT`, `DEFAULT_PLAN_CRITIQUE_PROMPT`, `DEFAULT_LITE_PLAN_PROMPT`, `DEFAULT_PLAN_REVIEW_PROMPT`.
- `skills/orchestrate/references/{shape,plan,lite-plan,plan-review}-workflow.js`.
- `test/prompt-rules.test.mjs` guarda o contrato textual.

**Riscos/limites:** POC prompt-level em 4 tarefas Node; não exercita o pipeline completo de critique/plan-review/review nem repositórios grandes/UI. O ganho medido é de prompts default; prompts customizados não herdam as regras, defaults antigos salvos iguais aos de v0.11.0–v0.13.2 ou do pré-merge são migrados por hash (personalizações ficam), e novos `config_save` persistem só overrides (defaults futuros continuam fluindo). A regra de comando compartilhado continua dependendo de o teste compartilhado ter assertion nomeada por critério; isso é exigido em prompts e plan-review, mas não há verificação determinística de red-proof por critério no runner. Task bundling mantém exceções para domínios disjuntos, fases independentes, trabalho grande demais para um worker e atualizações ordenadas de arquivo de teste compartilhado; `protectedPaths` não pode estar em `files` da própria task (lint).
