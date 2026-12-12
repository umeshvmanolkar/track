(function () {
  "use strict";

  const COMP_STORAGE_KEY = "track_compounding_v1";
  const COMP_CSV_PATH = "compounding-data.csv";
  const COMP_CFG_PATH = "compounding-config.json";

  const $ = (id) => document.getElementById(id);

  const DEFAULT_CONFIG = {
    startCapital: 5000,
    targetCapital: 55000,
    totalDays: 30,
    startDate: "",
    mode: "fixed",
    sourceNames: ["Source 1", "Source 2", "Source 3", "Source 4", "Source 5"]
  };

  function loadCompState() {
    try {
      const raw = localStorage.getItem(COMP_STORAGE_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        if (p && typeof p === "object") {
          return {
            startCapital: Number(p.startCapital) > 0 ? Number(p.startCapital) : DEFAULT_CONFIG.startCapital,
            targetCapital: Number(p.targetCapital) > 0 ? Number(p.targetCapital) : DEFAULT_CONFIG.targetCapital,
            totalDays: Number(p.totalDays) >= 1 ? Math.round(Number(p.totalDays)) : DEFAULT_CONFIG.totalDays,
            startDate: typeof p.startDate === "string" ? p.startDate : "",
            mode: p.mode === "dynamic" ? "dynamic" : "fixed",
            sourceNames:
              Array.isArray(p.sourceNames) && p.sourceNames.length === 5
                ? p.sourceNames.map((n, i) => (String(n || "").trim() || `Source ${i + 1}`))
                : [...DEFAULT_CONFIG.sourceNames],
            days: p.days && typeof p.days === "object" ? p.days : {},
            rules: p.rules && typeof p.rules === "object" ? p.rules : {}
          };
        }
      }
    } catch {
      // Fallback
    }
    return {
      ...DEFAULT_CONFIG,
      sourceNames: [...DEFAULT_CONFIG.sourceNames],
      days: {},
      rules: {}
    };
  }

  let comp = loadCompState();
  let syncDebounceTimer = null;
  let pendingRuleDay = null;

  function saveCompLocal() {
    try {
      localStorage.setItem(COMP_STORAGE_KEY, JSON.stringify(comp));
    } catch {
      if (window.TrackApp) window.TrackApp.showToast("Storage full — export CSV backup.");
    }
  }

  function fmt(val, showSign = false) {
    if (window.TrackApp) return window.TrackApp.fmtMoney(val, showSign);
    const abs = Math.abs(Number(val) || 0).toLocaleString("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
    if (showSign) return `${val < 0 ? "-" : "+"}₹${abs}`;
    return `${val < 0 ? "-" : ""}₹${abs}`;
  }

  function addDaysISO(startISO, offsetDays) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startISO || "")) return "";
    const [y, m, d] = startISO.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    return `${yy}-${mm}-${dd}`;
  }

  // ==========================================================================
  // COMPOUNDING MATH ENGINE (FIXED + DYNAMIC RECALCULATION)
  // ==========================================================================

  function computeSchedule() {
    const startCap = comp.startCapital;
    const targetCap = comp.targetCapital;
    const totalDays = comp.totalDays;
    const fixedRate = Math.pow(targetCap / startCap, 1 / totalDays) - 1;

    // 1. Build calendar rows, inserting a 24h Punishment Pause day (₹0 earning, +1 calendar day)
    // whenever 3 straight active days are marked "orange" (rules not followed).
    const rows = [];
    const orangeStreakBefore = {};
    let tradeStep = 0;
    let calDay = 0;
    let brokenStreak = 0;
    let pauseNext = false;
    let pauseCount = 0;
    let latestCompletedCalDay = 0;
    let latestCompletedTradeStep = 0;
    let runningActualCap = startCap;
    let daysCompleted = 0;
    let prevFixedCap = startCap;
    let highestMarkedCalDay = 0;

    while (tradeStep < totalDays && calDay < totalDays + 365) {
      calDay += 1;
      const dateISO = addDaysISO(comp.startDate, calDay - 1);

      if (pauseNext) {
        pauseNext = false;
        brokenStreak = 0;
        pauseCount += 1;
        rows.push({
          day: calDay,
          tradeStep: null,
          isPauseDay: true,
          date: dateISO,
          fixedCap: prevFixedCap,
          fixedProfit: 0,
          fixedPerSrc: 0,
          plannedCap: prevFixedCap,
          dailyTarget: 0,
          perSourceTarget: 0,
          sources: [null, null, null, null, null],
          hasEntry: false,
          actualTotal: null,
          cumActualCap: null,
          ruleStatus: ""
        });
        continue;
      }

      tradeStep += 1;
      const fixedPrevCap = startCap * Math.pow(1 + fixedRate, tradeStep - 1);
      const fixedCap = startCap * Math.pow(1 + fixedRate, tradeStep);
      const fixedProfit = fixedCap - fixedPrevCap;
      const fixedPerSrc = fixedProfit / 5;
      prevFixedCap = fixedCap;

      const rawSources = Array.isArray(comp.days[String(calDay)])
        ? comp.days[String(calDay)]
        : [null, null, null, null, null];
      const sources = [0, 1, 2, 3, 4].map((i) => {
        const v = rawSources[i];
        return v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v);
      });

      const hasEntry = sources.some((v) => v !== null);
      const actualTotal = hasEntry ? sources.reduce((acc, v) => acc + (v !== null ? v : 0), 0) : null;

      if (hasEntry) {
        daysCompleted += 1;
        latestCompletedCalDay = calDay;
        latestCompletedTradeStep = tradeStep;
        runningActualCap += actualTotal;
      }

      orangeStreakBefore[calDay] = brokenStreak;
      const ruleStatus = normalizeRuleVal(comp.rules[String(calDay)]);
      if (ruleStatus) highestMarkedCalDay = calDay;
      if (ruleStatus === "orange") {
        brokenStreak += 1;
        if (brokenStreak >= 3 && tradeStep < totalDays) {
          pauseNext = true;
        }
      } else {
        brokenStreak = 0;
      }

      rows.push({
        day: calDay,
        tradeStep,
        isPauseDay: false,
        date: dateISO,
        fixedCap,
        fixedProfit,
        fixedPerSrc,
        plannedCap: fixedCap,
        dailyTarget: fixedProfit,
        perSourceTarget: fixedPerSrc,
        sources,
        hasEntry,
        actualTotal,
        cumActualCap: hasEntry ? runningActualCap : null,
        ruleStatus
      });
    }

    // Trailing un-paused orange streak up to latest logged/marked day (to warn at 2 straight)
    let currentOrangeStreak = 0;
    const scanEnd = Math.max(latestCompletedCalDay, highestMarkedCalDay);
    for (let i = 0; i < scanEnd && i < rows.length; i++) {
      const r = rows[i];
      if (r.isPauseDay) {
        currentOrangeStreak = 0;
      } else if (r.ruleStatus === "orange") {
        currentOrangeStreak += 1;
      } else {
        currentOrangeStreak = 0;
      }
    }

    // 2. Dynamic recalculation ("Catch-Up Mode") for remaining active trading days
    const remainingTradingDays = Math.max(0, totalDays - latestCompletedTradeStep);
    let activeRate = fixedRate;
    let dynamicWarning = false;

    if (comp.mode === "dynamic" && remainingTradingDays > 0) {
      if (runningActualCap >= targetCap) {
        activeRate = 0;
        for (let i = latestCompletedCalDay; i < rows.length; i++) {
          const r = rows[i];
          r.plannedCap = runningActualCap;
          r.dailyTarget = 0;
          r.perSourceTarget = 0;
        }
      } else {
        if (runningActualCap > 0) {
          activeRate = Math.pow(targetCap / runningActualCap, 1 / remainingTradingDays) - 1;
        } else {
          dynamicWarning = true;
        }

        const fixedAnchorCap =
          latestCompletedCalDay > 0 ? rows[latestCompletedCalDay - 1].fixedCap : startCap;
        const fixedRemainingProfit = targetCap - fixedAnchorCap;
        const actualRemainingProfit = Math.max(0, targetCap - runningActualCap);
        const scale = fixedRemainingProfit > 0 ? actualRemainingProfit / fixedRemainingProfit : 1;

        let dynCap = runningActualCap;
        for (let i = latestCompletedCalDay; i < rows.length; i++) {
          const r = rows[i];
          if (r.isPauseDay) {
            r.plannedCap = dynCap;
            r.dailyTarget = 0;
            r.perSourceTarget = 0;
          } else {
            const scaledProfit = r.fixedProfit * scale;
            dynCap += scaledProfit;
            r.plannedCap = dynCap;
            r.dailyTarget = scaledProfit;
            r.perSourceTarget = scaledProfit / 5;
          }
        }
      }
    }

    // 3. Variance & Streak & Source Analytics
    let currentStreak = 0;
    for (let i = latestCompletedCalDay - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.isPauseDay) continue;
      if (!r.hasEntry) break;
      if (r.actualTotal >= r.fixedProfit - 0.01) currentStreak += 1;
      else break;
    }

    const sourceStats = [0, 1, 2, 3, 4].map((idx) => ({
      name: comp.sourceNames[idx] || `Source ${idx + 1}`,
      total: 0,
      wins: 0,
      loggedDays: 0
    }));

    const totalProfit = runningActualCap - startCap;
    const targetProfit = targetCap - startCap;

    rows.forEach((r) => {
      r.variance = r.hasEntry ? r.actualTotal - r.dailyTarget : null;
      r.metTarget = r.hasEntry ? r.actualTotal >= r.dailyTarget - 0.01 : null;
      r.targetPctAchieved =
        r.hasEntry && targetProfit > 0 ? (r.actualTotal / targetProfit) * 100 : null;

      if (r.hasEntry) {
        r.sources.forEach((val, idx) => {
          if (val !== null) {
            sourceStats[idx].total += val;
            sourceStats[idx].loggedDays += 1;
            if (val >= r.perSourceTarget - 0.01) {
              sourceStats[idx].wins += 1;
            }
          }
        });
      }
    });

    const totalScheduleDays = rows.length;
    const activeDay = Math.min(
      totalScheduleDays,
      latestCompletedCalDay === totalScheduleDays ? totalScheduleDays : latestCompletedCalDay + 1
    );
    const activeRow = rows[activeDay - 1] || null;
    const compareDay = latestCompletedCalDay > 0 ? latestCompletedCalDay : 1;
    const plannedCompareCap = rows[compareDay - 1] ? rows[compareDay - 1].fixedCap : startCap;

    // Schedule pace: compare current actual balance against original Fixed Plan curve C(t) = S * (1 + r)^t
    let planDayEquivalent = 0;
    let daysAhead = 0;
    let goalReached = false;
    if (latestCompletedCalDay > 0 && fixedRate > 0) {
      if (runningActualCap >= targetCap) {
        goalReached = true;
        planDayEquivalent = totalDays;
        daysAhead = totalScheduleDays - latestCompletedCalDay;
      } else if (runningActualCap > 0) {
        planDayEquivalent = Math.log(runningActualCap / startCap) / Math.log(1 + fixedRate);
        daysAhead = planDayEquivalent - latestCompletedCalDay;
      } else {
        planDayEquivalent = 0;
        daysAhead = -latestCompletedCalDay;
      }
    }

    let status = "On Track";
    let statusClass = "status-ontrack";
    if (latestCompletedCalDay > 0) {
      if (goalReached || daysAhead >= 0.1 || runningActualCap >= plannedCompareCap * 1.01) {
        status = "Ahead";
        statusClass = "status-ahead";
      } else if (daysAhead <= -0.1 || runningActualCap < plannedCompareCap * 0.99) {
        status = "Behind";
        statusClass = "status-behind";
      }
    }

    return {
      rows,
      totalScheduleDays,
      pauseCount,
      orangeStreakBefore,
      currentOrangeStreak,
      fixedRate,
      activeRate,
      dynamicWarning,
      latestCompletedDay: latestCompletedCalDay,
      latestCompletedTradeStep,
      activeDay,
      activeRow,
      daysCompleted,
      daysRemaining: totalDays - daysCompleted,
      currentActualCap: runningActualCap,
      plannedCompareCap,
      compareDay,
      planDayEquivalent,
      daysAhead,
      goalReached,
      totalProfit,
      targetProfit,
      currentStreak,
      status,
      statusClass,
      sourceStats
    };
  }

  // ==========================================================================
  // CSV SERIALIZATION & GITHUB REPO SYNC
  // ==========================================================================

  function serializeCompCSV(schedule) {
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const header = [
      "Day",
      "Date",
      ...comp.sourceNames,
      "Planned Capital",
      "Daily Profit Target",
      "Per-Source Target",
      "Actual Daily Total",
      "Target % Achieved",
      "Variance",
      "Cumulative Actual Capital",
      "Rules Followed"
    ]
      .map(esc)
      .join(",");

    const lines = schedule.rows.map((r) =>
      [
        r.day,
        r.date || "",
        ...r.sources.map((v) => (!r.isPauseDay && v !== null ? v.toFixed(2) : "")),
        r.plannedCap.toFixed(2),
        r.dailyTarget.toFixed(2),
        r.perSourceTarget.toFixed(2),
        r.actualTotal !== null ? r.actualTotal.toFixed(2) : "",
        r.targetPctAchieved !== null ? `${r.targetPctAchieved.toFixed(2)}%` : "",
        r.variance !== null ? r.variance.toFixed(2) : "",
        r.cumActualCap !== null ? r.cumActualCap.toFixed(2) : "",
        r.isPauseDay ? "24h PAUSE" : (comp.rules[String(r.day)] || "")
      ]
        .map(esc)
        .join(",")
    );

    return "\uFEFF" + [header, ...lines].join("\n") + "\n";
  }

  function normalizeRuleVal(raw) {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "green" || s === "followed" || s === "yes") return "green";
    if (s === "orange" || s === "broken" || s === "missed" || s === "no") return "orange";
    return "";
  }

  function parseCompCSV(csvText) {
    const clean = String(csvText || "").replace(/^\uFEFF/, "").trim();
    if (!clean) return { days: {}, rules: {} };
    const lines = clean.split(/\r?\n/);
    const days = {};
    const rules = {};
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (i === 0 && line.toLowerCase().replace(/"/g, "").startsWith("day,")) continue;
      const parts = line.split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
      const dayNum = parseInt(parts[0], 10);
      if (!(dayNum >= 1)) continue;
      // Columns 2..6 are the 5 sources
      const srcVals = [2, 3, 4, 5, 6].map((idx) => {
        const raw = parts[idx];
        if (raw === undefined || raw === "") return null;
        const num = parseFloat(raw);
        return Number.isNaN(num) ? null : Number(num.toFixed(2));
      });
      if (srcVals.some((v) => v !== null)) {
        days[String(dayNum)] = srcVals;
      }
      const ruleVal = normalizeRuleVal(parts[14]);
      if (ruleVal) {
        rules[String(dayNum)] = ruleVal;
      }
    }
    return { days, rules };
  }

  async function pushCompToRepo(includeConfig = true) {
    if (!window.TrackApp || !window.TrackApp.hasSyncToken()) return;
    try {
      window.TrackApp.setSyncPill("syncing", "Saving...");
      const schedule = computeSchedule();
      await window.TrackApp.putRepoFileText(
        COMP_CSV_PATH,
        serializeCompCSV(schedule),
        `Update 5-source compounding log (${COMP_CSV_PATH})`
      );
      if (includeConfig) {
        const cfg = {
          startCapital: comp.startCapital,
          targetCapital: comp.targetCapital,
          totalDays: comp.totalDays,
          startDate: comp.startDate,
          mode: comp.mode,
          sourceNames: comp.sourceNames
        };
        await window.TrackApp.putRepoFileText(
          COMP_CFG_PATH,
          JSON.stringify(cfg, null, 2) + "\n",
          `Update compounding settings (${COMP_CFG_PATH})`
        );
      }
      window.TrackApp.setSyncPill("synced", "Synced ✓");
    } catch (err) {
      window.TrackApp.setSyncPill("error", "Sync Error");
      window.TrackApp.showToast(`Saved locally — GitHub sync failed: ${err.message}`);
    }
  }

  async function pullCompFromRepo() {
    if (!window.TrackApp) return;
    try {
      const [cfgFile, csvFile] = await Promise.all([
        window.TrackApp.fetchRepoFileText(COMP_CFG_PATH).catch(() => null),
        window.TrackApp.fetchRepoFileText(COMP_CSV_PATH).catch(() => null)
      ]);

      let changed = false;
      if (cfgFile && cfgFile.text) {
        try {
          const cfg = JSON.parse(cfgFile.text);
          if (Number(cfg.startCapital) > 0) comp.startCapital = Number(cfg.startCapital);
          if (Number(cfg.targetCapital) > 0) comp.targetCapital = Number(cfg.targetCapital);
          if (Number(cfg.totalDays) >= 1) comp.totalDays = Math.round(Number(cfg.totalDays));
          if (typeof cfg.startDate === "string") comp.startDate = cfg.startDate;
          if (cfg.mode === "dynamic" || cfg.mode === "fixed") comp.mode = cfg.mode;
          if (Array.isArray(cfg.sourceNames) && cfg.sourceNames.length === 5) {
            comp.sourceNames = cfg.sourceNames.map((n, i) => String(n || "").trim() || `Source ${i + 1}`);
          }
          changed = true;
        } catch {
          // Ignore malformed JSON
        }
      }

      if (csvFile && typeof csvFile.text === "string") {
        const parsed = parseCompCSV(csvFile.text);
        if (
          Object.keys(parsed.days).length > 0 ||
          Object.keys(parsed.rules).length > 0 ||
          window.TrackApp.hasSyncToken()
        ) {
          comp.days = parsed.days;
          comp.rules = parsed.rules;
          changed = true;
        }
      }

      if (changed) {
        saveCompLocal();
        syncSettingsInputsUI();
        renderAllComp();
      }
    } catch {
      // Handled by main sync
    }
  }

  function scheduleRepoPush(includeConfig = false) {
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      pushCompToRepo(includeConfig);
    }, 1100);
  }

  // ==========================================================================
  // RENDERING: KPIs, GROWTH SVG CHART, 5-SOURCE BREAKDOWN & SCHEDULE TABLE
  // ==========================================================================

  function formatDayCount(val) {
    const rounded = Math.round(Math.abs(val) * 10) / 10;
    const numStr =
      Number.isInteger(rounded) || Math.abs(rounded - Math.round(rounded)) < 0.05
        ? String(Math.round(rounded))
        : rounded.toFixed(1);
    return `${numStr} ${numStr === "1" ? "day" : "days"}`;
  }

  function renderKPIs(s) {
    $("comp-actual-cap").textContent = fmt(s.currentActualCap);
    const capDiff = s.currentActualCap - s.plannedCompareCap;
    $("comp-planned-meta").textContent =
      `Day ${s.compareDay} Plan: ${fmt(s.plannedCompareCap)} (${fmt(capDiff, true)})`;

    const pacePill = $("comp-pace-pill");
    const paceMeta = $("comp-pace-meta");
    const badge = $("comp-status-badge");

    if (s.latestCompletedDay === 0) {
      pacePill.hidden = true;
      badge.textContent = "On Track";
      badge.className = "status-badge status-ontrack";
      paceMeta.textContent = "Consecutive days meeting daily target";
    } else if (s.goalReached) {
      pacePill.hidden = false;
      pacePill.className = "pace-pill is-ahead";
      pacePill.textContent =
        s.daysAhead >= 0.1
          ? `Goal Reached · ${formatDayCount(s.daysAhead)} early`
          : "Goal Reached!";
      pacePill.title = `${fmt(s.currentActualCap)} reached target ${fmt(comp.targetCapital)} on Day ${s.latestCompletedDay}`;
      badge.textContent =
        s.daysAhead >= 0.1 ? `${formatDayCount(s.daysAhead)} early` : "Goal Hit";
      badge.className = "status-badge status-ahead";
      paceMeta.textContent = `Target reached on Day ${s.latestCompletedDay} of ${comp.totalDays}`;
    } else if (s.daysAhead >= 0.1) {
      const aheadStr = formatDayCount(s.daysAhead);
      const eqDayStr = formatDayCount(s.planDayEquivalent).replace(/ days?$/, "");
      pacePill.hidden = false;
      pacePill.className = "pace-pill is-ahead";
      pacePill.textContent = `${aheadStr} ahead (Plan Day ${eqDayStr})`;
      pacePill.title = `At original plan rate, ${fmt(s.currentActualCap)} is reached at Day ${eqDayStr} vs current Day ${s.latestCompletedDay}`;
      badge.textContent = `${aheadStr} ahead`;
      badge.className = "status-badge status-ahead";
      paceMeta.textContent = `Balance matches Day ${eqDayStr} of original plan`;
    } else if (s.daysAhead <= -0.1) {
      const behindStr = formatDayCount(Math.abs(s.daysAhead));
      const eqDayStr =
        s.currentActualCap > 0
          ? formatDayCount(Math.max(0, s.planDayEquivalent)).replace(/ days?$/, "")
          : "0";
      pacePill.hidden = false;
      pacePill.className = "pace-pill is-behind";
      pacePill.textContent =
        s.currentActualCap <= 0
          ? `${behindStr} behind (Capital ≤ 0)`
          : `${behindStr} behind (Plan Day ${eqDayStr})`;
      pacePill.title = `At original plan rate, ${fmt(s.currentActualCap)} corresponds to Day ${eqDayStr} vs current Day ${s.latestCompletedDay}`;
      badge.textContent = `${behindStr} behind`;
      badge.className = "status-badge status-behind";
      paceMeta.textContent =
        s.currentActualCap <= 0
          ? "Capital ≤ 0 · recovery needed"
          : `Balance matches Day ${eqDayStr} of original plan`;
    } else {
      pacePill.hidden = false;
      pacePill.className = "pace-pill is-ontrack";
      pacePill.textContent = `On Pace (Plan Day ${s.latestCompletedDay})`;
      pacePill.title = `${fmt(s.currentActualCap)} is right on original Day ${s.latestCompletedDay} pace`;
      badge.textContent = "On Track";
      badge.className = "status-badge status-ontrack";
      paceMeta.textContent = `On Day ${s.latestCompletedDay} original plan pace`;
    }

    $("comp-total-profit").textContent = fmt(s.totalProfit, s.totalProfit !== 0);
    const pct = s.targetProfit > 0 ? (s.totalProfit / s.targetProfit) * 100 : 0;
    const clamped = Math.max(0, Math.min(100, pct));
    $("comp-profit-meta").textContent = `Target Profit: ${fmt(s.targetProfit)}`;
    $("comp-progress-pct").textContent = `${pct.toFixed(1)}%`;
    $("comp-progress-fill").style.width = `${clamped.toFixed(1)}%`;

    $("comp-days-ratio").textContent =
      s.pauseCount > 0 ? `${s.daysCompleted} / ${s.totalScheduleDays}` : `${s.daysCompleted} / ${comp.totalDays}`;
    const rateLabel =
      comp.mode === "dynamic"
        ? `Dynamic: ${(s.activeRate * 100).toFixed(2)}%/day`
        : `Fixed: ${(s.fixedRate * 100).toFixed(2)}%/day`;
    $("comp-days-meta").textContent =
      s.pauseCount > 0
        ? `${s.daysRemaining} trading left · +${s.pauseCount} pause · ${rateLabel}`
        : `${s.daysRemaining} remaining · ${rateLabel}`;

    $("comp-streak").textContent = `${s.currentStreak} ${s.currentStreak === 1 ? "day" : "days"}`;

    const modeNote = $("comp-mode-note");
    if (comp.mode === "dynamic") {
      if (s.dynamicWarning) {
        modeNote.textContent = "Capital ≤ 0: showing fixed plan rates until capital is positive.";
      } else {
        modeNote.textContent =
          `Catch-Up Mode active: remaining ${s.daysRemaining} ${s.daysRemaining === 1 ? "day" : "days"} require ${(s.activeRate * 100).toFixed(2)}%/day from ${fmt(s.currentActualCap)}.`;
      }
    } else {
      modeNote.textContent =
        `Fixed compounding rate: ${(s.fixedRate * 100).toFixed(4)}% per day (${fmt(comp.startCapital)} → ${fmt(comp.targetCapital)}).`;
    }
  }

  function renderGrowthChart(s) {
    const host = $("comp-growth-chart");
    host.innerHTML = "";

    const W = 680;
    const H = 220;
    const padL = 56;
    const padR = 16;
    const padT = 18;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxY = Math.max(
      comp.targetCapital,
      ...s.rows.map((r) => Math.max(r.plannedCap, r.cumActualCap || 0))
    );
    const minY = Math.min(
      comp.startCapital,
      ...s.rows.filter((r) => r.cumActualCap !== null).map((r) => r.cumActualCap)
    );
    const spanY = Math.max(1, maxY - minY);

    const spanDays = Math.max(1, s.totalScheduleDays || comp.totalDays);
    const xOf = (day) => padL + (day / spanDays) * plotW;
    const yOf = (val) => padT + plotH - ((val - minY) / spanY) * plotH;

    const plannedPts = [`0,${comp.startCapital}`];
    const actualPts = [`0,${comp.startCapital}`];
    const plannedCoords = [[xOf(0), yOf(comp.startCapital)]];
    const actualCoords = [[xOf(0), yOf(comp.startCapital)]];

    s.rows.forEach((r) => {
      plannedCoords.push([xOf(r.day), yOf(r.plannedCap)]);
      if (r.cumActualCap !== null) {
        actualCoords.push([xOf(r.day), yOf(r.cumActualCap)]);
      }
    });

    const toPolyline = (coords) => coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("class", "growth-svg");

    // Horizontal grid lines (4 ticks)
    for (let i = 0; i <= 3; i++) {
      const val = minY + (spanY * i) / 3;
      const y = yOf(val);
      const line = document.createElementNS(svgNS, "line");
      line.setAttribute("x1", padL);
      line.setAttribute("x2", W - padR);
      line.setAttribute("y1", y.toFixed(1));
      line.setAttribute("y2", y.toFixed(1));
      line.setAttribute("class", "chart-grid-line");
      svg.appendChild(line);

      const lbl = document.createElementNS(svgNS, "text");
      lbl.setAttribute("x", padL - 6);
      lbl.setAttribute("y", (y + 3).toFixed(1));
      lbl.setAttribute("text-anchor", "end");
      lbl.setAttribute("class", "chart-axis-lbl");
      lbl.textContent = val >= 1000 ? `${(val / 1000).toFixed(val >= 10000 ? 0 : 1)}k` : Math.round(val);
      svg.appendChild(lbl);
    }

    // X axis labels (Day 1, mid, end)
    const tickDays = [0, Math.round(spanDays / 3), Math.round((spanDays * 2) / 3), spanDays];
    [...new Set(tickDays)].forEach((d) => {
      const txt = document.createElementNS(svgNS, "text");
      txt.setAttribute("x", xOf(d).toFixed(1));
      txt.setAttribute("y", H - 6);
      txt.setAttribute("text-anchor", "middle");
      txt.setAttribute("class", "chart-axis-lbl");
      txt.textContent = d === 0 ? "Start" : `D${d}`;
      svg.appendChild(txt);
    });

    // Planned line (dashed indigo)
    const plannedLine = document.createElementNS(svgNS, "polyline");
    plannedLine.setAttribute("fill", "none");
    plannedLine.setAttribute("points", toPolyline(plannedCoords));
    plannedLine.setAttribute("class", "curve-planned");
    svg.appendChild(plannedLine);

    // Actual line (solid emerald)
    if (actualCoords.length > 1) {
      const actualLine = document.createElementNS(svgNS, "polyline");
      actualLine.setAttribute("fill", "none");
      actualLine.setAttribute("points", toPolyline(actualCoords));
      actualLine.setAttribute("class", "curve-actual");
      svg.appendChild(actualLine);

      actualCoords.slice(1).forEach(([cx, cy], idx) => {
        const loggedRows = s.rows.filter((r) => r.cumActualCap !== null);
        const r = loggedRows[idx];
        const dot = document.createElementNS(svgNS, "circle");
        dot.setAttribute("cx", cx.toFixed(1));
        dot.setAttribute("cy", cy.toFixed(1));
        dot.setAttribute("r", "3.6");
        dot.setAttribute("class", "curve-actual-dot");
        const title = document.createElementNS(svgNS, "title");
        title.textContent = `Day ${r.day}: Actual ${fmt(r.cumActualCap)} | Plan ${fmt(r.plannedCap)}`;
        dot.appendChild(title);
        svg.appendChild(dot);
      });
    }

    host.appendChild(svg);
  }

  function renderSourceBreakdown(s) {
    const host = $("comp-source-breakdown");
    host.innerHTML = "";

    const maxAbs = Math.max(1, ...s.sourceStats.map((st) => Math.abs(st.total)));

    s.sourceStats.forEach((st) => {
      const winRate = st.loggedDays > 0 ? Math.round((st.wins / st.loggedDays) * 100) : 0;
      const pctW = Math.max(2, Math.round((Math.abs(st.total) / maxAbs) * 100));
      const isNeg = st.total < 0;

      const row = document.createElement("div");
      row.className = "source-stat-row";

      row.innerHTML = `
        <div class="source-stat-head">
          <span class="source-stat-name"></span>
          <span class="source-stat-vals">
            <strong class="${isNeg ? "amt-withdrawal" : "amt-earning"}"></strong>
            <span class="source-win-pill"></span>
          </span>
        </div>
        <div class="source-bar-track">
          <div class="source-bar-fill ${isNeg ? "is-neg" : ""}" style="width: ${st.total === 0 ? 0 : pctW}%"></div>
        </div>
      `;

      row.querySelector(".source-stat-name").textContent = st.name;
      row.querySelector("strong").textContent = fmt(st.total, st.total !== 0);
      row.querySelector(".source-win-pill").textContent =
        st.loggedDays > 0 ? `${winRate}% win (${st.wins}/${st.loggedDays})` : "0% win";

      host.appendChild(row);
    });
  }

  function renderScheduleTable(s) {
    const thead = $("comp-table-head");
    const tbody = $("comp-table-body");

    thead.innerHTML = `
      <tr>
        <th class="sticky-col">Day</th>
        <th>Date</th>
        <th>Planned Cap</th>
        <th>Daily Target</th>
        <th>÷5 Target</th>
        ${comp.sourceNames.map((n) => `<th class="src-col">${escapeHTML(n)}</th>`).join("")}
        <th>Actual Total</th>
        <th title="Daily profit achieved as % of overall Target Profit">Target %</th>
        <th>Variance</th>
        <th>Actual Cap</th>
        <th class="center-col" title="Tap dot to confirm whether rules were followed">Rules</th>
      </tr>
    `;

    tbody.innerHTML = "";
    s.rows.forEach((r) => {
      const tr = document.createElement("tr");
      if (r.day === s.activeDay) tr.classList.add("is-active-day");
      if (r.isPauseDay) {
        tr.classList.add("is-pause-day");
      } else if (r.hasEntry) {
        tr.classList.add(r.metTarget ? "is-day-met" : "is-day-missed");
      }

      const dayTd = document.createElement("td");
      dayTd.className = "sticky-col day-cell";
      dayTd.textContent = `D${r.day}`;
      if (r.isPauseDay) {
        const chip = document.createElement("span");
        chip.className = "pause-chip";
        chip.textContent = "PAUSE";
        dayTd.appendChild(chip);
      }

      const dateTd = document.createElement("td");
      dateTd.className = "muted-cell";
      dateTd.textContent = r.date || "—";

      const planCapTd = document.createElement("td");
      planCapTd.textContent = fmt(r.plannedCap);

      const dailyTargetTd = document.createElement("td");
      if (r.isPauseDay) {
        dailyTargetTd.className = "amt-withdrawal";
        dailyTargetTd.textContent = "₹0.00 (24h Pause)";
      } else {
        dailyTargetTd.textContent = fmt(r.dailyTarget);
      }

      const perSrcTd = document.createElement("td");
      perSrcTd.className = "muted-cell";
      perSrcTd.textContent = r.isPauseDay ? "—" : fmt(r.perSourceTarget);

      tr.append(dayTd, dateTd, planCapTd, dailyTargetTd, perSrcTd);

      // 5 editable source inputs (locked on 24h Punishment Pause day)
      for (let idx = 0; idx < 5; idx++) {
        const td = document.createElement("td");
        td.className = "src-input-cell";
        const inp = document.createElement("input");
        inp.type = "number";
        inp.step = "0.01";
        inp.className = "cell-input";

        if (r.isPauseDay) {
          inp.disabled = true;
          inp.value = "";
          inp.placeholder = "PAUSE";
          inp.classList.add("cell-pause");
          inp.title = "24h Punishment Pause — no trading allowed for 3 straight missed rule days";
          inp.setAttribute("aria-label", `Day ${r.day} paused`);
        } else {
          inp.placeholder = Math.round(r.perSourceTarget).toString();
          inp.value = r.sources[idx] !== null ? String(r.sources[idx]) : "";
          inp.setAttribute("aria-label", `Day ${r.day} ${comp.sourceNames[idx]}`);

          if (r.sources[idx] !== null) {
            inp.classList.add(r.sources[idx] >= r.perSourceTarget - 0.01 ? "cell-met" : "cell-miss");
          }

          inp.addEventListener("change", () => {
            const valStr = inp.value.trim();
            const dayKey = String(r.day);
            const curArr = Array.isArray(comp.days[dayKey])
              ? [...comp.days[dayKey]]
              : [null, null, null, null, null];

            if (valStr === "") {
              curArr[idx] = null;
            } else {
              const parsed = parseFloat(valStr);
              curArr[idx] = Number.isNaN(parsed) ? null : Number(parsed.toFixed(2));
            }

            if (curArr.every((v) => v === null)) {
              delete comp.days[dayKey];
            } else {
              comp.days[dayKey] = curArr;
            }

            saveCompLocal();
            renderAllComp();
            scheduleRepoPush(false);
          });
        }

        td.appendChild(inp);
        tr.appendChild(td);
      }

      const actTotalTd = document.createElement("td");
      actTotalTd.className = "bold-cell";
      if (r.isPauseDay) {
        actTotalTd.textContent = "PAUSED";
        actTotalTd.classList.add("amt-withdrawal");
      } else if (r.hasEntry) {
        actTotalTd.textContent = fmt(r.actualTotal, r.actualTotal !== 0);
        actTotalTd.classList.add(r.actualTotal >= 0 ? "amt-earning" : "amt-withdrawal");
      } else {
        actTotalTd.textContent = "—";
      }

      const targetPctTd = document.createElement("td");
      targetPctTd.className = "bold-cell";
      if (r.isPauseDay) {
        targetPctTd.textContent = "0.00%";
        targetPctTd.classList.add("muted-cell");
      } else if (r.targetPctAchieved !== null) {
        const sign = r.targetPctAchieved > 0 ? "+" : "";
        targetPctTd.textContent = `${sign}${r.targetPctAchieved.toFixed(2)}%`;
        targetPctTd.classList.add(r.targetPctAchieved >= 0 ? "amt-earning" : "amt-withdrawal");
        targetPctTd.title = `${fmt(r.actualTotal)} / ${fmt(s.targetProfit)} overall target profit`;
      } else {
        targetPctTd.textContent = "—";
        targetPctTd.classList.add("muted-cell");
      }

      const varTd = document.createElement("td");
      if (!r.isPauseDay && r.hasEntry) {
        varTd.textContent = fmt(r.variance, r.variance !== 0);
        varTd.className = r.variance >= -0.01 ? "amt-earning" : "amt-withdrawal";
      } else {
        varTd.textContent = "—";
      }

      const actCapTd = document.createElement("td");
      actCapTd.className = "bold-cell";
      actCapTd.textContent = !r.isPauseDay && r.cumActualCap !== null ? fmt(r.cumActualCap) : "—";

      const ruleTd = document.createElement("td");
      ruleTd.className = "center-col rules-cell";
      if (r.isPauseDay) {
        const badge = document.createElement("span");
        badge.className = "pause-rule-badge";
        badge.textContent = "24h Pause";
        badge.title = "Mandatory 24h pause after 3 straight days of missed rules";
        ruleTd.appendChild(badge);
      } else {
        const ruleVal = normalizeRuleVal(comp.rules[String(r.day)]) || "gray";
        const ruleBtn = document.createElement("button");
        ruleBtn.type = "button";
        ruleBtn.className = `rule-dot rule-dot--${ruleVal}`;
        const ruleLabel =
          ruleVal === "green"
            ? `Day ${r.day}: Rules followed (Green) — tap to change`
            : ruleVal === "orange"
              ? `Day ${r.day}: Rules not followed (Orange) — tap to change`
              : `Day ${r.day}: Rules not marked yet (Gray) — tap to mark`;
        ruleBtn.title = ruleLabel;
        ruleBtn.setAttribute("aria-label", ruleLabel);
        ruleBtn.addEventListener("click", () => openRuleModal(r, s));
        ruleTd.appendChild(ruleBtn);
      }

      tr.append(actTotalTd, targetPctTd, varTd, actCapTd, ruleTd);
      tbody.appendChild(tr);
    });
  }

  function renderRulesSummary(s) {
    const pill = $("comp-rules-score");
    if (pill) {
      let followed = 0;
      let missed = 0;
      s.rows.forEach((r) => {
        if (r.isPauseDay) return;
        if (r.ruleStatus === "green") followed += 1;
        else if (r.ruleStatus === "orange") missed += 1;
      });
      if (followed + missed === 0 && s.pauseCount === 0) {
        pill.hidden = true;
      } else {
        pill.hidden = false;
        pill.textContent =
          s.pauseCount > 0
            ? `${followed} followed · ${missed} missed · ${s.pauseCount} pause`
            : `${followed} followed · ${missed} missed`;
      }
    }

    const banner = $("comp-pause-banner");
    if (!banner) return;
    if (s.activeRow && s.activeRow.isPauseDay) {
      banner.hidden = false;
      banner.className = "pause-banner is-active-pause";
      banner.textContent =
        `24h Punishment Pause Active (Day ${s.activeRow.day}): 3 straight missed-rule days locked today at ₹0 trading and extended your target timeline to ${s.totalScheduleDays} days (+${s.pauseCount}). Resume on Day ${s.activeRow.day + 1}.`;
    } else if (s.currentOrangeStreak >= 2) {
      banner.hidden = false;
      banner.className = "pause-banner is-warning";
      banner.textContent =
        "Discipline Warning: 2 straight days with missed rules — 1 more missed day triggers a mandatory 24h pause (₹0 trading) and adds +1 day to your target.";
    } else if (s.pauseCount > 0) {
      banner.hidden = false;
      banner.className = "pause-banner is-info";
      banner.textContent =
        `Punishment schedule active: ${s.pauseCount} mandatory 24h pause ${s.pauseCount === 1 ? "day" : "days"} added → ${s.totalScheduleDays}-day total timeline (${comp.totalDays} trading + ${s.pauseCount} pause).`;
    } else {
      banner.hidden = true;
    }
  }

  function openRuleModal(row, schedule) {
    pendingRuleDay = row.day;
    const modal = $("rule-confirm-modal");
    const curVal = normalizeRuleVal(comp.rules[String(row.day)]);
    const streakBefore = (schedule && schedule.orangeStreakBefore[row.day]) || 0;
    const willTriggerPause = streakBefore >= 2 && row.tradeStep && row.tradeStep < comp.totalDays;

    $("rule-confirm-title").textContent = `Day ${row.day}${row.date ? ` (${row.date})` : ""} — Followed Rules?`;
    if (willTriggerPause && curVal !== "orange") {
      $("rule-confirm-text").textContent =
        `Heads up: 2 straight days before Day ${row.day} were missed. Confirming Orange makes 3 straight days — Day ${row.day + 1} will lock as a 24h Pause (₹0) and add +1 day to your target!`;
    } else if (curVal) {
      $("rule-confirm-text").textContent =
        `Current mark: ${curVal === "green" ? "Followed (Green)" : "Not Followed (Orange)"}. Confirm a new status below:`;
    } else {
      $("rule-confirm-text").textContent =
        "Confirm whether you followed all your trading & risk rules on this day:";
    }
    $("rule-mark-clear").hidden = !curVal;
    modal.hidden = false;
  }

  function setupRuleModal() {
    const modal = $("rule-confirm-modal");
    if (!modal) return;

    const close = () => {
      modal.hidden = true;
      pendingRuleDay = null;
    };

    const applyStatus = (nextStatus) => {
      if (!pendingRuleDay) return;
      const key = String(pendingRuleDay);
      if (nextStatus === "green" || nextStatus === "orange") {
        comp.rules[key] = nextStatus;
      } else {
        delete comp.rules[key];
      }
      const dayLabel = `Day ${pendingRuleDay}`;
      close();
      saveCompLocal();
      renderAllComp();
      scheduleRepoPush(false);
      if (window.TrackApp) {
        const msg =
          nextStatus === "green"
            ? `${dayLabel}: Marked Followed Rules (Green)`
            : nextStatus === "orange"
              ? `${dayLabel}: Marked Not Followed (Orange)`
              : `${dayLabel}: Rule mark cleared to Gray`;
        window.TrackApp.showToast(msg);
      }
    };

    $("rule-mark-green").addEventListener("click", () => applyStatus("green"));
    $("rule-mark-orange").addEventListener("click", () => applyStatus("orange"));
    $("rule-mark-clear").addEventListener("click", () => applyStatus(""));
    $("rule-cancel-btn").addEventListener("click", close);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !modal.hidden) close();
    });
  }

  function escapeHTML(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderAllComp() {
    const schedule = computeSchedule();
    renderKPIs(schedule);
    renderRulesSummary(schedule);
    renderGrowthChart(schedule);
    renderSourceBreakdown(schedule);
    renderScheduleTable(schedule);
  }

  // ==========================================================================
  // SETTINGS, MODE TOGGLE, EXPORT & RESET
  // ==========================================================================

  function syncSettingsInputsUI() {
    $("comp-start-cap").value = comp.startCapital;
    $("comp-target-cap").value = comp.targetCapital;
    $("comp-days").value = comp.totalDays;
    $("comp-start-date").value = comp.startDate || "";
    [0, 1, 2, 3, 4].forEach((i) => {
      $(`comp-src-${i + 1}`).value = comp.sourceNames[i] || `Source ${i + 1}`;
    });
    document.querySelectorAll(".mode-pill").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.mode === comp.mode);
    });
  }

  function setupCompControls() {
    syncSettingsInputsUI();

    // Toggle Settings panel
    $("comp-settings-toggle").addEventListener("click", () => {
      const body = $("comp-settings-body");
      body.hidden = !body.hidden;
      $("comp-settings-toggle").textContent = body.hidden ? "Plan Settings ▾" : "Hide Settings ▴";
    });

    // Mode toggle (Fixed vs Dynamic Catch-Up)
    document.querySelectorAll(".mode-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.dataset.mode;
        if (!nextMode || nextMode === comp.mode) return;
        comp.mode = nextMode;
        saveCompLocal();
        syncSettingsInputsUI();
        renderAllComp();
        scheduleRepoPush(true);
      });
    });

    // Save Plan Settings with Confirmation
    $("comp-settings-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const sCap = parseFloat($("comp-start-cap").value);
      const tCap = parseFloat($("comp-target-cap").value);
      const days = parseInt($("comp-days").value, 10);
      const startDate = $("comp-start-date").value;
      const srcNames = [1, 2, 3, 4, 5].map(
        (n) => $(`comp-src-${n}`).value.trim() || `Source ${n}`
      );

      if (!(sCap > 0) || !(tCap > sCap) || !(days >= 1 && days <= 3650)) {
        window.TrackApp.showToast("Target Capital must exceed Starting Capital and Days >= 1.");
        return;
      }

      window.TrackApp.openConfirm({
        title: "Save Compounding Plan?",
        text: `Update plan to ${fmt(sCap)} → ${fmt(tCap)} over ${days} days across 5 sources?`,
        confirmLabel: "Confirm Save",
        onConfirm: async () => {
          comp.startCapital = Number(sCap.toFixed(2));
          comp.targetCapital = Number(tCap.toFixed(2));
          comp.totalDays = days;
          comp.startDate = startDate;
          comp.sourceNames = srcNames;
          saveCompLocal();
          renderAllComp();
          window.TrackApp.showToast("Compounding plan saved");
          await pushCompToRepo(true);
        }
      });
    });

    // Export CSV
    $("comp-export-csv-btn").addEventListener("click", () => {
      const schedule = computeSchedule();
      const csv = serializeCompCSV(schedule);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `track-compounding-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      window.TrackApp.showToast("Exported 30-day compounding CSV");
    });

    // Reset / New Cycle
    $("comp-reset-btn").addEventListener("click", () => {
      window.TrackApp.openConfirm({
        title: "Start New Compounding Cycle?",
        text: "This clears all logged daily 5-source entries for the current cycle while keeping your plan settings.",
        confirmLabel: "Reset Cycle",
        onConfirm: async () => {
          comp.days = {};
          comp.rules = {};
          saveCompLocal();
          renderAllComp();
          window.TrackApp.showToast("Compounding cycle reset");
          await pushCompToRepo(false);
        }
      });
    });
  }

  function setupViewTabs() {
    const btns = document.querySelectorAll(".view-tab");
    const compView = $("view-compounding");
    const ledgerView = $("view-ledger");

    btns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.view;
        btns.forEach((b) => b.classList.toggle("is-active", b.dataset.view === target));
        compView.hidden = target !== "compounding";
        ledgerView.hidden = target !== "ledger";
      });
    });
  }

  setupViewTabs();
  setupCompControls();
  setupRuleModal();
  renderAllComp();

  if (window.TrackApp) {
    window.TrackApp.onCurrencyChange(() => renderAllComp());
    window.TrackApp.onSyncPull(pullCompFromRepo);
    window.TrackApp.onSyncPush(() => pushCompToRepo(true));
    pullCompFromRepo();
  }
})();
