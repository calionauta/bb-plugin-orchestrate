# POC — Tabela de cenários de regra vs prompts atuais

**Data:** 2026-12-21
**Objeto:** validar a recomendação de [orchestrate-rule-scenarios-plan.md](orchestrate-rule-scenarios-plan.md) contra o baseline atual (`f8a5357`) antes de implementar.
**Resultado:** **não vale implementar como default.** Mesma confiabilidade observada, com **+8,5% tokens**, **+12,4% tempo de parede** e **+69% critérios**; o único ganho consistente foi menos comandos (−68%), insuficiente para o custo e sem ganho de resultado.

**Artefatos reproduzíveis:** `/home/deploy/tmp/rule-scenario-poc/{poc.mjs,hidden/eval.mjs,results-corrected.json,results2.json}` (fixture e scripts temporários, fora do repo).

## Método

- Fixture Node (princípios language-agnostic; só runner/CLI público): 4 tarefas de regra de negócio — desconto por faixa/VIP/arredondamento/validação, frete com limite/regiões/express, permissão editor/admin/lock/override, devolução com janelas/limites/aprovação.
- 2 braços:
  - **baseline:** prompts reais do HEAD `f8a5357` (`DEFAULT_LITE_PLAN_PROMPT`, `DEFAULT_GOAL_WORKER_PROMPT`, `runTaskBrief`, `Test value + red proof`).
  - **scenario:** mesmo pipeline + contrato de tabela de cenários (critérios `R…: Given…, When…, Then…`, positivo/negativo/borda, limite ≤3–5 linhas/regra e ≤8/tarefa, um comando table-driven compartilhado) no planner e no brief do worker.
- Cada execução: 1 chamada real de planner + workers reais via `pi -p --mode json` (`thinking=low`) em cópia limpa do fixture; 4 tarefas × 2 braços × 2 réplicas = **16 runs / 8 pares**.
- Avaliação oculta fora do repo: **37 asserções** de comportamento/limites; teste do worker no tree final (`npm test`); red-proof jogando os testes finais contra o fixture base (deve falhar no código antigo).
- Medição: tokens reportados pelo provedor (input/output/reasoning/cache), tempo total de planner+workers, tarefas, critérios, linhas de cenário, comandos únicos, testes do worker, hidden pass, red-proof.
- Limitações: POC em prompt-level (não inclui critic/plan-review/review fresco nem host BB completo); uma linguagem (Node); N=4 tarefas; modelo único; 2 asserções ocultas iniciais estavam ambíguas/erradas e foram corrigidas nos mesmos artefatos antes da leitura final (ambos os braços 37/37 após correção). Números sem custo monetário porque o gateway reportou custo zero.

## Resultado agregado (2 réplicas)

| Métrica | Baseline | Scenario | Δ |
|---|---:|---:|---:|
| Runs | 8 | 8 | — |
| Tarefas planejadas | 14 | 13 | −7,1% |
| Critérios | 52 | 88 | **+69,2%** |
| Critérios em formato `Given/When/Then` | 0 | 88 | — |
| Comandos únicos | 41 | 13 | **−68,3%** |
| Tokens totais | 389.628 | 422.708 | **+8,5%** |
| — planner | 71.935 | 96.364 | +34,0% |
| — workers | 317.693 | 326.344 | +2,7% |
| Tempo de parede total | 415,1 s | 466,8 s | **+12,4%** |
| — planner | 173,8 s | 243,2 s | +40,0% |
| — workers | 241,4 s | 223,6 s | −7,4% |
| Turnos dos workers | 64 | 60 | −6,3% |
| Testes finais dos workers | 95/95 | 134/134 | +41,1% |
| Hidden ortogonal | 74/74 | 74/74 | 0 |
| Red-proof no base | 8/8 | 8/8 | 0 |

Réplica 1: scenario **−10,7% tokens / −7,2% wall** (puxado por 1 tarefa a menos e comando único); Réplica 2: **+27,9% tokens / +34,0% wall** (critérios extras e mais turnos). Média/agregado piora e a variância é dominada por decisões de planejamento (split de tarefas e verbosidade), não pela cobertura de comportamento.

## Leitura crítica e decisão

- **Confiabilidade não melhorou no POC:** baseline e scenario passaram 100% do hidden e red-proof; o baseline atual (após regra de test-value/red-proof já existente) já produziu testes de comportamento reais que falham no base.
- **Tabela não é grátis:** cada linha vira critério no prompt do worker, aumentando tokens de plano e variância; o cenário estruturado não compensou em resultado.
- **Ganho real observado:** instrução de compartilhar comando table-driven reduz comandos únicos (41→13), mas o POC não isola se isso sozinho paga; como o worker total ficou +2,7% tokens, não há evidência para adotar o pacote.
- **Decisão:** **não implementar** o plano como default; manter o documento como hipótese arquivada. Só reabrir com evidência de falha em tarefas ambíguas/complexas do baseline (ex.: hidden baseline < scenario) e, mesmo assim, testar isoladamente o subconjunto de comando compartilhado.

## Relação com `@thread:thr_tsu3ziwt7w`

A thread (idle, uma análise) concluiu que o workflow tinha red→green e critério observável, mas não tinha barra de valor de teste/proibição de teste interno, e não validou prompts configuráveis. Isso motivou/embasa a regra já commitada em `f8a5357` (SKILL + worker brief + blocking de prova fake/mock-only + backlog). O POC agora testa o passo seguinte sugerido — tabela formal de cenários — e mostra que, para tarefas de regra bem especificadas, o baseline atual com a regra de valor/red-proof já atinge confiabilidade máxima; não vale pagar o bloat de critérios como default. A análise da thread fica, portanto, integrada como origem do problema, e o POC como fechamento empírico da hipótese.
