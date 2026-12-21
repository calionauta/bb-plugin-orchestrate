// Persistent cross-run capability ledger: observed outcomes per task kind/stage/role/model.
// Informational only — routing never changes automatically from these numbers.

export type LedgerEntry = {
  kind: string;
  stage: string;
  role: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  passes: number;
  failures: number;
  rejections: number;
  escalations: number;
  totalMs: number;
  lastAt: number;
};

export type LedgerSummary = LedgerEntry & { attempts: number; passRate: number; avgMs: number };

export type LedgerAssignment = Pick<
  LedgerEntry,
  "kind" | "stage" | "role" | "providerId" | "model" | "reasoningLevel"
>;

const MAX_LEDGER_ENTRIES = 200;

const clip = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

export function ledgerKey(entry: LedgerAssignment): string {
  return [entry.kind, entry.stage, entry.role, entry.providerId, entry.model, entry.reasoningLevel].join("|");
}

function normalizeEntry(item: Record<string, unknown>): LedgerEntry | null {
  const entry: LedgerEntry = {
    kind: normalizeKind(item.kind),
    stage: clip(item.stage, 64),
    role: clip(item.role, 64),
    providerId: clip(item.providerId, 128),
    model: clip(item.model, 200),
    reasoningLevel: clip(item.reasoningLevel, 32),
    passes: count(item.passes),
    failures: count(item.failures),
    rejections: count(item.rejections),
    escalations: count(item.escalations),
    totalMs: count(item.totalMs),
    lastAt: count(item.lastAt),
  };
  return entry.stage === "" || entry.role === "" ? null : entry;
}

function normalizeKind(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().slice(0, 32);
}

export function normalizeLedger(raw: unknown): Record<string, LedgerEntry> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const merged: Record<string, LedgerEntry> = {};
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const entry = normalizeEntry(value as Record<string, unknown>);
    if (entry === null) continue;
    const key = ledgerKey(entry);
    const existing = merged[key];
    if (existing === undefined) {
      merged[key] = entry;
    } else {
      // Two raw keys can normalize to the same identity; merge counters rather than losing samples.
      merged[key] = {
        ...existing,
        passes: existing.passes + entry.passes,
        failures: existing.failures + entry.failures,
        rejections: existing.rejections + entry.rejections,
        escalations: existing.escalations + entry.escalations,
        totalMs: existing.totalMs + entry.totalMs,
        lastAt: Math.max(existing.lastAt, entry.lastAt),
      };
    }
  }
  return Object.fromEntries(
    Object.entries(merged)
      .sort(([, a], [, b]) => b.lastAt - a.lastAt)
      .slice(0, MAX_LEDGER_ENTRIES),
  );
}

function emptyEntry(assignment: LedgerAssignment, now: number): LedgerEntry {
  return {
    kind: normalizeKind(assignment.kind),
    stage: clip(assignment.stage, 64),
    role: clip(assignment.role, 64),
    providerId: clip(assignment.providerId, 128),
    model: clip(assignment.model, 200),
    reasoningLevel: clip(assignment.reasoningLevel, 32),
    passes: 0,
    failures: 0,
    rejections: 0,
    escalations: 0,
    totalMs: 0,
    lastAt: now,
  };
}

export function ledgerRecord(
  ledger: Record<string, LedgerEntry>,
  outcome: LedgerAssignment & {
    ok: boolean;
    durationMs?: number;
    escalated?: boolean;
    at?: number;
  },
): Record<string, LedgerEntry> {
  const now = outcome.at ?? Date.now();
  const normalized = normalizeLedger(ledger);
  const fresh = emptyEntry(outcome, now);
  const key = ledgerKey(fresh);
  const entry = normalized[key] ?? fresh;
  normalized[key] = {
    ...entry,
    passes: entry.passes + (outcome.ok ? 1 : 0),
    failures: entry.failures + (outcome.ok ? 0 : 1),
    escalations: entry.escalations + (outcome.escalated === true ? 1 : 0),
    totalMs: entry.totalMs + Math.max(0, Math.floor(outcome.durationMs ?? 0)),
    lastAt: now,
  };
  return normalizeLedger(normalized);
}

/** A human rejection at review, recorded separately so verified passes stay truthful. */
export function ledgerReject(
  ledger: Record<string, LedgerEntry>,
  assignment: LedgerAssignment,
  at = Date.now(),
): Record<string, LedgerEntry> {
  const normalized = normalizeLedger(ledger);
  const fresh = emptyEntry(assignment, at);
  const key = ledgerKey(fresh);
  const entry = normalized[key] ?? fresh;
  normalized[key] = { ...entry, rejections: entry.rejections + 1, lastAt: at };
  return normalizeLedger(normalized);
}

export function ledgerSummaries(ledger: Record<string, LedgerEntry>): LedgerSummary[] {
  return Object.values(ledger)
    .map((entry) => {
      const attempts = entry.passes + entry.failures;
      return {
        ...entry,
        attempts,
        passRate: attempts === 0 ? 0 : entry.passes / attempts,
        avgMs: attempts === 0 ? 0 : Math.round(entry.totalMs / attempts),
      };
    })
    .sort((a, b) => b.lastAt - a.lastAt);
}
