import { useEffect } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { KanvasActionBar, KanvasBoard, KanvasScope, useKanvas } from "@/components/kanvas-page";
import { useRunningThreads } from "@/components/running-page";
import { useGoal } from "@/components/goal-ui";
import { requestOrchestrateSettingsTab } from "@/components/orchestrate-config";
import { ProjectRules } from "@/components/project-rules";

/** Sidebar page: the Kanvas board. Flow, roles and stages live in Settings → Plugins → Orchestrate. */
export function OrchestrationPage() {
  const kanvas = useKanvas();
  const goal = useGoal(kanvas.actionProjectId);
  const running = useRunningThreads(kanvas.projectId);
  const navigate = useBbNavigate();

  useEffect(() => {
    if (kanvas.projectId !== "" && goal.goal !== null) void kanvas.refresh(kanvas.projectId);
  }, [goal.goal?.updatedAt, kanvas.projectId, kanvas.refresh]);

  const openFlow = (stage?: string) => {
    requestOrchestrateSettingsTab("flow", stage === undefined ? "flow-pipeline" : `flow-stage-${stage}`);
    navigate.experimental_toSettings();
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-border px-3 py-1.5 md:px-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <KanvasScope kanvas={kanvas} runningCount={running.rows.length} />
        </div>
        <KanvasActionBar kanvas={kanvas} goal={goal} onOpenFlow={openFlow} />
        <ProjectRules projectId={kanvas.actionProjectId} />
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <KanvasBoard kanvas={kanvas} goal={goal} running={running} />
      </div>
    </div>
  );
}
