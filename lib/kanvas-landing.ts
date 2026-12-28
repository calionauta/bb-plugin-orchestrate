export const ALL_PROJECTS = "__all_projects__";

// Opening the plugin follows the sidebar notification: one affected project opens
// scoped to it, then the project of the thread it was opened from; several affected
// projects or neither open All projects.
export function kanvasLanding(
  projects: { id: string }[],
  needs: { count: number; runningProjects?: string[]; projects: { id: string }[] } | null,
  currentProjectId: string | null = null,
): { projectId: string; filter: "needs" | "running" | "all" } {
  const affected = needs?.projects ?? [];
  const listed = (id: string | null): id is string =>
    id !== null && projects.some((project) => project.id === id);
  const projectId =
    affected.length === 1 && listed(affected[0].id)
      ? affected[0].id
      : listed(currentProjectId)
        ? currentProjectId
        : ALL_PROJECTS;
  const running = needs?.runningProjects ?? [];
  const hasNeeds =
    projectId === ALL_PROJECTS
      ? (needs?.count ?? 0) > 0
      : affected.some((project) => project.id === projectId);
  const hasRunning = projectId === ALL_PROJECTS ? running.length > 0 : running.includes(projectId);
  return { projectId, filter: hasNeeds ? "needs" : hasRunning ? "running" : "all" };
}

// Header actions and the state line always target a project: the scoped one, or the
// thread's project while the scope surveys All projects.
export function headerProjectId(
  scopeId: string,
  projects: { id: string }[],
  currentProjectId: string | null,
): string {
  if (scopeId !== ALL_PROJECTS) return scopeId;
  return currentProjectId !== null && projects.some((project) => project.id === currentProjectId)
    ? currentProjectId
    : "";
}
