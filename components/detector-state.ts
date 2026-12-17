import { useSyncExternalStore } from "react";

// Per-composer mute for the decision detector; in memory like the router toggle.
const mutedKeys = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit() {
  for (const listener of [...listeners]) listener();
}

export function useComposerDetectorMuted(key: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => mutedKeys.has(key),
    () => false,
  );
}

export function setComposerDetectorMuted(key: string, next: boolean): void {
  if (next === mutedKeys.has(key)) return;
  if (next) mutedKeys.add(key);
  else mutedKeys.delete(key);
  emit();
}

export type DetectorMode = "gate" | "suggest";

export type DetectorPhase = {
  kind: "waiting" | "requesting";
  mode: DetectorMode;
  startedAt: number;
  durationMs: number;
  token: number;
};

const phases = new Map<string, DetectorPhase>();

export function useComposerDetectorPhase(key: string): DetectorPhase | null {
  return useSyncExternalStore(
    subscribe,
    () => phases.get(key) ?? null,
    () => null,
  );
}

export function setComposerDetectorPhase(key: string, next: DetectorPhase | null): void {
  const current = phases.get(key) ?? null;
  if (next === null) {
    if (current === null) return;
    phases.delete(key);
  } else {
    if (
      current !== null &&
      current.kind === next.kind &&
      current.mode === next.mode &&
      current.startedAt === next.startedAt &&
      current.durationMs === next.durationMs &&
      current.token === next.token
    ) {
      return;
    }
    phases.set(key, next);
  }
  emit();
}

export function clearComposerDetectorPhase(key: string, token?: number): void {
  const current = phases.get(key);
  if (current === undefined) return;
  if (token !== undefined && current.token !== token) return;
  phases.delete(key);
  emit();
}
