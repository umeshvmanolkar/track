(function () {
  "use strict";

  const STORAGE_KEY = "earning_tracker_state_v1";
  const THEME_KEY = "earning_tracker_theme_v1";

  const $ = (id) => document.getElementById(id);

  function toISODate(dt) {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const d = String(dt.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function todayISO() {
    return toISODate(new Date());
  }

  function weekStartISO() {
    const now = new Date();
    const day = now.getDay();
    const diffToMon = day === 0 ? -6 : 1 - day;
    const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMon);
    return toISODate(monday);
  }

  function diffDays(startISO, endISO) {
    const [sy, sm, sd] = startISO.split("-").map(Number);
    const [ey, em, ed] = endISO.split("-").map(Number);
    const s = Date.UTC(sy, sm - 1, sd);
    const e = Date.UTC(ey, em - 1, ed);
    return Math.max(0, Math.round((e - s) / 86400000));
  }

  function loadState() {
    if (new URLSearchParams(window.location.search).get("reset") === "1") {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem("earning_tracker_inr_migrated");
      window.history.replaceState({}, "", window.location.pathname);
    }
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.entries)) {
          let cur = parsed.currency || "₹";
          if (cur === "$" && !localStorage.getItem("earning_tracker_inr_migrated")) {
            cur = "₹";
            localStorage.setItem("earning_tracker_inr_migrated", "1");
          }
          return {
            currency: cur,
            goal: Number(parsed.goal) > 0 ? Number(parsed.goal) : 50000,
            goalDays: Number(parsed.goalDays) >= 1 ? Math.round(Number(parsed.goalDays)) : 30,
            goalStartDate: parsed.goalStartDate || todayISO(),
            entries: parsed.entries
          };
        }
      }
    } catch {
      // Fallback to seed
    }
    const seed = window.TRACKER_SEED || {};
    return {
      currency: seed.currency || "₹",
      goal: Number(seed.goal) > 0 ? Number(seed.goal) : 50000,
      goalDays: Number(seed.goalDays) >= 1 ? Math.round(Number(seed.goalDays)) : 30,
      goalStartDate: todayISO(),
      entries: Array.isArray(seed.entries) ? [...seed.entries] : []
    };
  }

  let state = loadState();
  let selectedType = "earning";
  let pendingGoalUpdate = null;
  let pendingReset = false;

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      showToast("Storage full — please export a JSON backup.");
    }
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
      el.hidden = true;
    }, 2800);
  }

  function fmtMoney(val, showSign = false) {
    const cur = state.currency || "₹";
    const locale = cur === "₹" ? "en-IN" : "en-US";
    const abs = Math.abs(Number(val) || 0).toLocaleString(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
    if (showSign) {
      return `${val < 0 ? "-" : "+"}${cur}${abs}`;
    }
    return `${val < 0 ? "-" : ""}${cur}${abs}`;
  }

  function formatDateHeading(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const today = todayISO();
    const base = dt.toLocaleDateString("en-US", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric"
    });
    return isoDate === today ? `Today · ${base}` : base;
  }

  // ==========================================================================
  // STATS, GOAL PROGRESS, DAILY REQUIRED TARGET & PERIODIC GAINS (%)
  // ==========================================================================

  function computePeriodGain(startISO, endISO) {
    let periodEarned = 0;
    let baseCapital = 0;

    state.entries.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (e.date > endISO) return;

      if (e.type === "deposit") {
        baseCapital += amt;
      } else if (e.date < startISO) {
        if (e.type === "earning") baseCapital += amt;
        else if (e.type === "withdrawal") baseCapital -= amt;
      } else if (e.date >= startISO && e.date <= endISO) {
        if (e.type === "earning") periodEarned += amt;
      }
    });

    const pct = baseCapital > 0 ? (periodEarned / baseCapital) * 100 : null;
    return { earned: periodEarned, baseCapital, pct };
  }

  function renderGainCard(pctId, amtId, hintId, metrics, defaultHint) {
    const pctEl = $(pctId);
    const amtEl = $(amtId);
    const hintEl = $(hintId);

    amtEl.textContent = fmtMoney(metrics.earned, metrics.earned > 0);
    if (metrics.pct !== null) {
      pctEl.textContent = `+${metrics.pct.toFixed(2)}%`;
      pctEl.classList.remove("is-neutral");
      hintEl.textContent = `${defaultHint} · Base ${fmtMoney(metrics.baseCapital)}`;
    } else {
      pctEl.textContent = "—";
      pctEl.classList.add("is-neutral");
      hintEl.textContent = metrics.earned > 0 ? "Add a Deposit to calculate %" : defaultHint;
    }
  }

  function renderStatsAndPerformance() {
    const today = todayISO();
    const weekStart = weekStartISO();
    const monthStart = `${today.slice(0, 7)}-01`;

    let earned = 0;
    let withdrawn = 0;
    let deposited = 0;
    let todayEarned = 0;
    let monthEarned = 0;

    state.entries.forEach((e) => {
      const amt = Number(e.amount) || 0;
      if (e.type === "earning") {
        earned += amt;
        if (e.date === today) todayEarned += amt;
        if (e.date.startsWith(today.slice(0, 7))) monthEarned += amt;
      } else if (e.type === "withdrawal") {
        withdrawn += amt;
      } else if (e.type === "deposit") {
        deposited += amt;
      }
    });

    const balance = deposited + earned - withdrawn;

    $("stat-balance").textContent = fmtMoney(balance);
    $("stat-capital-meta").textContent = `Deposits: ${fmtMoney(deposited)}`;
    $("stat-earned").textContent = fmtMoney(earned);
    $("stat-today-meta").textContent = `Today: ${fmtMoney(todayEarned)}`;
    $("stat-withdrawn").textContent = fmtMoney(withdrawn);
    $("stat-month-meta").textContent = `This month earned: ${fmtMoney(monthEarned)}`;

    // Goal Progress Bar
    const goal = Number(state.goal) > 0 ? Number(state.goal) : 50000;
    const goalDays = Number(state.goalDays) >= 1 ? Math.round(Number(state.goalDays)) : 30;
    const rawPct = (earned / goal) * 100;
    const clampedPct = Math.max(0, Math.min(100, rawPct));

    $("progress-summary").textContent = `${fmtMoney(earned)} / ${fmtMoney(goal)} · ${goalDays} ${goalDays === 1 ? "day" : "days"}`;
    $("progress-pct").textContent = `${rawPct.toFixed(1)}%`;
    $("progress-fill").style.width = `${clampedPct.toFixed(1)}%`;
    $("progress-track").setAttribute("aria-valuenow", String(Math.round(clampedPct)));

    // Per-Day Required Target (Amount & %)
    const elapsed = diffDays(state.goalStartDate || today, today);
    const daysLeft = Math.max(1, goalDays - elapsed);
    const remaining = Math.max(0, goal - earned);
    const dailyReqAmt = remaining / daysLeft;

    if (remaining <= 0) {
      $("req-daily-meta").textContent = `Target achieved! (${daysLeft} ${daysLeft === 1 ? "day" : "days"} left)`;
      $("req-daily-amt").textContent = `${fmtMoney(0)} / day`;
      $("req-daily-pct").textContent = "100%";
      $("req-daily-pct").classList.remove("is-neutral");
    } else {
      $("req-daily-meta").textContent = `${daysLeft} ${daysLeft === 1 ? "day" : "days"} left · ${fmtMoney(remaining)} remaining`;
      $("req-daily-amt").textContent = `${fmtMoney(dailyReqAmt)} / day`;
      if (balance > 0) {
        const reqPct = (dailyReqAmt / balance) * 100;
        $("req-daily-pct").textContent = `${reqPct.toFixed(2)}% / day`;
        $("req-daily-pct").classList.remove("is-neutral");
      } else {
        $("req-daily-pct").textContent = "—";
        $("req-daily-pct").classList.add("is-neutral");
      }
    }

    // Daily, Weekly, Monthly Gains (%)
    renderGainCard(
      "gain-daily-pct",
      "gain-daily-amt",
      "gain-daily-hint",
      computePeriodGain(today, today),
      "Today"
    );
    renderGainCard(
      "gain-weekly-pct",
      "gain-weekly-amt",
      "gain-weekly-hint",
      computePeriodGain(weekStart, today),
      "Mon – Today"
    );
    renderGainCard(
      "gain-monthly-pct",
      "gain-monthly-amt",
      "gain-monthly-hint",
      computePeriodGain(monthStart, today),
      "This month"
    );
  }

  function renderChart() {
    const container = $("chart-container");
    container.innerHTML = "";

    const byDay = new Map();
    state.entries.forEach((e) => {
      if (e.type !== "earning" && e.type !== "withdrawal") return;
      if (!byDay.has(e.date)) byDay.set(e.date, { earn: 0, with: 0 });
      const rec = byDay.get(e.date);
      if (e.type === "earning") rec.earn += Number(e.amount) || 0;
      else rec.with += Number(e.amount) || 0;
    });

    const days = Array.from(byDay.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-14);

    if (!days.length) {
      container.innerHTML = `<div class="chart-empty">Add earnings or withdrawals to see your daily trend here.</div>`;
      return;
    }

    const maxVal = Math.max(
      1,
      ...days.map(([, v]) => Math.max(v.earn, v.with))
    );

    days.forEach(([date, vals]) => {
      const col = document.createElement("div");
      col.className = "chart-day";
      col.title = `${date} | Earned: ${fmtMoney(vals.earn)} | Withdrawn: ${fmtMoney(vals.with)}`;

      const bars = document.createElement("div");
      bars.className = "chart-bars";

      const earnBar = document.createElement("div");
      earnBar.className = "bar bar-earn";
      earnBar.style.height = vals.earn > 0 ? `${Math.max(4, Math.round((vals.earn / maxVal) * 88))}px` : "0px";

      const withBar = document.createElement("div");
      withBar.className = "bar bar-with";
      withBar.style.height = vals.with > 0 ? `${Math.max(4, Math.round((vals.with / maxVal) * 88))}px` : "0px";

      bars.append(earnBar, withBar);

      const lbl = document.createElement("span");
      lbl.className = "chart-date";
      lbl.textContent = date.slice(5);

      col.append(bars, lbl);
      container.appendChild(col);
    });
  }

  // ==========================================================================
  // DAILY GROUPED LEDGER
  // ==========================================================================

  function getFilteredEntries() {
    const typeFilter = $("filter-type").value;
    const monthFilter = $("filter-month").value;

    return state.entries.filter((e) => {
      if (typeFilter !== "all" && e.type !== typeFilter) return false;
      if (monthFilter && !e.date.startsWith(monthFilter)) return false;
      return true;
    });
  }

  function renderLedger() {
    const list = $("ledger-list");
    list.innerHTML = "";

    const filtered = getFilteredEntries().sort((a, b) => {
      if (a.date !== b.date) return b.date.localeCompare(a.date);
      return (b.createdAt || 0) - (a.createdAt || 0);
    });

    if (!filtered.length) {
      list.innerHTML = `<div class="empty-state">No entries yet. Use the form to log today's earning or withdrawal.</div>`;
      return;
    }

    const groups = new Map();
    filtered.forEach((e) => {
      if (!groups.has(e.date)) groups.set(e.date, []);
      groups.get(e.date).push(e);
    });

    groups.forEach((items, date) => {
      let dayEarn = 0;
      let dayWith = 0;
      items.forEach((it) => {
        if (it.type === "earning") dayEarn += Number(it.amount) || 0;
        if (it.type === "withdrawal") dayWith += Number(it.amount) || 0;
      });

      const groupEl = document.createElement("div");
      groupEl.className = "day-group";

      const head = document.createElement("div");
      head.className = "day-header";

      const title = document.createElement("span");
      title.className = "day-title";
      title.textContent = `${formatDateHeading(date)} (${items.length})`;

      const totals = document.createElement("div");
      totals.className = "day-totals";
      if (dayEarn > 0) {
        const s = document.createElement("span");
        s.className = "day-earn";
        s.textContent = `+${fmtMoney(dayEarn)}`;
        totals.appendChild(s);
      }
      if (dayWith > 0) {
        const s = document.createElement("span");
        s.className = "day-with";
        s.textContent = `-${fmtMoney(dayWith)}`;
        totals.appendChild(s);
      }

      head.append(title, totals);
      groupEl.appendChild(head);

      items.forEach((item) => {
        const row = document.createElement("div");
        row.className = "entry-row";

        const badge = document.createElement("span");
        badge.className = `entry-badge badge-${item.type}`;
        badge.textContent =
          item.type === "earning" ? "Earning" : item.type === "withdrawal" ? "Withdrawal" : "Deposit";

        const amtEl = document.createElement("span");
        amtEl.className = `entry-amount amt-${item.type}`;
        const signed = item.type === "withdrawal" ? -Number(item.amount) : Number(item.amount);
        amtEl.textContent = fmtMoney(signed, true);

        row.append(badge, amtEl);
        groupEl.appendChild(row);
      });

      list.appendChild(groupEl);
    });
  }

  function renderAll() {
    renderStatsAndPerformance();
    renderChart();
    renderLedger();
  }

  // ==========================================================================
  // FORM & GOAL SAVE CONFIRMATION
  // ==========================================================================

  function setType(type) {
    selectedType = type;
    document.querySelectorAll(".type-pill").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.type === type);
    });
  }

  function setupForm() {
    $("entry-date").value = todayISO();

    document.querySelectorAll(".type-pill").forEach((btn) => {
      btn.addEventListener("click", () => setType(btn.dataset.type));
    });

    $("entry-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const amount = parseFloat($("entry-amount").value);
      const date = $("entry-date").value || todayISO();

      if (!(amount > 0)) {
        showToast("Enter an amount greater than 0");
        return;
      }

      state.entries.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: selectedType,
        amount: Number(amount.toFixed(2)),
        date,
        createdAt: Date.now()
      });

      saveState();
      $("entry-amount").value = "";
      $("entry-date").value = todayISO();
      setType("earning");
      renderAll();
      showToast("Entry added");
    });
  }

  function syncGoalInputsUI() {
    $("goal-input").value = state.goal || 50000;
    $("goal-days-input").value = state.goalDays || 30;
    $("save-goal-btn").classList.remove("has-changes");
  }

  function setupGoalForm() {
    syncGoalInputsUI();

    const markDirty = () => {
      const g = parseFloat($("goal-input").value);
      const d = parseInt($("goal-days-input").value, 10);
      const changed = g !== state.goal || d !== state.goalDays;
      $("save-goal-btn").classList.toggle("has-changes", changed);
    };

    $("goal-input").addEventListener("input", markDirty);
    $("goal-days-input").addEventListener("input", markDirty);

    $("goal-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const g = parseFloat($("goal-input").value);
      const d = parseInt($("goal-days-input").value, 10);

      if (!(g > 0) || !(d >= 1)) {
        showToast("Enter a valid target amount and at least 1 day.");
        return;
      }

      pendingGoalUpdate = { goal: Number(g.toFixed(2)), goalDays: d };
      pendingReset = false;
      $("goal-confirm-title").textContent = "Update Goal Target?";
      $("goal-confirm-btn").textContent = "Confirm Save";
      $("goal-confirm-text").textContent =
        `Save target of ${fmtMoney(pendingGoalUpdate.goal)} over ${pendingGoalUpdate.goalDays} ${pendingGoalUpdate.goalDays === 1 ? "day" : "days"}?`;
      $("goal-confirm-modal").hidden = false;
    });

    const closeModal = () => {
      $("goal-confirm-modal").hidden = true;
      pendingGoalUpdate = null;
      pendingReset = false;
    };

    $("goal-cancel-btn").addEventListener("click", () => {
      closeModal();
      syncGoalInputsUI();
    });

    $("goal-confirm-modal").addEventListener("click", (e) => {
      if (e.target === $("goal-confirm-modal")) {
        closeModal();
        syncGoalInputsUI();
      }
    });

    $("goal-confirm-btn").addEventListener("click", () => {
      if (pendingReset) {
        localStorage.removeItem(STORAGE_KEY);
        const seed = window.TRACKER_SEED || {};
        state = {
          currency: seed.currency || "₹",
          goal: Number(seed.goal) > 0 ? Number(seed.goal) : 50000,
          goalDays: Number(seed.goalDays) >= 1 ? Math.round(Number(seed.goalDays)) : 30,
          goalStartDate: todayISO(),
          entries: []
        };
        $("currency-select").value = state.currency;
        closeModal();
        syncGoalInputsUI();
        renderAll();
        showToast("All test data cleared");
        return;
      }
      if (!pendingGoalUpdate) return;
      state.goal = pendingGoalUpdate.goal;
      state.goalDays = pendingGoalUpdate.goalDays;
      state.goalStartDate = todayISO();
      saveState();
      closeModal();
      syncGoalInputsUI();
      renderStatsAndPerformance();
      showToast("Goal & target days saved");
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("goal-confirm-modal").hidden) {
        closeModal();
        syncGoalInputsUI();
      }
    });
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function setupControls() {
    $("currency-select").value = state.currency || "₹";
    $("currency-select").addEventListener("change", (e) => {
      state.currency = e.target.value;
      saveState();
      renderAll();
    });

    const savedTheme = localStorage.getItem(THEME_KEY) || "light";
    document.documentElement.setAttribute("data-theme", savedTheme);
    $("theme-toggle-btn").textContent = savedTheme === "dark" ? "☾" : "☀";
    $("theme-toggle-btn").addEventListener("click", () => {
      const next =
        document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem(THEME_KEY, next);
      $("theme-toggle-btn").textContent = next === "dark" ? "☾" : "☀";
    });

    ["filter-type", "filter-month"].forEach((id) => {
      $(id).addEventListener("input", renderLedger);
    });

    $("export-json-btn").addEventListener("click", () => {
      downloadFile(
        `track-${todayISO()}.json`,
        JSON.stringify(state, null, 2),
        "application/json"
      );
      showToast("Exported JSON backup");
    });

    $("reset-data-btn").addEventListener("click", () => {
      pendingGoalUpdate = null;
      pendingReset = true;
      $("goal-confirm-title").textContent = "Clear All Data?";
      $("goal-confirm-btn").textContent = "Clear All";
      $("goal-confirm-text").textContent = "This will delete all saved entries and reset your goal on this browser.";
      $("goal-confirm-modal").hidden = false;
    });

    $("export-csv-btn").addEventListener("click", () => {
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const header = ["Date", "Type", "Amount"].join(",");
      const rows = state.entries
        .slice()
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((e) => [e.date, e.type, e.amount].map(esc).join(","));
      downloadFile(`track-${todayISO()}.csv`, [header, ...rows].join("\n"), "text/csv");
      showToast("Exported CSV");
    });

    $("import-json-input").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!parsed || !Array.isArray(parsed.entries)) {
            showToast("Invalid backup JSON");
            return;
          }
          state = {
            currency: parsed.currency || state.currency || "₹",
            goal: Number(parsed.goal) > 0 ? Number(parsed.goal) : state.goal || 50000,
            goalDays: Number(parsed.goalDays) >= 1 ? Math.round(Number(parsed.goalDays)) : state.goalDays || 30,
            goalStartDate: parsed.goalStartDate || state.goalStartDate || todayISO(),
            entries: parsed.entries
          };
          $("currency-select").value = state.currency;
          syncGoalInputsUI();
          saveState();
          renderAll();
          showToast(`Imported ${state.entries.length} entries`);
        } catch {
          showToast("Could not parse JSON file");
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });
  }

  setupForm();
  setupGoalForm();
  setupControls();
  renderAll();
})();
