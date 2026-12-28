// Tags the host-rendered Orchestrate navigation item so the badge CSS can style it without
// relying on the host's private badge attributes or on tone as a side channel.

const NAV_ITEM_ID = "orchestrate/orchestration";
const ITEM_ATTR = "data-orchestrate-nav-item";
const BUTTON_ATTR = "data-orchestrate-nav-button";
const BADGE_ATTR = "data-orchestrate-badge";

export type NavBadgeSurface = "rail" | "list";

export const NAV_BADGE_STYLE = `
[data-orchestrate-badge="count"] > span {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 9999px;
  background-color: #000;
  color: #fff;
  font-size: 9px;
  line-height: 1;
}
[data-orchestrate-nav-item="rail"] [data-orchestrate-badge="count"] > span {
  width: 14px;
  min-width: 14px;
  height: 14px;
}
[data-orchestrate-nav-item="list"] [data-orchestrate-badge="count"] > span {
  width: 18px;
  min-width: 18px;
  height: 18px;
}
[data-orchestrate-badge="dot"] {
  display: none;
}
[data-orchestrate-nav-item="list"] > span:has(> [data-orchestrate-badge="count"]) {
  top: 2px;
  right: 4px;
  transform: none;
}
[data-orchestrate-nav-item="list"] [data-orchestrate-nav-button] > [data-orchestrate-badge="count"] {
  position: absolute;
  top: 2px;
  right: 4px;
  margin: 0;
}
html[data-orchestrate-working="true"] [data-orchestrate-nav-button]::after {
  content: "";
  position: absolute;
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  background-color: var(--success, #10b981);
  box-shadow: 0 0 0 1.5px var(--sidebar, transparent);
  pointer-events: none;
  z-index: 1;
  animation: orchestrate-nav-dot-pulse 1.6s ease-in-out infinite;
}
html[data-orchestrate-working="true"] [data-orchestrate-nav-button="rail"]::after {
  right: 2px;
  bottom: 2px;
}
html[data-orchestrate-working="true"] [data-orchestrate-nav-button="list"]::after {
  right: 4px;
  bottom: 4px;
}
@keyframes orchestrate-nav-dot-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
@media (prefers-reduced-motion: reduce) {
  html[data-orchestrate-working="true"] [data-orchestrate-nav-button]::after {
    animation: none;
  }
}
`;

export function badgeKindFor(text: string | null | undefined): "count" | "dot" {
  return text !== null && text !== undefined && text.trim() !== "" ? "count" : "dot";
}

export function mountNavBadgeStyle(doc: Document): () => void {
  const style = doc.createElement("style");
  style.setAttribute("data-orchestrate-nav-badge", "");
  style.textContent = NAV_BADGE_STYLE;
  doc.head.append(style);
  return () => style.remove();
}

function clearNavBadgeMarks(doc: Document): void {
  doc
    .querySelectorAll(`[${ITEM_ATTR}], [${BUTTON_ATTR}], [${BADGE_ATTR}]`)
    .forEach((element) => {
      element.removeAttribute(ITEM_ATTR);
      element.removeAttribute(BUTTON_ATTR);
      element.removeAttribute(BADGE_ATTR);
    });
}

type NavCandidate = { item: HTMLElement; button: HTMLElement | null; surface: NavBadgeSurface };

function findNavCandidates(doc: Document): NavCandidate[] {
  const found: NavCandidate[] = [];
  const add = (item: HTMLElement | null, button: HTMLElement | null, surface: NavBadgeSurface) => {
    if (item === null) return;
    const existing = found.find((candidate) => candidate.item === item);
    if (existing !== undefined) {
      if (existing.button === null && button !== null) existing.button = button;
      return;
    }
    found.push({ item, button, surface });
  };
  const railItems = doc.querySelectorAll(`[data-nav-rail-item="${NAV_ITEM_ID}"]`);
  railItems.forEach((item) => {
    const element = item as HTMLElement;
    add(element, element.querySelector("button"), "rail");
  });
  const listItems = doc.querySelectorAll(`[data-sidebar-navigation-item="${NAV_ITEM_ID}"]`);
  listItems.forEach((item) => {
    const element = item as HTMLElement;
    add(element, element.querySelector("button"), "list");
  });
  // Fallbacks if the host renames its private navigation attributes: route links and the panel label.
  const links = doc.querySelectorAll('a[href*="/plugins/orchestrate/orchestration"]');
  links.forEach((link) => {
    const anchor = link as HTMLElement;
    const button = (anchor.closest("button") ?? anchor) as HTMLElement;
    const surface: NavBadgeSurface = button.closest('[data-testid="app-nav-rail"]') ? "rail" : "list";
    const item =
      surface === "rail"
        ? ((button.closest("span") ?? button.parentElement ?? button) as HTMLElement)
        : ((button.parentElement ?? button) as HTMLElement);
    add(item, button, surface);
  });
  const buttons = doc.querySelectorAll(
    'nav button[aria-label^="Orchestrate"], aside button[aria-label^="Orchestrate"], [data-testid="app-nav-rail"] button[aria-label^="Orchestrate"], [data-testid*="sidebar"] button[aria-label^="Orchestrate"]',
  );
  buttons.forEach((buttonElement) => {
    const button = buttonElement as HTMLElement;
    const existing = found.find((candidate) => candidate.item.contains(button));
    if (existing !== undefined) {
      if (existing.button === null) existing.button = button;
      return;
    }
    const surface: NavBadgeSurface = button.closest('[data-testid="app-nav-rail"]') ? "rail" : "list";
    const item =
      surface === "rail"
        ? ((button.closest("span") ?? button.parentElement ?? button) as HTMLElement)
        : ((button.parentElement ?? button) as HTMLElement);
    add(item, button, surface);
  });
  return found;
}

export function decorateNavBadges(doc: Document): void {
  clearNavBadgeMarks(doc);
  for (const { item, button, surface } of findNavCandidates(doc)) {
    item.setAttribute(ITEM_ATTR, surface);
    const navButton = button ?? (item.tagName === "BUTTON" ? item : null);
    if (navButton !== null) navButton.setAttribute(BUTTON_ATTR, surface);
    item.querySelectorAll('span[aria-hidden="true"]').forEach((badge) => {
      if (badge.querySelector(":scope > span") === null) return;
      badge.setAttribute(BADGE_ATTR, badgeKindFor(badge.textContent));
    });
  }
}

export function mountNavBadgeDecoration(doc: Document): () => void {
  const removeStyle = mountNavBadgeStyle(doc);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      decorateNavBadges(doc);
    }, 60);
  };
  decorateNavBadges(doc);
  const view = doc.defaultView;
  const observer =
    view === null
      ? null
      : new view.MutationObserver(schedule);
  observer?.observe(doc.body ?? doc.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  return () => {
    observer?.disconnect();
    if (timer !== null) clearTimeout(timer);
    removeStyle();
    clearNavBadgeMarks(doc);
  };
}
