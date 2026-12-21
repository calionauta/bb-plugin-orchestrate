# Plano — Tabela de cenários de regra no limite público (lean/universal)

**Status:** rejeitado como default após POC ([orchestrate-rule-scenarios-poc.md](orchestrate-rule-scenarios-poc.md)) — mesma confiabilidade, +8,5% tokens e +12,4% tempo; manter arquivado para reavaliar só com falha comprovada do baseline.
**Objetivo:** transformar regras de negócio em cenários observáveis `dado → ação → resultado` no limite público, usados como critérios de aceitação e testes, sem novo schema, motor, dependência ou chamada de LLM.

## Decisão de design

- **Sem campo novo no `RunPlan`:** cada cenário é um critério existente (`criterion` em formato compacto `R<id>: Given …, When …, Then …`; `verify` no limite público; `command` opcional). Assim o cenário já entra automaticamente em `runTaskBrief`, workflow args, digest, acceptance, review e plan review.
- **Um comando por tabela:** linhas da mesma regra compartilham o mesmo `command` (teste table-driven no runner já existente); `taskCommands` deduplica, então continua uma execução só.
- **Sem red-gate novo:** a prova red continua instrucional; para bugfix, exigir observar a linha falhando pela assertion esperada antes da correção. Controle negativo (quebrar a regra e ver o teste falhar) só é recomendado manualmente para regra crítica.
- **Genérico por construção:** o limite é API/RPC/CLI/HTTP/UI/arquivo/estado observável; o comando pode ser qualquer runner da linguagem do repo. Sem imports de framework, AST ou ferramenta formal.

## Quando usar

Só quando a mudança toca regra/política/decisão: preço/desconto, permissão/eligibilidade, validação, transição de estado, fila/retry/idempotência, quota, parsing/serialização com semântica de negócio.

Não usar para refactor interno, estilo, UI sem regra, docs, config ou infra. Não duplicar critérios/testes já existentes.

## Formato e orçamento

```text
R1 — desconto acima de $100
- C4 (positivo): dado total 100.00 com cupom, então total cobrado = 100.00 (sem desconto)
- C5 (limite): dado total 100.01, então cobrado = 90.01
- C6 (negativo): dado cupom inválido, então total inalterado + erro observável
verify: chamar o endpoint/CLI/UI público e conferir total/estado; command: teste table-driven da regra
```

- Só classes de equivalência que decidem a regra: positivo, negativo/negado, borda/arredondamento e transição; sem produto cartesiano.
- Máximo prático: ~5 linhas por regra e ~8 por task; as linhas viram critérios existentes e compartilham comando quando possível.
- Resultado de teste deve dizer `R1 esperado 100.00, obtido 90.00` — diagnóstico barato para o worker corrigir sem rodada extra.
- Origem da expectativa: pedido, doc, contrato ou resposta humana; nunca derivar a expectativa da implementação proposta.

## Mudanças por arquivo (fase 1 — prompt-only)

1. `lib/config.ts`: frases curtas em `DEFAULT_SHAPE_PROMPT` (criteria), `DEFAULT_PLAN_PROMPT` (task description/constraints), `DEFAULT_PLAN_CRITIQUE_PROMPT`, `DEFAULT_LITE_PLAN_PROMPT` e `DEFAULT_PLAN_REVIEW_PROMPT` para gerar/revisar/rastrear tabelas de regra no limite público. Sem etapa ou agente novo.
2. `skills/orchestrate/SKILL.md`: mesmas regras no passo de shape/plan e no fallback manual; referenciar o formato como critérios, não seção extra.
3. `server.ts` (`runTaskBrief`): uma frase: cada linha de cenário é caso de teste, sem mock do próprio sujeito; falha deve mostrar regra/esperado/obtido. Já é incluído em retry e review fresco, sem duplicar prompt.
4. `skills/orchestrate/references/review-workflow.js`: regra de bloqueio já cobre prova falsa; acrescentar no máximo a frase de que expectativa deve vir do pedido/doc e teste deve tocar o limite público (sem novo campo no schema de review).
5. `skills/orchestrate/references/plan-lint.sh`: sem mudança se não houver sintaxe estruturada; não introduzir parser frágil.

## Riscos e mitigação

- **Bloat de critérios/prompt:** limitar por regra/task, compartilhar comando, frases curtas; não repetir tabela na descrição da task além dos critérios.
- **Testes lentos/repetidos:** um comando table-driven por regra; runner já deduplica; usar o menor suite/script de interseção.
- **Falso rigor:** esperar de fonte externa e revisar bordas no plan review; o review de correção continua julgando se o mock/teste prova a regra.
- **Over-trigger:** só regra de negócio; tarefas sem regra mantêm o fluxo atual.

## Validação/POC (antes de fechar)

Usar 2–3 tarefas-fixture (ex.: desconto `>100` vs `>=100`, permissão negada, transição de estado) com o prompt atual como baseline:

- Detectar o defeito de borda que um critério feliz não pega (ex.: total 100.00 cobrando desconto errado).
- Custo: zero chamada/degrau novo; overhead de prompt ≤ ~300 tokens por task afetada; comandos do runner iguais ou +1 por tabela (deduplicado).
- Saída de falha contém regra/esperado/obtido; plan review rejeita tabela que não cubra ramo negativo/limite ou que só espelhe implementação.
- Tarefa sem regra não ganha tabela nem linhas extras; `tsc --noEmit` e suíte atual continuam verdes; testes novos nas prompts/digest se necessário.

Só considerar fase 2 (campo estruturado/verificação automática de cobertura de linhas) se o POC mostrar que texto livre em critérios falha em consistência; não fazer agora.
