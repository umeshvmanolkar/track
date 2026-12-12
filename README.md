# Track

A zero-build, mobile-friendly daily earning & withdrawal tracker ready to host on **GitHub Pages**.

## Features
- **Multiple Entries Per Day:** Log **Earnings (`+`)**, **Withdrawals (`-`)**, and **Deposits (`+`)** for any date.
- **Goal Progress & Required Daily Target:** Set your target amount and target days (protected by a Save button + confirmation prompt) to see your progress bar and required daily target in both `₹` and `%`.
- **Daily, Weekly & Monthly Gains (%):** Displays both `₹` earnings and `%` gain relative to period starting capital.
- **14-Day Trend Chart & Filters:** Visual daily Earned vs. Withdrawn chart plus filters by type and month.
- **GitHub Pages Ready:** Saves automatically in browser `localStorage`, with **Export JSON**, **Export CSV**, and **Import JSON** backups.

## Hosting on GitHub Pages
1. Push the contents of `c:\proj\track` to a GitHub repository.
2. Open **Settings → Pages** in your repository.
3. Under **Build and deployment**, select **Deploy from a branch**, choose `main` and `/ (root)`, and click **Save**.
4. Your tracker will be live at `https://<your-username>.github.io/<repo-name>/`.
