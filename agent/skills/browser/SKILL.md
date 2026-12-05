---
name: browser
description: Drive this machine's dedicated Edge profile with the browser_* tools (the pi-browser-harness package). Load when using or automating the browser, scraping, testing a web page, when browser tools report "not connected", or when a site needs a login.
---

# Browser

Package `npm:pi-browser-harness` (see `~/.pi/agent/settings.json`). Read its own usage skill before
driving a page — snapshot refs, clicks, fills, waits, screenshots, recipes:
`~/.pi/agent/npm/node_modules/pi-browser-harness/skills/pi-browser-harness/SKILL.md`.

- Profile: `~/.pi/browser-profile` — a dedicated Edge profile, never the user's own. Logins persist
  there; the agent never types credentials. Open the site and ask the user to sign in.
- Two machine prerequisites: `CHROME_USER_DATA_DIR` set to that profile (the harness scans it for
  `DevToolsActivePort`), and remote debugging allowed for the profile
  (`edge://inspect/#remote-debugging`, persists once toggled).
- Edge closed → start it with `--user-data-dir=<profile> --no-first-run --no-default-browser-check`.
- Not connected → `browser_setup`. If it parses as Adobe UXP on port 9222 instead, that pi process
  never saw `CHROME_USER_DATA_DIR`: fix the env, restart pi, retry.
