# Track

A zero-build, mobile-friendly daily earning & withdrawal tracker ready to host on **GitHub Pages**, with an Excel-compatible spreadsheet (`track-data.csv`) stored directly inside your GitHub repository.

## Features
- **Excel-Compatible Repo Storage (`track-data.csv`):** All entries are stored in `track-data.csv` (`Date,Type,Amount`) right in the repository, and `track-config.json` stores your currency & goal target.
- **Laptop + Mobile Sync:** Connect a GitHub fine-grained Personal Access Token (scoped to `Contents: Read & write` on this repo only — stored strictly in your browser's `localStorage`) via **GitHub Sync** in the top bar so entries added from mobile or laptop appear across all your devices automatically.
- **Goal Progress & Required Daily Target:** Set target amount and target days (protected by Save + Confirmation) to see progress and required daily target in `₹` and `%`.
- **Daily, Weekly & Monthly Gains (%):** Displays both `₹` earnings and `%` gain relative to period starting capital.

## Hosting on GitHub Pages
1. Open **Settings → Pages** in `umeshvmanolkar/track`.
2. Select **Deploy from a branch** → `main` / `/ (root)` → **Save**.
3. Open `https://umeshvmanolkar.github.io/track/` on laptop or mobile, click **GitHub Sync**, and paste your fine-grained PAT to enable live two-way sync to `track-data.csv`.
