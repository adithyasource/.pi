# Browser

The `browser` tool drives real Chromium over CDP (`agent/extensions/browser.ts` +
`browser/core.mjs`). Full spec: `browser/README.md`.

- Browser is normally closed. Any action launches it in a visible window; `status` checks, `quit`
  closes.
- Profile: `~/.pi/browser-profile`, separate from the user's normal browser. Cookies and logins
  persist across sessions.
- Never assume a site login exists. Open the site and ask the user to sign in / solve captcha in the
  visible window; `/browser-login <url>` does the same.
- Loop: `open` → `snapshot` (gives `[ref]`) → `click ref=N` / `type ref=N value="..."` → `read` or
  `screenshot`.
- `[ref]` handles die on any DOM change. Re-snapshot before every click.
- Prefer `browser` over `web_fetch` when the page needs JS, a login, or multi-step interaction. Use
  `web_search`/`web_fetch` for plain read-only lookups.
- Every action is appended to `~/.pi/browser-profile/pi-browser.log`.
- Env: `PI_BROWSER_PORT` (9333), `PI_BROWSER_PROFILE`, `PI_BROWSER_BIN`, `PI_BROWSER_HEADLESS=1`.
