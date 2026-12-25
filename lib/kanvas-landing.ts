export const ALL_PROJECTS = "__all_projects__";

// Opening the plugin follows the sidebar notification: one affected project opens
// scoped to it, several projects (or no notification) open All projects.
export function kanvasLanding(
  projects: { id: string }[],
  needs: { count: number; projects: { id: string }[] } | null,
): { projectId: string; filter: "needs" | "all" } {
  const affected = needs?.projects ?? [];
  const projectId =
    affected.length === 1 && projects.some((project) => project.id === affected[0].id)
      ? affected[0].id
      : ALL_PROJECTS;
  return { projectId, filter: (needs?.count ?? 0) > 0 ? "needs" : "all" };
}
