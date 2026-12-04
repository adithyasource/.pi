# Browser tool

Drives a real Chromium window over CDP. Uses its own profile (`~/.pi/browser-profile`), separate
from the user's normal browser. Cookies and logins persist across sessions.

## Files

- `agent/extensions/browser.ts` – tool + `/browser`, `/browser-login`, `ctrl+shift+b`
- `browser/core.mjs` – CDP driver, no dependencies
- `browser-profile/` – profile state
- `browser-profile/pi-browser.log` – JSONL audit log, one line per action
- `browser-profile/browser-stderr.log` – launch errors
- `browser-shots/` – screenshots

## Actions

```
status
open         url=... [newTab=true]
read         [maxChars=20000]              visible page text
snapshot                                   -> [ref] handles for clickable/typable elements
click        ref=N | selector="css" | text="visible text"
type         ref=N|selector|text, value="...", [submit=true], [clear=true]
press        key=Enter
eval         expression="js"               returns JSON
screenshot   [fullPage=true]               png in browser-shots/
tabs         tab=list|new|close|switch, [index=N], [url=...]
back | forward | reload | quit
```

## Flow

`open` → `snapshot` → `click`/`type` by ref → `read`/`screenshot`. Refs come from the last snapshot
and die on any DOM change; re-snapshot before clicking again.

## Login

`/browser-login <url>`, or open the site. User signs in / solves captcha in the visible window.
Session persists in the profile.

## Env

- `PI_BROWSER_PORT` – CDP port, default `9333` (9222 is used by Adobe UXP on this machine)
- `PI_BROWSER_PROFILE` – user-data-dir, default `~/.pi/browser-profile`
- `PI_BROWSER_BIN` – browser executable, default: first of Chrome → Brave → Edge
- `PI_BROWSER_HEADLESS` – `1` for no window (manual login impossible)

## Behavior

Lazy launch: first action starts the browser. It keeps running after pi exits; the next session
reattaches to the same tabs.

## Reset

- Stop: `action=quit` or close the window.
- Wipe state: quit, then delete `browser-profile/`.
- Port taken by a non-browser CDP service: set `PI_BROWSER_PORT`.
- Launch fails: read `browser-stderr.log`.

## Security

The agent can act on anything logged into this profile. It cannot read the user's normal browser
cookies. `pi-browser.log` records every action.
