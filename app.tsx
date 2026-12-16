// bb-plugin-orchestrate — a BB plugin frontend entry.
//
// Compiled by `bb plugin build` into dist/app.js + dist/app.css. React and
// @get-bb/plugin-sdk/app are provided by the BB app at load time (never bundled),
// so this file must be loaded by BB, not imported directly.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import {
  OrchestrationPage,
  OrchestrationSettings,
} from "@/components/orchestration-page";

export default definePluginApp((app) => {
  // Sidebar page with the role pickers and the watchdog state.
  app.slots.navPanel({
    id: "orchestration",
    title: "Orchestrate",
    icon: "ListTodo",
    path: "orchestration",
    component: OrchestrationPage,
  });

  // Same controls on the plugin's settings page (Settings → Plugins → Orchestrate).
  app.slots.settingsSection({
    id: "roles-and-watchdog",
    title: "Orchestration",
    description:
      "Read how the numbered orchestration stages run against the plan vs the worker's output, which role runs each stage, and how to tune provider/model/reasoning per role.",
    component: OrchestrationSettings,
  });
});
