const $ = (s) => document.querySelector(s);

const state = {
  user: null,
  cases: [],
  transports: [],
  timers: [],
  users: [],
  adminOverview: null
};

const JVA_LABEL = "Justivollzugsanstallt Köln";
const LOADING_MIN_MS = 1600;
const loadingStartedAt = Date.now();
const SETTINGS_KEY = "haft_ui_settings_v1";
const defaultUiSettings = {
  bgColor: "#1f4f70",
  cursor: "default",
  watermarkEnabled: true,
  watermarkOpacity: 9
};
let uiSettings = { ...defaultUiSettings };
let autoRefreshHandle = null;
let refreshInFlight = false;

function hideLoadingScreen() {
  const el = $("#loadingScreen");
  if (!el) return;
  const elapsed = Date.now() - loadingStartedAt;
  const wait = Math.max(0, LOADING_MIN_MS - elapsed);
  setTimeout(() => {
    el.classList.add("is-hidden");
    setTimeout(() => {
      el.remove();
    }, 320);
  }, wait);
}

function formatTransportOrigin(value) {
  if (value === "SG") return JVA_LABEL;
  if (value === "Justizvollzugsanstalt Köln") return JVA_LABEL;
  return value;
}

function loadUiSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    uiSettings = { ...defaultUiSettings, ...parsed };
  } catch (_err) {
    uiSettings = { ...defaultUiSettings };
  }
}

function saveUiSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(uiSettings));
}

function applyUiSettings() {
  document.documentElement.style.setProperty("--custom-bg", uiSettings.bgColor);
  document.body.style.cursor = uiSettings.cursor;
  const wm = $("#bgWatermark");
  if (wm) {
    wm.classList.toggle("hidden", !uiSettings.watermarkEnabled);
    wm.style.opacity = String(Number(uiSettings.watermarkOpacity) / 100);
  }
}

function syncSettingsForm() {
  if ($("#bgColorInput")) $("#bgColorInput").value = uiSettings.bgColor;
  if ($("#cursorSelect")) $("#cursorSelect").value = uiSettings.cursor;
  if ($("#watermarkToggle")) $("#watermarkToggle").checked = !!uiSettings.watermarkEnabled;
  if ($("#watermarkOpacity")) $("#watermarkOpacity").value = String(uiSettings.watermarkOpacity);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_err) {
    data = null;
  }
  if (!res.ok) {
    const msg = data?.error || `API-Fehler ${res.status}: ${text.slice(0, 120) || "Unbekannt"}`;
    throw new Error(msg);
  }
  if (!data) {
    throw new Error("API hat keine gueltige JSON-Antwort geliefert.");
  }
  return data;
}

function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  el.classList.toggle("error", isError);
  setTimeout(() => el.classList.add("hidden"), 2600);
}

function applyTheme(theme) {
  document.body.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  $("#themeToggle").textContent = theme === "dark" ? "Light Mode" : "Dark Mode";
}

function initTheme() {
  const stored = localStorage.getItem("theme");
  applyTheme(stored === "dark" ? "dark" : "light");
}

function fillCaseSelect(selectId) {
  const sel = $(selectId);
  if (!sel) return;
  sel.innerHTML = state.cases
    .map((c) => `<option value="${c.id}">${c.aktenzeichen} | ${c.person_name} | Stufe ${c.security_level}</option>`)
    .join("");
}

function formatSecondsToClock(totalSeconds) {
  const sec = Math.max(0, Number(totalSeconds || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

function formatTimerStatus(status) {
  if (status === "laeuft") return "Laeuft";
  if (status === "pausiert") return "Pausiert";
  if (status === "abgelaufen") return "Abgelaufen";
  return "Nicht gesetzt";
}

function drawTimers() {
  $("#timerRows").innerHTML = state.timers
    .map(
      (t) =>
        `<tr>
          <td>${t.aktenzeichen}</td>
          <td>${t.person_name}</td>
          <td>${formatTimerStatus(t.timer_status)}</td>
          <td>${formatSecondsToClock(t.timer_remaining_seconds)}</td>
          <td>${formatSecondsToClock(t.timer_total_seconds)}</td>
        </tr>`
    )
    .join("");
}

async function loadTimers() {
  state.timers = await api("/api/timers");
  drawTimers();
}

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || "");
      const base64 = raw.includes(",") ? raw.split(",")[1] : "";
      resolve(base64);
    };
    reader.onerror = () => reject(new Error("Datei konnte nicht gelesen werden."));
    reader.readAsDataURL(file);
  });
}

