PI BROWSER - SPEC
=================

WHAT
Tool `browser` drives a real Chromium window over CDP.
Uses its own profile: ~/.pi/browser-profile. Not the user's normal browser.
Cookies and logins persist across sessions.

FILES
agent/extensions/browser.ts         tool registration; /browser, /browser-login, ctrl+shift+b
browser/core.mjs                    CDP driver, no dependencies
browser-profile/                    user-data-dir (all browser state)
browser-profile/pi-browser.log      JSONL audit log, one line per action
browser-profile/browser-stderr.log  launch errors
browser-shots/                      png output from action=screenshot

ACTIONS
browser action=<name> [params]

status
open         url=... [newTab=true]
read         [maxChars=20000]              visible page text
snapshot                                   -> [ref] handles for clickable/typable elements
click        ref=N | selector="css" | text="visible text"
type         ref=N|selector|text, value="...", [submit=true], [clear=true]
press        key=Enter
eval         expression="js"               returns JSON
screenshot   [fullPage=true]               png path -> read tool
tabs         tab=list|new|close|switch, [index=N], [url=...]
back | forward | reload | quit

FLOW
open -> snapshot -> click/type by ref -> read or screenshot.
Refs are positions from the last snapshot. Any DOM change (navigate, re-render) invalidates
them. Re-snapshot before clicking again.

LOGIN
/browser-login <url>
or browser action=open url=...
User finishes login/captcha/2FA by hand in the visible window. Persists in the profile.

ENV
PI_BROWSER_PORT      9333                    CDP port (9222 is used by Adobe UXP on this machine)
PI_BROWSER_PROFILE   ~/.pi/browser-profile   user-data-dir
PI_BROWSER_BIN       auto-detect             Chrome -> Brave -> Edge
PI_BROWSER_HEADLESS  off                     "1" = no window (manual login impossible)

BEHAVIOR
Lazy launch: first action starts the browser. It keeps running after pi exits; the next
session reattaches to the same tabs.

RESET / ERRORS
Stop: action=quit or close the window.
Wipe state: quit, then delete browser-profile/.
"Port used by non-browser CDP service": another app owns the port, set PI_BROWSER_PORT.
Launch fails: read browser-stderr.log.

SECURITY
Agent can act on anything logged into this profile. It cannot read the user's normal
browser cookies. pi-browser.log is the trail of what was done.
