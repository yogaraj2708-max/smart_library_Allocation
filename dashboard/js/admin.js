/* ============================================================
   admin.js — admin panel (admin.html)
   Talks to the real Flask backend. No demo/fake data.
   ============================================================ */
(function () {
  "use strict";
  const { $, $$, debounce, formatElapsed, relativeTime, animateValue, downloadCSV, chartPalette, escapeHtml, api } = SL;

  SL.initThemeToggles();

  /* ---------------- state ---------------- */
  let departments = [];     // [{department_id, department_name, seat_prefix, total_seats}]
  let students = [];        // as returned by /api/admin/students
  let sessions = [];        // as returned by /api/admin/sessions/active
  let studentSort = { key: "full_name", dir: "asc" };
  let studentQuery = "";
  let charts = {};
  let editingStudentId = null;

  const deptName = (id) => (departments.find((d) => d.department_id === id) || {}).department_name || "—";

  /* ============================================================
     LOGIN / SESSION
     ============================================================ */
  const loginView = $("#loginView");
  const adminView = $("#adminView");

  $("#loginBtn").addEventListener("click", handleLogin);
  $("#password").addEventListener("keydown", (e) => { if (e.key === "Enter") handleLogin(); });

  async function handleLogin() {
    const username = $("#username").value.trim();
    const password = $("#password").value;
    const btn = $("#loginBtn");
    const err = $("#loginError");
    err.textContent = "";

    if (!username || !password) {
      err.textContent = "Enter a username and password to continue.";
      return;
    }
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Signing in…";
    try {
      const data = await api.post("/api/admin/login", { username, password });
      showAdmin(data.username);
    } catch (e) {
      err.textContent = e.message || "Invalid credentials.";
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  }

  $("#logoutBtn").addEventListener("click", async () => {
    try { await api.post("/api/admin/logout"); } catch (e) { /* ignore */ }
    stopPolling();
    adminView.style.display = "none";
    loginView.style.display = "flex";
    $("#password").value = "";
    $("#password").focus();
  });

  function showAdmin(username) {
    loginView.style.display = "none";
    adminView.style.display = "block";
    $("#whoami").textContent = username;
    bootAdmin();
  }

  let booted = false;
  async function bootAdmin() {
    if (booted) { startPolling(); return; }
    booted = true;
    await loadDepartments();
    await Promise.all([
      refreshTopStats(),
      refreshStudents(),
      refreshSessions(),
      refreshActivity(),
      refreshCharts(),
    ]);
    document.addEventListener("sl:theme-change", refreshCharts);
    startPolling();
  }

  // Check for an existing session on page load (survives a refresh).
  (async function checkSession() {
    try {
      const data = await api.get("/api/admin/me");
      if (data.authenticated) showAdmin(data.username);
    } catch (e) { /* not logged in - show the login form */ }
  })();

  /* ---------------- polling ---------------- */
  let timers = [];
  function startPolling() {
    stopPolling();
    timers.push(setInterval(refreshSessions, 5000));
    timers.push(setInterval(tickSessionsLocally, 1000));
    timers.push(setInterval(refreshActivity, 8000));
    timers.push(setInterval(refreshTopStats, 15000));
  }
  function stopPolling() {
    timers.forEach(clearInterval);
    timers = [];
  }

  /* ============================================================
     TOP STAT STRIP
     ============================================================ */
  async function refreshTopStats() {
    try {
      const s = await api.get("/api/analytics/today-summary");
      ["cardCheckins", "cardActive", "cardAvgDuration", "cardOccRate"].forEach((id) => $("#" + id).classList.remove("skeleton"));
      animateValue($("#statCheckins"), s.checkins_today, { duration: 700 });
      animateValue($("#statActive"), s.active_now, { duration: 700 });
      $("#statAvgDuration").textContent = formatElapsed(s.avg_duration_minutes || 0);
      $("#statOccRate").textContent = s.occupancy_rate + "%";
    } catch (e) { /* keep last-known values on a transient failure */ }
  }

  /* ============================================================
     DEPARTMENTS
     ============================================================ */
  async function loadDepartments() {
    departments = await api.get("/api/admin/departments");
    $("#f_dept").innerHTML = departments
      .map((d) => `<option value="${d.department_id}">${escapeHtml(d.department_name)} (${escapeHtml(d.seat_prefix)})</option>`)
      .join("");
  }

  /* ============================================================
     TAP-TO-REGISTER
     ============================================================ */
  const tapPanel = $("#tapPanel");
  const regForm = $("#regFormFields");
  let listening = false;
  let listenSince = null;
  let pendingPollTimer = null;
  let detectedUid = null;

  // NOTE: the buttons inside #tapPanel (start/cancel/rescan/manual-entry)
  // are rendered dynamically by the functions below - each one binds its
  // own listeners right after it writes tapPanel.innerHTML, since the
  // elements don't exist in the DOM until that markup is injected.

  function startListening() {
    listening = true;
    detectedUid = null;
    listenSince = new Date().toISOString();
    tapPanel.className = "tap-panel listening";
    tapPanel.innerHTML = `
      <div class="tap-icon">${iconRfid()}</div>
      <div class="tap-title">Waiting for a tap…</div>
      <div class="tap-sub">Hold the new card against the reader</div>
      <button class="btn btn-ghost btn-sm" id="cancelTapBtnInner" type="button" style="margin-top:12px;">Cancel</button>`;
    $("#cancelTapBtnInner").addEventListener("click", stopListening);
    regForm.classList.add("form-hidden");
    clearInterval(pendingPollTimer);
    pendingPollTimer = setInterval(pollPendingScanActive, 900);
    pollPendingScanActive();
  }

  function stopListening() {
    listening = false;
    clearInterval(pendingPollTimer);
    pendingPollTimer = null;
    resetTapPanelIdle();
  }

  function resetTapPanelIdle() {
    detectedUid = null;
    $("#f_uid_hidden").value = "";
    tapPanel.className = "tap-panel";
    tapPanel.innerHTML = `
      <div class="tap-icon">${iconRfid()}</div>
      <div class="tap-title">Scan a card to register it</div>
      <div class="tap-sub">Tap any unregistered card on the reader — the tag ID fills in automatically</div>
      <button class="btn full" id="startTapBtn" type="button" style="margin-top:14px;">Scan a new card</button>
      <div style="margin-top:10px;"><button class="link-btn" id="manualEntryLink" type="button">Enter tag ID manually instead</button></div>`;
    $("#startTapBtn").addEventListener("click", startListening);
    $("#manualEntryLink").addEventListener("click", (e) => { e.preventDefault(); enterManualMode(); });
    regForm.classList.add("form-hidden");
  }

  function enterManualMode() {
    listening = false;
    clearInterval(pendingPollTimer);
    detectedUid = null;
    tapPanel.className = "tap-panel detected";
    tapPanel.innerHTML = `
      <div class="field" style="margin-bottom:0;">
        <label for="f_uid_manual">NFC tag UID</label>
        <input id="f_uid_manual" placeholder="e.g. A1B2C3D4" autocomplete="off" />
        <div class="field-hint">Prefer tapping the card instead? <button class="link-btn" id="backToTapLink" type="button">Scan it</button></div>
      </div>`;
    $("#f_uid_manual").addEventListener("input", (e) => {
      $("#f_uid_hidden").value = e.target.value.trim().toUpperCase();
    });
    $("#backToTapLink").addEventListener("click", startListening);
    regForm.classList.remove("form-hidden");
  }

  function onCardDetected(uid) {
    detectedUid = uid;
    listening = false;
    clearInterval(pendingPollTimer);
    tapPanel.className = "tap-panel detected";
    tapPanel.innerHTML = `
      <div class="tap-detected-row">
        <div>
          <div class="tap-uid-label">Card detected</div>
          <div class="tap-uid">${escapeHtml(uid)}</div>
        </div>
        <button class="link-btn" id="rescanBtn" type="button">Scan a different card</button>
      </div>`;
    $("#rescanBtn").addEventListener("click", startListening);
    $("#f_uid_hidden").value = uid;
    regForm.classList.remove("form-hidden");
    $("#f_name").focus();
    api.del("/api/admin/pending-scan").catch(() => {});
  }

  async function pollPendingScanActive() {
    if (!listening) return;
    try {
      const data = await api.get("/api/admin/pending-scan?since=" + encodeURIComponent(listenSince));
      if (data.uid) {
        const existing = students.find((s) => s.nfc_uid === data.uid);
        if (existing) {
          SL.toast(`That card is already registered to ${existing.full_name}.`, { type: "error" });
          api.del("/api/admin/pending-scan").catch(() => {});
          listenSince = new Date().toISOString();
          return;
        }
        onCardDetected(data.uid);
      }
    } catch (e) { /* keep listening through transient errors */ }
  }

  resetTapPanelIdle();

  /* ---------------- register submit ---------------- */
  $("#addStudentBtn").addEventListener("click", async () => {
    const uid = $("#f_uid_hidden").value.trim().toUpperCase();
    const name = $("#f_name").value.trim();
    const reg = $("#f_reg").value.trim().toUpperCase();
    const departmentId = Number($("#f_dept").value);
    const gender = $("#f_gender").value;
    const msg = $("#addStudentMsg");
    msg.className = "error-text";

    if (!uid) { msg.textContent = "Scan a card or enter a tag ID first."; return; }
    if (!name || !reg) { msg.textContent = "Fill in the student's name and register number."; return; }

    const btn = $("#addStudentBtn");
    btn.disabled = true;
    try {
      await api.post("/api/admin/students", {
        nfc_uid: uid, full_name: name, register_number: reg,
        department_id: departmentId, gender,
      });
      msg.className = "error-text success";
      msg.textContent = `Registered ${name} (${reg}).`;
      SL.toast(`${name} was registered.`);
      ["f_name", "f_reg"].forEach((id) => ($("#" + id).value = ""));
      resetTapPanelIdle();
      await Promise.all([refreshStudents(), refreshActivity()]);
      setTimeout(() => { if (msg.textContent.startsWith("Registered")) msg.textContent = ""; }, 3500);
    } catch (e) {
      msg.textContent = e.message || "Could not register this student.";
    } finally {
      btn.disabled = false;
    }
  });

  /* ============================================================
     STUDENTS TABLE
     ============================================================ */
  async function refreshStudents() {
    students = await api.get("/api/admin/students");
    renderStudents();
  }

  function renderStudents() {
    const q = studentQuery;
    let rows = students.filter((s) =>
      !q || [s.full_name, s.register_number, s.department_name, s.nfc_uid].join(" ").toLowerCase().includes(q)
    );
    rows.sort((a, b) => {
      const av = String(a[studentSort.key] ?? "").toLowerCase();
      const bv = String(b[studentSort.key] ?? "").toLowerCase();
      const cmp = av < bv ? -1 : av > bv ? 1 : 0;
      return studentSort.dir === "asc" ? cmp : -cmp;
    });

    const body = $("#studentsTableBody");
    body.innerHTML = rows.map((s) => `
      <tr>
        <td>${escapeHtml(s.full_name)}</td>
        <td class="mono">${escapeHtml(s.register_number)}</td>
        <td>${escapeHtml(s.department_name)}</td>
        <td class="mono">${escapeHtml(s.nfc_uid)}</td>
        <td>
          <div class="row-actions">
            <button class="row-action" data-act="edit" data-id="${s.student_id}" title="Edit student" type="button">${iconEdit()}</button>
            <button class="row-action danger" data-act="delete" data-id="${s.student_id}" title="Remove student" type="button">${iconTrash()}</button>
          </div>
        </td>
      </tr>`).join("");

    $("#studentsEmpty").style.display = rows.length ? "none" : "block";

    $$('[data-act="edit"]', body).forEach((btn) => btn.addEventListener("click", () => openEditModal(Number(btn.dataset.id))));
    $$('[data-act="delete"]', body).forEach((btn) => btn.addEventListener("click", () => handleDeleteStudent(Number(btn.dataset.id))));
  }

  $("#studentSearch").addEventListener("input", debounce((e) => {
    studentQuery = e.target.value.trim().toLowerCase();
    renderStudents();
  }, 150));

  $$("th.sortable").forEach((th) => {
    th.addEventListener("click", () => {
      const key = th.dataset.key;
      if (studentSort.key === key) studentSort.dir = studentSort.dir === "asc" ? "desc" : "asc";
      else studentSort = { key, dir: "asc" };
      $$("th.sortable").forEach((t) => t.classList.remove("asc", "desc"));
      th.classList.add(studentSort.dir);
      renderStudents();
    });
  });

  $("#exportStudentsBtn").addEventListener("click", () => {
    downloadCSV("registered-students.csv", [
      ["Name", "Register Number", "Department", "UID"],
      ...students.map((s) => [s.full_name, s.register_number, s.department_name, s.nfc_uid]),
    ]);
  });

  async function handleDeleteStudent(id) {
    const s = students.find((x) => x.student_id === id);
    if (!s) return;
    const ok = await SL.confirm({
      title: "Remove this student?",
      body: `${s.full_name} (${s.register_number}) and their visit history will be permanently removed. This can't be undone.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/admin/students/${id}`);
      SL.toast(`${s.full_name} was removed.`);
      await Promise.all([refreshStudents(), refreshActivity()]);
    } catch (e) {
      SL.toast(e.message || "Could not remove this student.", { type: "error" });
    }
  }

  /* ---------------- edit modal ---------------- */
  const editOverlay = $("#editOverlay");
  function openEditModal(id) {
    const s = students.find((x) => x.student_id === id);
    if (!s) return;
    editingStudentId = id;
    $("#e_uid").value = s.nfc_uid;
    $("#e_name").value = s.full_name;
    $("#e_reg").value = s.register_number;
    $("#e_dept").innerHTML = departments.map((d) =>
      `<option value="${d.department_id}"${d.department_id === s.department_id ? " selected" : ""}>${escapeHtml(d.department_name)}</option>`
    ).join("");
    $("#e_gender").value = s.gender;
    $("#editMsg").textContent = "";
    editOverlay.style.display = "flex";
    $("#e_name").focus();
  }
  function closeEditModal() {
    editOverlay.style.display = "none";
    editingStudentId = null;
  }
  $("#editCancelBtn").addEventListener("click", closeEditModal);
  editOverlay.addEventListener("click", (e) => { if (e.target === editOverlay) closeEditModal(); });

  $("#editSaveBtn").addEventListener("click", async () => {
    const msg = $("#editMsg");
    msg.className = "error-text";
    const body = {
      nfc_uid: $("#e_uid").value.trim().toUpperCase(),
      full_name: $("#e_name").value.trim(),
      register_number: $("#e_reg").value.trim().toUpperCase(),
      department_id: Number($("#e_dept").value),
      gender: $("#e_gender").value,
    };
    if (!body.nfc_uid || !body.full_name || !body.register_number) {
      msg.textContent = "All fields are required.";
      return;
    }
    const btn = $("#editSaveBtn");
    btn.disabled = true;
    try {
      await api.put(`/api/admin/students/${editingStudentId}`, body);
      SL.toast("Student details updated.");
      closeEditModal();
      await Promise.all([refreshStudents(), refreshActivity()]);
    } catch (e) {
      msg.textContent = e.message || "Could not save changes.";
    } finally {
      btn.disabled = false;
    }
  });

  /* ============================================================
     ACTIVE SESSIONS
     ============================================================ */
  async function refreshSessions() {
    try {
      sessions = await api.get("/api/admin/sessions/active");
      renderSessions();
    } catch (e) { /* keep showing last-known sessions on a transient failure */ }
  }

  function renderSessions() {
    $("#activeCount").textContent = sessions.length;
    const body = $("#sessionsTableBody");
    body.innerHTML = sessions.map((s) => `
      <tr data-session-id="${s.session_id}" data-scan-in="${s.scan_in_time}">
        <td>${escapeHtml(s.full_name)}<div class="mono" style="color:var(--text-faint);font-size:11.5px;">${escapeHtml(s.register_number)}</div></td>
        <td>${escapeHtml(s.department_name)}</td>
        <td class="mono">${escapeHtml(s.seat_label)}</td>
        <td class="mono">${scannedInLabel(s.scan_in_time)}</td>
        <td class="mono elapsed-cell">${formatElapsed(s.elapsed_minutes)}</td>
        <td class="status-cell">${s.overstay
          ? `<span class="status-pill warn">Overstay</span>`
          : `<span class="status-pill">On time</span>`}</td>
        <td><button class="row-action danger" data-id="${s.session_id}" title="Check out" type="button">${iconLogout()}</button></td>
      </tr>`).join("");
    $("#sessionsEmpty").style.display = sessions.length ? "none" : "block";

    $$(".row-action", body).forEach((btn) => {
      btn.addEventListener("click", () => handleForceCheckout(Number(btn.dataset.id)));
    });
  }

  function scannedInLabel(isoTs) {
    const t = new Date(isoTs);
    return `${SL.pad(t.getHours())}:${SL.pad(t.getMinutes())}`;
  }

  // Smooth per-second ticking of elapsed time between the 5s server resyncs.
  function tickSessionsLocally() {
    $$("#sessionsTableBody tr").forEach((tr) => {
      const scanIn = tr.dataset.scanIn;
      if (!scanIn) return;
      const mins = Math.max(0, (Date.now() - new Date(scanIn).getTime()) / 60000);
      const cell = tr.querySelector(".elapsed-cell");
      if (cell) cell.textContent = formatElapsed(mins);
      const pill = tr.querySelector(".status-cell");
      if (pill && mins >= 120 && !pill.querySelector(".warn")) {
        pill.innerHTML = `<span class="status-pill warn">Overstay</span>`;
      }
    });
  }

  async function handleForceCheckout(sessionId) {
    const s = sessions.find((x) => x.session_id === sessionId);
    const ok = await SL.confirm({
      title: "Check this student out?",
      body: s ? `${s.full_name} will be scanned out of seat ${s.seat_label} and the seat freed up.` : "This will free up their seat.",
      confirmLabel: "Check out",
    });
    if (!ok) return;
    try {
      await api.post(`/api/admin/sessions/${sessionId}/checkout`);
      SL.toast("Checked out.");
      await Promise.all([refreshSessions(), refreshActivity(), refreshTopStats()]);
    } catch (e) {
      SL.toast(e.message || "Could not check this student out.", { type: "error" });
    }
  }

  $("#exportSessionsBtn").addEventListener("click", () => {
    downloadCSV("active-sessions.csv", [
      ["Name", "Register Number", "Department", "Seat", "Elapsed (min)", "Status"],
      ...sessions.map((s) => [s.full_name, s.register_number, s.department_name, s.seat_label, Math.round(s.elapsed_minutes), s.overstay ? "Overstay" : "On time"]),
    ]);
  });

  /* ============================================================
     ACTIVITY FEED
     ============================================================ */
  async function refreshActivity() {
    try {
      const logs = await api.get("/api/admin/logs?limit=25");
      renderActivity(logs);
    } catch (e) { /* keep showing last-known feed on a transient failure */ }
  }

  function activityIconType(eventType) {
    if (eventType === "scan_out" || eventType === "admin_checkout" || eventType === "night_sweep") return "out";
    if (eventType === "student_added") return "add";
    if (eventType === "student_removed") return "remove";
    return "in";
  }
  function activityIcon(type) {
    if (type === "out") return iconLogout();
    if (type === "add") return iconPlus();
    if (type === "remove") return iconTrash();
    return iconLogin();
  }

  function renderActivity(logs) {
    const feed = $("#activityFeed");
    feed.innerHTML = logs.map((l) => {
      const type = activityIconType(l.event_type);
      return `
      <div class="activity-item">
        <div class="activity-icon ${type}">${activityIcon(type)}</div>
        <div class="activity-body">
          <div class="line">${escapeHtml(l.description)}</div>
          <div class="time">${relativeTime(new Date(l.created_at.replace(" ", "T") + "Z"))}</div>
        </div>
      </div>`;
    }).join("");
    $("#activityEmpty").style.display = logs.length ? "none" : "block";
  }

  /* ============================================================
     CHARTS
     ============================================================ */
  async function refreshCharts() {
    try {
      const [peak, dept] = await Promise.all([
        api.get("/api/analytics/peak-hours"),
        api.get("/api/analytics/department-attendance"),
      ]);
      renderCharts(peak, dept);
    } catch (e) { /* leave charts as-is on a transient failure */ }
  }

  function renderCharts(peak, dept) {
    const pal = chartPalette();

    charts.peak?.destroy();
    charts.peak = new Chart($("#peakHoursChart"), {
      type: "line",
      data: {
        labels: peak.labels,
        datasets: [{
          data: peak.counts,
          borderColor: pal.ink,
          backgroundColor: pal.text,
          fill: true, tension: 0.35, pointRadius: 0, borderWidth: 2,
        }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false }, ticks: { color: pal.text, font: { family: pal.font, size: 10 }, maxTicksLimit: 8 } },
          y: { grid: { color: pal.grid }, ticks: { color: pal.text, font: { family: pal.font, size: 10.5 }, precision: 0 }, beginAtZero: true },
        },
      },
    });

    charts.dept?.destroy();
    charts.dept = new Chart($("#deptChart"), {
      type: "bar",
      data: {
        labels: dept.labels,
        datasets: [{ data: dept.counts, backgroundColor: pal.ink, borderRadius: 6, maxBarThickness: 34 }],
      },
      options: {
        plugins: { legend: { display: false } },
        scales: {
          x: { grid: { display: false }, ticks: { color: pal.text, font: { family: pal.font, size: 11 } } },
          y: { grid: { color: pal.grid }, ticks: { color: pal.text, font: { family: pal.font, size: 10.5 }, precision: 0 }, beginAtZero: true },
        },
      },
    });
  }

  /* ---------------- icons ---------------- */
  function iconTrash() { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`; }
  function iconLogout() { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`; }
  function iconLogin() { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>`; }
  function iconPlus() { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`; }
  function iconEdit() { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`; }
  function iconRfid() { return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="14" rx="2.5"/><path d="M7 10v6M11 10v6M15 3.5a7 7 0 0 1 0 6M18 2a10 10 0 0 1 0 9"/></svg>`; }
})();