function drawAttachments(rows) {
  $("#attachmentRows").innerHTML = rows
    .map(
      (r) =>
        `<tr>
          <td>${r.created_at}</td>
          <td>${r.filename}</td>
          <td>${r.mime_type}</td>
          <td>${formatFileSize(r.file_size)}</td>
          <td><a href="/api/attachments/${r.id}/view" target="_blank" rel="noopener">Ansehen</a> | <a href="/api/attachments/${r.id}/download" target="_blank" rel="noopener">Download</a></td>
        </tr>`
    )
    .join("");
}

async function loadAttachments() {
  const select = $("#attachmentCaseId");
  if (!select || !select.value) {
    $("#attachmentRows").innerHTML = "";
    return;
  }
  const rows = await api(`/api/cases/${Number(select.value)}/attachments`);
  drawAttachments(rows);
}

function drawCases() {
  $("#caseRows").innerHTML = state.cases
    .map(
      (c) => `<tr>
      <td>${c.id}</td><td>${c.aktenzeichen}</td><td>${c.person_name}</td>
      <td>${c.status}</td><td>${c.security_level}</td><td>${formatTransportOrigin(c.detention_source)}</td>
      <td>${c.cell_number || "-"}</td><td>${c.inmate_info || ""}</td><td>${c.case_notes || ""}</td>
      <td><button type="button" class="case-edit-btn" data-case-id="${c.id}">Bearbeiten</button> <button type="button" class="case-delete-btn" data-case-id="${c.id}">Loeschen</button></td>
    </tr>`
    )
    .join("");
}

async function loadCases() {
  state.cases = await api("/api/cases");
  drawCases();
  fillCaseSelect("#logCaseId");
  fillCaseSelect("#transportCaseId");
  fillCaseSelect("#releaseCaseId");
  fillCaseSelect("#attachmentCaseId");
  fillCaseSelect("#timerCaseId");
  await loadAttachments();
}

async function loadDashboard() {
  const data = await api("/api/dashboard");
  $("#mCases").textContent = data.stats.cases_total;
  $("#mTransports").textContent = data.stats.transports_open;
  $("#mLogs").textContent = data.stats.logs_total;
  $("#mReleases").textContent = data.stats.releases_total;
  $("#dashLogs").innerHTML = data.latestLogs
    .map(
      (l) => `<tr><td>${l.created_at}</td><td>${l.aktenzeichen}</td><td>${l.channel}</td><td>${l.level}</td><td>${l.message}</td></tr>`
    )
    .join("");
  $("#dashCases").innerHTML = data.latestCases
    .map((c) => `<tr><td>${c.created_at}</td><td>${c.aktenzeichen}</td><td>${c.person_name}</td><td>${c.status}</td></tr>`)
    .join("");
  $("#dashTransports").innerHTML = data.latestTransports
    .map((t) => `<tr><td>${t.created_at}</td><td>${t.aktenzeichen}</td><td>${t.status}</td><td>${t.scheduled_at}</td></tr>`)
    .join("");
  $("#dashReleases").innerHTML = data.latestReleases
    .map((r) => `<tr><td>${r.created_at}</td><td>${r.aktenzeichen}</td><td>${r.actor_role}</td><td>${r.actor_name}</td><td>${r.decision_date}</td></tr>`)
    .join("");
}

async function loadLogs() {
  const rows = await api("/api/logs");
  $("#logRows").innerHTML = rows
    .map(
      (r) => `<tr><td>${r.created_at}</td><td>${r.aktenzeichen}</td><td>${r.channel}</td><td>${r.level}</td><td>${r.message}</td></tr>`
    )
    .join("");
}

