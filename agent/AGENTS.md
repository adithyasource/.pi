BROWSER
-------
Tool `browser` = real Chromium over CDP. Code: agent/extensions/browser.ts + browser/core.mjs.
Full spec: browser/README.md.

- Browser is normally closed. Any `browser` action launches it (visible window). `status` checks,
  `quit` closes.
- Profile: ~/.pi/browser-profile. Separate from the user's normal browser. Cookies/logins persist
  across sessions.
- Never assume a site login exists. Open it and ask the user to sign in / solve captcha in the
  visible window. `/browser-login <url>` does the same.
- Loop: action=open -> action=snapshot (gives [ref]) -> click ref=N / type ref=N value="..." ->
  action=read or action=screenshot.
- [ref] handles die on any DOM change. Re-snapshot before every click.
- Use browser over web_fetch when the page needs JS, a login, or multi-step interaction. Use
  web_search/web_fetch for plain read-only lookups.
- Every action is appended to ~/.pi/browser-profile/pi-browser.log.
- Env: PI_BROWSER_PORT=9333, PI_BROWSER_PROFILE, PI_BROWSER_BIN, PI_BROWSER_HEADLESS=1.
