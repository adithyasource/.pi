# Pi browser control

Pi drives a real Chromium browser in a **dedicated profile** over the Chrome DevTools
Protocol. Nothing is shared with your normal browsing profile: no cookies, no logins,
no extensions from your daily browser.

## Layout

| Path | Purpose |
|---|---|
| `~/.pi/agent/extensions/browser.ts` | Pi extension: registers the `browser` tool + `/browser`, `/browser-login`, `ctrl+shift+b` |
| `~/.pi/browser/core.mjs` | Dependency-free CDP driver (launch, navigate, snapshot, click, type, screenshot, eval) |
| `~/.pi/browser-profile/` | The dedicated browser profile (cookies, logins, history) — persists forever |
| `~/.pi/browser-shots/` | Screenshots taken with `action=screenshot` |
| `~/.pi/browser-profile/pi-browser.log` | JSONL audit log of every browser action |
| `~/.pi/browser-profile/browser-stderr.log` | Browser stderr, useful when a launch fails |

## Usage (from the agent)

```
browser action=open    url=https://example.com [newTab=true]
browser action=snapshot                     # -> [ref] handles for clickable/typable elements
browser action=click   ref=12               # or selector="..." / text="Sign in"
browser action=type    ref=3 value="hello" submit=true
browser action=press   key=Enter
browser action=read    [maxChars=20000]     # visible page text
browser action=eval    expression="document.title"
browser action=screenshot [fullPage=true]   # png path -> view with the read tool
browser action=tabs    tab=list|new|close|switch [index=0] [url=...]
browser action=back|forward|reload|status|quit
```

Refs from `snapshot` are positions in the elements captured at that moment. They go stale
as soon as the DOM changes (navigation, re-render), so re-snapshot before clicking again.

## Logging in (one-time, then permanent)

In a pi session:

```
/browser-login https://accounts.google.com
```

or just tell the agent to open the site. Finish the login/captcha/2FA by hand in the
visible window; cookies stay in `~/.pi/browser-profile/` and later sessions are already
authenticated.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PI_BROWSER_PORT` | `9333` | CDP port (9222 is used by Adobe UXP on this machine) |
| `PI_BROWSER_PROFILE` | `~/.pi/browser-profile` | user-data-dir of the dedicated profile |
| `PI_BROWSER_BIN` | auto-detect Chrome → Brave → Edge | Browser executable |
| `PI_BROWSER_HEADLESS` | off | `1` runs headless (no window; logins then need another path) |

The launcher is lazy: the browser starts on the first `browser` action and keeps running
after pi exits, so the next session reattaches to the same tabs.

## Reset / troubleshooting

- Close the browser: `browser action=quit` (or close the window).
- Wipe all browser state: close the browser, then delete `~/.pi/browser-profile/`.
- "Port is already used by a non-browser CDP service": another app occupies the port;
  set `PI_BROWSER_PORT` to something else.
- Browser won't start: check `~/.pi/browser-profile/browser-stderr.log`.

## Security note

Anything logged into this profile can be acted on by the agent. It cannot read your
normal browser's cookies, but it does have whatever you sign into here. Review actions
via the audit log if you want a trail of what was done on your behalf.