async function loadTransports() {
  state.transports = await api("/api/transports");
  $("#transportRows").innerHTML = state.transports
    .map(
      (r) =>
        `<tr><td>${r.scheduled_at}</td><td>${r.aktenzeichen}</td><td>${r.from_location}</td><td>${r.to_location}</td><td>${formatTransportOrigin(r.transport_type)}</td><td>${r.status}</td><td><button type="button" class="transport-edit-btn" data-transport-id="${r.id}">Bearbeiten</button> <button type="button" class="transport-delete-btn" data-transport-id="${r.id}">Loeschen</button></td></tr>`
    )
    .join("");
}

async function loadCurrentInmates() {
  const rows = await api("/api/inmates/current");
  $("#inmateRows").innerHTML = rows
    .map(
      (r) =>
        `<tr><td>${r.aktenzeichen}</td><td>${r.person_name}</td><td>${r.status}</td><td>${r.security_level}</td><td>${formatTransportOrigin(r.detention_source)}</td><td>${r.cell_number || "-"}</td><td>${formatTimerStatus(r.timer_status)}</td><td>${formatSecondsToClock(r.timer_remaining_seconds)}</td><td>${formatSecondsToClock(r.timer_total_seconds)}</td><td>${r.inmate_info || ""}</td><td>${r.case_notes || ""}</td></tr>`
    )
    .join("");
}

function syncCellVisibility(sourceSelector, labelSelector, selectSelector) {
  const source = $(sourceSelector);
  const label = $(labelSelector);
  const select = $(selectSelector);
  if (!source || !label || !select) return;
  const isUHaft = String(source.value || "").trim() === "U-Haft";
  label.classList.toggle("hidden", !isUHaft);
  select.required = isUHaft;
  if (!isUHaft) select.value = "";
}

async function loadCurrentTransports() {
  const rows = await api("/api/transports/current");
  $("#transportCurrentRows").innerHTML = rows
    .map(
      (r) =>
        `<tr><td>${r.scheduled_at}</td><td>${r.aktenzeichen}</td><td>${r.from_location}</td><td>${r.to_location}</td><td>${formatTransportOrigin(r.transport_type)}</td><td>${r.status}</td><td>${r.notes || ""}</td></tr>`
    )
    .join("");
}

async function loadReleases() {
  const rows = await api("/api/releases");
  $("#releaseRows").innerHTML = rows
    .map(
      (r) => `<tr><td>${r.decision_date}</td><td>${r.aktenzeichen}</td><td>${r.actor_role}</td><td>${r.actor_name}</td><td>${r.actor_dienstnummer}</td><td>${r.reason}</td></tr>`
    )
    .join("");
}

async function loadUsers() {
  if (!state.user || state.user.role !== "Admin") return;
  const data = await api("/api/users");
  state.users = data.users;
  renderUsersTable();
}

function renderUsersTable() {
  const search = String($("#adminUserSearch")?.value || "").trim().toLowerCase();
  const roleFilter = String($("#adminRoleFilter")?.value || "").trim();

  const filtered = state.users.filter((u) => {
    if (roleFilter && u.role_label !== roleFilter) return false;
    if (!search) return true;
    return [u.username, u.full_name, u.dienstnummer].some((v) => String(v || "").toLowerCase().includes(search));
  });

  $("#userRows").innerHTML = filtered
    .map(
      (u) =>
        `<tr>
          <td>${u.id}</td><td>${u.username}</td><td>${u.full_name}</td><td>${u.role_label}</td><td>${u.dienstnummer}</td><td>${u.security_clearance}</td>
          <td>${u.force_password_change ? "Einmalpasswort aktiv" : "Normal"}</td>
          <td><button type="button" class="user-edit-btn" data-user-id="${u.id}">Bearbeiten</button> <button type="button" class="user-reset-one-time-btn" data-user-id="${u.id}">Einmalpasswort</button> <button type="button" class="user-delete-btn" data-user-id="${u.id}">Loeschen</button></td>
        </tr>`
    )
    .join("");
}

function setUserEditForm(user) {
  $("#editUserId").value = String(user.id);
  $("#editUsername").value = user.username;
  $("#editFullName").value = user.full_name;
  $("#editRole").value = user.role_label;
  $("#editDienstnummer").value = user.dienstnummer;
  $("#editSecurityClearance").value = String(user.security_clearance);
}

