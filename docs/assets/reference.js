/*
 * Orchestrate docs - offline reference hub search/filter.
 * Runs entirely in memory over the static index below: no network, storage or cookie APIs.
 * Expects #reference-search, #reference-topic, #reference-clear, #reference-count,
 * #reference-empty and #reference-list in reference.html.
 */
(function () {
  "use strict";

  var REFERENCE_INDEX = [
    {
      id: "settings-keys",
      page: "settings",
      pageLabel: "Settings",
      title: "Config keys and defaults",
      href: "settings.html",
      summary: "All 67 keys from CONFIG_DEFAULTS with their scalar, empty and structured defaults, and how configWithDefaults narrows overrides.",
      terms: "settings config defaults configWithDefaults CONFIG_KEYS overrides KV"
    },
    {
      id: "settings-prompts",
      page: "settings",
      pageLabel: "Settings",
      title: "Prompt fields and default prompts",
      href: "settings.html",
      summary: "All 21 prompt fields from PROMPT_FIELDS, their defining module, explicit empty default / no built-in prompt text, and collapsible default prompt copies.",
      terms: "settings prompt fields PROMPT_FIELDS prompts default prompt template shape plan critique review"
    },
    {
      id: "settings-reset",
      page: "settings",
      pageLabel: "Settings",
      title: "Reset semantics and API key",
      href: "settings.html",
      summary: "config_reset keys/all/clearApiKey behavior, saveConfig persistence of non-default overrides, and separate stored secret handling for the decision API key.",
      terms: "settings reset config_reset saveConfig clearApiKey api key secret exportPromptOverrides"
    },
    {
      id: "workflow-lanes",
      page: "workflow",
      pageLabel: "Workflow",
      title: "Topology lanes, RunLane and autonomy",
      href: "workflow.html",
      summary: "direct, lite and full topology lanes, RunLane lite/full, RunAutonomy supervised/auto and thread_topology_get/set.",
      terms: "workflow lanes topology direct lite full RunLane autonomy supervised auto topology lane"
    },
    {
      id: "workflow-stages",
      page: "workflow",
      pageLabel: "Workflow",
      title: "Default stages and stage bindings",
      href: "workflow.html",
      summary: "The ten DEFAULT_STAGES, stage binding fields, configurable extra stages and task-kind routing from lib/team.ts.",
      terms: "workflow stages bindings DEFAULT_STAGES routing task kind team.ts planner worker review"
    },
    {
      id: "workflow-planning",
      page: "workflow",
      pageLabel: "Workflow",
      title: "Planning stages, plan lint and plan review",
      href: "workflow.html",
      summary: "Planning runner stages and statuses, deterministic plan-lint, conditional plan-review gate and human approval.",
      terms: "workflow planning plan lint plan review critic critique questions interface shape approval"
    },
    {
      id: "workflow-kanvas",
      page: "workflow",
      pageLabel: "Workflow",
      title: "Kanvas board behavior",
      href: "workflow.html",
      summary: "How the Kanvas board behaves in assets/kanvas.py and assets/kanvas.html, including card columns and board actions.",
      terms: "workflow kanvas board cards kanvas.py kanvas.html columns"
    },
    {
      id: "cli-commands",
      page: "cli",
      pageLabel: "CLI",
      title: "CLI command reference",
      href: "cli.html",
      summary: "Searchable CLI command explorer with usage, flags, examples and cross-links to the RPC methods each command calls.",
      terms: "cli commands flags usage examples terminal bb"
    },
    {
      id: "cli-ops-commands",
      page: "cli-ops",
      pageLabel: "CLI ops",
      title: "CLI ops and maintenance commands",
      href: "cli-ops.html",
      summary: "Settings, board, environment and provider operations commands for day-to-day maintenance and recovery.",
      terms: "cli ops maintenance settings board environment provider doctor recovery"
    },
    {
      id: "tools-catalog",
      page: "tools",
      pageLabel: "Agent tools",
      title: "The 32 orchestrate_* agent tools",
      href: "tools.html",
      summary: "Every orchestrate_* tool with its purpose, inputs and role, plus deferred tool activation guidance via bb_search_tools.",
      terms: "tools agent orchestrate tools deferred bb_search_tools activation catalog inputs"
    },
    {
      id: "protocol-rpc",
      page: "protocol",
      pageLabel: "Protocol",
      title: "RPC contract",
      href: "protocol.html",
      summary: "RPC method names, input and output shapes, and error behavior for orchestrate threads, config, runs, goals and planning.",
      terms: "protocol rpc contract methods inputs outputs errors config_get config_save config_reset thread_topology"
    },
    {
      id: "protocol-http",
      page: "protocol",
      pageLabel: "Protocol",
      title: "HTTP routes",
      href: "protocol.html",
      summary: "HTTP routes served by the plugin and their responsibilities, parameters and response shapes.",
      terms: "protocol http routes endpoints api requests responses"
    },
    {
      id: "dashboard-surface",
      page: "dashboard",
      pageLabel: "Dashboard",
      title: "Dashboard cards and actions",
      href: "dashboard.html",
      summary: "Dashboard surfaces, cards and controls: run and goal status, Kanvas actions, plan review gates and config entry points.",
      terms: "dashboard cards actions controls status kanvas plan review config surface"
    },
    {
      id: "lifecycle-states",
      page: "lifecycle",
      pageLabel: "Lifecycle",
      title: "Run, Goal and card lifecycle states",
      href: "lifecycle.html",
      summary: "Lifecycle statuses for Runs, Goals and Kanvas cards, allowed transitions and the gates that guard them from planning to verified review.",
      terms: "lifecycle states transitions gates run goal card statuses planning worker verification review"
    }
  ];

  var TOTAL = REFERENCE_INDEX.length;
  var searchText = REFERENCE_INDEX.map(function (entry) {
    return (entry.title + " " + entry.pageLabel + " " + entry.summary + " " + entry.terms).toLowerCase();
  });

  function buildItem(entry) {
    var item = document.createElement("article");
    item.className = "card reference-entry";
    item.setAttribute("data-ref-id", entry.id);

    var title = document.createElement("h3");
    var link = document.createElement("a");
    link.href = entry.href;
    link.textContent = entry.title;
    title.appendChild(link);
    item.appendChild(title);

    var badge = document.createElement("p");
    var span = document.createElement("span");
    span.className = "badge";
    span.textContent = entry.pageLabel;
    badge.appendChild(span);
    item.appendChild(badge);

    var summary = document.createElement("p");
    summary.textContent = entry.summary;
    item.appendChild(summary);

    return item;
  }

  function init() {
    var input = document.getElementById("reference-search");
    var topic = document.getElementById("reference-topic");
    var clear = document.getElementById("reference-clear");
    var count = document.getElementById("reference-count");
    var empty = document.getElementById("reference-empty");
    var list = document.getElementById("reference-list");
    if (!input || !topic || !clear || !count || !empty || !list) return;

    var nodes = [];
    for (var i = 0; i < REFERENCE_INDEX.length; i += 1) {
      var node = buildItem(REFERENCE_INDEX[i]);
      nodes.push(node);
      list.appendChild(node);
    }

    function applyFilter() {
      var raw = input.value.trim();
      var tokens = raw.toLowerCase().split(/\s+/).filter(function (token) { return token !== ""; });
      var page = topic.value;
      var shown = 0;

      for (var i = 0; i < TOTAL; i += 1) {
        var entry = REFERENCE_INDEX[i];
        var pageHit = page === "all" || entry.page === page;
        var textHit = true;
        for (var t = 0; t < tokens.length; t += 1) {
          if (searchText[i].indexOf(tokens[t]) === -1) {
            textHit = false;
            break;
          }
        }
        var hit = pageHit && textHit;
        nodes[i].hidden = !hit;
        if (hit) shown += 1;
      }

      var filtered = raw !== "" || page !== "all";
      clear.disabled = !filtered;
      count.textContent = filtered
        ? "Showing " + shown + " of " + TOTAL + " reference entries" +
          (raw !== "" ? " for \"" + raw + "\"" : "") +
          (page !== "all" ? " in " + topic.options[topic.selectedIndex].text : "") + "."
        : "Showing all " + TOTAL + " reference entries.";
      empty.hidden = shown !== 0;
      list.hidden = shown === 0;
    }

    function clearSearch() {
      input.value = "";
      topic.value = "all";
      applyFilter();
      input.focus();
    }

    input.addEventListener("input", applyFilter);
    topic.addEventListener("change", applyFilter);
    clear.addEventListener("click", clearSearch);
    input.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.preventDefault();
        clearSearch();
      }
    });

    applyFilter();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
