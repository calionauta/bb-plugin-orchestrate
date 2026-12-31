// Pure Goal Sync Guard: parse git status --porcelain=v2 -z, fingerprint repo state,
// classify drift against active/orphaned Goals, and run deterministic state transitions.
// No I/O, no clock reads, no SDK imports; all time and observations are passed in.

import { createHash } from "node:crypto";

export const SYNC_MAX_PATHS = 50;
export const SYNC_MAX_OVERRIDES = 50;
export const SYNC_MAX_PATH_LEN = 512;
export const SYNC_MAX_REASON_LEN = 500;
export const SYNC_MAX_SUMMARY_LEN = 200;
export const SYNC_SUMMARY_HEAD_PATHS = 3;
export const SYNC_ORPHAN_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SYNC_REALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const SYNC_PLUGIN_OWNED_PATHS = ["kanvas.json"] as const;

export type SyncScopeState = "synced" | "drifted" | "ack" | "resolved" | "degraded";

export type SyncPathEntry = {
  path: string;
  status: string;
};

export type SyncClassificationKind = "clean" | "expected" | "drift" | "degraded";

export type SyncBloomFilter = {
  bits: string;
  k: number;
};

export const SYNC_OVERFLOW_PATHS_MAX = 2000;

export type Baseline = {
  goalId: string;
  head: string;
  entries: SyncPathEntry[];
  fingerprint: string;
  at: number;
  /** Exact paths past the first 200 baseline entries, capped at SYNC_OVERFLOW_PATHS_MAX. */
  overflowPaths?: string[] | null;
  /** True when overflow exceeded SYNC_OVERFLOW_PATHS_MAX: classification fails closed as degraded. */
  overflowTooLarge?: boolean;
  /** Legacy fixed-size filter kept for stored-record compatibility; never treated as exact. */
  overflowFilter?: SyncBloomFilter | null;
};

const SYNC_BLOOM_BITS = 4096;
const SYNC_BLOOM_HASHES = 4;

export function pathBloomFilter(paths: readonly string[]): SyncBloomFilter {
  const bytes = new Uint8Array(SYNC_BLOOM_BITS / 8);
  for (const path of paths) {
    const digest = createHash("sha256").update(path).digest();
    for (let i = 0; i < SYNC_BLOOM_HASHES; i += 1) {
      const index = digest.readUInt32BE(i * 4) % SYNC_BLOOM_BITS;
      bytes[index >> 3] |= 1 << (index & 7);
    }
  }
  return { bits: Buffer.from(bytes).toString("base64"), k: SYNC_BLOOM_HASHES };
}

export function bloomContainsPath(filter: SyncBloomFilter, path: string): boolean {
  const bytes = Buffer.from(filter.bits, "base64");
  const totalBits = bytes.length * 8;
  if (totalBits === 0 || filter.k <= 0) return false;
  const digest = createHash("sha256").update(path).digest();
  for (let i = 0; i < filter.k; i += 1) {
    const index = (i * 4 + 4 <= digest.length ? digest.readUInt32BE(i * 4) : 0) % totalBits;
    if ((bytes[index >> 3] & (1 << (index & 7))) === 0) return false;
  }
  return true;
}

export type DriftInfo = {
  goalId: string;
  head: string;
  fingerprint: string;
  kind: "drift" | "orphan";
  reason: string;
  paths: SyncPathEntry[];
  totalCount: number;
  summary: string;
  detectedAt: number;
};

export type OverrideMode = "ack" | "clear" | "stop" | "cancel_goal_and_cards";
export type OverrideOutcome = "acked" | "cleared" | "stopped" | "noop";

export type OverrideRecord = {
  reason: string;
  paths: string[];
  at: number;
  threadId: string;
  fingerprint: string;
  mode: OverrideMode;
  outcome: OverrideOutcome;
  stopped: boolean;
  cleared: boolean;
};

export type SyncScope = {
  goalId: string;
  state: SyncScopeState;
  head: string;
  fingerprint: string | null;
  entries: SyncPathEntry[];
  totalCount: number;
  summary: string;
  reason: string;
  drift: DriftInfo | null;
  ackedFingerprint: string | null;
  lastAlertAt: number | null;
  overrides: OverrideRecord[];
  orphanedAt: number | null;
  stopped: boolean;
  updatedAt: number;
};