async function loadAdminOverview() {
  if (!state.user || state.user.role !== "Admin") return;
  const data = await api("/api/admin/overview");
  state.adminOverview = data;
  $("#aUsersTotal").textContent = String(data.stats.users_total || 0);
  $("#aAdminsTotal").textContent = String(data.stats.admins_total || 0);
  $("#aForcePwdTotal").textContent = String(data.stats.users_force_password_change || 0);
  $("#aRolesSummary").textContent = data.usersByRole.map((r) => `${r.role_label}: ${r.count}`).join(" | ") || "-";
}

async function refreshAll() {
  if (refreshInFlight) return;
  refreshInFlight = true;
  try {
    await loadCases();
    await Promise.all([loadDashboard(), loadLogs(), loadTransports(), loadCurrentTransports(), loadCurrentInmates(), loadReleases(), loadTimers()]);
    if (state.user && state.user.role === "Admin") {
      await Promise.all([loadUsers(), loadAdminOverview()]);
    }
  } finally {
    refreshInFlight = false;
  }
}

function startAutoRefresh() {
  if (autoRefreshHandle) clearInterval(autoRefreshHandle);
  autoRefreshHandle = setInterval(async () => {
    if (!state.user) return;
    try {
      await refreshAll();
    } catch (_err) {
      // ignore background refresh errors
    }
  }, 15000);
}

function stopAutoRefresh() {
  if (!autoRefreshHandle) return;
  clearInterval(autoRefreshHandle);
  autoRefreshHandle = null;
}

function setTab(id) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === id));
  document.querySelectorAll(".tab-content").forEach((c) => c.classList.toggle("active", c.id === id));
}

function setAdminUI(isAdmin) {
  $("#adminTabBtn").classList.toggle("hidden", !isAdmin);
}

function setForcePasswordChangeUI(forceChange) {
  const forceCard = $("#forcePasswordCard");
  const tabs = document.querySelector(".tabs");
  if (!forceCard || !tabs) return;
  forceCard.classList.toggle("hidden", !forceChange);
  tabs.classList.toggle("hidden", !!forceChange);
  document.querySelectorAll(".tab-content").forEach((c) => c.classList.toggle("hidden", !!forceChange));
}

function showApp(user) {
  state.user = user;
  $("#loginCard").classList.add("hidden");
  $("#appSection").classList.remove("hidden");
  $("#userInfo").textContent = `${user.fullName} | ${user.role} | Stufe ${user.securityClearance} | Dienstnr. ${user.dienstnummer}`;
  setAdminUI(user.role === "Admin");
  if ($("#accName")) $("#accName").textContent = user.fullName;
  if ($("#accUsername")) $("#accUsername").textContent = user.username;
  if ($("#accRole")) $("#accRole").textContent = user.role;
  if ($("#accDienstnummer")) $("#accDienstnummer").textContent = user.dienstnummer;
  if ($("#accLevel")) $("#accLevel").textContent = String(user.securityClearance);
  setForcePasswordChangeUI(!!user.forcePasswordChange);
  if (user.forcePasswordChange) {
    stopAutoRefresh();
  } else {
    startAutoRefresh();
  }
}

function showLogin() {
  state.user = null;
  $("#appSection").classList.add("hidden");
  $("#loginCard").classList.remove("hidden");
  $("#userInfo").textContent = "";
  setAdminUI(false);
  setForcePasswordChangeUI(false);
  stopAutoRefresh();
}

$("#themeToggle").addEventListener("click", () => {
  const next = document.body.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
});

$("#appearanceForm").addEventListener("submit", (e) => {
  e.preventDefault();
  uiSettings.bgColor = $("#bgColorInput").value || defaultUiSettings.bgColor;
  uiSettings.cursor = $("#cursorSelect").value || defaultUiSettings.cursor;
  uiSettings.watermarkEnabled = $("#watermarkToggle").checked;
  uiSettings.watermarkOpacity = Number($("#watermarkOpacity").value || defaultUiSettings.watermarkOpacity);
  saveUiSettings();
  applyUiSettings();
  toast("Einstellungen gespeichert.");
});

$("#bgColorInput").addEventListener("input", () => {
  uiSettings.bgColor = $("#bgColorInput").value || defaultUiSettings.bgColor;
  applyUiSettings();
});

