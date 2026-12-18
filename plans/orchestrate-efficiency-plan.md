# Plano de eficiência do Orchestrate — custo e tempo sem perder o quality gate

**Escopo:** `bb-plugin-orchestrate` (`proj_dz8xjcdxr9`), run baseline `/orchestrate` da thread `thr_sdfrx7wncg` (17/12 19:24 UTC → ainda aberto em 18/12 19:00 UTC).
**Status deste documento:** plano de pesquisa. Nada foi implementado, nenhum config/`~/.bb`/`~/.pi` foi alterado.
**Medição-base:** auditoria de 18/12/2026 + leituras somente-leitura em `bb.db` (`plugin_kv`, `events`, `threads`), `plugins/workflows/data.db` (`workflow_runs`, `workflow_calls`), sessões `provider-pi/.../sessions/pi_*.jsonl` e repo em `613b970` (host carregando 0.13.2).

---

## 0. TL;DR

- O baseline gastou **530 M tokens / 5.279 turnos LLM / 23,6 h** para entregar 8 slices, 11 critérios verificados, 103/103 testes, +1919/−186 linhas em 12 arquivos.
- **83% do gasto e 74% do tempo** foram o `orchestrate-review` (29 runs, 444 M tokens, 17,4 h). Dentro dele, **a chamada `accept:all` sozinha foi 222,4 M tokens (42% do run inteiro) e 9,7 h seriais** — porque o LLM reexecuta comandos de verificação e o DoD inteiro em **toda rodada**, 63–72 turnos, 22 min de mediana por rodada, mesmo quando só um arquivo de UI mudou.
- Rodadas ≥3 (15 runs) foram **171,5 M / 7,9 h**; o “localized” de T4 (4 runs `["ui"]`) custou 72,1 M, dos quais **51,2 M em acceptance** que não estava localizado. O cap de rodadas só existe em prosa no SKILL.md; o full lane não tem cap nenhum no servidor.
- Plano: manter os lenses frescos e o acceptance **determinístico** (comandos já são executados pelo runner; o LLM só julga o que comando não prova), aplicar cap real de 2 rodadas + re-review **delta**, escopar lenses ao diff/digest de evidência, cortar reasoning dos lenses (não do worker!), agrupar notificações da mãe e dar time-box no worker.
- **Estimativa esperada (mesmo run): de 530 M / 23,6 h / 5.279 turnos para ~147 M (−72%) / ~6,4 h (−73%) / ~1.530 turnos (−71%)**. Custo monetário ponderado cai ~58% (cacheRead é 92,5% dos tokens e é barato; ver §5). Qualidade: R1 continua revisão fresca 3-lens + verifier por tarefa, acceptance passa a ser **prova observada** (melhor que LLM re-rodando, que tem falso-positivo documentado), nada do gate é removido.

---

## 1. Baseline medido e causa-raiz

### 1.1 Composição do run (medido nas sessões, por classificação do prompt de cada `workflow_call`)

| Componente | Turnos LLM (subagentes) | Tokens M | cacheRead M | input novo M | output M | reasoning M | Wall h |
|---|---:|---:|---:|---:|---:|---:|---:|
| Review — lenses (correctness/standards/ui) | 2.141 (66 chamadas) | 195,6 | 181,6 | 10,9 | 2,08 | 1,77 | 7,2 (paralelo) |
| Review — verify (refutação em lote) | 414 (36) | 26,3 | 24,4 | 1,7 | 0,20 | 0,13 | (dentro do lens wall) |
| Review — accept (`accept:all`) | 2.098 (29) | 222,4 | 214,3 | 6,8 | 1,33 | 0,72 | 9,7 (serial por run) |
| Thread-mãe / notificações | 120 | 19,7 | 11,2 | 8,5 | ~0,1 | — | 2,6 |
| Planejamento (shape+plan+plan-review) | ~30 | 3,3 | — | — | — | — | 0,35 |
| Workers (próprio; T6 = 33,6 M/214 turnos/2,2 h) | ~506 | 62,7 | ~57 | ~5 | ~0,5 | — | 3,25 |
| **Total** | **≈5.279** | **529,9** | **488,9** | **35,4** | **4,29** (3,02 reasoning) | | **23,6** |

> Nota de medição: as sessões dos reviews somam 444,3 M vs 438,9 M reportados na auditoria (Δ 1,2%, atribuição/arredondamento). Uso os números medidos por sessão; conclusões não mudam.

### 1.2 Reviews por rodada (ordem = `created_at` por tarefa; 1 run de T6 com 0 token ignorado)

| Rodada | Runs | Tokens M | Wall h | Lens M | Verify M | Accept M |
|---|---:|---:|---:|---:|---:|---:|
| R1 (primeira por tarefa, 8 tarefas) | 8 | 130,9 | 4,9 | 62,7 | 12,1 | 56,1 |
| R2 | 7 | 141,9 | 5,1 | 71,1 | 6,5 | 64,3 |
| ≥ R3 | 15 | 171,5 | 7,9 | 61,8 | 7,7 | 102,0 |

- **Rodadas ≥3 = 38,6% dos tokens de review e 45% do wall dos reviews.** T4 fez 6 runs (122,3 M / 4,43 h vs 0,72 h de trabalho próprio); T6 6 runs; T5 3 runs.
- **“Localized” (`lenses:["ui"]`, 4 runs de T4):** 80,8→20,7/18,1/16,5/16,6 M; nessas 4 rodadas o acceptance sozinho = **51,2 M (71%)**, porque o acceptance avalia **todos** os critérios + DoD do Zero, não só o delta.
- **T8 (validação final repetida):** 2 runs `wfr_b8214114…` 33,3 M/52 min e `wfr_71a0d55f…` 47,8 M/89 min = **81,1 M / 2,35 h**, dos quais acceptance = 35,8 M/64,5 min.

### 1.3 Causa-raiz (com arquivo/linha)

