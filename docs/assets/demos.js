/*
 * Orchestrate docs - offline interactive landing demos.
 * In-memory state only: no network, no storage, no cookies. Every demo is deterministic.
 */
(function () {
  "use strict";

  var reduceMotion = typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function announce(root, message) {
    var region = root.querySelector("[data-demo-status]");
    if (region) region.textContent = message;
  }

  function showState(root, name, message) {
    var states = root.querySelectorAll("[data-demo-state]");
    for (var i = 0; i < states.length; i += 1) {
      var match = states[i].getAttribute("data-demo-state") === name;
      states[i].hidden = !match;
      if (match && message) states[i].textContent = message;
    }
  }

  function hideStates(root) {
    var states = root.querySelectorAll("[data-demo-state]");
    for (var i = 0; i < states.length; i += 1) states[i].hidden = true;
  }

  function setBusy(root, busy, message) {
    root.setAttribute("aria-busy", busy ? "true" : "false");
    if (busy && message) {
      showState(root, "loading", message);
      announce(root, message);
    } else {
      hideStates(root);
    }
  }

  function delay(root, ms, callback) {
    if (reduceMotion) {
      callback();
      return;
    }
    setTimeout(callback, ms);
  }

  // ---------- Demo 1: Kanvas board ----------

  function initBoardDemo(root) {
    var defaultCards = [
      { id: "card-1", title: "Shape CSV export goal", col: "todo" },
      { id: "card-2", title: "Plan report exporter", col: "todo" },
      { id: "card-3", title: "Review exporter change", col: "doing" }
    ];
    var columns = ["todo", "doing", "review", "done"];
    var cards = [];
    var selectedId = null;
    var nextId = 4;

    function cloneCards() {
      return defaultCards.map(function (card) {
        return { id: card.id, title: card.title, col: card.col };
      });
    }

    function render(moving) {
      for (var c = 0; c < columns.length; c += 1) {
        var list = root.querySelector('[data-col="' + columns[c] + '"]');
        if (!list) continue;
        list.textContent = "";
        for (var i = 0; i < cards.length; i += 1) {
          var card = cards[i];
          if (card.col !== columns[c]) continue;
          var item = document.createElement("li");
          var button = document.createElement("button");
          button.type = "button";
          button.className = "demo-card" + (moving === card.id ? " is-moving" : "");
          button.setAttribute("data-card", card.id);
          button.setAttribute("aria-pressed", card.id === selectedId ? "true" : "false");
          button.textContent = card.title;
          item.appendChild(button);
          list.appendChild(item);
        }
      }
      var remaining = cards.filter(function (card) { return card.col !== "done"; }).length;
      if (cards.length === 0) {
        showState(root, "empty", "Board is empty — add a card to begin.");
      } else if (remaining === 0) {
        showState(root, "empty", "Board is empty of open work — every card is done.");
      } else if (root.getAttribute("aria-busy") !== "true") {
        hideStates(root);
      }
    }

    function selected() {
      for (var i = 0; i < cards.length; i += 1) {
        if (cards[i].id === selectedId) return cards[i];
      }
      return null;
    }

    function reset() {
      cards = cloneCards();
      selectedId = null;
      nextId = 4;
      root.setAttribute("aria-busy", "false");
      render(null);
      announce(root, "Board reset: 3 cards in Backlog and Doing. Select a card, then advance it.");
    }

    root.addEventListener("click", function (event) {
      var target = event.target;
      var cardButton = target.closest ? target.closest("[data-card]") : null;
      if (cardButton) {
        selectedId = cardButton.getAttribute("data-card");
        hideStates(root);
        render(null);
        var picked = selected();
        announce(root, "Selected " + (picked ? picked.title : "card") + " in " + (picked ? picked.col : "todo") + ".");
        return;
      }
      var actionButton = target.closest ? target.closest("[data-action]") : null;
      if (!actionButton) return;
      var action = actionButton.getAttribute("data-action");
      if (action === "reset") {
        reset();
      } else if (action === "add-card") {
        cards.push({ id: "card-" + nextId, title: "New card " + nextId, col: "todo" });
        nextId += 1;
        hideStates(root);
        render(null);
        announce(root, "Added a new card to Backlog.");
      } else if (action === "advance-card") {
        var card = selected();
        if (!card) {
          showState(root, "error", "Invalid action: select a card before advancing it.");
          announce(root, "Invalid action: no card selected.");
          return;
        }
        var position = columns.indexOf(card.col);
        if (position >= columns.length - 1) {
          showState(root, "error", "Invalid transition: a done card cannot advance further.");
          announce(root, "Invalid transition: the selected card is already done.");
          return;
        }
        var movingId = card.id;
        setBusy(root, true, "Loading: moving " + card.title + "…");
        delay(root, 320, function () {
          card.col = columns[position + 1];
          root.setAttribute("aria-busy", "false");
          render(movingId);
          announce(root, card.title + " moved to " + card.col + ".");
        });
      }
    });
  }

  // ---------- Demo 2: stage pipeline ----------

  function initPipelineDemo(root) {
    var stages = ["Shape", "Plan", "Review gate", "Delegate", "Verify", "Done"];
    var current = -1;
    var running = false;

    function paint() {
      var items = root.querySelectorAll("[data-stage]");
      for (var i = 0; i < items.length; i += 1) {
        var state = "pending";
        if (running) {
          if (i < current) state = "done";
          else if (i === current) state = "active";
        }
        items[i].setAttribute("data-state", state);
      }
      var nextButton = root.querySelector('[data-action="next-stage"]');
      if (nextButton) {
        nextButton.disabled = running && current === stages.length - 1;
      }
    }

    function reset() {
      current = -1;
      running = false;
      root.setAttribute("aria-busy", "false");
      paint();
      showState(root, "empty", "Empty pipeline — no active run. Start the run to move through the stages.");
      announce(root, "Pipeline reset: no active run.");
    }

    root.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("[data-action]") : null;
      if (!button) return;
      var action = button.getAttribute("data-action");
      if (action === "reset") {
        reset();
      } else if (action === "start-run") {
        if (running) {
          showState(root, "error", "Invalid action: the run is already in progress.");
          announce(root, "Invalid action: run already started.");
          return;
        }
        setBusy(root, true, "Loading: starting the run…");
        delay(root, 300, function () {
          running = true;
          current = 0;
          root.setAttribute("aria-busy", "false");
          hideStates(root);
          paint();
          announce(root, "Run started at stage Shape.");
        });
      } else if (action === "next-stage") {
        if (!running) {
          showState(root, "error", "Invalid step: start the run before advancing stages.");
          announce(root, "Invalid step: no active run.");
          return;
        }
        if (current >= stages.length - 1) {
          showState(root, "error", "Invalid step: the run is already complete at Done.");
          announce(root, "Invalid step: run already complete.");
          return;
        }
        var nextIndex = current + 1;
        setBusy(root, true, "Loading: transitioning to " + stages[nextIndex] + "…");
        delay(root, 340, function () {
          current = nextIndex;
          root.setAttribute("aria-busy", "false");
          hideStates(root);
          paint();
          if (current === stages.length - 1) {
            announce(root, "Done: every stage is complete.");
          } else {
            announce(root, "Active stage: " + stages[current] + ".");
          }
        });
      } else if (action === "request-changes") {
        if (!running || current !== 2) {
          showState(root, "error", "Error: Request changes is only valid at the Review gate.");
          announce(root, "Error: Request changes is only valid at the Review gate.");
          return;
        }
        current = 1;
        paint();
        announce(root, "Changes requested at the Review gate: returned to Plan.");
      }
    });
  }

  // ---------- Demo 3: coordinator plan-review gate ----------

  function initGateDemo(root) {
    var verdictEl = root.querySelector("[data-verdict]");
    var planEl = root.querySelector("[data-plan]");
    var originalPlan = planEl ? planEl.innerHTML : "";
    var verdict = "pending";

    function setVerdict(value) {
      verdict = value;
      if (!verdictEl) return;
      verdictEl.setAttribute("data-verdict", value);
      verdictEl.textContent = value === "approved" ? "Approved" : value === "changes" ? "Changes requested" : "Awaiting review";
    }

    function reset() {
      if (planEl) {
        planEl.innerHTML = originalPlan;
        planEl.hidden = false;
      }
      setVerdict("pending");
      root.setAttribute("aria-busy", "false");
      hideStates(root);
      announce(root, "Review reset: plan awaiting a verdict.");
    }

    root.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("[data-action]") : null;
      if (!button) return;
      var action = button.getAttribute("data-action");
      if (action === "reset") {
        reset();
      } else if (action === "approve") {
        if (!planEl || planEl.hidden || planEl.textContent.trim() === "") {
          showState(root, "error", "Cannot approve: the plan is empty, so the review is invalid.");
          announce(root, "Invalid review: empty plan cannot be approved.");
          return;
        }
        setBusy(root, true, "Loading: recording approval…");
        delay(root, 280, function () {
          root.setAttribute("aria-busy", "false");
          hideStates(root);
          setVerdict("approved");
          announce(root, "Plan approved: draft cards may start.");
        });
      } else if (action === "request-changes") {
        if (!planEl || planEl.hidden) {
          showState(root, "error", "Cannot request changes: the plan is empty.");
          announce(root, "Invalid review: empty plan cannot be reviewed.");
          return;
        }
        setVerdict("changes");
        hideStates(root);
        announce(root, "Changes requested: the planner will revise and return a new plan.");
      } else if (action === "clear-plan") {
        if (planEl) {
          planEl.hidden = true;
          planEl.textContent = "";
        }
        setVerdict("pending");
        showState(root, "empty", "Plan is empty — nothing to review. Reset to restore the plan.");
        announce(root, "Plan cleared: review is empty.");
      }
    });
  }

  // ---------- Keyboard support ----------

  function initKeyboard() {
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        var roots = document.querySelectorAll("[data-demo]");
        for (var i = 0; i < roots.length; i += 1) {
          var status = roots[i].querySelector("[data-demo-status]");
          if (status) status.textContent = "Selection cleared. Use the buttons to continue.";
        }
        return;
      }
      var board = event.target.closest ? event.target.closest('[data-demo="kanvas-board"]') : null;
      if (!board) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      var buttons = board.querySelectorAll("[data-card]");
      if (buttons.length === 0) return;
      var active = document.activeElement;
      var index = -1;
      for (var j = 0; j < buttons.length; j += 1) {
        if (buttons[j] === active) index = j;
      }
      if (index === -1) return;
      event.preventDefault();
      var step = event.key === "ArrowRight" ? 1 : -1;
      var next = (index + step + buttons.length) % buttons.length;
      buttons[next].focus();
      buttons[next].click();
    });
  }

  function init() {
    var board = document.querySelector('[data-demo="kanvas-board"]');
    if (board) {
      initBoardDemo(board);
      var resetButton = board.querySelector('[data-action="reset"]');
      if (resetButton) resetButton.click();
    }
    var pipeline = document.querySelector('[data-demo="stage-pipeline"]');
    if (pipeline) {
      initPipelineDemo(pipeline);
      var pipelineReset = pipeline.querySelector('[data-action="reset"]');
      if (pipelineReset) pipelineReset.click();
    }
    var gate = document.querySelector('[data-demo="plan-review-gate"]');
    if (gate) {
      initGateDemo(gate);
      var gateReset = gate.querySelector('[data-action="reset"]');
      if (gateReset) gateReset.click();
    }
    initKeyboard();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