$("#cursorSelect").addEventListener("change", () => {
  uiSettings.cursor = $("#cursorSelect").value || defaultUiSettings.cursor;
  applyUiSettings();
});

$("#watermarkToggle").addEventListener("change", () => {
  uiSettings.watermarkEnabled = $("#watermarkToggle").checked;
  applyUiSettings();
});

$("#watermarkOpacity").addEventListener("input", () => {
  uiSettings.watermarkOpacity = Number($("#watermarkOpacity").value || defaultUiSettings.watermarkOpacity);
  applyUiSettings();
});

$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    const data = await api("/api/login", {
      method: "POST",
      body: JSON.stringify({
        username: form.get("username"),
        password: form.get("password")
      })
    });
    showApp(data.user);
    if (!data.user.forcePasswordChange) {
      await refreshAll();
    }
    toast("Login erfolgreich.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#logoutBtn").addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
  } finally {
    showLogin();
    setTab("dashboard");
  }
});

document.querySelectorAll(".tab[data-tab]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const target = btn.dataset.tab;
    if (target === "admin" && (!state.user || state.user.role !== "Admin")) return;
    setTab(target);
    if (target === "admin") await Promise.all([loadUsers(), loadAdminOverview()]);
  });
});

document.querySelectorAll(".dash-nav[data-target-tab]").forEach((card) => {
  card.addEventListener("click", async () => {
    const target = card.dataset.targetTab;
    if (!target) return;
    setTab(target);
    if (target === "admin" && state.user && state.user.role === "Admin") {
      await loadUsers();
    }
  });
});

$("#passwordChangeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const currentPassword = String(form.get("currentPassword") || "");
  const newPassword = String(form.get("newPassword") || "");
  const confirmPassword = String(form.get("confirmPassword") || "");
  if (newPassword !== confirmPassword) {
    toast("Neues Passwort stimmt nicht ueberein.", true);
    return;
  }
  try {
    const data = await api("/api/password/change", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword })
    });
    state.user = data.user;
    showApp(data.user);
    e.target.reset();
    await refreshAll();
    toast("Passwort geaendert.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#caseForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api("/api/cases", {
      method: "POST",
      body: JSON.stringify({
        personName: form.get("personName"),
        status: form.get("status"),
        securityLevel: Number(form.get("securityLevel")),
        detentionSource: form.get("detentionSource"),
        cellNumber: form.get("cellNumber"),
        inmateInfo: form.get("inmateInfo"),
        caseNotes: form.get("caseNotes")
      })
    });
    e.target.reset();
    await refreshAll();
    toast("Akte gespeichert.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#casePdfFile").addEventListener("change", () => {
  const input = $("#casePdfFile");
  const nameField = $("#casePdfPersonName");
  if (!input || !nameField || !input.files || !input.files[0]) return;
  const raw = input.files[0].name || "";
  const suggested = raw.replace(/\.pdf$/i, "").replace(/[_\-]+/g, " ").trim();
  if (!nameField.value && suggested) nameField.value = suggested;
});

$("#casePdfForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const fileInput = $("#casePdfFile");
  const file = fileInput && fileInput.files ? fileInput.files[0] : null;
  if (!file) {
    toast("Bitte PDF-Datei auswaehlen.", true);
    return;
  }
  if (file.type !== "application/pdf") {
    toast("Nur PDF ist erlaubt.", true);
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    toast("Datei ist zu gross. Maximal 10 MB.", true);
    return;
  }

  try {
    const contentBase64 = await fileToBase64(file);
    const data = await api("/api/cases/from-pdf", {
      method: "POST",
      body: JSON.stringify({
        personName: form.get("personName"),
        status: form.get("status"),
        securityLevel: Number(form.get("securityLevel")),
        detentionSource: form.get("detentionSource"),
        cellNumber: form.get("cellNumber"),
        inmateInfo: form.get("inmateInfo"),
        caseNotes: form.get("caseNotes"),
        filename: file.name,
        mimeType: file.type,
        contentBase64
      })
    });
    e.target.reset();
    await refreshAll();
    toast(`Akte erstellt: ${data.aktenzeichen}`);
  } catch (err) {
    toast(err.message, true);
  }
});

