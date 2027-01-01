# Grill opt-in e gate de perguntas via AskUserQuestion — plano

**Status:** proposta refinada. Nada implementado.

## Decisão de UI: zero UI própria de pergunta

- Todo grill e todo gate `questions` viram interação de thread via `AskUserQuestion` (plugin `ask-user-question` do bb). Nada de formulário paralelo no dialog do Goal.
- **Resolução do question host (regra única, para grill e `questions`):** prefere a **thread que iniciou o processo** — `session.origin.threadId` para thread-origin Run e `goal.originThreadId` para board Goal criado por tool/CLI numa thread — quando ela existe e está usável (não arquivada/deletada); **senão** cai para o coordinator thread do projeto (infra existente `startCoordinator`, criado/reusado sob demanda). Só board Goal criado sem thread (New goal dialog) cai direto no coordinator. O host escolhido é persistido (`GrillState.threadId` / `session.questionHostThreadId`).
- **Thread-origin Run:** a thread originária é o question host; o agente do `/orchestrate` pergunta via `AskUserQuestion`.
- **Board Goal:** o host escolhido (origin thread quando usável, coordinator como fallback) recebe o prompt de grill/questions. O dialog de Goal só mostra estado de espera + link para a thread host e resumo somente-leitura das respostas.
- `QuestionsGate` (formulário texto-livre em `components/planning-panel.tsx:276`) é removido para o gate `questions`. `first-reaction` e `interface-pick` continuam no dialog (preview de wireframe/mermaid e seleção; fora do escopo).

## Escopo

### 1. Flag `grill` (opt-in, default off)

- `orchestrate_run`, `goal_create`/`orchestrate_goal`, CLI `--grill` e toggle "Grill first" no dialog de Goal.
- Persistido como `GoalRecord.grill?: GrillState` (`status: waiting|answered|failed`, `threadId`, `deadlineAt`, `rounds: [{ index, answers: [{ id, question, answer }] }]`, `error?`); `GoalRecord` é compartilhado por Run/Goal.
- **Thread-origin:** `skills/orchestrate/SKILL.md` passo 0.5, depois de criar o Run e antes de `orchestrate_planning_start`: se `run.grill`, roda até 2 rounds de frontier via `AskUserQuestion` (≤10 perguntas/round, 2–4 opções + "Other", recomendada em primeiro com `(Recommended)`), fatos lidos read-only do repo, só decisões ao humano; coleta as respostas e passa `grill` em `orchestrate_planning_start`.
- **Board Goal:** com `grill: true`, `createGoal` não dispara planner ainda; grava `grill: { status: "waiting" }`, resolve o question host pela regra acima e envia prompt delimitado (objective/doneWhen/limits/planInput + regras do grill + não propor cards/Goals). O host pergunta via `AskUserQuestion` e grava com `orchestrate_goal_grill_record({ goalId, status, rounds?, error? })` (aceito só do question host do Goal; `status: "answered"` exige rounds, `status: "failed"` exige error). Ao gravar `answered`, o plugin segue o caminho normal de planning com o grill no registro.
- **Gate central do grill (não só no create):** todo caminho de início de planning — `spawnGoalPlanner`, `startNextQueuedGoal`, `spawnStructuredGoalPlanning`, aprovação de proposta/check-in auto-create/retry — verifica `goal.grill?.status === "waiting"`: não inicia planning e mantém o Goal queued/waiting. Só depois de `answered` o fluxo normal de fila/planner é acionado. Cobre o board Goal default `startMode: "queue"` e o caso de a fila abrir quando outro Goal termina setup.
- **Falha/timeout do grill:** o server registra watcher do question host (deadline `deadlineAt` baseado no timeout do `AskUserQuestion`, e verificação de thread settled/archived/deleted) que marca `grill.status = "failed"`, deixa o Goal `blocked` com o motivo, limpa/destroi o vínculo do host e não inicia planning. O retry (`goal-retry-blocked`/retry do Goal em grill) re-arma `waiting`, re-resolve o host e reenvia o prompt. Thread-origin: erro/timeout do `AskUserQuestion` reporta bloqueado, sem iniciar planning em silêncio.

### 2. Decisões do grill chegam a TODOS os planejadores

O bloco `"Settled human decisions (grill)"` (renderizado de `args.grill`/`goal.grill`) entra em todos os caminhos, não só nos stages estruturados:

