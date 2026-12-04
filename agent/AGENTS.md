# Browser

A dedicated Chromium profile is wired in via the `browser` tool
(`~/.pi/agent/extensions/browser.ts` + `~/.pi/browser/core.mjs` + `README.md`).

- Lazy launch: the browser is normally closed. Just call the tool — `browser action=open url=...`
  starts it if needed (visible window). `browser action=status` / `/browser` checks state.
- Dedicated profile: `~/.pi/browser-profile` (separate from the user's normal browser). Cookies and
  logins persist across sessions. Never assume the user is logged into a site; open it and ask them
  to sign in in the visible window (`/browser-login <url>` does the same).
- Interaction loop: `action=open` → `action=snapshot` (returns `[ref]` handles) → `action=click ref=N`
  or `action=type ref=N value="..."` → `action=read` / `action=screenshot`.
- `[ref]` handles go stale whenever the DOM changes; re-snapshot before clicking again.
- Prefer `browser` over `web_fetch` when a page needs JavaScript, an existing login, or multi-step
  interaction. `action=quit` closes it; every action is logged to `~/.pi/browser-profile/pi-browser.log`.
- Config: `PI_BROWSER_PORT` (default 9333), `PI_BROWSER_PROFILE`, `PI_BROWSER_BIN`,
  `PI_BROWSER_HEADLESS=1`.
