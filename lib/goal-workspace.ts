// Pure helpers for Goal execution workspaces (board stays in the canonical checkout).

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