- `lib/planning.ts`: `session.grill` e `grill` nos args de `shape`, `plan`, `lite-plan` **e `one-shot`**.
- `skills/orchestrate/references/shape-workflow.js`, `plan-workflow.js` (planejador e critic), `lite-plan-workflow.js`, `one-shot-plan-workflow.js`: cada prompt renderiza o bloco a partir de `args.grill` (os scripts montam o prompt por whitelist de args; só passar no descriptor não basta).
- `server.ts`: `spawnStructuredGoalPlanning` passa `grill: goal.grill` em `startPlanningSession` e nos `inputs` de `revise`; `goalPlannerPrompt` (`server.ts:8101`) anexa o mesmo bloco — cobre board Goals one-shot (default `DEFAULT_GOAL_PLANNING_MODE = "one-shot"`, `spawnGoalPlanner` via `spawnRole`).
- `runPlanFromSession`: preserva o registro do grill (session/receipt); `session.answers` não é semeado.

### 3. Migrar o gate `questions` (sem legado)

- **Schema estruturado de pergunta** (`PlanningQuestion`): `{ id, question, options: [{ label, description?, preview? }], recommended?: string, multiSelect?: boolean }` — 2–4 opções; texto livre continua via "Other" do `AskUserQuestion`; até 10 perguntas por rodada. `questions` passa a ser array de objetos em `lib/planning.ts`, `lib/planning-view.ts`, nos schemas de saída dos workflows (`shape-workflow.js`, `plan-workflow.js`, `lite-plan-workflow.js`) e nos prompts default (`DEFAULT_SHAPE_PROMPT`, `DEFAULT_LITE_PLAN_PROMPT` e prompts de plano/critique em `lib/config.ts` / `references`).
- **Normalização/back-compat de dados:** perguntas string já persistidas ou de prompt customizado viram `{ question, options: [] }`; o question host deriva 2–4 opções concretas (com recomendada) antes de chamar `AskUserQuestion`. Não sobra formulário texto-livre.
- **Thread-origin:** `SKILL.md` passo 4 atualizado para chamar `AskUserQuestion` com as opções estruturadas (recomendada primeiro) e devolver `{ id, question, answer }` em `orchestrate_planning_answer_questions`.
- **Board-origin:** quando a sessão board entra no gate `questions` (`PlanningRunner` ganha um callback `onWaiting`/`onGate`), o server resolve o question host pela mesma regra (origin thread do Goal se usável, senão coordinator), grava `session.questionHostThreadId` e envia prompt com `sessionId`, `generation`, `version` e as perguntas estruturadas. O host chama `AskUserQuestion` e depois `orchestrate_planning_answer_questions({ sessionId, generation, version, answers })`. `planningToolAction`/`planning-interactions` autorizam respostas do question host para sessão board (thread-origin continua só na origin thread). O runner continua para interface/lint normalmente.
- **Falha/timeout do gate `questions` board:** mesmo watcher/deadline do grill; se o host falhar, expirar ou a thread cair, a sessão de planning falha com erro explícito (`questions_host_failed: <reason>`) e o Goal fica `blocked` com o motivo, sem avançar para interface/lint; retry re-arma o gate e reenvia ao host.
- **UI:** remover `QuestionsGate` de `components/planning-panel.tsx` (e os helpers de resposta livre); o dialog renderiza apenas "aguardando resposta em <thread host>" + link e histórico somente-leitura das respostas. Atualizar `planningGateLabel` (`lib/planning-view.ts`), o dialog compartilhado (`components/goal-ui.tsx`) e goal/run bars (`components/run-surface.tsx`) para: thread-origin apontar para a origin thread; board apontar para o host resolvido (origin thread ou coordinator); nenhum CTA "Answer ..." quando não há formulário inline. O RPC `planning_answer_questions` permanece para tools/channels, não para formulário do dialog.

## Fora de escopo

- Migrar `first-reaction` e `interface-pick` do dialog para `AskUserQuestion` (dependem de wireframe/mermaid/preview/seleção).
- Renderizar as respostas do grill no markdown do plano; ficam em `planning_get`/session/Goal/receipt.

## Arquivos que o plano toca