export type SyncAlert = {
  goalId: string;
  kind: "drift" | "orphan";
  fingerprint: string;
  reason: string;
  paths: SyncPathEntry[];
  totalCount: number;
  summary: string;
  at: number;
};

export type SyncProbe = {
  ok?: boolean;
  timedOut?: boolean;
  error?: string | null;
};

export type SyncClassificationInput = {
  goalId?: string;
  head?: string;
  status?: string;
  entries?: SyncPathEntry[] | string;
  baseline?: Baseline | null;
  journal?: Array<string | SyncPathEntry>;
  pluginOwnedPaths?: readonly string[];
  probe?: SyncProbe | null;
  pendingNonGreenCards?: number;
};

export type SyncClassification = {
  kind: SyncClassificationKind;
  alert: boolean;
  reason: string;
  fingerprint: string;
  paths: SyncPathEntry[];
  totalCount: number;
  summary: string;
};

export type SyncObservation = SyncClassificationInput;

export type SyncOverrideInput = {
  reason: string;
  paths?: Array<string | SyncPathEntry>;
  threadId: string;
  fingerprint?: string | null;
  mode?: OverrideMode;
  stopped?: boolean;
};

const ACTIVE_SCOPE_STATUSES = new Set(["planning", "running"]);
const ORPHAN_SCOPE_STATUSES = new Set(["cancelled", "canceled", "failed", "blocked", "paused"]);

function boundText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

// Identity check that ignores the updatedAt timestamp so unchanged observations return the input scope.
function sameScope(a: SyncScope, b: SyncScope): boolean {
  return JSON.stringify({ ...a, updatedAt: 0 }) === JSON.stringify({ ...b, updatedAt: 0 });
}

// XY is a two-character status using dots/letters, never whitespace.
function validXY(xy: string): boolean {
  return typeof xy === "string" && xy.length === 2 && !/\s/.test(xy);
}

function boundPath(path: string): string {
  return boundText(path, SYNC_MAX_PATH_LEN);
}

