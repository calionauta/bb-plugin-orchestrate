// bb-plugin-orchestrate — a BB plugin frontend entry.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never bundled),
// so this file must be loaded by BB, not imported directly.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { OrchestrationPage } from "@/components/orchestration-page";
import { PlanReviewForm } from "@/components/plan-review-form";
import { OrchestrateDecisionBanner } from "@/components/decision-composer";
import { ExecutionDirectivesBanner } from "@/components/execution-directives-banner";
import { OrchestrateDetectorToggle } from "@/components/detector-toggle";
import { OrchestrateConfig } from "@/components/orchestrate-config";
import { ThreadTopologyRow } from "@/components/thread-topology";
import {
  ThreadPlanApprovalBadge,
  useOrchestrateNeedsBadge,
  useThreadPlanBadges,
} from "@/components/needs-badge";
import { mountNavBadgeDecoration } from "@/lib/nav-badge-dom";

export default definePluginApp((app) => {
  // The host draws nav badges itself; this tags the Orchestrate item and styles the count circle
  // (top-right) plus our own pulsing working dot (bottom-right) via data-orchestrate-* attributes.
  app.contentScripts.register({
    id: "nav-badge-decoration",
    mount() {
      return mountNavBadgeDecoration(document);
    },
  });

  // One sidebar page: the Kanvas board. Flow, roles and stages live in Settings.
  app.slots.navPanel({
    id: "orchestration",
    title: "Orchestrate",
    icon: "Workflow",
    path: "orchestration",
    component: OrchestrationPage,
    experimental_useBadge: useOrchestrateNeedsBadge,
  });

  // Plan-approval marker under the title of the thread whose plan waits for the human.
  app.slots.experimental_threadRowMetadata({
    id: "orchestrate-plan-approval",
    order: 40,
    useData: useThreadPlanBadges,
    component: ThreadPlanApprovalBadge,
  });

  // Plan review form shown in the thread composer by the orchestrate_plan_review tool.
  app.slots.pendingInteraction({
    id: "plan-review",
    component: PlanReviewForm,
  });

  // Topology badge under the header of a thread that /orchestrate is driving; the human can change lane.
  app.slots.experimental_threadHeaderRow({
    id: "orchestrate-topology",
    order: 50,
    component: ThreadTopologyRow,
  });

  // Optional decision model: confirm /orchestrate prompts in the composer and show status in Settings.
  app.composer.customize({
    id: "decision-gate",
    scopes: ["new-thread", "thread"],
    actions: [{ id: "detector", component: OrchestrateDetectorToggle }],
    banners: [
      { id: "decision-gate-banner", chrome: "bare", component: OrchestrateDecisionBanner },
      { id: "execution-directives-banner", chrome: "bare", component: ExecutionDirectivesBanner },
    ],
  });
  app.slots.settingsSection({
    id: "config",
    component: OrchestrateConfig,
  });
});
