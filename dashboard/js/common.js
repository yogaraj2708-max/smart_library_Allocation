/* ============================================================
   common.js — shared across index.html and admin.html
   Real API client (talks to the Flask backend), theme toggle,
   toasts, confirm dialog, clock/format helpers.
   ============================================================ */
(function (global) {
  "use strict";

  /* ---------------- theme ---------------- */
  const THEME_KEY = "sl-theme";

  function applyTheme(theme) {
    if (theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  }

  function currentTheme() {
    return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  }

  function toggleTheme() {
    const next = currentTheme() === "light" ? "dark" : "light";
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
    document.dispatchEvent(new CustomEvent("sl:theme-change", { detail: { theme: next } }));
    return next;
  }

  function initThemeToggles() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved) applyTheme(saved);
    } catch (e) {}
    document.querySelectorAll("#themeToggle, #themeToggleLogin").forEach((btn) => {
      btn.setAttribute("aria-label", "Toggle theme");
      btn.addEventListener("click", toggleTheme);
    });
  }

  /* ---------------- small dom / format helpers ---------------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function debounce(fn, wait) {
    let t;
    return function (...args) {
      clearTimeout(t);
      t = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  function pad(n) { return String(n).padStart(2, "0"); }

  function formatClock(d) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatDuration(totalMinutes) {
    const h = Math.floor(totalMinutes / 60);
    const m = Math.round(totalMinutes % 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function formatElapsed(totalMinutes) {
    const h = Math.floor(totalMinutes / 60);
    const m = Math.floor(totalMinutes % 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function relativeTime(date) {
    const s = Math.round((Date.now() - date.getTime()) / 1000);
    if (s < 10) return "just now";
    if (s < 60) return `${s}s ago`;
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    return `${h}h ago`;
  }

  function escapeHtml(str) {
    return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* count-up animation for stat values */
  function animateValue(el, to, opts) {
    if (!el) return;
    opts = opts || {};
    const suffix = opts.suffix || "";
    const duration = opts.duration || 700;
    const from = 0;
    const start = performance.now();
    function tick(now) {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const val = Math.round(from + (to - from) * eased);
      el.textContent = val + suffix;
      if (p < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function downloadCSV(filename, rows) {
    const csv = rows.map((r) => r.map(csvEscape).join(",")).join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
  function csvEscape(v) {
    v = String(v ?? "");
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }

  /* ---------------- theme-aware chart palette ---------------- */
  function chartPalette() {
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    return {
      text: v("--text-dim"),
      grid: v("--border"),
      ink: v("--ink"),
      accent: v("--accent"),
      accentSoft: v("--accent-soft"),
      font: "Inter, sans-serif",
    };
  }

  /* ============================================================
     API CLIENT — talks to the real Flask backend.
     Same origin (the backend serves this dashboard itself), so no
     CORS setup is needed; credentials:'include' keeps the admin
     session cookie flowing on every request.
     ============================================================ */
  const API_BASE = "";

  async function apiRequest(method, path, body) {
    let res;
    try {
      res = await fetch(API_BASE + path, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: "same-origin",
      });
    } catch (networkErr) {
      const err = new Error("Can't reach the server. Check it's running and try again.");
      err.offline = true;
      throw err;
    }

    let data = null;
    try { data = await res.json(); } catch (e) { /* empty body is fine */ }

    if (!res.ok) {
      const message = (data && (data.error || data.message)) || `Request failed (${res.status})`;
      const err = new Error(message);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  const api = {
    get: (path) => apiRequest("GET", path),
    post: (path, body) => apiRequest("POST", path, body ?? {}),
    put: (path, body) => apiRequest("PUT", path, body ?? {}),
    del: (path) => apiRequest("DELETE", path),
  };

  /* ============================================================
     TOASTS
     ============================================================ */
  function ensureToastStack() {
    let stack = $("#slToastStack");
    if (!stack) {
      stack = document.createElement("div");
      stack.id = "slToastStack";
      stack.className = "toast-stack";
      document.body.appendChild(stack);
    }
    return stack;
  }

  function toast(message, opts) {
    opts = opts || {};
    const type = opts.type === "error" ? "error" : "ok";
    const duration = opts.duration || (type === "error" ? 5000 : 3200);

    const stack = ensureToastStack();
    const el = document.createElement("div");
    el.className = "toast" + (type === "error" ? " error" : "");
    el.innerHTML = `<span class="toast-bar"></span><span class="toast-msg"></span><button class="toast-close" type="button" aria-label="Dismiss">&times;</button>`;
    el.querySelector(".toast-msg").textContent = message;
    stack.appendChild(el);

    let removed = false;
    function remove() {
      if (removed) return;
      removed = true;
      el.classList.add("leaving");
      setTimeout(() => el.remove(), 180);
    }
    el.querySelector(".toast-close").addEventListener("click", remove);
    const timer = setTimeout(remove, duration);
    el.addEventListener("mouseenter", () => clearTimeout(timer));
    return remove;
  }

  /* ============================================================
     CONFIRM DIALOG — replaces window.confirm()
     Usage: const ok = await SL.confirm({ title, body, confirmLabel, danger });
     ============================================================ */
  function confirmDialog(opts) {
    opts = opts || {};
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.innerHTML = `
        <div class="modal-card" role="alertdialog" aria-modal="true">
          <h2></h2>
          <p></p>
          <div class="modal-actions">
            <button class="btn btn-ghost" type="button" data-act="cancel"></button>
            <button class="btn ${opts.danger ? "btn-danger solid" : ""}" type="button" data-act="confirm"></button>
          </div>
        </div>`;
      overlay.querySelector("h2").textContent = opts.title || "Are you sure?";
      overlay.querySelector("p").textContent = opts.body || "";
      overlay.querySelector('[data-act="cancel"]').textContent = opts.cancelLabel || "Cancel";
      overlay.querySelector('[data-act="confirm"]').textContent = opts.confirmLabel || "Confirm";

      function close(result) {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
        resolve(result);
      }
      function onKey(e) { if (e.key === "Escape") close(false); }
      document.addEventListener("keydown", onKey);
      overlay.addEventListener("click", (e) => { if (e.target === overlay) close(false); });
      overlay.querySelector('[data-act="cancel"]').addEventListener("click", () => close(false));
      overlay.querySelector('[data-act="confirm"]').addEventListener("click", () => close(true));

      document.body.appendChild(overlay);
      overlay.querySelector('[data-act="confirm"]').focus();
    });
  }

  global.SL = {
    $, $$, debounce, pad, formatClock, formatDuration, formatElapsed, relativeTime,
    animateValue, downloadCSV, chartPalette, escapeHtml,
    initThemeToggles, toggleTheme, applyTheme, currentTheme,
    api, toast, confirm: confirmDialog,
  };
})(window);
