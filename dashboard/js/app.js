/* ============================================================
   app.js — public seat-availability dashboard (index.html)
   Polls the real backend (/api/seats). No demo/fake data.
   ============================================================ */
(function () {
  "use strict";
  const { $, $$, debounce, formatClock, formatElapsed, relativeTime, animateValue, escapeHtml, api } = SL;

  SL.initThemeToggles();

  const POLL_MS = 5000;

  let seats = [];               // flat list, as returned by the API
  let departments = [];         // [{name, prefix}] derived from seats
  let activeDept = "all";
  let activeStatusFilter = null; // null | "empty" | "occupied" | "overstay"
  let query = "";
  let lastUpdated = null;
  let openPopoverSeatId = null;

  /* ---------------- clock ---------------- */
  function tickClock() {
    $("#clock").textContent = formatClock(new Date());
    $("#updatedAgo").textContent = lastUpdated ? "Updated " + relativeTime(lastUpdated) : "—";
  }
  setInterval(tickClock, 1000);
  tickClock();

  /* ---------------- derived status ---------------- */
  function displayStatus(seat) {
    if (seat.status === "empty") return "empty";
    return seat.color === "orange" ? "overstay" : "occupied";
  }

  function liveElapsedMinutes(seat) {
    if (!seat.scan_in_time) return seat.elapsed_minutes;
    const ms = Date.now() - new Date(seat.scan_in_time).getTime();
    return Math.max(0, ms / 60000);
  }

  /* ---------------- connection status ---------------- */
  function setConnection(ok) {
    const dot = $("#statusDot");
    const text = $("#statusText");
    dot.classList.toggle("live", ok);
    dot.classList.toggle("down", !ok);
    text.textContent = ok ? "Live seating map" : "Reconnecting…";
  }

  /* ---------------- fetch + render loop ---------------- */
  async function refresh(first) {
    try {
      const data = await api.get("/api/seats");
      seats = data.seats || [];
      departments = deriveDepartments(seats);
      lastUpdated = new Date();
      setConnection(true);
      renderChips();
      renderStats(data.summary, first);
      renderSeats();
      if (openPopoverSeatId != null) {
        const s = seats.find((x) => x.seat_id === openPopoverSeatId);
        if (s) updatePopoverContent(s); else closePopover();
      }
    } catch (err) {
      setConnection(false);
      if (first) SL.toast(err.message || "Couldn't load the seat map.", { type: "error" });
    }
  }

  function deriveDepartments(seatList) {
    const map = new Map();
    seatList.forEach((s) => {
      if (!map.has(s.department_id)) {
        map.set(s.department_id, { id: s.department_id, name: s.department_name, prefix: s.seat_prefix });
      }
    });
    return Array.from(map.values()).sort((a, b) => a.prefix.localeCompare(b.prefix));
  }

  /* ---------------- stats + occupancy ring ---------------- */
  function renderStats(summary, first) {
    if (!summary) return;
    const cards = [
      ["cardEmpty", "statEmpty", summary.empty],
      ["cardOccupied", "statOccupied", summary.occupied - summary.overstay],
      ["cardOverstay", "statOverstay", summary.overstay],
      ["cardTotal", "statTotal", summary.total],
    ];
    cards.forEach(([cardId]) => $("#" + cardId).classList.remove("skeleton"));
    cards.forEach(([, valId, val]) => animateValue($("#" + valId), val, { duration: first ? 900 : 450 }));

    const pct = summary.total ? Math.round((summary.occupied / summary.total) * 100) : 0;
    const ring = $("#occupancyRing");
    ring.style.setProperty("--pct", pct);
    ring.classList.toggle("hot", pct >= 85);
    $("#occupancyPct").textContent = pct + "%";
    $("#occupancyHeadline").textContent =
      pct >= 85 ? "Reading room is nearly full" :
      pct >= 55 ? "Reading room is filling up" :
      pct >= 20 ? "Plenty of seats available" :
      "Reading room is quiet right now";
  }

  /* ---------------- dept chips ---------------- */
  function renderChips() {
    const row = $("#deptChipRow");
    const chips = [{ code: "all", name: "All", count: seats.length }].concat(
      departments.map((d) => ({
        code: d.prefix, name: d.prefix,
        count: seats.filter((s) => s.seat_prefix === d.prefix).length,
      }))
    );
    row.innerHTML = chips.map((c) => `
      <button class="chip${c.code === activeDept ? " active" : ""}" data-dept="${escapeHtml(c.code)}" type="button">
        ${escapeHtml(c.name)} <span class="count">${c.count}</span>
      </button>`).join("");
    $$(".chip[data-dept]", row).forEach((btn) => {
      btn.addEventListener("click", () => {
        activeDept = btn.dataset.dept;
        renderChips();
        renderSeats();
      });
    });
  }

  /* ---------------- status legend (clickable filter) ---------------- */
  function renderLegendState() {
    $$("#statusLegend .chip").forEach((chip) => {
      chip.classList.toggle("active", chip.dataset.status === activeStatusFilter);
    });
  }
  $$("#statusLegend .chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const status = chip.dataset.status;
      activeStatusFilter = activeStatusFilter === status ? null : status;
      renderLegendState();
      renderSeats();
    });
  });
  renderLegendState();

  /* ---------------- seat grid ---------------- */
  function matchesQuery(s) {
    if (!query) return true;
    const hay = [s.seat_label, s.department_name, s.seat_prefix, s.student_name, s.register_number]
      .filter(Boolean).join(" ").toLowerCase();
    return hay.includes(query);
  }

  function matchesStatusFilter(s) {
    if (!activeStatusFilter) return true;
    return displayStatus(s) === activeStatusFilter;
  }

  function renderSeats() {
    const wrap = $("#deptSections");
    const depts = activeDept === "all" ? departments : departments.filter((d) => d.prefix === activeDept);
    let anyVisible = false;

    wrap.innerHTML = depts.map((dept) => {
      const deptSeats = seats
        .filter((s) => s.seat_prefix === dept.prefix)
        .filter(matchesQuery)
        .filter(matchesStatusFilter)
        .sort((a, b) => a.row_num - b.row_num || a.col_num - b.col_num);
      if (!deptSeats.length) return "";
      anyVisible = true;
      const occ = deptSeats.filter((s) => s.status !== "empty").length;
      return `
        <div class="card dept-section" style="padding:18px 20px;">
          <div class="dept-header">
            <h3>${escapeHtml(dept.name)} <span class="mono" style="color:var(--text-faint);font-weight:500;">· ${escapeHtml(dept.prefix)}</span></h3>
            <span class="dept-count">${occ}/${deptSeats.length} occupied</span>
          </div>
          <div class="seat-grid">
            ${deptSeats.map(seatCellHtml).join("")}
          </div>
        </div>`;
    }).join("");

    if (!anyVisible) {
      const label = query ? `“${escapeHtml(query)}”` : "the current filters";
      wrap.innerHTML = `<div class="card empty-state" style="padding:40px 20px;">No seats match ${label}.</div>`;
    }
  }

  function seatCellHtml(s) {
    const status = displayStatus(s);
    const shortLabel = s.seat_label.replace(s.seat_prefix, "");
    return `<div class="seat ${status}${s.seat_id === openPopoverSeatId ? " selected" : ""}" data-seat-id="${s.seat_id}">${escapeHtml(shortLabel)}</div>`;
  }

  $("#deptSections").addEventListener("click", (e) => {
    const cell = e.target.closest(".seat");
    if (!cell) return;
    const seatId = Number(cell.dataset.seatId);
    const s = seats.find((x) => x.seat_id === seatId);
    if (!s) return;
    if (openPopoverSeatId === seatId) { closePopover(); return; }
    openPopover(s, cell);
  });

  /* ---------------- seat popover ---------------- */
  function openPopover(seat, anchorEl) {
    closePopover();
    openPopoverSeatId = seat.seat_id;
    anchorEl.classList.add("selected");
    const pop = document.createElement("div");
    pop.className = "seat-popover";
    pop.id = "seatPopover";
    document.body.appendChild(pop);
    positionPopover(pop, anchorEl);
    updatePopoverContent(seat);

    setTimeout(() => document.addEventListener("click", onOutsideClick), 0);
  }
  function positionPopover(pop, anchorEl) {
    const r = anchorEl.getBoundingClientRect();
    const top = r.bottom + 8;
    let left = r.left + r.width / 2 - pop.offsetWidth / 2;
    left = Math.max(10, Math.min(left, window.innerWidth - pop.offsetWidth - 10));
    pop.style.top = top + "px";
    pop.style.left = left + "px";
  }
  function updatePopoverContent(seat) {
    const pop = $("#seatPopover");
    if (!pop) return;
    const status = displayStatus(seat);
    if (status === "empty") {
      pop.innerHTML = `
        <div class="pop-title">${escapeHtml(seat.seat_label)}</div>
        <div class="pop-row"><span>Status</span><b>Free</b></div>
        <div class="pop-row"><span>Department</span><b>${escapeHtml(seat.department_name)}</b></div>`;
    } else {
      const mins = liveElapsedMinutes(seat);
      pop.innerHTML = `
        <div class="pop-title">${escapeHtml(seat.seat_label)}</div>
        <div class="pop-row"><span>Occupant</span><b>${escapeHtml(seat.student_name || "—")}</b></div>
        <div class="pop-row"><span>Department</span><b>${escapeHtml(seat.department_name)}</b></div>
        <div class="pop-row"><span>Seated for</span><b>${formatElapsed(mins)}${status === "overstay" ? " · overstay" : ""}</b></div>`;
    }
  }
  function closePopover() {
    const pop = $("#seatPopover");
    if (pop) pop.remove();
    if (openPopoverSeatId != null) {
      const cell = document.querySelector(`.seat[data-seat-id="${openPopoverSeatId}"]`);
      if (cell) cell.classList.remove("selected");
    }
    openPopoverSeatId = null;
    document.removeEventListener("click", onOutsideClick);
  }
  function onOutsideClick(e) {
    if (e.target.closest(".seat-popover") || e.target.closest(".seat")) return;
    closePopover();
  }
  window.addEventListener("resize", () => {
    const pop = $("#seatPopover");
    const cell = openPopoverSeatId != null ? document.querySelector(`.seat[data-seat-id="${openPopoverSeatId}"]`) : null;
    if (pop && cell) positionPopover(pop, cell);
  });

  /* ---------------- search ---------------- */
  $("#seatSearch").addEventListener("input", debounce((e) => {
    query = e.target.value.trim().toLowerCase();
    renderSeats();
  }, 150));

  /* ---------------- per-second local tick for elapsed labels ---------------- */
  setInterval(() => {
    if (openPopoverSeatId != null) {
      const s = seats.find((x) => x.seat_id === openPopoverSeatId);
      if (s) updatePopoverContent(s);
    }
  }, 1000);

  /* ---------------- boot + poll ---------------- */
  refresh(true);
  setInterval(() => refresh(false), POLL_MS);
})();