1. **Acceptance reexecuta o que já está provado.** `skills/orchestrate/references/review-workflow.js:53` (`acceptancePrompt`): *“For every criterion, run its verify command or method yourself in the current checkout and read the output… If a shared Definition of Done is given… (run the relevant checks)”*. A linha 185 roda `accept:all` **depois** do pipeline e **em toda rodada**. O runner já executa os comandos de critério deterministicamente: `server.ts:3253` (`lib.runVerification`) e `server.ts:3874` (`taskCommands`), além do worker. São **três execuções** dos mesmos comandos; o acceptance LLM ainda revisa o DoD inteiro (63–72 turnos, cacheRead mediana 5,9 M/chamada, 22 min/mediana).
2. **Cap de rodadas é só prosa.** `SKILL.md:504`: “At most 2 full rounds… a third full round is allowed only to confirm…”. Nada em `server.ts` conta rodadas de review; o worker escolhe `lenses` e dispara `bb workflows run` de novo. O lite lane tem cap de 2 rodadas; o full lane, nenhum.
3. **Subagentes de review são varredura livre, sem escopo e com reasoning herdado high.** `review-workflow.js`: lens prompts mandam inspecionar “the current checkout” e “run the commands you need”; nenhum recebe diff base, arquivos alterados ou evidência do worker. `agent()` do workflows **não tem** opção de `maxTurns`/budget (só provider/model/reasoningLevel/schema/phase/label — `skills/workflows/references/authoring.md`); e a role `review` é `inherit:true` (kv `roles`), então o tuple resolveu `('pi','new-api/harness-coding','high')` em 100% das chamadas (DB: `workflow_calls.resolved_reasoning_level = high`). `reasoning` = 2,62 M dos 3,61 M de output dos reviews (~73%).
4. **Mãe acordada em toda transição.** `server.ts` chama `notifyGoalOrigin` em ~14 pontos do ciclo (linhas 3165, 3216, 3333, 3357, 3401, 3473, 3493, 3586, 3683, 4065, 4124, 4165, 4237, 4578). Cada wake = round-trip do provider com 194 k/320 k de contexto (66 turnos “Aguardo…”, 8,5 M de input novo = 21% de todo o input novo do run).
5. **Worker sem orçamento.** T6 = 33,6 M próprios/214 turnos/2,2 h só de render/loop de correção; worker não é time-boxed e não reusa saída de comando/evidence digest entre correções.
6. **Configuração:** `plugin_kv` orchestrate `config:v1` (28 k JSON) tem prompts editáveis (`reviewAcceptancePrompt` 571c, `reviewCorrectnessPrompt` 397c, `reviewUiPrompt` 1.273c, `definitionOfDone` 413c, watchdog `maxResumeAttempts 2`); workflows plugin defaults: `maxActiveRuns 4`, `maxConcurrentAgents 8`, `maxAgentCalls 100`, `totalRunTimeoutMs 24 h`, `retentionDays 7` (`skills/workflows/references/runs.md:126`). `models.json` sem custo (`cost=0`) e gateway `new-api` — custo monetário não é mensurável daqui (ver premissas §5). Pi: `settings.json` com compaction `reserveTokens 64000 / keepRecentTokens 40000` sobre `contextWindow 320000`; extensões `pi-cache-optimizer`, `pi-context-decisions`, `condensed-milk`, `pi-vcc`, `pi-autoresearch`; nenhuma oferece budget de run/turnos.

---

## 2. Pesquisa 2026 — o que vale e o que não vale (fontes primárias)

