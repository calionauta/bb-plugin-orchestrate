// Pure helpers for Goal execution workspaces (board stays in the canonical checkout).

import { shellQuote } from "./git-policy.ts";

export type WorkspaceLocation = { hostId: string | undefined; rootPath: string };

export function workspaceKey(location: { hostId?: string | null; rootPath: string }): string {
  return `${location.hostId ?? ""}\0${location.rootPath}`;
}

export function workspaceLocationForGoal(goal: {
  location: { hostId: string | null; rootPath: string };
  workspace?: { hostId: string | null; rootPath: string } | null;
}): WorkspaceLocation {
  const source = goal.workspace ?? goal.location;
  return { hostId: source.hostId ?? undefined, rootPath: source.rootPath };
}

export function workspaceSnapshotKey(goalId: string): string {
  return `${goalId}#workspace`;
}

/** Link the canonical checkout's node_modules into a fresh Goal worktree so local tooling resolves. */
export function worktreeNodeModulesLinkCommand(canonicalRoot: string): string {
  const target = `${canonicalRoot.replace(/\/+$/, "")}/node_modules`;
  return `if [ ! -e node_modules ] && [ ! -L node_modules ] && [ -d ${shellQuote(target)} ] && git check-ignore -q node_modules; then ln -s ${shellQuote(target)} node_modules; fi`;
}
