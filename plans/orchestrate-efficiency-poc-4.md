# POC — quatro otimizações de eficiência do Orchestrate

Data: 2026-12-18. Escopo: `bb-plugin-orchestrate`, evolução do Run de digest/review
já entregue (`bd48d05`/`291e080`). Baseline observado na thread `thr_sdfrx7wncg`:
~31 h de vida, 8 threads filhas somando ~1,02 M tokens de contexto ativo, thread
mãe em ~172 k e T6 em ~187 k após >1 h no turno; ciclos manuais de
fix → localized review → fresh final review levando ~40–60 min cada.

## Critério de aprovação da POC

Cada item só é implementado se: (1) há teste determinístico provando o mecanismo;
(2) não enfraquece bugs bloqueantes, segurança, contrato ou testes; (3) existe
rollback por configuração ou compatibilidade de schema; (4) o ganho estimado é
positivo com confiança declarada.

## Resultados

| Otimização | Evidência POC | Ganho estimado | Efetividade | Confiança | Veredito |
|---|---|---|---|---|---|
| Contexto fresco por retry/rodada | `test/goal.test.mjs` — retry nasce em thread nova com brief estruturado (sem resume legado); review round nasce em thread nova com contrato + digest; `freshWorkerContext:false` preserva caminho antigo | Contexto ativo por turno cai de ~180–187 k para prompt inicial limitado (~brief + digest de 16 k chars + prompt, ordem de 6–10 k tokens; >90% no turno inicial). Referência externa (Handoff Debt, arXiv:2606.02875): handoffs com contexto estruturado reduzem tokens cumulativos em 42–63% e eventos em 20–59% vs. repo-only; efeito em solved rate é menor e depende do modelo — não prometemos ganho de solved rate | Alta: brief inclui contrato, critério, falha e digest; evita saturação de contexto e turnos longos | Alta para integridade do handoff; média para solved rate em produção | **Implementado** (`freshWorkerContext`, default on) |
| Rubrica de severidade blocking + backlog | `test/review-workflow.test.mjs` — medium/low verificado vira `backlog` sem reprovar `allMet`; high verificado continua bloqueante; `test/goal.test.mjs` — backlog aceito no review handoff, gravado na nota do Kanvas e resumido ao humano no fim do Run | Evita rodadas inteiras por achados de padrão/estilo/edge hipotético: cada rodada evitada no baseline custou ~40–60 min e vários turnos de worker/reviewer em contexto grande. Estimativa conservadora: 20–35% do tempo/tokens de review quando nitpicks dominam; 1 rodada evitada = ~40–60 min | Alta no mecanismo: crítico/high verificado bloqueia; medium/low verificado fica explícito como follow-up pendente de decisão humana; pré-existente/não verificado não bloqueia. Schema recusa backlog com severidade blocking | Média para a distribuição real de severidade dos achados antigos (não havia rótulos); alta para segurança do gate e visibilidade | **Implementado** (`blockingRubric` no workflow + `backlog` em `orchestrate_run_review`/notas/resumo) |
| Fechar bypass do fluxo manual | `test/orchestrate-skill.test.mjs` — SKILL proíbe fallback manual quando os runner tools existem, proíbe cópia/cache de `review-workflow.js` e direciona threads antigas para checagem determinística ou Run nova | Na thread antiga o fallback manual fez 0% das otimizações do runner valerem; o guard garante que Runs novas recebam digest + rubric + cache + fresh context (ganho indireto = todos os ganhos acima) | Alta: elimina o padrão que criou loops e cópias divergentes; não altera automaticamente thread antiga | Alta (log observado + teste de texto/contrato) | **Implementado** (SKILL + teste) |
| Cache de verificação run-level | `test/goal.test.mjs` — dois cards independentes com mesmo `treeHash` + comandos executam `check-a` 1x (era 2x); suíte de rodadas digest já existente valida invalidação quando o tree muda; schema compatível com Goals antigos (`verificationCache` default `[]`) | Evita repetir a suíte de verificação por card quando o worktree não mudou: economiza ~(N−1)×T por Run; para suíte de 30–120 s e 2–3 cards, ~0,5–4 min por Run (2–8% de wall em planos multi-card; mais em suítes lentas). Quase nulo em tokens | Alta: chave inclui árvore completa (host hash) + assinatura exata dos comandos; sem reuso quando tree/comandos mudam | Alta (teste determinístico de hit e invalidação) | **Implementado** (`verificationCache` em `GoalRecord` + lookup/store) |

## Pesquisa externa usada no crivo

- **Handoff Debt — The Rediscovery Cost When Coding Agents Take Over Interrupted Tasks** (arXiv:2606.02875, jun/2026): handoffs com contexto estruturado reduzem eventos medianos 20–59% e tokens cumulativos 42–63% vs. repo-only; efeito em solved rate é menor e model-dependent.
- **Turning Interaction History into Execution State / Ledger** (arXiv:2608.00808, 2026): estado de execução explícito e reuso de resultados ainda válidos melhora Pass@1 (56,2→64,2% GPT-5 mini; 75,8→81,0% MiniMax M2.5) e corta custo total 28,9–31,8% sem chamadas extras de LLM; no Codex +3,4 pp e −24,4% custo. Direciona o reuso por hash/assinatura do cache de verificação e o ledger/digest do handoff.
- **AI Code Review Policy** (ctaio.dev, 2026) e **Should a Reliability Finding Block a Merge?** (tomosu.ai, 2026): só severidade S0/S1 (segurança/dados/correção verificada/contrato/teste) bloqueia; S2/S3 são follow-up; pré-existente ou não verificado nunca bloqueia isoladamente; loop-breaker e dono humano da decisão.
- **When Is Agent Tool-Result Cache Reuse Actually Safe?** (doi.org/10.48448/zcha-dc22, 2026): reuso de resultado de ferramenta é seguro quando a chave identifica o estado/entrada relevante; por isso o cache usa tree hash + comandos normalizados e só armazena verificação verde.

## Estimativa consolidada e limites

Ganhos não são garantia de solved rate nem retroagem na thread antiga. Em Runs
novas com digest/fresh ligados, a expectativa conservadora é: corte de 42–63% em
tokens cumulativos em relação ao handoff repo-only (benchmark externo; localmente
>90% já no primeiro turno após 180 k), 20–35% do custo de review quando backlog
evita 1+ rodada de polish, e ~2–8% de wall em planos com cards repetindo a mesma
suíte no mesmo tree. Risco principal: classificar como medium algo que era bug
real; mitigado por verificação obrigatória, promoção de high/critical a blocking,
backlog auditável e decisão humana; rollback de fresh context é
`freshWorkerContext:false`, e `reviewMode:"full"` volta ao legado.

## Validação executada

- `npx tsc --noEmit` OK.
- `node --test test/*.mjs`: todos os testes passam (ver relatório do commit).
- Testes novos: 2 workflow (backlog/bloqueio), 3 Goal (fresh retry, fresh review
  com backlog e resumo final, cache run-level), 1 contrato de SKILL.
