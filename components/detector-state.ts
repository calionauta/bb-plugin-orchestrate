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