| Arquivo | Mudança |
|---|---|
| `lib/goal.ts` | `GrillState` (waiting/answered/failed, threadId, deadlineAt, error) e campo `grill` no `GoalRecord`. |
| `lib/planning.ts` | tipo `PlanningQuestion` estruturado + normalização de strings; `grill` em `PlanningSession`/`PlanningStartInput`; `grill` nos args de `shape`/`plan`/`lite-plan`/`one-shot`; receipt `grill`; `questionHostThreadId`; callback `onWaiting` no runner. |
| `lib/planning-view.ts` | itens de pergunta com opções/recomendada/preview; remove shape texto-livre; `planningGateLabel`/copy com host (origin thread vs coordinator) e sem CTA "Answer". |
| `lib/planning-interactions.ts` | autorização do question host (board: origin thread usável ou coordinator) além da origin thread. |
| `lib/config.ts` | prompts default de shape/lite/plan/critique com schema de pergunta estruturada (2–4 opções, recomendada). |
| `server.ts` | `grill` em `orchestrate_run`/`goal_create`/`orchestrate_goal`/CLI e em `orchestrate_planning_start`/RPC; `grill` no `GoalRecord`/view; resolução do question host (origin thread usável → coordinator fallback) para grill e gate `questions`; prompt de grill/questions ao host; `orchestrate_goal_grill_record` com answered/failed; gate central `grill.status === "waiting"` em `spawnGoalPlanner`/`startNextQueuedGoal`/`spawnStructuredGoalPlanning` e demais start paths; watcher de deadline/thread settled/archived → failed/blocked; retry re-arma; bloco grill em `goalPlannerPrompt`; `grill` em `spawnStructuredGoalPlanning` (`start`/`revise`); hook `onWaiting` → host para gate `questions` board; autorização do question host; `one-shot` args. |
| `skills/orchestrate/SKILL.md` | passo 0.5 (grill antes do `planning_start`) e passo 4 (perguntas estruturadas via `AskUserQuestion`). |
| `skills/orchestrate/references/plugin.md` | documentar `grill`, question host (origin thread → coordinator fallback) e schema de pergunta. |
| `skills/orchestrate/references/shape-workflow.js` | renderiza bloco grill; schema/output de `questions` estruturado; fallback prompt atualizado. |
| `skills/orchestrate/references/plan-workflow.js` | renderiza bloco grill no planejador e no critic; schema estruturado de `questions`. |
| `skills/orchestrate/references/lite-plan-workflow.js` | renderiza bloco grill; schema de `questions` estruturado; fallback prompt atualizado. |
| `skills/orchestrate/references/one-shot-plan-workflow.js` | renderiza bloco grill no prompt one-shot. |
| `components/goal-ui.tsx` | toggle "Grill first"; estado de espera do grill/questions com link para a thread host (origin thread ou coordinator); dialog compartilhado com thread Run; remove auto-open por "Answer ...". |
| `components/planning-panel.tsx` | remove `QuestionsGate`; gate `questions` mostra espera + link/resumo somente-leitura. |
| `components/run-surface.tsx` | labels/actions do gate `questions` apontando para a thread host, sem CTA de resposta inline. |
| `test/planning.test.mjs` | grill persistido/validado e presente nos args de shape/plan/lite/one-shot; schema estruturado de perguntas + normalização de string; receipts; `grill` em `start`/`revise` estruturado. |
| `test/planning-view.test.mjs` | itens estruturados (options/recommended/preview); labels board vs thread-origin com host correto e sem CTA "Answer". |
| `test/planning-interactions.test.mjs` | answer aceito do question host board (origin thread ou coordinator), rejeitado de outra thread; origin-thread guard preservado. |
| `test/goal.test.mjs` / `test/run.test.mjs` | `grill` na criação/estado; queued Goal + grill não inicia planning quando a fila abre; resolução do host (origin thread usável → coordinator fallback); falha/timeout/retry do grill e do gate questions; propagação para planner one-shot/structured. |

## Verificação

```sh
npm run typecheck
node --test test/planning.test.mjs test/planning-view.test.mjs test/planning-interactions.test.mjs test/goal.test.mjs test/run.test.mjs
npm test
```

Riscos: `AskUserQuestion` bloqueia a thread host (timeout padrão 30 min); o watcher de deadline/thread settled precisa cobrir os dois gates (grill e `questions` board) sem deixar sessão/Goal preso em waiting; prompts default e scripts de referência precisam ficar em sincronia para não divergir o schema de pergunta.