| # | Afirmação | Fonte / data | Uso no plano |
|---|---|---|---|
| 1 | Cache de prompt é desconto de até 95% em input cacheado; “manter uma sessão não garante cache hit”; cache é por prefixo | OpenAI Prompt Caching docs (developers.openai.com/api/docs/guides/prompt-caching, 2026); Google AI Studio caching (5% preço, cache implícito); Anthropic prompt caching docs (0,1× leitura, 1,25× escrita) | Manter tuple/uniforme por fan-out para compartilhar prefixo; mas **cacheRead barato ≠ de graça**: cortar turnos/contexto continua sendo o que corta wall e output. Não comprar “mais paralelismo” para mascarar contexto. |
| 2 | Em modelos de raciocínio, effort baixo mantém a maior parte do score a fração do custo; **22 de 56 pares modelo×benchmark** pontuaram igual ao topo com custo menor; Opus 5.5 manteve 80% do score a 16% do custo | Vals AI, “How Much Does Reasoning Effort Affect Score and Cost?”, 03/11/2026 | Reasoning médio/low em lenses de padrão/UI/verify e acceptance-juiz; **não** cortar reasoning do worker/planejamento (ver #3). |
| 3 | Em tarefas de implementação de código, medium→high foi salto real (+0,234 qualidade, IC 95% [+0,161,+0,308]; 200 runs GPT-5.5) | RuleLedger v3, 17/06/2026 (adamowada.com/whitepapers/ruleledger-v3-white-paper.pdf) | Manter worker em high/medium; cortar effort só na revisão/verificação, que é mais fácil que implementar. |
| 4 | “Effort alto não preserva consistentemente o que effort baixo resolve; pode gastar em excesso (até 42× em tarefas fáceis); muda trajetória (auto-verificação e busca em vez de resolver); **começar no effort baixo e escalar só após falha verificada** iguala ou melhora o topo fixo” | Sun et al., “What Effort Level Should I Choose?”, arXiv 2610.34491, 25/10/2026 | Política: lenses/verify em medium/low com escalonamento por evidência de falha, não high fixo herdado. Re-revisão delta e verificação são mais fáceis que R1. |
| 5 | Revisão de código agentica: revisores que reexploram livremente são instáveis/caros; **dispatch determinístico de arquivos/critérios** + revisão escopada por arquivo + reflection falsificação com fronteira de informação assimétrica dá **2,17× SEM-F1 e 5–15× menos tokens** que agentes de código genéricos em 200 PRs (AACR-Bench) | OpenCodeReview, arXiv 2608.09290, 10/08/2026 | Lenses escopadas ao diff/arquivos alterados; conjunto de lenses e arquivos calculado pelo host (não “explore o checkout”); keep verifier/falsification, mas só sobre findings. |
| 6 | Delegar subtarefas a delegates read-only efêmeros e mais baratos cortou custo de **code review em 44,8–82,6%** (c-CRAB) e 13% em issue resolution, sem mudança estatisticamente significativa de performance; ganho vem de trajetórias mais curtas, menos repetição de comandos e menos looping final | Saad et al., arXiv 2612.02273, 01/12/2026 | Reforça: menos turnos/repetição de comandos é o mecanismo real. Roteamento para modelo mais barato fica para fase 2 (depende de tuple no gateway). |
| 7 | Juiz LLM não é oráculo; **camada de verificação determinística deve ter a palavra final**, juiz vira conselheiro | arXiv 2609.02246, 02/09/2026 | Acceptance: comandos provam critérios com `command`; LLM julga só critérios “judged” e o DoD subjetivo, a partir de digest observado. |
| 8 | LLMs **classificam sistematicamente implementações corretas como não-conformes/defeituosas** quando comparam código a requisitos em linguagem natural | Jin & Chen, “Are LLMs reliable code reviewers? Systematic overcorrection in requirement conformance judgement”, Automated Software Engineering, 26/06/2026 | Explica parte do retrabalho dos 29 runs: acceptance LLM re-julgando critério já provado por comando gera falso-positivo e nova rodada. Prova determinística reduz retrabalho **e** custo. |
| 9 | Defeitos confirmados por milhão de tokens: light (1 reviewer) 34,3 (IC 25,8–41,7) vs targeted 20,9 vs full 18,7; “correction checks no diff dos fixes” acharam defeito em **8/8** casos (~30/M); níveis não foram sorteados (risco maior → review mais pesado) | Calì, “Reviewing the reviewers (I)”, Zenodo 24837581, 04/12/2026 | Evidência direta de **re-review delta do diff do fix** (barato e produtivo) em vez de varredura completa; também alerta: é estudo de caso único, não randomizado — usar como direção, não prova. |
| 10 | Separação **estado semântico compacto × evidência endereçável sob demanda**: Pass@1 80,0→86,9% com **43% menos tokens e 41% menos wall** no sistema completo (SWE-bench, 150 tarefas) | Zheng et al., arXiv 2611.24357, 18/11/2026 | Base para: digest de evidência (comandos+exit+tail+hashes) em vez de despejar histórico; status compacto para mãe com evidência por referência. |
| 11 | Multiagente custa caro: multi-agent usa ~**15× mais tokens** que chat, agentes ~4×; “token usage explica 80% da variância” no BrowseComp, mas “para viabilidade econômica, a tarefa precisa valer o custo extra” | Anthropic, “How we built our multi-agent research system”, 13/06/2025 | Argumento honesto de ROI: o gate precisa ser seletivo/escopado, e só o R1 fresco se paga; repetição total 3–6× não se paga. |
| 12 | Com orçamento de raciocínio igualado, multiagente geralmente **não supera** single-agent; entre 6 configurações MAS, **5 ficaram atrás** do single-agent de referência; LLM-Debate consumiu 1,39× e ChatEval **4,34×** os tokens para pior pooled accuracy | “Do More Agents Help?”, arXiv 2606.05670, 04/06/2026; “Single-Agent… Under Equal Thinking Token Budgets”, arXiv 2604.02460, 02/04/2026 | Não adicionar lentes/agentes de forma geral; o valor do Orchestrate não é “mais agentes”, é **verificação independente + critérios executáveis + ownership**. |
| 13 | Decomposição reduz sobrecarga de contexto longo, mas paga “handoff tax” na compressão/transferência; quanto vale depende do gargalo | “Attention Tax, Handoff Tax”, arXiv 2610.06069, 05/10/2026 | Handoff da mãe deve ser compacto e por referência (não resumo recursivo caro); digest entre worker→lens deve ser determinístico (sem agente resumidor). |
| 14 | Roteamento barato pré-review: modelo barato atinge 90% da cobertura do forte em 48–51% dos PRs; oráculo cortaria 38–49% do custo, mas **prever de antemão qual é seguro é quase aleatório** | “Knowing When a Cheap Model Is Enough”, SPLASH 2026 (doi 10.1145/3837729.3839585), 01/10/2026 | Não gastar esforço em roteamento preditivo; se usar modelo barato, usar em **lenses de baixo risco fixos** (standards/ui/verify) e validar em piloto. |
| 15 | Custo de review agentico cresce com baixa qualidade do código (cada ponto de CodeHealth ↔ −3,5% a −6,1% de tokens; 465 PRs) | preprint arXiv 2610.21914, 15/10/2026 (observacional, sem peer review) | Evidência fraca para nosso caso; registra-se apenas que padronizar/formatar antes do review reduz custo — não é alavanca principal. |

**O que a pesquisa manda descartar:** mais agentes/lentes por padrão; remover o gate; trocar juiz por opinião; otimizar preço de cache como se cacheRead fosse caro; mexer em compaction global do Pi antes de corrigir notificações; roteamento preditivo sofisticado.

---

## 3. Plano por ponto (1–5)

### Ponto 1 — Validação final (T8) e acceptance repetida

**Mudança**
1. **`review-workflow.js`**: o `accept:all` deixa de executar comandos/DoD. O workflow recebe `args.evidence` (digest determinístico produzido pelo host/runner) e o `acceptancePrompt` passa a:
   - critério com `command`: `met` é **derivado** do exit code + assinatura do preâmbulo observado (não pergunta ao LLM; o workflow marca `met:true` apenas se o comando foi executado pelo runner no tree hash atual e passou);
   - critério `judged` (sem comando) e DoD não-comando: juiz LLM lê o digest (criterion id, comando, exit, tail ≤ 20 linhas, tree hash, arquivos alterados, links de evidência) e responde `{criterionId, met, evidence}`; **proibido executar comandos** no texto do prompt;
   - `allMet` = todos os critérios provados/ julgados + DoD.
2. **Ordem no runner** (`server.ts:3253`): o runner já roda `runVerification` depois do worker terminar. Expor esse resultado como `card.verificationEvidence` e incluí-lo nos args da próxima revisão/aceitação; a aceitação final do T8 é **um único** `accept` no fim da tarefa (por tree hash), não um por rodada. Em `supervised`, o humano vê o digest + citações (mantém o valor de auditoria).
3. **Revalidação por delta**: ao corrigir após finding, os comandos dos critérios cujos arquivos/contratos o fix toca são reexecutados pelo runner; os demais critérios reutilizam o último resultado com o mesmo tree hash do arquivo que os prova. Um `finalCheck` do T8 vira uma chamada (ou zero, se nenhum arquivo relevante mudou).
4. **Fallback manual** (quando não há runner, ex. thread worker falando com plugin): o worker anexa `commands: [{criterionId, cmd, exit, outputTail, treeHash}]`; o juiz confere coerência (hash atual, comando corresponde ao critério) e marca `observed:true`, sem rodar nada. Se o digest faltar → um comando de coleta barato (script do runner), não 63 turnos.

**Onde:** `skills/orchestrate/references/review-workflow.js` (prompt + lógica), `lib/verify.ts` (exportar evidência estruturada), `server.ts:2737-2742/3253/3309/3874` (args da revisão, evidência no card, verificação final), `server.ts` schema de `orchestrate_run_review` (adição opcional `criteriaProof`), config kv `reviewAcceptancePrompt` (novo texto por versão, não por edição ao vivo — ver §6).
**Verificar:** teste unitário do workflow com agente mockado: 0 chamadas de agente para critérios com comando; 1 chamada só para judged; `allMet=false` quando exit≠0; replay do baseline: nº de chamadas acceptance por run 29→≤9 (8 tarefas + 1 final); tokens por acceptance <0,25 M; `workflow_calls` de um run seco tem `accept` ≤3 turnos.
**Riscos:** critério `judged` continua sujeito a viés de juiz (#8, #7) → manter `command` como padrão do plan linter, juiz só para o residual; digest truncado pode esconder falha → exit code + hash + tail e regra “se exit≠0 nunca met”; supervisão humana precisa enxergar o digest (UI card já lista evidência).
**Esforço:** M (workflow + server + verify + testes).

### Ponto 2 — Loop full-lane sem cap e “localized” que não é local

**Mudança**
1. **Cap determinístico no servidor** (não em prosa): em `RunCard` guardar `reviewRounds` e `lastReviewedTreeHash`/`lastReview` (artefato em `$BB_THREAD_STORAGE` ou kanvas record). Regra:
   - rodada 1 = revisão completa (lenses aplicáveis + verify + acceptance determinístico);
   - rodada 2 = **delta** (só lenses com findings verificados + arquivos alterados desde o tree hash revisado + acceptance por delta);
   - rodada 3 = permitida **somente** para confirmar 1 finding bloqueante verificado da rodada 2, e é explícita no plano/card (`confirm:true`);
   - a partir daí `orchestrate_run_review` rejeita (409-like) e o card vai para `blocked`/`awaiting_review` com handoff humano (o humano pode aprovar exceção no Run bar; cap não trava o humano).
   - **short-circuit**: se o tree hash do worktree é igual ao último revisado, a revisão devolve o artefato em cache (0 chamadas); se o worker muda arquivos irrelevantes para as lenses escolhidas, não dispara lens nenhuma.
2. **`localized` com definição verificável**: `localized` = `lenses ⊆ lensesAfetados(filesChangedSinceLastReview)` **e** escopo=diff desde `lastReviewedTreeHash` **e** acceptance só dos critérios cujos comandos/arquivos mudaram. O servidor **calcula** `allowedLenses` e `scopeFiles` por padrões de arquivo (ex.: UI só se mudou `*.tsx/css/...` e `ui=true`; standards só se mudou código-fonte; correctness para todos) e rejeita `lenses` fora do conjunto (em vez de “confie no prompt”).
3. **`SKILL.md:504`** reescrito para apontar a regra determinística e remover a instrução atual (“re-run only the affected lens… plus acceptance”) que faz acceptance voltar inteiro; worker brief: “corrija todos os findings verificados em um único passe, depois 1 re-review delta”.
4. **Fim do T8 repetido:** o “final validation” do T8 vira **um** `accept` delta+comandos no tree hash final; nunca uma revisão completa por rodada de fix (ver Ponto 1).

**Onde:** `server.ts` (estado do card/run, enforcement em `orchestrate_run_review` e na preparação de `orchestrate-review`, args `scopeFiles`/`baseSha` e `allowedLenses`), `skills/orchestrate/SKILL.md:504`, `lib/*` helpers de diff/pattern.
**Verificar:** testes de máquina de estados (cap 2+confirm, rejeição de rodada extra, rejeição de lens não afetado, short-circuit por tree hash); replay de métricas: runs por tarefa ≤ 2 (+1 confirm); elimina os 15 runs de R≥3; T4: de 6 runs para ≤3; `wfr_71a0d55f`-like (validation) ≤ 2 runs.
**Riscos:** tarefa genuinamente difícil pode precisar de 3ª rodada → caminho `confirm` e override humano; computar “lens afetado” pode errar em mudança cross-cutting → correctness lens é sempre incluída em re-review que toca código; se ambos os caps e o delta errarem, o gate humano no `awaiting_review` vê findings pendentes.
**Esforço:** S–M.

### Ponto 3 — Custo por subagente de review (lenses/verify)

**Mudança**
1. **Digest de evidência compartilhado, gerado pelo host (não por LLM):** cada lens recebe `args.evidence`: `baseSha`, `scopeFiles`, `git diff --stat`, diff unificado (capado por arquivo/tamanho), lista de findings anteriores (na delta), último `runVerification` do runner (critérios + exit + tail), evidência renderizada (DOM/screenshot paths) quando UI, e hashes. Instrução: *“revise apenas estes arquivos/diff; não reexecute a suíte; só execute um comando se uma afirmação específica precisar de prova (máx. 2)”*.
2. **Lenses escopadas ao diff/arquivos alterados** (R2: delta desde `lastReviewedTreeHash`; R1: diff completo do slice, não “current checkout” nem docs inteiras). `reviewStandardsPrompt` recebe só as seções aplicáveis de `coding-standards.md` (determinístico por tipo de arquivo); `reviewUiPrompt` só renderiza/alvo se UI mudou; correctness mantém visão completa do diff do slice.
3. **Verify seletivo:** verifier só roda para lenses com findings (já é o caso; manter em lote por lens). Passar finding + digest, não o transcript inteiro do lens; prompt: confirme/refute no diff/arquivo apontado, cap de 1 leitura/1 comando; reasoning low. Comandos grandes não vão ao prompt (tails + hash).
4. **Reasoning configurável por role/stage + política adaptativa “começa no configurado, sobe por evidência” (toggle default ON).**
   - **Onde configura:** `roles` já tem `reasoningLevel` no schema (`server.ts:135/526`), mas `review`/`plan-review` estão `inherit:true` e o servidor não liga isso ao tuple da chamada. Mudança: (a) `roles` ganha defaults explícitos pré-ajustados e deixa de usar `inherit:true` em review/plan-review; (b) `stages` aceita role string (compat) **ou** `{role, reasoningLevel?}` com override por stage — expondo cada etapa (`shape`, `plan`, `plan-review`, `worker`, `review`, `review-delta`, `verify`, `acceptance`) na config/UI do plugin com o reasoning level editável; (c) a resolução do tuple é `stage.reasoningLevel > role.reasoningLevel > lensDefault` e o nível resolvido/bypass fica gravado em `workflow_calls.resolved_reasoning_level` + motivo no artefato do run.
   - **Defaults pré-ajustados** (preservam o tuple que o baseline já provou útil e o que a pesquisa sustenta): planning/shape/plan/interface = medium; plan-review = medium; worker = medium (usuário pode subir para high; RuleLedger #3 justifica high em implementação, custo fica explícito na UI); review R1 = correctness high, standards medium, ui medium; review-delta = correctness medium, standards low, ui low; verify = low; acceptance (juiz do digest) = low. `plan-review`/`worker` continuam configuráveis por role/stage (o usuário que escolhe o default do projeto).
   - **Toggle `reasoningPolicy.adaptive` (default `true`, config:v1 + UI/CLI):** base de toda chamada é exatamente o nível configurado pelo usuário para aquele stage/role (o “começar baixo” é a configuração dele, não um low hardcoded). Escala **um degrau por vez** (`low→medium→high→max`, limitado por `maxReasoningLevel`, default `high`), com escopo **por tarefa + lens/stage** (não global/sticky), somente por evidência observada:
     - finding **verificado** (verifier confirmou) produzido por aquele lens/stage na rodada anterior;
     - **falha determinística** em comando de critério/teste/lint/tsc/build (exit≠0) após o último fix;
     - `acceptance.allMet:false` por critério `judged`/DoD (não por exit de comando, que já é prova);
     - bloqueio de `plan-lint`/plan-review (para planning/plan-review) ou finding bloqueante ainda aberto após 1 passe de fix.
     Não escala por finding refutado, ack/timeout ou prosa sem evidência; volta ao base quando a tarefa fecha ou a rodada fica limpa; `maxSteps` default 2 por tarefa/lens; toda escalada registra `{from,to,trigger,evidenceRef}` para auditoria. Toggle OFF = níveis estritamente estáticos (rollback trivial).
   - **Onde executa:** em `review-workflow.js` o `agent()` passa a receber tuple explícito por lens (`args.lensTuple`, 3 campos como a API exige); o servidor calcula o nível efetivo no início de cada call/rodada (e no worker/planning via stage binding), com helper de política testável. UI/CLI de settings do Orchestrate expõe roles/stages + toggle + `maxReasoningLevel`/`maxSteps` e mostra o nível base e escaladas no card do run.
   - **Resultado esperado:** reasoning de review ~2,6 M → ~0,9–1,2 M; a política adaptativa só adiciona custo em tarefas que disparam findings verificados/falhas (estimado +≤5% sobre os tokens de review do cenário esperado, já dentro da folga da tabela §4); outputs/wall de thinking caem proporcionalmente; labels/lenses continuam frescos e independentes (não são o worker).
5. **Contexto controlado por construção:** nenhuma opção `maxTurns` no workflow API (confirmado em authoring.md) → o corte de turnos vem de scope+digest+prompt (e do limite do schema/verify em lote), não de um campo inexistente. Se necessário, cap duro por evidência no runner (workflow `totalRunTimeoutMs` é global; não usar para isso). Medir turnos/lens no novo piloto e ajustar prompts.

**Onde:** `review-workflow.js` (prompts lens/verify, args digest, tuple por lens), `server.ts` (construção do digest antes de iniciar workflow; `reviewPrompt` config; schema/UI de roles, stages e `reasoningPolicy`; resolução do tuple + registro de escalada), `lib/verify.ts` (serialização digest), `lib/reasoning-policy.ts` (novo helper puro de regras), `skills/orchestrate/SKILL.md` (brief de lens/verify), config kv prompts.
**Verificar:** unit tests do resolver (`stage override > role > lens default`), dos gatilhos (verified finding, exit≠0, judged gap, plan-review block; não dispara em refutado/timeout), do reset/cap/maxSteps e do toggle OFF (nível sempre = configurado); A/B controlado em 3 tarefas pequenas (T2/T7/T1-like): mesmo commit, prompt baseline vs digest; comparar tokens/lens, turnos, tempo e **recall de findings** contra o registro de findings reais do baseline (contrato, a11y, `useLayoutEffect` deps) + taxa de falso-positivo após refutação. Critério de sucesso: ≥ baseline recall nos 3 tipos de finding com ≤50% tokens/lens e escaladas ≤2/tarefa.
**Riscos:** escopo muito estreito pode perder regressão cross-file (contrato) → correctness mantém diff do slice inteiro em R1; UI precisa de evidência renderizada, não só diff → digest inclui screenshots/DOM refs; reasoning baixo pode perder nuance → escalonamento por evidência + A/B; escalada pode subir custo em tarefas difíceis → cap `maxReasoningLevel`/`maxSteps` e registro auditável, toggle OFF para custo estritamente estático; verifier sem transcript pode precisar de contexto → digest inclui finding + arquivo + diff.
**Esforço:** M (helper de política + UI/config de roles/stages/toggle é S extra).

### Ponto 4 — Contexto e turnos da thread-mãe

**Mudança**
1. **Coalescer/“sem wake” notificações não acionáveis.** Em `server.ts:2582 notifyGoalOrigin` (14 call sites listados em §1.3), só acordar a origem em **estado acionável**: `awaiting_review` (humano precisa aprovar), `blocked`, `complete`, `failed`, `paused`. Transições `card started/running`, `worker finished`, `card retry`, `status progress` vão para um **digest pendente** e são entregues quando a origem já estiver acordada por outro motivo ou no fechamento (1 mensagem `Run <id>: ...`), não um turno LLM cada. Se o plugin SDK suportar nota de sistema sem iniciar turno, usar; se não, agrupar em ≤1 notificação por transição de estado de valor.
2. **Mensagem de notificação por referência:** texto curto (`Run <id>: card T4 awaiting_review — evidence: <path no thread-storage>, findings: 2`, sem colar relatórios/diffs no prompt). A mãe consulta `bb ... --json` sob demanda. Segue #10 (estado compacto + evidência endereçável).
3. **Prompt da origem: “não responda a notificações informativas; só aja se blocked/awaiting_review/complete”**, e instrução de escrever estado compacto ao fechar o plano (`$BB_THREAD_STORAGE/run-state.md`) para o caso de retomada/compaction. Não alterar `settings.json` do Pi nesta fase (compaction atual dispara ~256k; a mãe estava em 194 k e não deve crescer com 66 “Aguardo…”).

**Onde:** `server.ts` `notifyGoalOrigin` e call sites; `skills/orchestrate/SKILL.md` (briefing de origem/run); eventual helper de coalescing.
**Verificar:** para o próximo run: turnos LLM na thread de origem ≤15 (baseline 120) e 0 turnos sem ação humana enquanto o run anda; tokens da mãe ≤5 M (baseline 19,7 M); assert em teste: notificação de `card started` não chama `thread tell`/send; `blocked/awaiting_review` sempre chama.
**Riscos:** humano pode querer ver progresso → UI do Run/kanvas já mostra; `awaiting_review` e `blocked` continuam acordando; falha de entrega do digest final → incluir no `complete`; um estado “stuck” silencioso → watchdog do Orchestrate já existe (`maxResumeAttempts 2`).
**Esforço:** S.

### Ponto 5 — Worker T6 (33,6 M/214 turnos/2,2 h)

**Mudança**
1. **Brief de worker no `SKILL.md` + envelope de task:** time-box explícito (ex.: *orçamento: ≤60 turnos de assistente ou 45 min de wall; se estourar, pare e reporte `blocked` com evidência parcial e próximo passo*); 1 extensão permitida se houver progresso verificado (runner commands provando avanço), decidida pelo supervisor/humano.
2. **Reuso de evidência:** “rode build/test/render caros **no máximo uma vez depois da última mudança de código**; reusa a saída do runner (`card.verificationEvidence`) e do último digest; não re-renderize screenshots sem mudança de UI desde o último render; grave saídas longas em `$BB_THREAD_STORAGE/<run>/evidence/<nome>` e cite path+hash em vez de colar no contexto”.
3. **Loop guard:** “se o mesmo comando falhar 2× com o mesmo erro, pare e reporte `blocked` (com o erro e as hipóteses), não itere às cegas”; worker que termina sem produzir output é coberto pelo watchdog (`maxResumeAttempts 2`), mas a regra evita loops de 214 turnos.
4. **Ligação com P1/P3:** como o worker não precisa mais rodar a suíte para “provar” ao acceptance LLM (os comandos são do runner e vão no digest), some a maior fonte de reexecução/render do T6.

**Onde:** `skills/orchestrate/SKILL.md` (worker brief/definition of done), `server.ts:2700-2742` (texto de preparação do worker), opcionalmente `lib` budget advisory no card; sem necessidade de campo novo no workflow.
**Verificar:** replay T6-like: turnos próprios ≤120 e tokens ≤20 M (baseline 33,6 M/214); asserts: brief inclui orçamento, prompt de worker não pede suíte completa sem mudança; contagem de render ≤2 por task UI.
**Riscos:** task quase completa cortada pelo time-box → extensão por progresso verificado e estado `blocked` com evidência parcial (humano decide); worker “preguiçoso” que não roda testes → comandos do runner são a prova dos critérios, não a auto-declaração do worker; linter do plan garante `command` nos critérios.
**Esforço:** S–M (principalmente prompt/skill + teste de replay do envelope).

---

## 4. Dry-run de estimativa (mesmo run baseline e run típico)

### 4.1 Premissas explícitas

- Distribuições medidas nas sessões do baseline (§1). Não há dados de preço no gateway (`models.json cost=0`); tokens são a métrica primária.
- **Cenário conservador:** só P1 (acceptance determinístico) + P2 (cap ≤2 rodadas) + P4 parcial (−40%) + P5 (−10%); lenses/verify sem mudança de escopo.
- **Cenário esperado:** todos os pontos com os fatores médios: R1 lens −25% (digest+escopo+prompt), R2 lens −55% (delta-scope + digest), verify −40%, acceptance 0,2 M/chamada (juiz de digest, 1–3 turnos), reasoning de review ~−50% (output/reasoning), mãe −80%, workers −25%.
- **Cenário agressivo:** R1 lens −40%, R2 lens −70%, verify −60%, acceptance 0,15 M, R2 só para tarefas com finding verificado (5 de 7 rodadas R2 do baseline), mãe −92%, workers −35%.
- Wall decomposto: por run = `max(lens+verify em paralelo) + acceptance serial`; baseline 17,9 h de reviews (lens 7,2 + accept 9,7) + 6,2 h não-review (mãe 2,6, workers 3,25, planejamento 0,35) ≈ 23,6 h.
- Tokens de awareness/digest: acceptance juiz 0,2 M/run × 15 runs = 3,0 M (esperado); input novo, output e cacheRead do resto derivados da composição baseline (cr≈92,5% nos reviews; novo input escala com turnos; output ~2× reasoning).

### 4.2 Baseline vs cenários (mesmo run de 8 tarefas / 11 critérios)

| | Baseline medido | Conservador | Esperado | Agressivo |
|---|---:|---:|---:|---:|
| Tokens totais | **529,9 M** | ~227 M (−57%) | **~147 M (−72%)** | ~108 M (−80%) |
| cacheRead | 488,9 M | ~205 M | ~125,5 M | ~92 M |
| input novo | 35,4 M | ~22 M | ~19 M | ~14 M |
| output (inclui reasoning) | 4,29 M (3,02 reas.) | ~3,2 M | ~2,5 M (~1,2 reas.) | ~1,8 M |
| Turnos LLM (≈chamadas) | 5.279 | ~2.400 | **~1.530** | ~1.050 |
| Wall-clock | 23,6 h | ~9,9 h (−58%) | **~6,4 h (−73%)** | ~4,7 h (−80%) |
| Reviews — runs | 29 runs / 444,3 M / 17,9 h | 16 runs / 155,4 M / 5,0 h | 16 runs / 93,2 M / 3,1 h | 13 runs / 62 M / 2,0 h |
| Acceptance (total) | 222,4 M / 9,7 h | 3,0 M / 0,2 h | 3,0 M / 0,2 h | 2,0 M / 0,1 h |
| Lens+verify | 221,9 M / 7,2 h | 152,4 M / 4,8 h | 90,2 M / 2,9 h | 60 M / 1,9 h |
| Mãe | 19,7 M / 2,6 h | 11,8 M / 1,6 h | 3,9 M / 0,5 h | 1,6 M / 0,2 h |
| Workers | 62,7 M / 3,25 h | 56,4 M / 2,9 h | 47,0 M / 2,4 h | 40,8 M / 2,1 h |
| Planejamento | 3,3 M / 0,35 h | 3,3 M / 0,35 h | 3,3 M / 0,35 h | 3,3 M / 0,35 h |
| R1 (8 tarefas) | 130,9 M / 4,9 h | 130,9 M / 2,5 h | 54,3 M / 1,9 h | 42,4 M / 1,4 h |
| R2 | 141,9 M / 5,1 h | 141,9 M / 2,5 h | 35,9 M / 1,1 h | 17,1 M / 0,5 h |
| R≥3 | 171,5 M / 7,9 h | removido | removido | removido |

**De onde vem cada ponto (cenário esperado, Δ M):**

| Ponto | Economia esperada | Wall | Como |
|---|---:|---:|---|
| 1. Acceptance determinístico | −219,4 M | −9,5 h | 222,4 → 3,0 M; 29 chamadas LLM de 72 turnos → 15 juízos de ~2 turnos |
| 2. Cap ≤2 + localized real | −171,5 M (R≥3) + evita acceptance/full em ui-only | −7,9 h | 15 runs eliminados; T4 6→≤3, T6 6→≤3, T8 2 validações completas → 1 |
| 3. Lens/verify escopados + digest + reasoning | −98,7 M (dentro de R1+R2) | −1,9 h (lens wall 4,8→2,9) | R1 lens 62,7→47,0; R2 lens 71,1→32,0; verify 18,6→11,2; output/ reasoning ~−50% em review |
| 4. Notificações da mãe | −15,8 M | −2,1 h | 120→~24 turnos; 8,5 M→~1,5 M input novo |
| 5. Worker time-box + evidência | −15,7 M | −0,85 h | T6 33,6→~17 M; demais workers −20% |
| **Total** | **−382,6 M (−72%)** | **−17,2 h (−73%)** | |

> Interação: o acceptance determinístico (P1) é aplicado sobre as 15 rodadas que sobram do cap (P2); a economia “−219,4 M” de P1 refere-se ao cenário sem cap e é absorvida parcialmente pelo cap (os 102 M de acceptance em R≥3 deixam de existir por P2). O total da tabela não soma colunas literalmente; é a conta consolidada.

**Custo monetário (sensível ao gateway):** assumindo preço relativo `cacheRead = 0,1×input`, `input = 1×`, `output = 5×` (faixa típica Anthropic/OpenAI com cache; o gateway new-api não expõe preço), o índice ponderado cai 105,8 → ~44 (−58%): ex. a `$3/M input, $0,3/M cacheRead, $15/M output` → baseline ≈ US$317 (≈US$40/tarefa) → esperado ≈ US$133 (≈US$17/tarefa), ~2,4–3× mais barato; se o gateway cobrar cacheRead ao preço de input, a queda passa a −71%. **Sem tabela de preços do gateway, não afirmo dólares reais**; tokens/tempo são medidos.

### 4.3 Run típico (exemplo medido: T1+T2+T7 = 41,6 M de tarefas + ~3,4 M mãe/planejamento ≈ 45 M, ~3,4 h)

| | Baseline | Conservador | Esperado | Agressivo |
|---|---:|---:|---:|---:|
| Tokens | ~45 M | ~20 M (−56%) | ~12,5 M (−72%) | ~9 M (−80%) |
| Wall | ~3,4 h | ~1,4 h | ~0,9 h | ~0,7 h |
| Acceptance por run | 5–7 M | <0,4 M | <0,4 M | <0,3 M |

### 4.4 Quanto do quality gate permanece

- **R1 fresco por tarefa: 100% mantido** (correctness + standards + UI quando aplicável, verifier fresh, findings refutados). É a parte que produz o valor (achados reais: regressão de contrato, a11y, `useLayoutEffect` deps; 103/103 testes; 11 critérios verificados; commits rastreáveis).
- Acceptance: critérios com `command` passam a ser **provados por exit code/hash** (mais forte que LLM reexecutando), critérios `judged` e DoD subjetivo continuam com juiz fresco independente lendo digest observado. Cobertura permanece 11/11 critérios + DoD.
- O que sai é **repetição redundante**: 50,1% do orçamento de review (acceptance) e 38,6% (rodadas ≥3 sem finding novo), mais inferência de baixo valor (reasoning high em lens de UI/standards e em re-revisão delta). Fração restante do gate ≈ 93,2 M de 444,3 M (21%) para o mesmo conjunto de provas e mais rodadas úteis por token.

---

## 5. “10–100× melhor” vs prompt comum + agente — e vale investir?

**O que o Orchestrate preserva (valor):**
- **Critérios executáveis e auditáveis:** 11/11 critérios provados por comando determinístico do runner, 103/103 testes, evidência com exit code e hash — um prompt comum + agente entrega narrativa auto-declarada, não prova verificável independentemente.
- **Revisão independente fresca real:** lenses separados (correctness/standards/UI) e verifier de refutação acharam defeitos que o worker não viu (contrato, a11y, hook deps). O baseline mediu 29 rodadas e 444 M — caro, mas o produto dessa revisão está no diff entregue. O plano mantém 100% do R1 e o delta de re-revisão, removendo apenas a repetição (que não gerou finding).
- **Planejamento barato com ROI alto:** shape+plan+plan-review gastou só 3,3 M/0,35 h e gerou 11 critérios, 8 slices, plano aprovado — custo desprezível perto do valor (0,6% do run).
- **Ownership e slices:** 8 tarefas com kanvas/runs/commits rastreáveis e ownership por slice; o `Run` auditável (workflow history com call-level) é diferencial que single-agent não tem.
- **Argumento 10–100×:** não é “10–100× mais tokens”; é 10–100× menos risco de entrega não conforme: sem gate, o custo de um único defeito de contrato/a11y/hook que escapa (retrabalho, incidente, revisão humana + CI) domina o custo total de inferência economizado. Com o plano, o gate custa ~18,4 M tokens/tarefa (vs 66 M) e ~0,8 h/tarefa (vs 2,9 h), ou seja **~1–3× o custo provável de um single-agent** (~5–15 M/tarefa) para ter verificação independente determinística. Contra Anthropic #11: multiagente só se paga se a tarefa vale os tokens extras; aqui, depois do plano, o extra é pequeno e a tarefa (mudança de código com contrato/a11y) vale.

**Honestidade crítica:** não temos A/B medido single-agent vs Orchestrate neste repo (nada no DB mede “defeitos que escapariam”). Antes de afirmar 10–100× como resultado, rodar um piloto barato (§6, Fase 2): 3 tarefas (uma UI, uma contrato, uma lógica) em (a) single prompt+agente e (b) Orchestrate otimizado lite/full; medir defeitos encontrados depois (E2E/regressão/humano), critérios provados, tokens, wall. Se o gate não achar nada que o single agent também não ache e os critérios já estiverem cobertos por CI, migrar para `lite` (1 shape-plan + 1 worker + review em lote) para tarefas simples — isso é a alavanca de valor, não cortar o gate por padrão.

**Vale investir?** Sim, com os 5 pontos: 530 M/23,6 h → ~147 M/6,4 h (esperado), mantendo 100% do R1 e trocando acceptance caro por prova determinística; o pior caso conservador já devolve 2,3× tokens e 2,4× tempo; o custo de implementação é ~1 dev-week (3 M + 2 S–M + S–M + S + S–M) mais 1 semana de observação. Alternativa (não fazer nada) perpetuou 74% do wall em revisão repetida e uma thread-mãe queimando 21% de todo input novo só com “Aguardo…”.

---

## 6. Rollout seguro (sem quebrar o 0.13.2 em uso)

- **Regra de ouro:** o run baseline em `0.13.2` já copiou o `review-workflow.js` (hash `0f3e8247…`) no início; mudanças de código só valem para runs novos. **Não recarregar o plugin com o run aberto.** Não editar `plugin_kv` (prompts/roles) enquanto a thread baseline estiver rodando: os prompts do KV são lidos pelas chamadas vivas (o `config:v1` tem `reviewAcceptancePrompt`, `reviewUiPrompt` etc.) — alterar agora pode virar o comportamento no meio do voo. Aplicar config só após o fechamento do run baseline (ou em janela combinada).
- **Fase 0 (sem código, pós-baseline; reversível):** ajustar prompts por KV (`reviewAcceptancePrompt`: “não execute o DoD inteiro; julgue só critérios judged a partir do digest” — ganho parcial até o digest existir); fixar roles/stages em tuples explícitos com os defaults pré-ajustados da tabela P3 (tirar `inherit:true` de review/plan-review); ligar `reasoningPolicy`: `{adaptive:true, maxReasoningLevel:"high", maxSteps:2, triggers:{verifiedFinding:true,deterministicFailure:true,judgedGap:true,planBlocking:true}}` (config:v1; se o helper de política ainda não existir no código, este passo espera a Fase 1); `worker` default medium e editável para high; `workflows` config: **não** mexer em `maxActiveRuns`/`maxConcurrentAgents` (não são gargalo; paralelismo extra só aumenta cache miss e fan-out) — manter `totalRunTimeoutMs`, `maxAgentCalls`; opcional `maxResumeAttempts: 2` já ok.
- **Fase 1 (código, release 0.14.0; compat):**
  - P1 + P2 no mesmo PR/feature (acceptance digest + cap/estado do card + `orchestrate_run_review` aceitando `criteriaProof` opcional); args novos **opcionais** com defaults antigos para runs existentes.
  - P3 em PR seguinte (workflow args `evidence`, `scopeFiles`, `lensTuple`; prompts por lens; UI/CLI de roles/stages + toggle `reasoningPolicy` com defaults pré-ajustados e mostrando escaladas). Teste A/B das 3 tarefas antes de ligar por default; migração de KV adiciona defaults sem sobrescrever valores já escolhidos pelo usuário.
  - P4 (coalescing de notificações) independente, S; medir turnos da origem.
  - P5 (brief/time-box) por último, texto de skill + replay.
  - Testes: unit do workflow (mock agent), state machine do cap, fixture de replay do baseline (golden numbers), e um dry-run com `bb workflows` em cópia/worktree descartável (`~/tmp/`), sem tocar no run vivo.
  - Observabilidade antes/depois: turnos por tipo de call, tokens por agente, acceptance turns, rodadas/tarefa, wall; comparar no DB.
- **Fase 2 (depois de medir):** piloto de valor (single-agent vs Orchestrate otimizado); roteamento para modelo mais barato em standards/ui/verify se o gateway tiver um tier com catálogo de reasoning conhecido (senão pular); eventual `lite` default para tarefas sem UI/contrato.
- **Rollback:** cada alavanca atrás de config/flag (`reviewMode: "full" | "digest"`, `roundCap`); KV restaura prompts antigos; nenhuma migração destrutiva no DB; o artefato de revisão fica no thread-storage.

---

## 7. O que NÃO vale a pena (descartar)

1. **Remover a revisão fresca R1 / trocar por auto-review do worker ou “juiz só LLM”.** É o valor do produto e a pesquisa mostra overcorrection/judge bias (#7, #8) e falsificação independente (#5). Perderia os achados reais que justificam o investimento.
2. **Baixar reasoning do worker/planejamento.** RuleLedger #3 (200 runs): medium→high +0,234 em implementação. Cortar só lenses/verify/acceptance.
3. **Adicionar mais lenses/agentes por padrão.** #11/#12: multiagente custa ~15×, 5 de 6 MAS ficam atrás de single-agent; mais agentes sem escopo repetiriam o problema atual. Exceção condicional (ex.: security lens só para auth/pagamento) — depois de medir.
4. **Roteamento preditivo caro-modelo por PR.** #14 mostra que prever “PR fácil” é quase aleatório; usar tier fixo por tipo de lens e validar.
5. **Mexer em `maxActiveRuns`/`maxConcurrentAgents` ou criar mais paralelismo para “esconder” latência.** O wall é o acceptance serial; paralelismo extra aumenta fan-out/cache miss.
6. **Ajustar compaction global do Pi / desligar `pi-cache-optimizer`.** Sem evidência de ganho; a solução da mãe é não acordá-la. Compaction agressiva é lossy (#10 aponta estado+evidência, não sumário recursivo).
7. **Resumir evidência com um agente LLM entre worker→lens.** Handoff tax (#13) e custo extra; usar digest determinístico com hashes/tails.
8. **CacheRead barato como desculpa para manter 72 turnos.** É 92,5% dos tokens mas o custo real (output, reasoning, wall serial) está nos turnos e na duração; corte de turnos é o que devolve tempo e libera o humano.

---

## 8. Fontes principais

- OpenAI, *Prompt Caching* — https://developers.openai.com/api/docs/guides/prompt-caching (2026; desconto até 95%, cache por prefixo, sessão não garante hit).
- Google AI Studio, *Context caching* — https://aistudio.google.com/docs/caching (2026; cache 5%/95% off).
- Anthropic, *Prompt caching* — https://platform.claude.com/docs/en/build-with-claude/prompt-caching (2026; leitura 0,1×, escrita 1,25×).
- Vals AI, *How Much Does Reasoning Effort Affect Score and Cost?* — https://www.vals.ai/research/reasoning-effort (03/11/2026).
- Sun et al., *What Effort Level Should I Choose? On the Economics of Reasoning Effort in LLM Agents* — arXiv:2610.34491 (25/10/2026).
- Owada, *RuleLedger v3: Measuring Reasoning Effort in LLM Software Engineering* — https://www.adamowada.com/whitepapers/ruleledger-v3-white-paper.pdf (17/06/2026).
- Li et al., *OpenCodeReview: Determinism over Non-Determinism for Cost-Effective Agent-Based Code Review* — arXiv:2608.09290 (10/08/2026; 2,17× SEM-F1, 5–15× menos tokens em 200 PRs).
- Saad et al., *Does Training-Free Delegation Improve Cost Efficiency in Multi-Agent Software Engineering Systems?* — arXiv:2612.02273 (01/12/2026; code review −44,8–82,6% custo).
- Wahi, *LLM-as-a-Judge Is Not an Oracle* — arXiv:2609.02246 (02/09/2026).
- Jin & Chen, *Are LLMs reliable code reviewers? Systematic overcorrection in requirement conformance judgement* — Automated Software Engineering, https://link.springer.com/article/10.1007/s10515-026-00638-5 (26/06/2026).
- Calì, *Reviewing the reviewers (I)* — Zenodo 24837581, https://zenodo.org/records/24837581 (04/12/2026; estudo de caso único, não randomizado).
- Zheng et al., *Semantic Context Handoff with On-Demand Evidence for Long-Horizon Agents* — arXiv:2611.24357 (18/11/2026; 43% menos tokens, 41% menos wall, 86,9% Pass@1).
- Anthropic, *How we built our multi-agent research system* — https://www.anthropic.com/research/multi-agent-research-system (13/06/2025; multiagente ~15× tokens de chat, token usage explica 80% da variância).
- *Do More Agents Help? Evaluating Accuracy and Cost in LLM Multi-Agent Workflows* — arXiv:2606.05670 (04/06/2026).
- *Single-Agent LLMs Outperform Multi-Agent Systems on Multi-Hop Reasoning Under Equal Thinking Token Budgets* — arXiv:2604.02460 (02/04/2026).
- *Attention Tax, Handoff Tax* — arXiv:2610.06069 (05/10/2026).
- *Knowing When a Cheap Model Is Enough* — SPLASH 2026, doi:10.1145/3837729.3839585 (01/10/2026).
- *Subagents vs Agent Skills* — arXiv:2609.09233 (07/09/2026; subagentes com contexto fresco superam carregar skills no contexto principal).
- Preprint observacional *CodeHealth Predicts the Token Cost of Agentic Code Review* — arXiv:2610.21914 (15/10/2026; evidência fraca, sem peer review).

## 9. Suposições e limites

- Métricas de tokens vêm das sessões `provider-pi/.../pi_*.jsonl` (`message.usage`/`assistant`) agregadas por sessão de cada `workflow_calls.child_thread_id` via `events.provider_thread_id`; podem diferir ±1–2% dos números da auditoria (444,3 vs 438,9 M em reviews) por atribuição/arredondamento. Não verifiquei o conteúdo interno de cada lens além das métricas.
- O custo monetário é calculado apenas como índice relativo (0,1×/1×/5×) porque `models.json` tem `cost=0` e o gateway new-api não expõe preço neste host; a conclusão de eficiência não depende da tabela de preços, mas o “$” é ilustrativo.
- Premissas de redução por alavanca (percentuais de P3/P4/P5) são estimativas fundamentadas nas distribuições medidas (turnos, tokens por tipo, duração) e nas fontes citadas, não medições de um run novo; o cenário conservador isola o que é determinístico (P1+P2).
- Não há A/B single-agent neste repo; o argumento de 10–100× é qualitativo/estrutural (prova determinística, revisão independente, ownership) e deve ser confirmado no piloto da Fase 2.
- Escopo respeitado: nenhuma alteração de código/config/`~/.bb`/`~/.pi`; a única escrita deste trabalho é este arquivo.