$("#logForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api("/api/logs", {
      method: "POST",
      body: JSON.stringify({
        caseId: Number(form.get("caseId")),
        channel: form.get("channel"),
        level: form.get("level"),
        message: form.get("message")
      })
    });
    e.target.reset();
    fillCaseSelect("#logCaseId");
    await Promise.all([loadLogs(), loadDashboard()]);
    toast("Log gespeichert.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#transportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api("/api/transports", {
      method: "POST",
      body: JSON.stringify({
        caseId: Number(form.get("caseId")),
        fromLocation: form.get("fromLocation"),
        toLocation: form.get("toLocation"),
        transportType: form.get("transportType"),
        status: form.get("status"),
        scheduledAt: form.get("scheduledAt"),
        notes: form.get("notes")
      })
    });
    e.target.reset();
    fillCaseSelect("#transportCaseId");
    await Promise.all([loadTransports(), loadDashboard()]);
    toast("Transport gespeichert.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#releaseForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  try {
    await api("/api/releases", {
      method: "POST",
      body: JSON.stringify({
        caseId: Number(form.get("caseId")),
        decisionDate: form.get("decisionDate"),
        reason: form.get("reason"),
        actorName: form.get("actorName"),
        actorRole: form.get("actorRole"),
        actorDienstnummer: form.get("actorDienstnummer")
      })
    });
    e.target.reset();
    fillCaseSelect("#releaseCaseId");
    await Promise.all([loadReleases(), loadDashboard()]);
    toast("Entlassungseintrag gespeichert.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#attachmentCaseId").addEventListener("change", async () => {
  try {
    await loadAttachments();
  } catch (err) {
    toast(err.message, true);
  }
});

$("#attachmentForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const caseId = Number(form.get("caseId"));
  const fileInput = $("#attachmentFile");
  const file = fileInput && fileInput.files ? fileInput.files[0] : null;
  if (!caseId || !file) {
    toast("Akte und Datei sind erforderlich.", true);
    return;
  }
  if (!["application/pdf", "image/png"].includes(file.type)) {
    toast("Nur PDF oder PNG sind erlaubt.", true);
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    toast("Datei ist zu gross. Maximal 10 MB.", true);
    return;
  }

  try {
    const contentBase64 = await fileToBase64(file);
    await api(`/api/cases/${caseId}/attachments`, {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type,
        contentBase64
      })
    });
    e.target.reset();
    $("#attachmentCaseId").value = String(caseId);
    await loadAttachments();
    toast("Datei zur Akte hochgeladen.");
  } catch (err) {
    toast(err.message, true);
  }
});

async function callTimerAction(action) {
  const form = new FormData($("#timerForm"));
  const caseId = Number(form.get("caseId"));
  if (!caseId) {
    toast("Bitte eine Akte auswaehlen.", true);
    return;
  }

  const payload = {};
  if (action === "reset") {
    const minutes = Number(form.get("minutes"));
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
      toast("Minuten muessen zwischen 1 und 10080 liegen.", true);
      return;
    }
    payload.minutes = minutes;
  }

  await api(`/api/cases/${caseId}/timer/${action}`, {
    method: "POST",
    body: JSON.stringify(payload)
  });
}

