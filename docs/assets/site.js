/*
 * Orchestrate docs - shared shell enhancements (offline, no network/storage).
 * Mobile nav toggle: <button data-nav-toggle aria-controls="site-nav" aria-expanded="false">
 * Copy buttons: <button data-copy="text"> or <button data-copy-target="#code-id">
 */
(function () {
  "use strict";

  var root = document.documentElement;
  root.classList.add("js");

  function setupNavToggle() {
    var toggles = document.querySelectorAll("[data-nav-toggle]");
    for (var i = 0; i < toggles.length; i += 1) {
      var toggle = toggles[i];
      var header = toggle.closest(".site-header");
      if (!header) continue;

      toggle.addEventListener("click", function () {
        var open = this.getAttribute("aria-expanded") === "true";
        this.setAttribute("aria-expanded", open ? "false" : "true");
        header.setAttribute("data-nav-open", open ? "false" : "true");
      });
    }

    var headers = document.querySelectorAll(".site-header");
    for (var j = 0; j < headers.length; j += 1) {
      (function (header) {
        var nav = header.querySelector(".site-nav");
        var toggle = header.querySelector("[data-nav-toggle]");
        if (!nav || !toggle) return;

        nav.addEventListener("click", function (event) {
          var target = event.target;
          if (!target || !target.closest) return;
          if (!target.closest("a")) return;
          if (window.matchMedia && window.matchMedia("(max-width: 960px)").matches) {
            toggle.setAttribute("aria-expanded", "false");
            header.setAttribute("data-nav-open", "false");
          }
        });

        document.addEventListener("keydown", function (event) {
          if (event.key === "Escape" && header.getAttribute("data-nav-open") === "true") {
            toggle.setAttribute("aria-expanded", "false");
            header.setAttribute("data-nav-open", "false");
            toggle.focus();
          }
        });
      })(headers[j]);
    }
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      try {
        var area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.className = "sr-only";
        document.body.appendChild(area);
        area.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(area);
        if (ok) resolve();
        else reject(new Error("copy unavailable"));
      } catch (error) {
        reject(error);
      }
    });
  }

  function setupCopyButtons() {
    var buttons = document.querySelectorAll("[data-copy], [data-copy-target]");
    for (var i = 0; i < buttons.length; i += 1) {
      (function (button) {
        var timer = null;

        button.addEventListener("click", function () {
          var text = button.getAttribute("data-copy");
          if (text === null) {
            var selector = button.getAttribute("data-copy-target");
            var source = selector ? document.querySelector(selector) : null;
            text = source ? source.textContent : "";
          }
          if (!text) {
            button.setAttribute("data-copied", "false");
            return;
          }

          copyText(text).then(function () {
            button.setAttribute("data-copied", "true");
            button.setAttribute("data-copy-status", "Copied");
            if (timer) clearTimeout(timer);
            timer = setTimeout(function () {
              button.setAttribute("data-copied", "false");
              button.removeAttribute("data-copy-status");
              timer = null;
            }, 1800);
          }).catch(function () {
            button.setAttribute("data-copied", "false");
            button.setAttribute("data-copy-status", "Copy failed");
          });
        });
      })(buttons[i]);
    }
  }

  function init() {
    setupNavToggle();
    setupCopyButtons();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
