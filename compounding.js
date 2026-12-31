(function () {
  "use strict";

  const COMP_STORAGE_KEY = "track_compounding_v1";
  const COMP_CSV_PATH = "compounding-data.csv";
  const COMP_CFG_PATH = "compounding-config.json";

  const $ = (id) => document.getElementById(id);

  const DEFAULT_SOURCES = ["Source 1", "Source 2", "Source 3", "Source 4", "Source 5"];
  const MAX_SOURCES = 12;

  function makeSourceLabels(count) {
    return Array.from({ length: count }, (_, i) => `Source ${i + 1}`);
  }

  function normalizeRuleVal(raw) {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "green" || s === "followed" || s === "yes") return "green";
    if (s === "orange" || s === "broken" || s === "missed" || s === "no") return "orange";
    return "";
  }

  function normalizeGoal(raw, idx = 0) {
    const g = raw && typeof raw === "object" ? raw : {};
    const startCapital = Number(g.startCapital) > 0 ? Number(g.startCapital) : 5000;
    const targetCapital =
      Number(g.targetCapital) > startCapital ? Number(g.targetCapital) : startCapital + 50000;
    const totalDays =
      Number(g.totalDays) >= 1 && Number(g.totalDays) <= 3650 ? Math.round(Number(g.totalDays)) : 30;
    const id =
      typeof g.id === "string" && g.id.trim() ? g.id.trim() : `goal-${idx + 1}`;
    const name =
      typeof g.name === "string" && g.name.trim() ? g.name.trim().slice(0, 36) : `Goal ${idx + 1}`;

    const cleanRules = {};
    if (g.rules && typeof g.rules === "object") {
      Object.entries(g.rules).forEach(([k, v]) => {
        const norm = normalizeRuleVal(v);
        if (norm) cleanRules[k] = norm;
      });
    }

    const sourceNames =
      Array.isArray(g.sourceNames) && g.sourceNames.length >= 1
        ? g.sourceNames
            .slice(0, MAX_SOURCES)
            .map((n, i) => String(n || "").trim().slice(0, 24) || `Source ${i + 1}`)
        : [...DEFAULT_SOURCES];

    const mode =
      g.mode === "dynamic" ? "dynamic" : g.mode === "hybrid" ? "hybrid" : "fixed";
    const earlyRate =
      Number(g.earlyRate) > 0 && Number(g.earlyRate) <= 1 ? Number(g.earlyRate) : 0.04;

    return {
      id,
      name,
      startCapital,
      targetCapital,
      totalDays,
      startDate: typeof g.startDate === "string" ? g.startDate : "",
      mode,
      earlyRate,
      sourceNames,
      days: g.days && typeof g.days === "object" ? g.days : {},
      rules: cleanRules
    };
  }

  function loadCompStore() {
    try {
      const raw = localStorage.getItem(COMP_STORAGE_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        if (p && typeof p === "object") {
          if (Array.isArray(p.goals) && p.goals.length > 0) {
            const goals = p.goals.map((g, idx) => normalizeGoal(g, idx));
            const activeGoalId = goals.some((g) => g.id === p.activeGoalId)
              ? p.activeGoalId
              : goals[0].id;
            return { activeGoalId, goals };
          }
          // Legacy single-goal localStorage shape migration
          const migrated = normalizeGoal({ ...p, id: "goal-1", name: p.name || "Goal 1" }, 0);
          return { activeGoalId: migrated.id, goals: [migrated] };
        }
      }
    } catch {
      // Fallback
    }
    const initial = normalizeGoal({ id: "goal-1", name: "Goal 1" }, 0);
    return { activeGoalId: initial.id, goals: [initial] };
  }

  let store = loadCompStore();
  let syncDebounceTimer = null;
  let pendingRuleDay = null;
  let draftSettingsSources = [];
  let draftNewGoalSources = [];

  function getActiveGoal() {
    const found = store.goals.find((g) => g.id === store.activeGoalId);
    if (found) return found;
    store.activeGoalId = store.goals[0].id;
    return store.goals[0];
  }

  function saveCompLocal() {
    try {
      localStorage.setItem(COMP_STORAGE_KEY, JSON.stringify(store));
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

  function todayLocalISO() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  // ==========================================================================
  // COMPOUNDING MATH ENGINE (FIXED + DYNAMIC CATCH-UP + HYBRID CAP + 24H PAUSE)
  // ==========================================================================

  function simulateFinalCapital(startCap, remainingDays, earlyRate, pCap) {
    let cap = startCap;
    for (let i = 0; i < remainingDays; i++) {
      const profit = Math.min(cap * earlyRate, pCap);
      cap += profit;
    }
    return cap;
  }

  function solveHybridCap(startCap, targetCap, remainingDays, earlyRate) {
    if (remainingDays <= 0 || startCap >= targetCap) {
      return { feasible: true, pCap: 0, maxPossible: startCap };
    }
    if (!(startCap > 0) || !(earlyRate > 0)) {
      return { feasible: false, pCap: 0, maxPossible: Math.max(0, startCap) };
    }
    const maxPossible = startCap * Math.pow(1 + earlyRate, remainingDays);
    if (maxPossible < targetCap) {
      return { feasible: false, pCap: 0, maxPossible };
    }
    let low = 0;
    let high = targetCap - startCap;
    for (let i = 0; i < 100; i++) {
      const mid = (low + high) / 2;
      if (simulateFinalCapital(startCap, remainingDays, earlyRate, mid) < targetCap) {
        low = mid;
      } else {
        high = mid;
      }
    }
    return { feasible: true, pCap: (low + high) / 2, maxPossible };
  }

  function buildHybridSteps(startCap, targetCap, numSteps, earlyRate, pCap) {
    const steps = [];
    let c = startCap;
    let switchStep = null;
    for (let s = 1; s <= numSteps; s++) {
      const startC = c;
      const rawEarly = startC * earlyRate;
      const profit =
        s === numSteps ? Math.max(0, targetCap - startC) : Math.min(rawEarly, pCap);
      const isCapped = rawEarly >= pCap - 1e-6;
      const phase = isCapped ? "Capped" : "Compounding";
      if (isCapped && switchStep === null) switchStep = s;
      const effectivePct = startC > 0 ? (profit / startC) * 100 : 0;
      const endC = startC + profit;
      steps.push({
        startCap: startC,
        endCap: endC,
        profit,
        phase,
        effectivePct
      });
      c = endC;
    }
    return { steps, switchStep };
  }

  function computeSchedule(goal = getActiveGoal()) {
    const comp = goal;
    const startCap = comp.startCapital;
    const targetCap = comp.targetCapital;
    const totalDays = comp.totalDays;
    const numSources = Math.max(1, comp.sourceNames.length);
    const fixedRate = Math.pow(targetCap / startCap, 1 / totalDays) - 1;
    const earlyRate = comp.earlyRate || 0.04;

    // 0. If Hybrid mode, precompute the baseline Hybrid Compound-Then-Cap schedule
    let hybridInfeasible = false;
    let hybridMaxPossible = 0;
    let hybridBasePCap = 0;
    let hybridActivePCap = 0;
    let hybridSwitchDay = null;
    let hybridCatchupInfeasible = false;
    let hybridBaseSteps = null;

    if (comp.mode === "hybrid") {
      const baseSolve = solveHybridCap(startCap, targetCap, totalDays, earlyRate);
      if (baseSolve.feasible) {
        hybridBasePCap = baseSolve.pCap;
        hybridActivePCap = baseSolve.pCap;
        const built = buildHybridSteps(startCap, targetCap, totalDays, earlyRate, baseSolve.pCap);
        hybridBaseSteps = built.steps;
      } else {
        hybridInfeasible = true;
        hybridMaxPossible = baseSolve.maxPossible;
      }
    }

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
          phase: "Paused",
          effectivePct: 0,
          sources: Array(numSources).fill(null),
          hasEntry: false,
          actualTotal: null,
          cumActualCap: null,
          ruleStatus: ""
        });
        continue;
      }

      tradeStep += 1;
      let fixedPrevCap;
      let fixedCap;
      let fixedProfit;
      let rowPhase = "Compounding";
      let rowEffectivePct = fixedRate * 100;

      if (hybridBaseSteps && hybridBaseSteps[tradeStep - 1]) {
        const hs = hybridBaseSteps[tradeStep - 1];
        fixedPrevCap = hs.startCap;
        fixedCap = hs.endCap;
        fixedProfit = hs.profit;
        rowPhase = hs.phase;
        rowEffectivePct = hs.effectivePct;
        if (rowPhase === "Capped" && hybridSwitchDay === null) {
          hybridSwitchDay = calDay;
        }
      } else {
        fixedPrevCap = startCap * Math.pow(1 + fixedRate, tradeStep - 1);
        fixedCap = startCap * Math.pow(1 + fixedRate, tradeStep);
        fixedProfit = fixedCap - fixedPrevCap;
      }
      const fixedPerSrc = fixedProfit / numSources;
      prevFixedCap = fixedCap;

      const rawSources = Array.isArray(comp.days[String(calDay)]) ? comp.days[String(calDay)] : [];
      const sources = Array.from({ length: numSources }, (_, i) => {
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
        phase: rowPhase,
        effectivePct: rowEffectivePct,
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

    // 2. Dynamic / Hybrid recalculation for remaining active trading days
    const remainingTradingDays = Math.max(0, totalDays - latestCompletedTradeStep);
    let activeRate = comp.mode === "hybrid" ? earlyRate : fixedRate;
    let dynamicWarning = false;

    if (comp.mode === "dynamic" && remainingTradingDays > 0) {
      if (runningActualCap >= targetCap) {
        activeRate = 0;
        for (let i = latestCompletedCalDay; i < rows.length; i++) {
          const r = rows[i];
          r.plannedCap = runningActualCap;
          r.dailyTarget = 0;
          r.perSourceTarget = 0;
          r.effectivePct = 0;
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
            r.effectivePct = 0;
          } else {
            const scaledProfit = r.fixedProfit * scale;
            r.effectivePct = dynCap > 0 ? (scaledProfit / dynCap) * 100 : 0;
            dynCap += scaledProfit;
            r.plannedCap = dynCap;
            r.dailyTarget = scaledProfit;
            r.perSourceTarget = scaledProfit / numSources;
          }
        }
      }
    } else if (comp.mode === "hybrid") {
      if (!hybridInfeasible) {
        let cap = startCap;
        let pCap = hybridBasePCap;
        let anyFutureSwitch = null;
        let anyOverallSwitch = null;
        let fallbackRate = null;

        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          if (r.isPauseDay) {
            r.startCap = cap;
            r.phase = "Paused";
            r.dailyTarget = 0;
            r.perSourceTarget = 0;
            r.effectivePct = 0;
            r.plannedCap = cap;
            continue;
          }

          const dayStartCap = cap;
          let phase;
          let targetProfit;

          if (fallbackRate !== null) {
            phase = "Compounding";
            targetProfit = dayStartCap * fallbackRate;
          } else {
            const uncappedProfit = dayStartCap * earlyRate;
            if (uncappedProfit >= pCap) {
              phase = "Capped";
              targetProfit = pCap;
            } else {
              phase = "Compounding";
              targetProfit = uncappedProfit;
            }
          }

          if (r.tradeStep === totalDays) {
            targetProfit = Math.max(0, targetCap - dayStartCap);
          }

          const effectivePct = dayStartCap > 0 ? (targetProfit / dayStartCap) * 100 : 0;
          const projectedEndCap = dayStartCap + targetProfit;

          if (phase === "Capped") {
            if (anyOverallSwitch === null) anyOverallSwitch = r.day;
            if (r.day > latestCompletedCalDay && anyFutureSwitch === null) anyFutureSwitch = r.day;
          }

          r.startCap = dayStartCap;
          r.phase = phase;
          r.effectivePct = effectivePct;
          r.dailyTarget = targetProfit;
          r.perSourceTarget = targetProfit / numSources;
          r.plannedCap = projectedEndCap;

          if (r.hasEntry) {
            cap = dayStartCap + r.actualTotal;
            r.cumActualCap = cap;
            const remaining = totalDays - r.tradeStep;
            if (remaining > 0) {
              if (cap >= targetCap) {
                pCap = 0;
                fallbackRate = null;
              } else if (cap <= 0) {
                dynamicWarning = true;
              } else {
                const nextSolve = solveHybridCap(cap, targetCap, remaining, earlyRate);
                if (nextSolve.feasible) {
                  pCap = nextSolve.pCap;
                  fallbackRate = null;
                } else {
                  hybridCatchupInfeasible = true;
                  fallbackRate = Math.pow(targetCap / cap, 1 / remaining) - 1;
                }
              }
            }
          } else {
            cap = projectedEndCap;
          }
        }

        hybridActivePCap = pCap;
        hybridSwitchDay = anyFutureSwitch !== null ? anyFutureSwitch : anyOverallSwitch;
        if (latestCompletedCalDay > 0) {
          const lastLogged = rows[latestCompletedCalDay - 1];
          if (lastLogged && lastLogged.cumActualCap !== null) {
            runningActualCap = lastLogged.cumActualCap;
          }
        }
        const nextActiveRow = rows.slice(latestCompletedCalDay).find((r) => !r.isPauseDay);
        if (runningActualCap >= targetCap) {
          activeRate = 0;
        } else if (nextActiveRow) {
          activeRate = nextActiveRow.effectivePct / 100;
        } else {
          activeRate = earlyRate;
        }
      } else {
        activeRate = fixedRate;
        let cap = startCap;
        rows.forEach((r) => {
          r.startCap = cap;
          if (!r.isPauseDay) {
            if (r.hasEntry) {
              cap = cap + r.actualTotal;
              r.cumActualCap = cap;
            } else {
              cap = r.plannedCap;
            }
          }
        });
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

    const sourceStats = comp.sourceNames.map((name, idx) => ({
      name: name || `Source ${idx + 1}`,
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

    // Schedule pace: compare current actual balance against baseline plan curve
    let planDayEquivalent = 0;
    let daysAhead = 0;
    let goalReached = false;
    if (latestCompletedCalDay > 0 && fixedRate > 0) {
      if (runningActualCap >= targetCap) {
        goalReached = true;
        planDayEquivalent = totalDays;
        daysAhead = totalScheduleDays - latestCompletedCalDay;
      } else if (runningActualCap > 0) {
        if (hybridBaseSteps && !hybridInfeasible) {
          if (runningActualCap <= startCap) {
            planDayEquivalent =
              startCap > 0 ? Math.log(runningActualCap / startCap) / Math.log(1 + earlyRate) : 0;
          } else {
            let prevC = startCap;
            planDayEquivalent = totalDays;
            for (let k = 0; k < hybridBaseSteps.length; k++) {
              const nextC = hybridBaseSteps[k].endCap;
              if (runningActualCap <= nextC) {
                const frac = nextC > prevC ? (runningActualCap - prevC) / (nextC - prevC) : 0;
                planDayEquivalent = k + frac;
                break;
              }
              prevC = nextC;
            }
          }
        } else {
          planDayEquivalent = Math.log(runningActualCap / startCap) / Math.log(1 + fixedRate);
        }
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
      earlyRate,
      hybridInfeasible,
      hybridCatchupInfeasible,
      hybridMaxPossible,
      hybridBasePCap,
      hybridActivePCap,
      hybridSwitchDay,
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
  // CSV SERIALIZATION & GITHUB REPO SYNC (MULTI-GOAL SAFE)
  // ==========================================================================

  function parseCSVRow(line) {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  function serializeGoalCSV(goal, schedule) {
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const isHybrid = goal.mode === "hybrid";
    const header = [
      "Day",
      ...(isHybrid ? ["Phase", "Start Capital", "Effective Daily %"] : []),
      "Date",
      ...goal.sourceNames,
      "End Capital",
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
        ...(isHybrid
          ? [r.phase || "Compounding", (r.startCap || 0).toFixed(2), (r.effectivePct || 0).toFixed(4)]
          : []),
        r.date || "",
        ...r.sources.map((v) => (!r.isPauseDay && v !== null ? v.toFixed(2) : "")),
        r.plannedCap.toFixed(2),
        r.dailyTarget.toFixed(2),
        r.perSourceTarget.toFixed(2),
        r.actualTotal !== null ? r.actualTotal.toFixed(2) : "",
        r.targetPctAchieved !== null ? `${r.targetPctAchieved.toFixed(2)}%` : "",
        r.variance !== null ? r.variance.toFixed(2) : "",
        r.cumActualCap !== null ? r.cumActualCap.toFixed(2) : "",
        r.isPauseDay ? "24h PAUSE" : goal.rules[String(r.day)] || ""
      ]
        .map(esc)
        .join(",")
    );

    return "\uFEFF" + [header, ...lines].join("\n") + "\n";
  }

  function serializeAllGoalsCSV() {
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const maxSources = Math.max(1, ...store.goals.map((g) => g.sourceNames.length));
    const srcCols =
      store.goals.length === 1 ? store.goals[0].sourceNames : makeSourceLabels(maxSources);
    const header = [
      "Goal ID",
      "Goal Name",
      "Day",
      "Date",
      ...srcCols,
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

    const lines = [];
    store.goals.forEach((goal) => {
      const s = computeSchedule(goal);
      const padCount = Math.max(0, maxSources - goal.sourceNames.length);
      const padCells = Array(padCount).fill("");
      s.rows.forEach((r) => {
        lines.push(
          [
            goal.id,
            goal.name,
            r.day,
            r.date || "",
            ...r.sources.map((v) => (!r.isPauseDay && v !== null ? v.toFixed(2) : "")),
            ...padCells,
            r.plannedCap.toFixed(2),
            r.dailyTarget.toFixed(2),
            r.perSourceTarget.toFixed(2),
            r.actualTotal !== null ? r.actualTotal.toFixed(2) : "",
            r.targetPctAchieved !== null ? `${r.targetPctAchieved.toFixed(2)}%` : "",
            r.variance !== null ? r.variance.toFixed(2) : "",
            r.cumActualCap !== null ? r.cumActualCap.toFixed(2) : "",
            r.isPauseDay ? "24h PAUSE" : goal.rules[String(r.day)] || ""
          ]
            .map(esc)
            .join(",")
        );
      });
    });

    return "\uFEFF" + [header, ...lines].join("\n") + "\n";
  }

  function parseCompCSV(csvText) {
    const clean = String(csvText || "").replace(/^\uFEFF/, "").trim();
    if (!clean) return { mode: "legacy", days: {}, rules: {} };
    const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return { mode: "legacy", days: {}, rules: {} };

    const firstRow = parseCSVRow(lines[0]);
    const headerLower = firstRow.map((c) => String(c || "").toLowerCase());
    const firstColLower = headerLower[0] || "";
    const isMulti = firstColLower === "goal id";
    const hasHeader = firstColLower === "goal id" || firstColLower === "day";
    const startIdx = hasHeader ? 1 : 0;
    const plannedIdx = headerLower.indexOf("planned capital");
    const rulesHeaderIdx = headerLower.indexOf("rules followed");

    if (isMulti) {
      const srcStart = 4;
      const srcEnd = plannedIdx > srcStart ? plannedIdx : 9;
      const rulesIdx = rulesHeaderIdx >= 0 ? rulesHeaderIdx : srcEnd + 7;
      const byGoal = {};
      for (let i = startIdx; i < lines.length; i++) {
        const parts = parseCSVRow(lines[i]);
        const goalId = String(parts[0] || "").trim();
        const dayNum = parseInt(parts[2], 10);
        if (!goalId || !(dayNum >= 1)) continue;
        if (!byGoal[goalId]) byGoal[goalId] = { days: {}, rules: {} };

        const srcVals = [];
        for (let idx = srcStart; idx < srcEnd; idx++) {
          const raw = parts[idx];
          if (raw === undefined || raw === "") {
            srcVals.push(null);
          } else {
            const num = parseFloat(raw);
            srcVals.push(Number.isNaN(num) ? null : Number(num.toFixed(2)));
          }
        }
        if (srcVals.some((v) => v !== null)) {
          byGoal[goalId].days[String(dayNum)] = srcVals;
        }
        const ruleVal = normalizeRuleVal(parts[rulesIdx]);
        if (ruleVal) {
          byGoal[goalId].rules[String(dayNum)] = ruleVal;
        }
      }
      return { mode: "multi", byGoal };
    }

    // Legacy single-goal CSV
    const srcStart = 2;
    const srcEnd = plannedIdx > srcStart ? plannedIdx : 7;
    const rulesIdx = rulesHeaderIdx >= 0 ? rulesHeaderIdx : srcEnd + 7;
    const days = {};
    const rules = {};
    for (let i = startIdx; i < lines.length; i++) {
      const parts = parseCSVRow(lines[i]);
      const dayNum = parseInt(parts[0], 10);
      if (!(dayNum >= 1)) continue;
      const srcVals = [];
      for (let idx = srcStart; idx < srcEnd; idx++) {
        const raw = parts[idx];
        if (raw === undefined || raw === "") {
          srcVals.push(null);
        } else {
          const num = parseFloat(raw);
          srcVals.push(Number.isNaN(num) ? null : Number(num.toFixed(2)));
        }
      }
      if (srcVals.some((v) => v !== null)) {
        days[String(dayNum)] = srcVals;
      }
      const ruleVal = normalizeRuleVal(parts[rulesIdx]);
      if (ruleVal) {
        rules[String(dayNum)] = ruleVal;
      }
    }
    return { mode: "legacy", days, rules };
  }

  async function pushCompToRepo(includeConfig = true) {
    if (!window.TrackApp || !window.TrackApp.hasSyncToken()) return;
    try {
      window.TrackApp.setSyncPill("syncing", "Saving...");
      await window.TrackApp.putRepoFileText(
        COMP_CSV_PATH,
        serializeAllGoalsCSV(),
        `Update 5-source compounding log (${COMP_CSV_PATH})`
      );
      if (includeConfig) {
        const cfg = {
          activeGoalId: store.activeGoalId,
          goals: store.goals.map((g) => ({
            id: g.id,
            name: g.name,
            startCapital: g.startCapital,
            targetCapital: g.targetCapital,
            totalDays: g.totalDays,
            startDate: g.startDate,
            mode: g.mode,
            earlyRate: g.earlyRate,
            sourceNames: g.sourceNames
          }))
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
          const existingById = {};
          store.goals.forEach((g) => {
            existingById[g.id] = g;
          });

          if (Array.isArray(cfg.goals) && cfg.goals.length > 0) {
            store.goals = cfg.goals.map((rawG, idx) => {
              const norm = normalizeGoal(rawG, idx);
              const prev = existingById[norm.id];
              if (prev) {
                norm.days = prev.days;
                norm.rules = prev.rules;
              }
              return norm;
            });
            if (store.goals.some((g) => g.id === cfg.activeGoalId)) {
              store.activeGoalId = cfg.activeGoalId;
            } else {
              store.activeGoalId = store.goals[0].id;
            }
            changed = true;
          } else {
            // Legacy single-goal config JSON
            const curFirst = existingById["goal-1"] || store.goals[0];
            const migrated = normalizeGoal(
              {
                ...cfg,
                id: "goal-1",
                name: cfg.name || (curFirst ? curFirst.name : "Goal 1"),
                days: curFirst ? curFirst.days : {},
                rules: curFirst ? curFirst.rules : {}
              },
              0
            );
            store.goals = [migrated];
            store.activeGoalId = migrated.id;
            changed = true;
          }
        } catch {
          // Ignore malformed JSON
        }
      }

      if (csvFile && typeof csvFile.text === "string") {
        const parsed = parseCompCSV(csvFile.text);
        const hasToken = window.TrackApp.hasSyncToken();

        if (parsed.mode === "multi") {
          const hasAnyRows = Object.keys(parsed.byGoal).length > 0;
          if (hasAnyRows || hasToken) {
            store.goals.forEach((g) => {
              const bucket = parsed.byGoal[g.id];
              const trimmedDays = {};
              if (bucket) {
                Object.entries(bucket.days).forEach(([dk, arr]) => {
                  const sliced = arr.slice(0, g.sourceNames.length);
                  if (sliced.some((v) => v !== null)) trimmedDays[dk] = sliced;
                });
              }
              g.days = trimmedDays;
              g.rules = bucket ? bucket.rules : {};
            });
            changed = true;
          }
        } else if (
          Object.keys(parsed.days).length > 0 ||
          Object.keys(parsed.rules).length > 0 ||
          hasToken
        ) {
          const g0 = store.goals[0];
          const trimmedDays = {};
          Object.entries(parsed.days).forEach(([dk, arr]) => {
            const sliced = arr.slice(0, g0.sourceNames.length);
            if (sliced.some((v) => v !== null)) trimmedDays[dk] = sliced;
          });
          g0.days = trimmedDays;
          g0.rules = parsed.rules;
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
  // RENDERING: GOALS BAR, KPIs, GROWTH SVG CHART, 5-SOURCE BREAKDOWN & TABLE
  // ==========================================================================

  function formatDayCount(val) {
    const rounded = Math.round(Math.abs(val) * 10) / 10;
    const numStr =
      Number.isInteger(rounded) || Math.abs(rounded - Math.round(rounded)) < 0.05
        ? String(Math.round(rounded))
        : rounded.toFixed(1);
    return `${numStr} ${numStr === "1" ? "day" : "days"}`;
  }

  function renderGoalsBar() {
    const list = $("comp-goals-list");
    const countPill = $("comp-goals-count");
    const delBtn = $("comp-delete-goal-btn");
    if (!list) return;

    const total = store.goals.length;
    if (countPill) {
      countPill.textContent = `${total} ${total === 1 ? "goal" : "goals"}`;
    }
    if (delBtn) {
      delBtn.hidden = total <= 1;
    }

    list.innerHTML = "";
    store.goals.forEach((goal) => {
      const s = computeSchedule(goal);
      const isActive = goal.id === store.activeGoalId;
      const pct = s.targetProfit > 0 ? (s.totalProfit / s.targetProfit) * 100 : 0;
      const clamped = Math.max(0, Math.min(100, pct));

      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "tab";
      btn.setAttribute("aria-selected", String(isActive));
      btn.className = `goal-chip${isActive ? " is-active" : ""}`;

      btn.innerHTML = `
        <div class="goal-chip-top">
          <span class="goal-chip-name"></span>
          <span class="goal-chip-pct"></span>
        </div>
        <span class="goal-chip-meta"></span>
        <div class="goal-chip-bar"><div class="goal-chip-bar-fill" style="width:${clamped.toFixed(1)}%"></div></div>
      `;

      btn.querySelector(".goal-chip-name").textContent = goal.name;
      btn.querySelector(".goal-chip-pct").textContent = `${pct.toFixed(1)}%`;
      btn.querySelector(".goal-chip-meta").textContent =
        `${fmt(s.currentActualCap)} / ${fmt(goal.targetCapital)} · ${s.daysCompleted}/${s.totalScheduleDays}d`;

      btn.addEventListener("click", () => {
        if (store.activeGoalId === goal.id) return;
        store.activeGoalId = goal.id;
        saveCompLocal();
        syncSettingsInputsUI();
        renderAllComp();
      });

      list.appendChild(btn);
    });
  }

  function renderKPIs(comp, s) {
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
        : comp.mode === "hybrid"
          ? `Cap: ${fmt(s.hybridActivePCap)}/day`
          : `Fixed: ${(s.fixedRate * 100).toFixed(2)}%/day`;
    $("comp-days-meta").textContent =
      s.pauseCount > 0
        ? `${s.daysRemaining} trading left · +${s.pauseCount} pause · ${rateLabel}`
        : `${s.daysRemaining} remaining · ${rateLabel}`;

    $("comp-streak").textContent = `${s.currentStreak} ${s.currentStreak === 1 ? "day" : "days"}`;

    const modeNote = $("comp-mode-note");
    modeNote.classList.remove("is-warning");
    if (comp.mode === "dynamic") {
      if (s.dynamicWarning) {
        modeNote.textContent = "Capital ≤ 0: showing fixed plan rates until capital is positive.";
      } else {
        modeNote.textContent =
          `[${comp.name}] Catch-Up Mode: remaining ${s.daysRemaining} ${s.daysRemaining === 1 ? "day" : "days"} require ${(s.activeRate * 100).toFixed(2)}%/day from ${fmt(s.currentActualCap)}.`;
      }
    } else if (comp.mode === "hybrid") {
      if (s.hybridInfeasible) {
        modeNote.classList.add("is-warning");
        modeNote.textContent =
          `[${comp.name}] Validation: ${(s.earlyRate * 100).toFixed(2)}%/day over ${comp.totalDays}d maxes at ${fmt(s.hybridMaxPossible)} (< ${fmt(comp.targetCapital)}). Set Early Rate ≥ ${(s.fixedRate * 100).toFixed(2)}% or increase Days.`;
      } else if (s.dynamicWarning) {
        modeNote.classList.add("is-warning");
        modeNote.textContent = "Capital ≤ 0: showing baseline Hybrid schedule until capital is positive.";
      } else if (s.hybridCatchupInfeasible) {
        modeNote.classList.add("is-warning");
        modeNote.textContent =
          `[${comp.name}] Catch-Up note: ${(s.earlyRate * 100).toFixed(2)}%/day cannot reach ${fmt(comp.targetCapital)} in remaining ${s.daysRemaining}d — showing fallback ${(s.activeRate * 100).toFixed(2)}%/day.`;
      } else {
        const switchTxt = s.hybridSwitchDay ? ` · Capped from D${s.hybridSwitchDay}` : "";
        const catchupTxt =
          s.latestCompletedDay > 0
            ? ` (re-solved from ${fmt(s.currentActualCap)})`
            : "";
        modeNote.textContent =
          `[${comp.name}] Hybrid: ${(s.earlyRate * 100).toFixed(2)}%/day early → ${fmt(s.hybridActivePCap)}/day cap${switchTxt}${catchupTxt}.`;
      }
    } else {
      modeNote.textContent =
        `[${comp.name}] Fixed rate: ${(s.fixedRate * 100).toFixed(4)}%/day (${fmt(comp.startCapital)} → ${fmt(comp.targetCapital)}).`;
    }
  }

  function renderGrowthChart(comp, s) {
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

    const plannedLine = document.createElementNS(svgNS, "polyline");
    plannedLine.setAttribute("fill", "none");
    plannedLine.setAttribute("points", toPolyline(plannedCoords));
    plannedLine.setAttribute("class", "curve-planned");
    svg.appendChild(plannedLine);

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

  function renderScheduleTable(comp, s) {
    const thead = $("comp-table-head");
    const tbody = $("comp-table-body");
    const numSources = comp.sourceNames.length;
    const isHybrid = comp.mode === "hybrid";
    const table = thead.closest ? thead.closest("table") : null;
    if (table) {
      table.style.minWidth = `${Math.max(780, (isHybrid ? 860 : 620) + numSources * 105)}px`;
    }

    const breakdownTitle = $("comp-breakdown-title");
    if (breakdownTitle) {
      breakdownTitle.textContent = `${numSources}-Source Contribution & Win Rate`;
    }
    const scheduleTitle = $("comp-schedule-title");
    if (scheduleTitle) {
      scheduleTitle.textContent = `Daily ${numSources}-Source Log & Schedule`;
    }

    thead.innerHTML = `
      <tr>
        <th class="sticky-col">Day</th>
        <th>Date</th>
        ${isHybrid ? "<th>Phase</th><th>Start Cap</th><th>Rate %</th>" : ""}
        <th>${isHybrid ? "End Cap" : "Planned Cap"}</th>
        <th>Daily Target</th>
        <th>÷${numSources} Target</th>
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

      if (isHybrid) {
        const phaseTd = document.createElement("td");
        phaseTd.className = "center-col";
        const phasePill = document.createElement("span");
        const pLabel = r.phase || "Compounding";
        phasePill.className =
          pLabel === "Paused"
            ? "phase-pill is-pause"
            : pLabel === "Capped"
              ? "phase-pill is-cap"
              : "phase-pill is-comp";
        phasePill.textContent = pLabel;
        phaseTd.appendChild(phasePill);

        const startCapTd = document.createElement("td");
        startCapTd.className = "muted-cell";
        startCapTd.textContent = fmt(r.startCap !== undefined ? r.startCap : comp.startCapital);

        const rateTd = document.createElement("td");
        rateTd.className = "muted-cell";
        rateTd.textContent = r.isPauseDay ? "0.0000%" : `${(r.effectivePct || 0).toFixed(4)}%`;

        tr.append(dayTd, dateTd, phaseTd, startCapTd, rateTd, planCapTd, dailyTargetTd, perSrcTd);
      } else {
        tr.append(dayTd, dateTd, planCapTd, dailyTargetTd, perSrcTd);
      }

      for (let idx = 0; idx < numSources; idx++) {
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
            const curGoal = getActiveGoal();
            const nSrc = curGoal.sourceNames.length;
            const valStr = inp.value.trim();
            const dayKey = String(r.day);
            const existing = Array.isArray(curGoal.days[dayKey]) ? curGoal.days[dayKey] : [];
            const curArr = Array.from({ length: nSrc }, (_, i) =>
              existing[i] !== undefined ? existing[i] : null
            );

            if (valStr === "") {
              curArr[idx] = null;
            } else {
              const parsed = parseFloat(valStr);
              curArr[idx] = Number.isNaN(parsed) ? null : Number(parsed.toFixed(2));
            }

            if (curArr.every((v) => v === null)) {
              delete curGoal.days[dayKey];
            } else {
              curGoal.days[dayKey] = curArr;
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
        ruleBtn.addEventListener("click", () => openRuleModal(comp, r, s));
        ruleTd.appendChild(ruleBtn);
      }

      tr.append(actTotalTd, targetPctTd, varTd, actCapTd, ruleTd);
      tbody.appendChild(tr);
    });
  }

  function renderRulesSummary(comp, s) {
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
            ? `${comp.name}: ${followed} followed · ${missed} missed · ${s.pauseCount} pause`
            : `${comp.name}: ${followed} followed · ${missed} missed`;
      }
    }

    const banner = $("comp-pause-banner");
    if (!banner) return;
    if (s.activeRow && s.activeRow.isPauseDay) {
      banner.hidden = false;
      banner.className = "pause-banner is-active-pause";
      banner.textContent =
        `[${comp.name}] 24h Punishment Pause Active (Day ${s.activeRow.day}): 3 straight missed-rule days locked today at ₹0 trading and extended your target timeline to ${s.totalScheduleDays} days (+${s.pauseCount}). Resume on Day ${s.activeRow.day + 1}.`;
    } else if (s.currentOrangeStreak >= 2) {
      banner.hidden = false;
      banner.className = "pause-banner is-warning";
      banner.textContent =
        `[${comp.name}] Discipline Warning: 2 straight days with missed rules — 1 more missed day triggers a mandatory 24h pause (₹0 trading) and adds +1 day to your target.`;
    } else if (s.pauseCount > 0) {
      banner.hidden = false;
      banner.className = "pause-banner is-info";
      banner.textContent =
        `[${comp.name}] Punishment schedule active: ${s.pauseCount} mandatory 24h pause ${s.pauseCount === 1 ? "day" : "days"} added → ${s.totalScheduleDays}-day total timeline (${comp.totalDays} trading + ${s.pauseCount} pause).`;
    } else {
      banner.hidden = true;
    }
  }

  function openRuleModal(comp, row, schedule) {
    pendingRuleDay = row.day;
    const modal = $("rule-confirm-modal");
    const curVal = normalizeRuleVal(comp.rules[String(row.day)]);
    const streakBefore = (schedule && schedule.orangeStreakBefore[row.day]) || 0;
    const willTriggerPause = streakBefore >= 2 && row.tradeStep && row.tradeStep < comp.totalDays;

    $("rule-confirm-title").textContent = `${comp.name} · Day ${row.day}${row.date ? ` (${row.date})` : ""} — Followed Rules?`;
    if (willTriggerPause && curVal !== "orange") {
      $("rule-confirm-text").textContent =
        `Heads up: 2 straight days before Day ${row.day} were missed. Confirming Orange makes 3 straight days — Day ${row.day + 1} will lock as a 24h Pause (₹0) and add +1 day to this goal's target!`;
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
      const comp = getActiveGoal();
      const key = String(pendingRuleDay);
      if (nextStatus === "green" || nextStatus === "orange") {
        comp.rules[key] = nextStatus;
      } else {
        delete comp.rules[key];
      }
      const dayLabel = `${comp.name} · Day ${pendingRuleDay}`;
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

  function nextSourceDefaultName(draftItems) {
    const used = new Set(draftItems.map((d) => String(d.name || "").trim().toLowerCase()));
    let n = draftItems.length + 1;
    while (used.has(`source ${n}`)) n += 1;
    return `Source ${n}`;
  }

  function renderSourceEditor(container, labelEl, addBtn, draftItems) {
    if (!container) return;
    if (labelEl) labelEl.textContent = `Income Sources (${draftItems.length})`;
    if (addBtn) addBtn.disabled = draftItems.length >= MAX_SOURCES;

    container.innerHTML = "";
    draftItems.forEach((item, idx) => {
      const wrap = document.createElement("div");
      wrap.className = "field";

      const lbl = document.createElement("label");
      lbl.textContent = `Source ${idx + 1}`;

      const row = document.createElement("div");
      row.className = "source-edit-row";

      const inp = document.createElement("input");
      inp.type = "text";
      inp.maxLength = 24;
      inp.required = true;
      inp.value = item.name;
      inp.placeholder = `Source ${idx + 1}`;
      inp.setAttribute("aria-label", `Income Source ${idx + 1} name`);
      inp.addEventListener("input", () => {
        item.name = inp.value;
      });

      const remBtn = document.createElement("button");
      remBtn.type = "button";
      remBtn.className = "src-remove-btn";
      remBtn.textContent = "✕";
      remBtn.disabled = draftItems.length <= 1;
      remBtn.title =
        draftItems.length <= 1 ? "At least 1 source is required" : `Remove "${item.name || `Source ${idx + 1}`}"`;
      remBtn.setAttribute("aria-label", remBtn.title);
      remBtn.addEventListener("click", () => {
        if (draftItems.length <= 1) return;
        draftItems.splice(idx, 1);
        renderSourceEditor(container, labelEl, addBtn, draftItems);
      });

      row.append(inp, remBtn);
      wrap.append(lbl, row);
      container.appendChild(wrap);
    });
  }

  function setupNewGoalModal() {
    const modal = $("new-goal-modal");
    if (!modal) return;
    const srcEditor = $("new-goal-sources-editor");
    const srcLabel = $("new-goal-sources-label");
    const addSrcBtn = $("new-goal-add-source-btn");

    const syncNewGoalHybridFields = () => {
      const isHyb = $("new-goal-mode").value === "hybrid";
      if ($("new-goal-early-wrap")) $("new-goal-early-wrap").hidden = !isHyb;
      if ($("new-goal-hybrid-row")) $("new-goal-hybrid-row").hidden = !isHyb;
    };

    const open = () => {
      $("new-goal-name").value = `Goal ${store.goals.length + 1}`;
      $("new-goal-start").value = 5000;
      $("new-goal-target").value = 55000;
      $("new-goal-days").value = 30;
      $("new-goal-date").value = todayLocalISO();
      $("new-goal-mode").value = "dynamic";
      if ($("new-goal-early-rate")) $("new-goal-early-rate").value = "4";
      syncNewGoalHybridFields();
      draftNewGoalSources = DEFAULT_SOURCES.map((name) => ({ origIdx: null, name }));
      renderSourceEditor(srcEditor, srcLabel, addSrcBtn, draftNewGoalSources);
      modal.hidden = false;
      setTimeout(() => $("new-goal-name").select(), 40);
    };

    $("new-goal-mode").addEventListener("change", syncNewGoalHybridFields);

    if ($("new-goal-hybrid-preset-btn")) {
      $("new-goal-hybrid-preset-btn").addEventListener("click", () => {
        $("new-goal-start").value = 1000;
        $("new-goal-target").value = 2500000;
        $("new-goal-days").value = 545;
        if ($("new-goal-early-rate")) $("new-goal-early-rate").value = "4";
      });
    }

    const close = () => {
      modal.hidden = true;
    };

    if (addSrcBtn) {
      addSrcBtn.addEventListener("click", () => {
        if (draftNewGoalSources.length >= MAX_SOURCES) return;
        draftNewGoalSources.push({
          origIdx: null,
          name: nextSourceDefaultName(draftNewGoalSources)
        });
        renderSourceEditor(srcEditor, srcLabel, addSrcBtn, draftNewGoalSources);
      });
    }

    $("comp-new-goal-btn").addEventListener("click", open);
    $("new-goal-close-btn").addEventListener("click", close);
    $("new-goal-cancel-btn").addEventListener("click", close);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !modal.hidden) close();
    });

    $("new-goal-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $("new-goal-name").value.trim().slice(0, 36);
      const sCap = parseFloat($("new-goal-start").value);
      const tCap = parseFloat($("new-goal-target").value);
      const days = parseInt($("new-goal-days").value, 10);
      const startDate = $("new-goal-date").value;
      const modeVal = $("new-goal-mode").value;
      const mode = modeVal === "fixed" ? "fixed" : modeVal === "hybrid" ? "hybrid" : "dynamic";
      const earlyPct = parseFloat($("new-goal-early-rate") ? $("new-goal-early-rate").value : "4");
      const earlyRate = !Number.isNaN(earlyPct) && earlyPct > 0 && earlyPct <= 100 ? earlyPct / 100 : 0.04;
      const srcNames = draftNewGoalSources.map(
        (item, idx) => String(item.name || "").trim().slice(0, 24) || `Source ${idx + 1}`
      );

      if (!name) {
        window.TrackApp.showToast("Please enter a Goal Name.");
        return;
      }
      if (srcNames.length < 1) {
        window.TrackApp.showToast("At least 1 income source is required.");
        return;
      }
      if (!(sCap > 0) || !(tCap > sCap) || !(days >= 1 && days <= 3650)) {
        window.TrackApp.showToast("Target Capital must exceed Starting Capital and Days >= 1.");
        return;
      }
      if (mode === "hybrid") {
        const check = solveHybridCap(sCap, tCap, days, earlyRate);
        if (!check.feasible) {
          const minR = (Math.pow(tCap / sCap, 1 / days) - 1) * 100;
          window.TrackApp.showToast(
            `Hybrid ${(earlyRate * 100).toFixed(2)}%/day cannot reach ${fmt(tCap)} in ${days}d (need ≥ ${minR.toFixed(2)}% or more days).`
          );
          return;
        }
      }

      const id = `goal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const newGoal = normalizeGoal(
        {
          id,
          name,
          startCapital: Number(sCap.toFixed(2)),
          targetCapital: Number(tCap.toFixed(2)),
          totalDays: days,
          startDate,
          mode,
          earlyRate,
          sourceNames: srcNames,
          days: {},
          rules: {}
        },
        store.goals.length
      );

      store.goals.push(newGoal);
      store.activeGoalId = newGoal.id;
      close();
      saveCompLocal();
      syncSettingsInputsUI();
      renderAllComp();
      window.TrackApp.showToast(`Created goal "${newGoal.name}"`);
      await pushCompToRepo(true);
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
    const comp = getActiveGoal();
    const schedule = computeSchedule(comp);
    renderGoalsBar();
    renderKPIs(comp, schedule);
    renderRulesSummary(comp, schedule);
    renderGrowthChart(comp, schedule);
    renderSourceBreakdown(schedule);
    renderScheduleTable(comp, schedule);
  }

  // ==========================================================================
  // SETTINGS, MODE TOGGLE, EXPORT, DELETE & RESET
  // ==========================================================================

  function syncSettingsInputsUI() {
    const comp = getActiveGoal();
    if ($("comp-goal-name")) $("comp-goal-name").value = comp.name;
    $("comp-start-cap").value = comp.startCapital;
    $("comp-target-cap").value = comp.targetCapital;
    $("comp-days").value = comp.totalDays;
    $("comp-start-date").value = comp.startDate || "";
    const isHybrid = comp.mode === "hybrid";
    if ($("comp-early-rate-wrap")) $("comp-early-rate-wrap").hidden = !isHybrid;
    if ($("comp-hybrid-preset-btn")) $("comp-hybrid-preset-btn").hidden = !isHybrid;
    if ($("comp-early-rate")) {
      $("comp-early-rate").value = Number(((comp.earlyRate || 0.04) * 100).toFixed(4));
    }
    draftSettingsSources = comp.sourceNames.map((name, origIdx) => ({ origIdx, name }));
    renderSourceEditor(
      $("comp-sources-editor"),
      $("comp-sources-label"),
      $("comp-add-source-btn"),
      draftSettingsSources
    );
    document.querySelectorAll(".mode-pill").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.mode === comp.mode);
    });
  }

  function setupCompControls() {
    syncSettingsInputsUI();

    if ($("comp-hybrid-preset-btn")) {
      $("comp-hybrid-preset-btn").addEventListener("click", () => {
        $("comp-start-cap").value = 1000;
        $("comp-target-cap").value = 2500000;
        $("comp-days").value = 545;
        if ($("comp-early-rate")) $("comp-early-rate").value = 4;
      });
    }

    const addSrcBtn = $("comp-add-source-btn");
    if (addSrcBtn) {
      addSrcBtn.addEventListener("click", () => {
        if (draftSettingsSources.length >= MAX_SOURCES) return;
        draftSettingsSources.push({
          origIdx: null,
          name: nextSourceDefaultName(draftSettingsSources)
        });
        renderSourceEditor(
          $("comp-sources-editor"),
          $("comp-sources-label"),
          addSrcBtn,
          draftSettingsSources
        );
      });
    }

    $("comp-settings-toggle").addEventListener("click", () => {
      const body = $("comp-settings-body");
      body.hidden = !body.hidden;
      $("comp-settings-toggle").textContent = body.hidden ? "Plan Settings ▾" : "Hide Settings ▴";
    });

    // Mode toggle (Fixed vs Dynamic Catch-Up vs Hybrid Cap)
    document.querySelectorAll(".mode-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        const comp = getActiveGoal();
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
      const comp = getActiveGoal();
      const gName = ($("comp-goal-name") ? $("comp-goal-name").value.trim() : "") || comp.name;
      const sCap = parseFloat($("comp-start-cap").value);
      const tCap = parseFloat($("comp-target-cap").value);
      const days = parseInt($("comp-days").value, 10);
      const startDate = $("comp-start-date").value;
      const earlyPct = parseFloat($("comp-early-rate") ? $("comp-early-rate").value : "4");
      const earlyRate =
        !Number.isNaN(earlyPct) && earlyPct > 0 && earlyPct <= 100
          ? Number((earlyPct / 100).toFixed(6))
          : comp.earlyRate || 0.04;
      const draftSnapshot = draftSettingsSources.map((item, idx) => ({
        origIdx: item.origIdx,
        name: String(item.name || "").trim().slice(0, 24) || `Source ${idx + 1}`
      }));

      if (draftSnapshot.length < 1) {
        window.TrackApp.showToast("At least 1 income source is required.");
        return;
      }
      if (!(sCap > 0) || !(tCap > sCap) || !(days >= 1 && days <= 3650)) {
        window.TrackApp.showToast("Target Capital must exceed Starting Capital and Days >= 1.");
        return;
      }
      if (comp.mode === "hybrid") {
        const check = solveHybridCap(sCap, tCap, days, earlyRate);
        if (!check.feasible) {
          const minR = (Math.pow(tCap / sCap, 1 / days) - 1) * 100;
          window.TrackApp.showToast(
            `Hybrid ${(earlyRate * 100).toFixed(2)}%/day cannot reach ${fmt(tCap)} in ${days}d (need ≥ ${minR.toFixed(2)}% or more days).`
          );
          return;
        }
      }

      const keptOrigIndices = new Set(
        draftSnapshot.map((d) => d.origIdx).filter((i) => i !== null && i !== undefined)
      );
      const removedWithLogs = comp.sourceNames.filter(
        (_, i) =>
          !keptOrigIndices.has(i) &&
          Object.values(comp.days).some(
            (arr) => Array.isArray(arr) && arr[i] !== null && arr[i] !== undefined
          )
      );
      const removeNote =
        removedWithLogs.length > 0
          ? ` (Removing ${removedWithLogs.join(", ")} will drop their logged entries.)`
          : "";

      window.TrackApp.openConfirm({
        title: `Save "${gName}" Settings?`,
        text: `Update "${gName}" to ${fmt(sCap)} → ${fmt(tCap)} over ${days} days across ${draftSnapshot.length} ${draftSnapshot.length === 1 ? "source" : "sources"}?${removeNote}`,
        confirmLabel: "Confirm Save",
        onConfirm: async () => {
          comp.name = gName.slice(0, 36);
          comp.startCapital = Number(sCap.toFixed(2));
          comp.targetCapital = Number(tCap.toFixed(2));
          comp.totalDays = days;
          comp.startDate = startDate;
          comp.earlyRate = earlyRate;
          comp.sourceNames = draftSnapshot.map((d) => d.name);

          // Remap logged daily values cleanly so removing a source never shifts remaining sources
          const nextDays = {};
          Object.entries(comp.days).forEach(([dayKey, oldArr]) => {
            if (!Array.isArray(oldArr)) return;
            const remapped = draftSnapshot.map((d) =>
              d.origIdx !== null && oldArr[d.origIdx] !== undefined ? oldArr[d.origIdx] : null
            );
            if (remapped.some((v) => v !== null)) {
              nextDays[dayKey] = remapped;
            }
          });
          comp.days = nextDays;

          saveCompLocal();
          syncSettingsInputsUI();
          renderAllComp();
          window.TrackApp.showToast(`Saved "${comp.name}" settings`);
          await pushCompToRepo(true);
        }
      });
    });

    // Delete Active Goal (only when >1 goal exists)
    $("comp-delete-goal-btn").addEventListener("click", () => {
      if (store.goals.length <= 1) return;
      const target = getActiveGoal();
      window.TrackApp.openConfirm({
        title: "Delete Goal?",
        text: `Permanently delete "${target.name}" and all its logged daily entries? Other goals stay untouched.`,
        confirmLabel: "Delete Goal",
        onConfirm: async () => {
          store.goals = store.goals.filter((g) => g.id !== target.id);
          store.activeGoalId = store.goals[0].id;
          saveCompLocal();
          syncSettingsInputsUI();
          renderAllComp();
          window.TrackApp.showToast(`Deleted goal "${target.name}"`);
          await pushCompToRepo(true);
        }
      });
    });

    // Export CSV (Active Goal)
    $("comp-export-csv-btn").addEventListener("click", () => {
      const comp = getActiveGoal();
      const schedule = computeSchedule(comp);
      const csv = serializeGoalCSV(comp, schedule);
      const slug = comp.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "goal";
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `track-${slug}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      window.TrackApp.showToast(`Exported "${comp.name}" CSV`);
    });

    // Reset / New Cycle (Active Goal Only)
    $("comp-reset-btn").addEventListener("click", () => {
      const comp = getActiveGoal();
      window.TrackApp.openConfirm({
        title: `Reset "${comp.name}" Cycle?`,
        text: `This clears all logged daily source entries and rule marks for "${comp.name}" while keeping its settings and other goals.`,
        confirmLabel: "Reset Cycle",
        onConfirm: async () => {
          comp.days = {};
          comp.rules = {};
          saveCompLocal();
          renderAllComp();
          window.TrackApp.showToast(`Reset "${comp.name}" cycle`);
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
  setupNewGoalModal();
  setupRuleModal();
  renderAllComp();

  if (window.TrackApp) {
    window.TrackApp.onCurrencyChange(() => renderAllComp());
    window.TrackApp.onSyncPull(pullCompFromRepo);
    window.TrackApp.onSyncPush(() => pushCompToRepo(true));
    pullCompFromRepo();
  }
})();