$("#timerStartBtn").addEventListener("click", async () => {
  try {
    await callTimerAction("start");
    await refreshAll();
    toast("Timer fortgesetzt.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#timerPauseBtn").addEventListener("click", async () => {
  try {
    await callTimerAction("pause");
    await refreshAll();
    toast("Timer pausiert.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#timerResetBtn").addEventListener("click", async () => {
  try {
    await callTimerAction("reset");
    await refreshAll();
    toast("Timer neu gestartet.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#userForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user || state.user.role !== "Admin") {
    toast("Nur Admin kann User erstellen.", true);
    return;
  }
  const form = new FormData(e.target);
  try {
    await api("/api/users", {
      method: "POST",
      body: JSON.stringify({
        username: form.get("username"),
        password: form.get("password"),
        fullName: form.get("fullName"),
        role: form.get("role"),
        dienstnummer: form.get("dienstnummer"),
        securityClearance: Number(form.get("securityClearance"))
      })
    });
    e.target.reset();
    await loadUsers();
    toast("User erstellt.");
  } catch (err) {
    toast(err.message, true);
  }
});

$("#oneTimeUserForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user || state.user.role !== "Admin") {
    toast("Nur Admin kann Einmal-Zugaenge erstellen.", true);
    return;
  }
  const form = new FormData(e.target);
  try {
    const data = await api("/api/users/one-time", {
      method: "POST",
      body: JSON.stringify({
        username: form.get("username"),
        fullName: form.get("fullName"),
        role: form.get("role"),
        dienstnummer: form.get("dienstnummer"),
        securityClearance: Number(form.get("securityClearance"))
      })
    });
    e.target.reset();
    await loadUsers();
    const creds = data.credentials;
    toast("Einmal-Zugang erstellt.");
    alert(`Einmal-Zugang\nUsername: ${creds.username}\nEinmal-Passwort: ${creds.oneTimePassword}`);
  } catch (err) {
    toast(err.message, true);
  }
});

$("#adminUserSearch").addEventListener("input", () => {
  renderUsersTable();
});

$("#adminRoleFilter").addEventListener("change", () => {
  renderUsersTable();
});

$("#userEditForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.user || state.user.role !== "Admin") {
    toast("Nur Admin kann User bearbeiten.", true);
    return;
  }
  const form = new FormData(e.target);
  const userId = Number(form.get("id"));
  if (!userId) {
    toast("Bitte zuerst einen User aus der Tabelle auswaehlen.", true);
    return;
  }
  try {
    await api(`/api/users/${userId}`, {
      method: "PUT",
      body: JSON.stringify({
        username: form.get("username"),
        fullName: form.get("fullName"),
        role: form.get("role"),
        dienstnummer: form.get("dienstnummer"),
        securityClearance: Number(form.get("securityClearance"))
      })
    });
    await Promise.all([loadUsers(), loadAdminOverview()]);
    toast("User bearbeitet.");
  } catch (err) {
    toast(err.message, true);
  }
});

document.addEventListener("click", async (e) => {
  const editBtn = e.target.closest(".user-edit-btn");
  if (editBtn) {
    const userId = Number(editBtn.dataset.userId);
    const user = state.users.find((u) => Number(u.id) === userId);
    if (!user) return;
    setUserEditForm(user);
    toast(`User ${user.username} geladen.`);
    return;
  }

  const resetBtn = e.target.closest(".user-reset-one-time-btn");
  if (resetBtn) {
    const userId = Number(resetBtn.dataset.userId);
    const user = state.users.find((u) => Number(u.id) === userId);
    if (!user) return;
    if (!confirm(`Einmalpasswort fuer ${user.username} neu erstellen?`)) return;
    try {
      const data = await api(`/api/users/${userId}/reset-one-time-password`, { method: "POST" });
      await Promise.all([loadUsers(), loadAdminOverview()]);
      const creds = data.credentials;
      alert(`Einmal-Zugang\nUsername: ${creds.username}\nEinmal-Passwort: ${creds.oneTimePassword}`);
      toast("Einmalpasswort zurueckgesetzt.");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  const delBtn = e.target.closest(".user-delete-btn");
  if (delBtn) {
    const userId = Number(delBtn.dataset.userId);
    const user = state.users.find((u) => Number(u.id) === userId);
    if (!user) return;
    if (!confirm(`User ${user.username} wirklich loeschen?`)) return;

    try {
      await api(`/api/users/${userId}`, { method: "DELETE" });
      await Promise.all([loadUsers(), loadAdminOverview()]);
      toast("User geloescht.");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  const caseEditBtn = e.target.closest(".case-edit-btn");
  if (caseEditBtn) {
    const caseId = Number(caseEditBtn.dataset.caseId);
    const c = state.cases.find((x) => Number(x.id) === caseId);
    if (!c) return;

    const personName = prompt("Name Person:", c.person_name);
    if (personName === null) return;
    const status = prompt("Status:", c.status);
    if (status === null) return;
    const securityLevelRaw = prompt("Sicherheitsstufe (1-4):", String(c.security_level));
    if (securityLevelRaw === null) return;
    const detentionSource = prompt("Herkunft (U-Haft, Landespolizei, SG):", c.detention_source === JVA_LABEL ? "SG" : c.detention_source);
    if (detentionSource === null) return;
    let cellNumber = "";
    if (String(detentionSource).trim() === "U-Haft") {
      cellNumber = prompt("Zelle (1-10):", c.cell_number ? String(c.cell_number) : "") || "";
    }
    const inmateInfo = prompt("Insassen-Infos:", c.inmate_info || "");
    if (inmateInfo === null) return;
    const caseNotes = prompt("Akten-Notizen:", c.case_notes || "");
    if (caseNotes === null) return;

    try {
      await api(`/api/cases/${caseId}`, {
        method: "PUT",
        body: JSON.stringify({
          personName,
          status,
          securityLevel: Number(securityLevelRaw),
          detentionSource,
          cellNumber,
          inmateInfo,
          caseNotes
        })
      });
      await refreshAll();
      toast("Akte bearbeitet.");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  const caseDeleteBtn = e.target.closest(".case-delete-btn");
  if (caseDeleteBtn) {
    const caseId = Number(caseDeleteBtn.dataset.caseId);
    const c = state.cases.find((x) => Number(x.id) === caseId);
    if (!c) return;
    if (!confirm(`Akte ${c.aktenzeichen} wirklich loeschen?`)) return;

    try {
      await api(`/api/cases/${caseId}`, { method: "DELETE" });
      await refreshAll();
      toast("Akte geloescht.");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  const transportEditBtn = e.target.closest(".transport-edit-btn");
  if (transportEditBtn) {
    const transportId = Number(transportEditBtn.dataset.transportId);
    const t = state.transports.find((x) => Number(x.id) === transportId);
    if (!t) return;

    const caseIdRaw = prompt("Akte-ID:", String(t.case_id));
    if (caseIdRaw === null) return;
    const fromLocation = prompt("Von:", t.from_location);
    if (fromLocation === null) return;
    const toLocation = prompt("Nach:", t.to_location);
    if (toLocation === null) return;
    const transportType = prompt("Typ (U-Haft, Landespolizei, SG):", t.transport_type === JVA_LABEL ? "SG" : t.transport_type);
    if (transportType === null) return;
    const status = prompt("Status (geplant, unterwegs, abgeschlossen):", t.status);
    if (status === null) return;
    const scheduledAt = prompt("Termin:", t.scheduled_at);
    if (scheduledAt === null) return;
    const notes = prompt("Notiz:", t.notes || "");
    if (notes === null) return;

    try {
      await api(`/api/transports/${transportId}`, {
        method: "PUT",
        body: JSON.stringify({
          caseId: Number(caseIdRaw),
          fromLocation,
          toLocation,
          transportType,
          status,
          scheduledAt,
          notes
        })
      });
      await refreshAll();
      toast("Transport bearbeitet.");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }

  const transportDeleteBtn = e.target.closest(".transport-delete-btn");
  if (transportDeleteBtn) {
    const transportId = Number(transportDeleteBtn.dataset.transportId);
    const t = state.transports.find((x) => Number(x.id) === transportId);
    if (!t) return;
    if (!confirm(`Transport #${t.id} wirklich loeschen?`)) return;

    try {
      await api(`/api/transports/${transportId}`, { method: "DELETE" });
      await refreshAll();
      toast("Transport geloescht.");
    } catch (err) {
      toast(err.message, true);
    }
  }
});

async function boot() {
  loadUiSettings();
  applyUiSettings();
  syncSettingsForm();
  initTheme();
  try {
    const me = await api("/api/me");
    if (me.user) {
      showApp(me.user);
      if (!me.user.forcePasswordChange) {
        await refreshAll();
      }
      hideLoadingScreen();
      return;
    }
  } catch (_err) {
    // ignore
  }
  showLogin();
  hideLoadingScreen();
}

$("#caseDetentionSource").addEventListener("change", () => {
  syncCellVisibility("#caseDetentionSource", "#caseCellLabel", "#caseCellNumber");
});

$("#casePdfDetentionSource").addEventListener("change", () => {
  syncCellVisibility("#casePdfDetentionSource", "#casePdfCellLabel", "#casePdfCellNumber");
});

syncCellVisibility("#caseDetentionSource", "#caseCellLabel", "#caseCellNumber");
syncCellVisibility("#casePdfDetentionSource", "#casePdfCellLabel", "#casePdfCellNumber");

boot();