function normalizeEntries(entries: SyncPathEntry[]): SyncPathEntry[] {
  const seen = new Set<string>();
  const out: SyncPathEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.path !== "string" || entry.path.length === 0) continue;
    const status = typeof entry.status === "string" ? entry.status : "";
    const key = `${entry.path}\u0000${status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: entry.path, status });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.status < b.status ? -1 : a.status > b.status ? 1 : 0));
  return out;
}

/** Split `line` into the first `count` space-separated fields and the untouched remainder. */
function splitFields(line: string, count: number): { fields: string[]; rest: string } | null {
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const sp = line.indexOf(" ", start);
    if (sp === -1) return null;
    fields.push(line.slice(start, sp));
    start = sp + 1;
  }
  return { fields, rest: line.slice(start) };
}

/**
 * Parse `git status --porcelain=v2 -z` output.
 * Rename/copy records consume their extra original-path token. Paths keep spaces.
 * Malformed records are rejected (skipped); output is sorted, deduped, deterministic.
 */
export function parsePorcelainV2Z(stdout: string): SyncPathEntry[] {
  const tokens = stdout.split("\u0000");
  const entries: SyncPathEntry[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (line.length === 0) continue;
    if (line.startsWith("#")) continue;

    const type = line[0];
    if (type === "1" && line[1] === " ") {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parsed = splitFields(line, 8);
      if (!parsed || parsed.rest.length === 0 || !validXY(parsed.fields[1])) continue;
      entries.push({ path: parsed.rest, status: parsed.fields[1] });
    } else if (type === "2" && line[1] === " ") {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      // Always consume the original-path token, even for a malformed record.
      const origPath = tokens[i + 1];
      if (origPath !== undefined) i++;
      const parsed = splitFields(line, 9);
      if (!parsed || parsed.rest.length === 0 || !validXY(parsed.fields[1])) continue;
      if (origPath === undefined || origPath.length === 0) continue;
      entries.push({ path: parsed.rest, status: parsed.fields[1] });
    } else if (type === "u" && line[1] === " ") {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parsed = splitFields(line, 10);
      if (!parsed || parsed.rest.length === 0 || !validXY(parsed.fields[1])) continue;
      entries.push({ path: parsed.rest, status: parsed.fields[1] });
    } else if (type === "?" && line[1] === " ") {
      // ? <path>
      const path = line.slice(2);
      if (path.length === 0) continue;
      entries.push({ path, status: "??" });
    } else if (type === "!") {
      // ignored entries are not repo changes
      continue;
    }
    // anything else is malformed and rejected
  }

  return normalizeEntries(entries);
}

/** SHA-256 hex over goalId + head + entries sorted by (path,status); order/duplicate independent. */
export function fingerprint(goalId: string, head: string, entries: SyncPathEntry[]): string {
  const canonical = normalizeEntries(entries);
  const hash = createHash("sha256");
  hash.update(goalId);
  hash.update("\u0000");
  hash.update(head);
  hash.update("\u0000");
  for (const entry of canonical) {
    hash.update(entry.path);
    hash.update("\u0000");
    hash.update(entry.status);
    hash.update("\u0000");
  }
  return hash.digest("hex");
}

export function capPaths(
  entries: SyncPathEntry[],
  max = SYNC_MAX_PATHS,
): { paths: SyncPathEntry[]; totalCount: number; truncated: boolean } {
  const canonical = normalizeEntries(entries).map((e) => ({ path: boundPath(e.path), status: e.status }));
  const totalCount = canonical.length;
  return {
    paths: canonical.slice(0, max),
    totalCount,
    truncated: totalCount > max,
  };
}

export function summarizePaths(paths: SyncPathEntry[], totalCount: number, reason: string): string {
  const head = paths.slice(0, SYNC_SUMMARY_HEAD_PATHS).map((e) => e.path);
  const more = totalCount > head.length ? `, +${totalCount - head.length} more` : "";
  const base = `${totalCount} change${totalCount === 1 ? "" : "s"}${reason ? ` (${reason})` : ""}: ${head.join(", ")}${more}`;
  return boundText(base, SYNC_MAX_SUMMARY_LEN);
}

function entriesFromInput(input: SyncPathEntry[] | string | undefined): SyncPathEntry[] {
  if (typeof input === "string") return parsePorcelainV2Z(input);
  if (Array.isArray(input)) return normalizeEntries(input);
  return [];
}

function pathSetFrom(list: Array<string | SyncPathEntry> | undefined): Set<string> {
  const set = new Set<string>();
  for (const item of list ?? []) {
    if (typeof item === "string") set.add(item);
    else if (item && typeof item.path === "string") set.add(item.path);
  }
  return set;
}

export function classify(input: SyncClassificationInput): SyncClassification {
  const goalId = input.goalId ?? "";
  const head = input.head ?? "";
  const entries = entriesFromInput(input.entries);
  const emptyFp = fingerprint(goalId, head, []);

  if (input.probe && (input.probe.ok === false || input.probe.timedOut === true || input.probe.error)) {
    const reason = boundText(
      input.probe.timedOut ? "probe timeout" : input.probe.error ? `probe failed: ${input.probe.error}` : "probe failed",
      SYNC_MAX_REASON_LEN,
    );
    return { kind: "degraded", alert: false, reason, fingerprint: emptyFp, paths: [], totalCount: 0, summary: "" };
  }

  if (entries.length === 0) {
    return { kind: "clean", alert: false, reason: "no repo delta", fingerprint: emptyFp, paths: [], totalCount: 0, summary: "" };
  }

  const baselinePaths = new Set((input.baseline?.entries ?? []).map((e) => e.path));
  for (const path of input.baseline?.overflowPaths ?? []) baselinePaths.add(path);
  const baselineUnrepresentable =
    input.baseline?.overflowTooLarge === true ||
    ((input.baseline?.overflowFilter ?? null) !== null && input.baseline?.overflowPaths == null);
  if (baselineUnrepresentable) {
    return {
      kind: "degraded",
      alert: false,
      reason: "baseline overflow exceeds exact path representation cap",
      fingerprint: emptyFp,
      paths: [],
      totalCount: 0,
      summary: "",
    };
  }
  const journalPaths = pathSetFrom(input.journal);
  const pluginOwned = new Set(input.pluginOwnedPaths ?? SYNC_PLUGIN_OWNED_PATHS);

  const unexpected = entries.filter(
    (entry) =>
      !baselinePaths.has(entry.path) &&
      !journalPaths.has(entry.path) &&
      !pluginOwned.has(entry.path),
  );
  // Plugin-owned and journaled paths are expected, so they must not change the drift
  // identity or consume an ack; baseline coverage stays part of the identity.
  const fp = fingerprint(
    goalId,
    head,
    entries.filter((entry) => !pluginOwned.has(entry.path) && !journalPaths.has(entry.path)),
  );

  if (unexpected.length === 0) {
    return {
      kind: "expected",
      alert: false,
      reason: "delta covered by baseline, expected journal or plugin-owned paths",
      fingerprint: fp,
      paths: [],
      totalCount: 0,
      summary: "",
    };
  }

  const capped = capPaths(unexpected);
  const status = input.status ?? "";
  const pending = input.pendingNonGreenCards ?? 0;

  if (ACTIVE_SCOPE_STATUSES.has(status)) {
    return {
      kind: "drift",
      alert: true,
      reason: boundText(`unexpected repo change on ${status} scope`, SYNC_MAX_REASON_LEN),
      fingerprint: fp,
      paths: capped.paths,
      totalCount: capped.totalCount,
      summary: summarizePaths(capped.paths, capped.totalCount, "unexpected"),
    };
  }

  if (ORPHAN_SCOPE_STATUSES.has(status) && pending > 0) {
    return {
      kind: "drift",
      alert: true,
      reason: boundText(`repo change on orphaned ${status} scope with ${pending} pending card(s)`, SYNC_MAX_REASON_LEN),
      fingerprint: fp,
      paths: capped.paths,
      totalCount: capped.totalCount,
      summary: summarizePaths(capped.paths, capped.totalCount, "orphan"),
    };
  }

  return {
    kind: "expected",
    alert: false,
    reason: ORPHAN_SCOPE_STATUSES.has(status) ? "orphan scope has no pending non-green cards" : "scope not active",
    fingerprint: fp,
    paths: [],
    totalCount: 0,
    summary: "",
  };
}

export function createScope(goalId: string, now: number): SyncScope {
  return {
    goalId,
    state: "synced",
    head: "",
    fingerprint: null,
    entries: [],
    totalCount: 0,
    summary: "",
    reason: "",
    drift: null,
    ackedFingerprint: null,
    lastAlertAt: null,
    overrides: [],
    orphanedAt: null,
    stopped: false,
    updatedAt: now,
  };
}

export function markScopeOrphaned(scope: SyncScope, now: number): SyncScope {
  if (scope.orphanedAt !== null) return scope;
  return { ...scope, orphanedAt: now, updatedAt: now };
}

export function applyObservation(
  scope: SyncScope,
  observation: SyncObservation,
  now: number,
): { scope: SyncScope; alert: SyncAlert | null } {
  if (scope.stopped) return { scope, alert: null };

  const head = observation.head ?? scope.head;
  const input: SyncClassificationInput = { ...observation, goalId: observation.goalId ?? scope.goalId, head };
  const c = classify(input);
  const status = observation.status ?? "";

  if (c.kind === "degraded") {
    const next: SyncScope = {
      ...scope,
      state: "degraded",
      reason: c.reason,
      orphanedAt: ACTIVE_SCOPE_STATUSES.has(status)
        ? null
        : ORPHAN_SCOPE_STATUSES.has(status)
          ? scope.orphanedAt ?? now
          : scope.orphanedAt,
      updatedAt: now,
    };
    return { scope: sameScope(next, scope) ? scope : next, alert: null };
  }

  if (!c.alert) {
    const wasDrifted = scope.state === "drifted" || scope.state === "ack" || scope.state === "degraded";
    const capped = c.kind === "clean" ? null : capPaths(entriesFromInput(observation.entries));
    const next: SyncScope = {
      ...scope,
      state: "synced",
      head,
      fingerprint: c.fingerprint,
      entries: capped ? capped.paths : [],
      totalCount: capped ? capped.totalCount : 0,
      summary: "",
      reason: c.reason,
      drift: null,
      // A different observed fingerprint consumes a previous ack.
      ackedFingerprint: scope.ackedFingerprint === c.fingerprint ? scope.ackedFingerprint : null,
      lastAlertAt: wasDrifted ? null : scope.lastAlertAt,
      orphanedAt: ACTIVE_SCOPE_STATUSES.has(status)
        ? null
        : ORPHAN_SCOPE_STATUSES.has(status)
          ? scope.orphanedAt ?? now
          : scope.orphanedAt,
      updatedAt: now,
    };
    return { scope: sameScope(next, scope) ? scope : next, alert: null };
  }

  const fp = c.fingerprint;
  const orphaning = ORPHAN_SCOPE_STATUSES.has(status);
  const kind: "drift" | "orphan" = orphaning ? "orphan" : "drift";
  const drift: DriftInfo = {
    goalId: scope.goalId,
    head,
    fingerprint: fp,
    kind,
    reason: c.reason,
    paths: c.paths,
    totalCount: c.totalCount,
    summary: c.summary,
    // First detection time for this fingerprint survives repeat observations.
    detectedAt: scope.fingerprint === fp && scope.drift ? scope.drift.detectedAt : now,
  };

  // Explicit ack suppresses only its matching fingerprint, with no cooldown re-alert.
  if (scope.ackedFingerprint === fp) {
    const next: SyncScope = {
      ...scope,
      state: "ack",
      head,
      fingerprint: fp,
      entries: c.paths,
      totalCount: c.totalCount,
      summary: c.summary,
      reason: scope.state === "ack" ? scope.reason : c.reason,
      drift,
      orphanedAt: orphaning ? scope.orphanedAt ?? now : null,
      updatedAt: now,
    };
    return { scope: sameScope(next, scope) ? scope : next, alert: null };
  }

  const sameFingerprint = (scope.state === "drifted" || scope.state === "degraded") && scope.fingerprint === fp;
  if (sameFingerprint) {
    const elapsed = scope.lastAlertAt === null ? SYNC_REALERT_COOLDOWN_MS : now - scope.lastAlertAt;
    if (elapsed < SYNC_REALERT_COOLDOWN_MS) {
      if (scope.state === "degraded") {
        // Probe recovered inside the cooldown: restore drift state without re-alerting.
        const next: SyncScope = {
          ...scope,
          state: "drifted",
          head,
          entries: c.paths,
          totalCount: c.totalCount,
          summary: c.summary,
          reason: c.reason,
          drift,
          ackedFingerprint: null,
          orphanedAt: orphaning ? scope.orphanedAt ?? now : null,
          updatedAt: now,
        };
        return { scope: sameScope(next, scope) ? scope : next, alert: null };
      }
      // Unchanged fingerprint inside cooldown: no new alert, but an active -> orphan status
      // transition still records orphanedAt and refreshes drift kind/reason.
      const nextOrphanedAt = orphaning ? scope.orphanedAt ?? now : null;
      const next: SyncScope = {
        ...scope,
        head,
        entries: c.paths,
        totalCount: c.totalCount,
        summary: c.summary,
        reason: c.reason,
        drift,
        ackedFingerprint: null,
        orphanedAt: nextOrphanedAt,
        updatedAt: now,
      };
      return { scope: sameScope(next, scope) ? scope : next, alert: null };
    }
  }

  const alert: SyncAlert = {
    goalId: scope.goalId,
    kind,
    fingerprint: fp,
    reason: c.reason,
    paths: c.paths,
    totalCount: c.totalCount,
    summary: c.summary,
    at: now,
  };

  return {
    scope: {
      ...scope,
      state: "drifted",
      head,
      fingerprint: fp,
      entries: c.paths,
      totalCount: c.totalCount,
      summary: c.summary,
      reason: c.reason,
      drift,
      // Observing a different fingerprint consumes a previous ack.
      ackedFingerprint: null,
      lastAlertAt: now,
      orphanedAt: orphaning ? scope.orphanedAt ?? now : null,
      updatedAt: now,
    },
    alert,
  };
}

function overridePathList(scope: SyncScope, paths: SyncOverrideInput["paths"]): string[] {
  const source =
    paths && paths.length > 0
      ? paths.map((p) => (typeof p === "string" ? p : p.path))
      : (scope.drift?.paths ?? []).map((p) => p.path);
  return Array.from(new Set(source.filter((p) => typeof p === "string" && p.length > 0)))
    .slice(0, SYNC_MAX_PATHS)
    .map(boundPath);
}

export function applyOverride(
  scope: SyncScope,
  override: SyncOverrideInput,
  now: number,
): { scope: SyncScope; record: OverrideRecord } {
  const mode: OverrideMode = override.mode ?? "ack";
  const fingerprintValue = override.fingerprint ?? scope.fingerprint ?? "";
  const paths = overridePathList(scope, override.paths);
  const reason = boundText(override.reason ?? "", SYNC_MAX_REASON_LEN);

  let next: SyncScope = scope;
  let outcome: OverrideOutcome = "noop";
  let stopped = false;
  let cleared = false;

  if (mode === "clear") {
    next = {
      ...scope,
      state: "resolved",
      fingerprint: null,
      entries: [],
      totalCount: 0,
      summary: "",
      reason: "override clear",
      drift: null,
      ackedFingerprint: null,
      lastAlertAt: null,
      orphanedAt: null,
      updatedAt: now,
    };
    outcome = "cleared";
    cleared = true;
  } else if (mode === "stop") {
    next = {
      ...scope,
      state: "resolved",
      stopped: true,
      fingerprint: null,
      entries: [],
      totalCount: 0,
      summary: "",
      reason: "override stop",
      drift: null,
      ackedFingerprint: null,
      lastAlertAt: null,
      orphanedAt: null,
      updatedAt: now,
    };
    outcome = "stopped";
    stopped = true;
    cleared = true;
  } else if (mode === "cancel_goal_and_cards") {
    stopped = override.stopped === true;
    next = {
      ...scope,
      state: "resolved",
      stopped: scope.stopped || stopped,
      fingerprint: null,
      entries: [],
      totalCount: 0,
      summary: "",
      reason: "override cancel_goal_and_cards",
      drift: null,
      ackedFingerprint: null,
      lastAlertAt: null,
      orphanedAt: null,
      updatedAt: now,
    };
    outcome = stopped ? "stopped" : "cleared";
    cleared = true;
  } else {
    // ack requires a current drift and only suppresses the matching fingerprint
    const matches =
      scope.drift !== null &&
      scope.state !== "resolved" &&
      scope.fingerprint !== null &&
      scope.fingerprint === fingerprintValue &&
      fingerprintValue.length > 0;
    if (matches) {
      next = {
        ...scope,
        state: "ack",
        ackedFingerprint: fingerprintValue,
        reason: "override ack",
        updatedAt: now,
      };
      outcome = "acked";
    }
  }

  const record: OverrideRecord = {
    reason,
    paths,
    at: now,
    threadId: override.threadId,
    fingerprint: fingerprintValue,
    mode,
    outcome,
    stopped,
    cleared,
  };

  // Rejected (noop) attempts never mutate scope or the audit list.
  if (outcome !== "noop") {
    next = {
      ...next,
      overrides: [...next.overrides, record].slice(-SYNC_MAX_OVERRIDES),
    };
  }
  return { scope: next, record };
}

export function resolveScope(scope: SyncScope, event: string, now: number): SyncScope {
  return {
    ...scope,
    state: "resolved",
    fingerprint: null,
    entries: [],
    totalCount: 0,
    summary: "",
    reason: boundText(event, SYNC_MAX_REASON_LEN),
    drift: null,
    ackedFingerprint: null,
    lastAlertAt: null,
    orphanedAt: null,
    updatedAt: now,
  };
}

export function pruneOrphanScopes(
  scopes: SyncScope[],
  now: number,
  windowMs = SYNC_ORPHAN_WINDOW_MS,
): { scopes: SyncScope[]; pruned: string[] } {
  const kept: SyncScope[] = [];
  const pruned: string[] = [];
  for (const scope of scopes) {
    if (scope.orphanedAt !== null && now - scope.orphanedAt >= windowMs) {
      pruned.push(scope.goalId);
    } else {
      kept.push(scope);
    }
  }
  return { scopes: kept, pruned };
}
