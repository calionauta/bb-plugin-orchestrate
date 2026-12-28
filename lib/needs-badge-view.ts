// Pure presentation of the Orchestrate sidebar badge; tested without the host app.

export type NeedsBadgeSnapshot = {
  count: number;
  plans: number;
  working: boolean;
  first: { projectName: string; label: string; title: string } | null;
  projects: { id: string; name: string }[];
};

export type NeedsBadgePresentation = {
  count?: number;
  tone: "neutral";
  label: string;
} | null;

export function needsBadgePresentation(badge: NeedsBadgeSnapshot): NeedsBadgePresentation {
  if (badge.count <= 0) {
    return badge.working ? { tone: "neutral", label: "Orchestrate is working" } : null;
  }
  const label =
    badge.count === 1 && badge.plans === 1
      ? "1 plan awaiting your approval"
      : badge.plans > 0
        ? `${badge.count} items awaiting you · ${badge.plans} plan${badge.plans === 1 ? "" : "s"} to approve`
        : badge.count === 1
          ? "1 item awaiting you"
          : `${badge.count} items awaiting you`;
  const first = badge.first;
  // Name the oldest waiting item so the tooltip says what the badge is about.
  const detail =
    first === null
      ? ""
      : ` · ${first.projectName}: ${first.title.length > 64 ? `${first.title.slice(0, 63)}…` : first.title}`;
  const working = badge.working ? " · Orchestrate is working" : "";
  return { count: badge.count, tone: "neutral", label: `${label}${detail}${working}` };
}
