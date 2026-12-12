# Track

A zero-build, mobile-friendly **30-Day 5-Source Daily Compounding Tracker** and **Withdrawals Ledger**, ready for **GitHub Pages** with repo-synced CSV sheets.

## Features
- **30-Day Daily Compounding Tracker (5 Sources):**
  - Configurable **Starting Capital** (`₹5,000`), **Target Capital** (`₹55,000`), **Duration** (`30` days), **Start Date**, and **5 custom Source names** (protected by Save Confirmation).
  - Exact daily compounding targets (`dailyRate = (target / start)^(1/days) - 1`, split `÷ 5` per source).
  - **Fixed Plan** vs **Dynamic Catch-Up Mode** (recalculates required daily rate across remaining days from actual capital).
  - Interactive 30-day schedule table with inline 5-source actual profit/loss inputs, active-day highlight, met/missed color coding, **Planned vs Actual Growth Curve**, and **5-Source Contribution & Win Rate**.
- **General Ledger & Withdrawals:** Track standalone deposits, earnings, withdrawals, goal progress, and periodic % gains.
- **Excel CSV Storage & GitHub Sync:** Stores entries in `compounding-data.csv` & `track-data.csv` in your GitHub repo and syncs across laptop and mobile via **GitHub Sync**.
