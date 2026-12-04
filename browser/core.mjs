/**
 * Pi browser core — drives a dedicated Chromium (Chrome/Brave/Edge) profile over CDP.
 *
 * No npm dependencies. Uses Node's global WebSocket + fetch (Node >= 22).
 *
 * Config via env:
 *   PI_BROWSER_PORT      CDP port              (default 9333)
 *   PI_BROWSER_PROFILE   user-data-dir         (default ~/.pi/browser-profile)
 *   PI_BROWSER_BIN       explicit browser exe  (default: first Chrome/Brave/Edge found)
 *   PI_BROWSER_HEADLESS  "1" for headless      (default: visible window)
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const PORT = Number(process.env.PI_BROWSER_PORT ?? 9333);
export const PROFILE_DIR =
	process.env.PI_BROWSER_PROFILE ?? join(homedir(), ".pi", "browser-profile");
const SHOT_DIR = join(homedir(), ".pi", "browser-shots");
const LOG_FILE = join(PROFILE_DIR, "pi-browser.log");
const HEADLESS = /^(1|true|yes)$/i.test(process.env.PI_BROWSER_HEADLESS ?? "");
const BASE = `http://127.0.0.1:${PORT}`;
const WS = globalThis.WebSocket;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function audit(action, params, extra = {}) {
	try {
		await mkdir(PROFILE_DIR, { recursive: true });
		await appendFile(
			LOG_FILE,
			JSON.stringify({ ts: new Date().toISOString(), action, params, ...extra }) + "\n",
		);
	} catch {}
}

async function fetchJson(pathname, init, timeoutMs = 5000) {
	const res = await fetch(`${BASE}${pathname}`, {
		...init,
		signal: AbortSignal.timeout(timeoutMs),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`CDP HTTP ${pathname} -> ${res.status}: ${text.slice(0, 200)}`);
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

const BROWSER_RE = /^(Chrome|Chromium|HeadlessChrome|Edg|Brave|Microsoft Edge)/i;

/** True only when the CDP endpoint on PORT belongs to a Chromium browser (not another app's debugger). */
export async function isRunning() {
	try {
		const v = await fetchJson("/json/version", undefined, 1200);
		return !!(v && v.webSocketDebuggerUrl && BROWSER_RE.test(String(v.Browser || "")));
	} catch {
		return false;
	}
}

/* ------------------------------------------------------------------ browser */

function candidateBrowsers() {
	const list = [];
	if (process.env.PI_BROWSER_BIN) list.push(process.env.PI_BROWSER_BIN);
	if (process.platform === "win32") {
		const pf = process.env.ProgramFiles ?? "C:\\Program Files";
		const pfx = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
		const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
		list.push(
			join(pf, "Google", "Chrome", "Application", "chrome.exe"),
			join(pfx, "Google", "Chrome", "Application", "chrome.exe"),
			join(local, "Google", "Chrome", "Application", "chrome.exe"),
			join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
			join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
			join(pfx, "Microsoft", "Edge", "Application", "msedge.exe"),
			join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
			join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
			join(pf, "Chromium", "Application", "chrome.exe"),
		);
	} else if (process.platform === "darwin") {
		const apps = "/Applications";
		list.push(
			`${apps}/Google Chrome.app/Contents/MacOS/Google Chrome`,
			`${apps}/Brave Browser.app/Contents/MacOS/Brave Browser`,
			`${apps}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
			`${apps}/Chromium.app/Contents/MacOS/Chromium`,
			`${homedir()}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
		);
	} else {
		list.push(
			"/usr/bin/google-chrome",
			"/usr/bin/google-chrome-stable",
			"/usr/bin/chromium",
			"/usr/bin/chromium-browser",
			"/usr/bin/brave-browser",
			"/usr/bin/microsoft-edge",
			"/snap/bin/chromium",
		);
	}
	return list;
}

export function findBrowser() {
	for (const p of candidateBrowsers()) {
		if (p && existsSync(p)) return p;
	}
	return null;
}

let launchPromise = null;

export async function ensureBrowser() {
	if (await isRunning()) return { launched: false, bin: findBrowser() };
	if (!launchPromise) {
		launchPromise = doLaunch().finally(() => {
			launchPromise = null;
		});
	}
	return launchPromise;
}

async function doLaunch() {
	const bin = findBrowser();
	if (!bin) {
		throw new Error(
			"No Chromium-based browser found. Install Chrome/Brave/Edge, or set PI_BROWSER_BIN to a chrome.exe path.",
		);
	}
	await mkdir(PROFILE_DIR, { recursive: true });
	const args = [
		`--remote-debugging-port=${PORT}`,
		`--user-data-dir=${PROFILE_DIR}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-features=Translate,MediaRouter,OptimizationHints",
		"--window-size=1440,900",
	];
	if (HEADLESS) args.push("--headless=new", "--hide-scrollbars");
	args.push("about:blank");

	const stderrLog = join(PROFILE_DIR, "browser-stderr.log");
	const fd = openSync(stderrLog, "a");
	try {
		const child = spawn(bin, args, {
			detached: true,
			stdio: ["ignore", "ignore", fd],
			windowsHide: false,
		});
		child.unref();
	} finally {
		closeSync(fd);
	}

	const deadline = Date.now() + 30000;
	while (Date.now() < deadline) {
		if (await isRunning()) return { launched: true, bin };
		await sleep(400);
	}
	let squatter = null;
	try {
		squatter = (await fetchJson("/json/version", undefined, 1500))?.Browser ?? null;
	} catch {}
	if (squatter) {
		throw new Error(
			`Port ${PORT} is already used by a non-browser CDP service (${squatter}). ` +
				`Pick another port with PI_BROWSER_PORT.`,
		);
	}
	throw new Error(
		`Browser did not expose a CDP endpoint on port ${PORT} within 30s. See ${stderrLog}. ` +
			`If this profile is already open elsewhere, close it or set PI_BROWSER_PROFILE.`,
	);
}

/* ------------------------------------------------------------- CDP session */

class CdpSession {
	constructor(ws) {
		this.ws = ws;
		this.seq = 0;
		this.pending = new Map();
		this.listeners = new Map();
		this.closed = false;
		ws.addEventListener("message", (ev) => this.#onMessage(ev));
		ws.addEventListener("close", () => {
			this.closed = true;
			for (const [, p] of this.pending) {
				clearTimeout(p.timer);
				p.reject(new Error("CDP connection closed"));
			}
			this.pending.clear();
		});
		ws.addEventListener("error", () => {});
	}

	static connect(url, timeoutMs = 15000) {
		if (!WS) return Promise.reject(new Error("Node global WebSocket missing (need Node >= 22)"));
		return new Promise((resolve, reject) => {
			const ws = new WS(url);
			const s = new CdpSession(ws);
			const timer = setTimeout(() => {
				try {
					ws.close();
				} catch {}
				reject(new Error("CDP websocket connect timed out"));
			}, timeoutMs);
			ws.addEventListener("open", () => {
				clearTimeout(timer);
				resolve(s);
			});
			ws.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error(`CDP websocket error: ${url}`));
			});
		});
	}

	#onMessage(ev) {
		let msg;
		try {
			msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
		} catch {
			return;
		}
		if (msg.id != null && this.pending.has(msg.id)) {
			const p = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.error) p.reject(new Error(`${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ""}`));
			else p.resolve(msg.result);
			return;
		}
		if (msg.method) {
			const set = this.listeners.get(msg.method);
			if (set) for (const fn of [...set]) fn(msg.params);
		}
	}

	send(method, params = {}, timeoutMs = 30000) {
		if (this.closed) return Promise.reject(new Error("CDP connection closed"));
		const id = ++this.seq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.ws.send(JSON.stringify({ id, method, params }));
			} catch (e) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(e);
			}
		});
	}

	on(method, fn) {
		if (!this.listeners.has(method)) this.listeners.set(method, new Set());
		this.listeners.get(method).add(fn);
		return () => this.listeners.get(method)?.delete(fn);
	}

	once(method, timeoutMs = 15000) {
		return new Promise((resolve) => {
			let off = () => {};
			const timer = setTimeout(() => {
				off();
				resolve(null);
			}, timeoutMs);
			off = this.on(method, (params) => {
				clearTimeout(timer);
				off();
				resolve(params);
			});
		});
	}

	close() {
		this.closed = true;
		try {
			this.ws.close();
		} catch {}
	}
}

/* ------------------------------------------------------------------ targets */

let activeTargetId = null;
let cached = null; // { targetId, session }

export async function listPageTargets() {
	const targets = await fetchJson("/json/list");
	return (Array.isArray(targets) ? targets : []).filter(
		(t) => t.type === "page" && !String(t.url || "").startsWith("devtools://"),
	);
}

async function createTab(url = "about:blank") {
	let target;
	try {
		target = await fetchJson(`/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
	} catch {
		target = await fetchJson(`/json/new?${encodeURIComponent(url)}`);
	}
	activeTargetId = target.id;
	return target;
}

async function closeTab(id) {
	try {
		await fetchJson(`/json/close/${id}`);
	} catch (e) {
		// fall through to CDP close below
	}
}

export async function getSession() {
	await ensureBrowser();
	let targets = await listPageTargets();
	if (targets.length === 0) {
		await createTab("about:blank");
		await sleep(300);
		targets = await listPageTargets();
	}
	if (targets.length === 0) throw new Error("No page target available in the browser");
	const pinned = process.env.PI_BROWSER_TARGET;
	const target =
		(pinned ? targets.find((t) => t.id === pinned) : undefined) ??
		targets.find((t) => t.id === activeTargetId) ??
		targets.find((t) => !/^about:blank$/.test(t.url || "")) ??
		targets[0];
	activeTargetId = target.id;
	if (cached && cached.targetId === target.id && !cached.session.closed) return cached.session;
	if (cached) cached.session.close();
	const session = await CdpSession.connect(target.webSocketDebuggerUrl);
	cached = { targetId: target.id, session };
	await session.send("Page.enable").catch(() => {});
	await session.send("Runtime.enable").catch(() => {});
	return session;
}

export function resetSession() {
	if (cached) cached.session.close();
	cached = null;
	activeTargetId = null;
}

/* ------------------------------------------------------------- page scripts */

const READ_SCRIPT = String.raw`(() => {
  const meta = (n) => {
    const el = document.querySelector('meta[name="' + n + '"]') || document.querySelector('meta[property="' + n + '"]');
    return el ? (el.getAttribute("content") || "") : "";
  };
  const tidy = (s) => (s || "").replace(/\u00a0/g, " ")
    .split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n").trim();
  const root = document.querySelector("main, article, [role=main], #main, #content") || document.body;
  let text = "";
  try { text = root.innerText || ""; } catch { text = root.textContent || ""; }
  const headings = Array.from(document.querySelectorAll("h1, h2")).slice(0, 10)
    .map((h) => (h.innerText || "").replace(/\s+/g, " ").trim()).filter(Boolean);
  return {
    url: location.href,
    title: document.title,
    description: meta("description") || meta("og:description") || "",
    headings,
    text: tidy(text)
  };
})()`;

const SNAPSHOT_SCRIPT = String.raw`(() => {
  const visible = (el) => {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none") return false;
    if (Number(s.opacity || 1) < 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const label = (el) => norm(
    el.innerText || el.value ||
    el.getAttribute("aria-label") || el.getAttribute("placeholder") ||
    el.getAttribute("title") || el.getAttribute("alt") || el.name || ""
  ).slice(0, 140);
  const sel = 'a[href], button, input, textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [contenteditable="true"], [onclick]';
  const nodes = Array.from(document.querySelectorAll(sel)).filter(visible).slice(0, 500);
  window.__piRefs = nodes;
  const items = [];
  nodes.forEach((el, i) => {
    const t = el.tagName.toLowerCase();
    const item = {
      ref: i,
      tag: t,
      kind: el.getAttribute("role") || (el.type && t === "input" ? "input:" + el.type : (el.isContentEditable ? "editable" : "")),
      text: label(el),
      name: el.name || "",
      href: t === "a" ? el.href : ""
    };
    if (el.type === "checkbox" || el.type === "radio" || el.getAttribute("role") === "switch") item.checked = !!el.checked;
    if (el.disabled) item.disabled = true;
    if (item.text || item.href) items.push(item);
  });
  return { url: location.href, title: document.title, total: nodes.length, items };
})()`;

function resolveScript(p) {
	const payload = JSON.stringify({
		ref: Number.isInteger(p.ref) ? p.ref : null,
		selector: p.selector ?? null,
		text: p.text ?? null,
	});
	return String.raw`(() => {
  const p = ${payload};
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const INTERACTIVE = "a,button,[role=button],[role=link],[role=menuitem],[role=tab],input,textarea,select,summary,label";
  let el = null;
  if (typeof p.ref === "number") {
    const refs = window.__piRefs || [];
    el = refs[p.ref] || null;
    if (!el) return { ok: false, error: "ref " + p.ref + " is unknown or stale; call action=snapshot to refresh refs" };
  }
  if (!el && p.selector) {
    try { el = document.querySelector(p.selector); }
    catch (e) { return { ok: false, error: "Invalid selector: " + p.selector }; }
    if (!el) return { ok: false, error: "No element matches selector " + p.selector };
  }
  if (!el && p.text) {
    const t = norm(p.text).toLowerCase();
    const cands = Array.from(document.querySelectorAll("a,button,[role=button],[role=link],[role=menuitem],summary,label,li,span,div,p,input[type=submit],td"));
    let best = null;
    for (const c of cands) {
      const s = norm(c.innerText || c.value || "").toLowerCase();
      if (!s || s.indexOf(t) === -1) continue;
      if (!best || s.length < best.s.length) best = { c, s };
    }
    if (!best) return { ok: false, error: "No element whose text contains " + JSON.stringify(p.text) };
    el = best.c;
  }
  if (!el) return { ok: false, error: "Provide ref, selector or text" };
  if (!el.closest(INTERACTIVE)) {
    const up = el.closest("a,button,[role=button],[role=link],summary,label");
    if (up) el = up;
  }
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  const desc = norm(el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.name || el.tagName).slice(0, 80);
  return {
    ok: true,
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
    width: Math.round(r.width),
    height: Math.round(r.height),
    tag: el.tagName.toLowerCase(),
    desc
  };
})()`;
}

function focusScript(p) {
	const payload = JSON.stringify({
		ref: Number.isInteger(p.ref) ? p.ref : null,
		selector: p.selector ?? null,
		text: p.text ?? null,
		clear: !!p.clear,
	});
	return String.raw`(() => {
  const p = ${payload};
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  let el = null;
  if (typeof p.ref === "number") el = (window.__piRefs || [])[p.ref] || null;
  if (!el && p.selector) { try { el = document.querySelector(p.selector); } catch { return { ok: false, error: "Invalid selector" }; } }
  if (!el && p.text) {
    const t = norm(p.text).toLowerCase();
    const cands = Array.from(document.querySelectorAll("input,textarea,[contenteditable=true],[role=textbox],select"));
    for (const c of cands) {
      const s = norm(c.innerText || c.value || c.getAttribute("placeholder") || c.getAttribute("aria-label") || c.name || "").toLowerCase();
      if (s && s.indexOf(t) !== -1) { el = c; break; }
    }
  }
  if (!el) return { ok: false, error: "Input element not found" };
  el.scrollIntoView({ block: "center", inline: "center" });
  try { el.focus(); } catch {}
  if (p.clear) {
    if (el.select) { try { el.select(); } catch {} }
    else if (el.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } else if (el.value !== undefined) {
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  if (document.activeElement !== el) {
    const r = el.getBoundingClientRect();
    return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), focused: false };
  }
  return { ok: true, focused: true, tag: el.tagName.toLowerCase(), value: el.value || "" };
})()`;
}

const KEY_CODES = {
	Enter: 13,
	Tab: 9,
	Escape: 27,
	Backspace: 8,
	Delete: 46,
	ArrowDown: 40,
	ArrowUp: 38,
	ArrowLeft: 37,
	ArrowRight: 39,
	PageDown: 34,
	PageUp: 33,
	Home: 36,
	End: 35,
	Space: 32,
};

/* ------------------------------------------------------------------ actions */

async function evaluate(session, expression, timeoutMs = 30000) {
	const res = await session.send(
		"Runtime.evaluate",
		{ expression, awaitPromise: true, returnByValue: true, userGesture: true, includeCommandLineAPI: true },
		timeoutMs,
	);
	if (res.exceptionDetails) {
		const d = res.exceptionDetails;
		const msg = d.exception?.description || d.text || "evaluation failed";
		throw new Error(msg.split("\n")[0]);
	}
	return res.result?.value;
}

export async function bringToFront(session) {
	// Never steal focus unless explicitly asked: Page.bringToFront raises the OS window
	// every navigation, which makes Edge's taskbar button flash/ping continuously.
	if (!/^(1|true|yes)$/i.test(process.env.PI_BROWSER_FOCUS ?? "")) return;
	try {
		await session.send("Page.bringToFront", {}, 3000);
	} catch {}
	try {
		if (activeTargetId) {
			const { windowId, bounds } = await session.send(
				"Browser.getWindowForTarget",
				{ targetId: activeTargetId },
				3000,
			);
			if (bounds?.windowState === "minimized" || bounds?.windowState === "fullscreen") {
				await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }, 3000);
			}
		}
	} catch {}
	try {
		await session.send("Page.bringToFront", {}, 3000);
	} catch {}
}

export async function navigate(session, url) {
	let target = url;
	if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) target = `https://${target}`;
	await session.send("Page.enable").catch(() => {});
	const loaded = session.once("Page.loadEventFired", 20000);
	const res = await session.send("Page.navigate", { url: target }, 30000);
	if (res?.errorText) throw new Error(`Navigation failed: ${res.errorText}`);
	await loaded;
	await bringToFront(session);
	await sleep(500);
	return target;
}

function formatItems(items, limit) {
	return items
		.slice(0, limit)
		.map((it) => {
			const bits = [`[${it.ref}]`, it.tag];
			if (it.kind && it.kind !== it.tag && !it.kind.startsWith("input:")) bits.push(`(${it.kind})`);
			if (it.text) bits.push(`"${it.text}"`);
			if (it.name) bits.push(`name=${it.name}`);
			if (it.checked !== undefined) bits.push(it.checked ? "✓" : "✗");
			if (it.disabled) bits.push("disabled");
			if (it.href) bits.push(`-> ${it.href}`);
			return bits.join(" ");
		})
		.join("\n");
}

function clip(s, max) {
	if (!s || s.length <= max) return { text: s || "", truncated: false };
	return { text: s.slice(0, max), truncated: true };
}

function describePage(page, { maxChars = 20000, itemsLimit = 0 } = {}) {
	const head = [];
	head.push(`# ${page.title || "(untitled)"}`);
	head.push(page.url);
	if (page.description) head.push(`> ${page.description}`);
	if (page.headings?.length > 1) head.push(`Headings: ${page.headings.join(" · ")}`);
	const { text, truncated } = clip(page.text, maxChars);
	const body = [head.join("\n"), text ? `\n---\n${text}` : ""];
	if (truncated) body.push(`\n[... page text truncated at ${maxChars} chars]`);
	if (page.items?.length) {
		body.push(`\n--- interactive elements (${page.items.length}) ---`);
		body.push(formatItems(page.items, itemsLimit || page.items.length));
	}
	return body.filter(Boolean).join("\n");
}

async function pageState(session, opts) {
	const page = await evaluate(session, READ_SCRIPT);
	let items = [];
	if (opts?.withItems) {
		const snap = await evaluate(session, SNAPSHOT_SCRIPT);
		items = snap?.items ?? [];
	}
	return { ...page, items };
}

async function waitAfterAction(ms = 900) {
	await sleep(ms);
}

/* ------------------------------------------------------------------ handler */

/**
 * Run one browser action.
 * @returns {{ text: string, details: Record<string, any> }}
 */
export async function runAction(action, params = {}) {
	const p = params;
	let details = { action, ...(p.url ? { url: p.url } : {}) };

	switch (action) {
		case "status": {
			const running = await isRunning();
			const bin = findBrowser();
			let tabs = [];
			if (running) tabs = await listPageTargets().catch(() => []);
			const lines = [
				`Browser: ${running ? "running" : "not running"}`,
				`Binary: ${bin ?? "(none found)"}`,
				`Profile: ${PROFILE_DIR}`,
				`CDP port: ${PORT}${HEADLESS ? " (headless)" : ""}`,
				`Tabs: ${tabs.length}`,
			];
			tabs.forEach((t, i) => {
				lines.push(`  ${i}. ${t.id === activeTargetId ? "*" : " "} ${t.title || "(untitled)"} — ${t.url}`);
			});
			return { text: lines.join("\n"), details: { ...details, running, profile: PROFILE_DIR, port: PORT, tabs } };
		}

		case "open": {
			if (!p.url) throw new Error("action=open requires url");
			const ensured = await ensureBrowser();
			if (p.newTab) {
				const t = await createTab("about:blank");
				activeTargetId = t.id;
				if (cached) {
					cached.session.close();
					cached = null;
				}
			}
			const session = await getSession();
			const url = await navigate(session, String(p.url));
			await audit("open", { url, newTab: !!p.newTab });
			const page = await pageState(session, { withItems: true });
			return {
				text: `${ensured.launched ? "(launched browser)\n" : ""}${describePage(page, {
					maxChars: p.maxChars ?? 8000,
					itemsLimit: 40,
				})}`,
				details: { ...details, url: page.url, title: page.title, items: page.items?.length ?? 0, launched: ensured.launched },
			};
		}

		case "read": {
			const session = await getSession();
			await audit("read", {});
			const page = await pageState(session);
			return {
				text: describePage(page, { maxChars: p.maxChars ?? 20000 }),
				details: { ...details, url: page.url, title: page.title, length: page.text?.length ?? 0 },
			};
		}

		case "snapshot": {
			const session = await getSession();
			const snap = await evaluate(session, SNAPSHOT_SCRIPT);
			const limit = p.maxChars ? Number(p.maxChars) : 120;
			await audit("snapshot", { total: snap?.total });
			const items = snap?.items ?? [];
			return {
				text: [
					`# ${snap?.title || "(untitled)"}`,
					snap?.url || "",
					"",
					`Interactive elements (${items.length} shown, refs valid until the DOM changes):`,
					formatItems(items, limit),
				].join("\n"),
				details: { ...details, url: snap?.url, title: snap?.title, items: items.length },
			};
		}

		case "click": {
			const session = await getSession();
			const target = await evaluate(session, resolveScript(p));
			if (!target?.ok) throw new Error(target?.error || "Element not found");
			if (target.width < 2 || target.height < 2) throw new Error(`Element has zero size (${target.tag})`);
			const x = target.x;
			const y = target.y;
			await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
			await session.send("Input.dispatchMouseEvent", {
				type: "mousePressed",
				x,
				y,
				button: "left",
				buttons: 1,
				clickCount: 1,
			});
			await session.send("Input.dispatchMouseEvent", {
				type: "mouseReleased",
				x,
				y,
				button: "left",
				buttons: 0,
				clickCount: 1,
			});
			await waitAfterAction(p.waitMs ?? 900);
			await audit("click", { target: target.desc, x, y });
			const page = await pageState(session, { withItems: true });
			return {
				text: `Clicked ${target.tag} "${target.desc}".\n\n${describePage(page, {
					maxChars: p.maxChars ?? 4000,
					itemsLimit: 40,
				})}`,
				details: { ...details, url: page.url, title: page.title, clicked: target.desc },
			};
		}

		case "type": {
			if (p.value === undefined) throw new Error("action=type requires value");
			const session = await getSession();
			const focused = await evaluate(session, focusScript({ ...p, clear: p.clear !== false }));
			if (!focused?.ok) throw new Error(focused?.error || "Input element not found");
			if (focused.focused === false) {
				await session.send("Input.dispatchMouseEvent", { type: "mousePressed", x: focused.x, y: focused.y, button: "left", buttons: 1, clickCount: 1 });
				await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: focused.x, y: focused.y, button: "left", buttons: 0, clickCount: 1 });
				await evaluate(session, focusScript({ ...p, clear: p.clear !== false }));
			}
			await session.send("Input.insertText", { text: String(p.value) });
			if (p.submit) {
				for (const type of ["keyDown", "keyUp"]) {
					await session.send("Input.dispatchKeyEvent", {
						type,
						key: "Enter",
						code: "Enter",
						windowsVirtualKeyCode: 13,
						nativeVirtualKeyCode: 13,
						text: "\r",
					});
				}
				await waitAfterAction(1200);
			} else {
				await waitAfterAction(300);
			}
			await audit("type", { target: focused.tag, length: String(p.value).length, submit: !!p.submit });
			const page = await pageState(session, { withItems: true });
			return {
				text: `Typed ${String(p.value).length} chars${p.submit ? " and pressed Enter" : ""}.\n\n${describePage(page, {
					maxChars: p.maxChars ?? 3000,
					itemsLimit: 30,
				})}`,
				details: { ...details, url: page.url, title: page.title },
			};
		}

		case "press": {
			const session = await getSession();
			const key = p.key || "Enter";
			const code = KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 13);
			for (const type of ["keyDown", "keyUp"]) {
				await session.send("Input.dispatchKeyEvent", {
					type,
					key,
					code: key,
					windowsVirtualKeyCode: code,
					nativeVirtualKeyCode: code,
					text: type === "keyDown" && key.length === 1 ? key : key === "Enter" ? "\r" : undefined,
				});
			}
			await waitAfterAction(p.waitMs ?? 600);
			await audit("press", { key });
			const page = await pageState(session);
			return {
				text: `Pressed ${key}.\n\n${describePage(page, { maxChars: p.maxChars ?? 2000 })}`,
				details: { ...details, url: page.url, title: page.title },
			};
		}

		case "eval": {
			if (!p.expression) throw new Error("action=eval requires expression");
			const session = await getSession();
			const value = await evaluate(session, String(p.expression), 60000);
			await audit("eval", { expression: String(p.expression).slice(0, 400) });
			let out;
			if (typeof value === "string") out = value;
			else if (value === undefined) out = "(undefined)";
			else out = JSON.stringify(value, null, 2) ?? String(value);
			const { text, truncated } = clip(out, p.maxChars ?? 20000);
			return {
				text: text + (truncated ? `\n[... truncated at ${p.maxChars ?? 20000} chars]` : ""),
				details: { ...details },
			};
		}

		case "screenshot": {
			const session = await getSession();
			await mkdir(SHOT_DIR, { recursive: true });
			const file = join(SHOT_DIR, `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
			let args = { format: "png" };
			if (p.fullPage) {
				const m = await session.send("Page.getLayoutMetrics");
				const size = m.cssContentSize ?? m.contentSize ?? { width: 1440, height: 900 };
				const width = Math.min(Math.ceil(size.width), 4000);
				const height = Math.min(Math.ceil(size.height), 6000);
				args = {
					format: "png",
					captureBeyondViewport: true,
					clip: { x: 0, y: 0, width, height, scale: 1 },
				};
			}
			const { data } = await session.send("Page.captureScreenshot", args, 60000);
			await writeFile(file, Buffer.from(data, "base64"));
			await audit("screenshot", { file, fullPage: !!p.fullPage });
			const info = await evaluate(session, READ_SCRIPT);
			return {
				text: `Screenshot saved: ${file}\n${info?.title || ""}\n${info?.url || ""}`,
				details: { ...details, file, url: info?.url, title: info?.title },
			};
		}

		case "tabs": {
			await ensureBrowser();
			const sub = p.tab || "list";
			if (sub === "new") {
				const t = await createTab(p.url || "about:blank");
				activeTargetId = t.id;
				if (cached) {
					cached.session.close();
					cached = null;
				}
				await sleep(400);
				const session = await getSession();
				if (p.url) await navigate(session, p.url);
				const page = await pageState(session);
				return {
					text: `Opened new tab.\n\n${describePage(page, { maxChars: 1500 })}`,
					details: { ...details, url: page.url },
				};
			}
			if (sub === "close") {
				const targets = await listPageTargets();
				const t = Number.isInteger(p.index) ? targets[p.index] : targets.find((x) => x.id === activeTargetId);
				if (!t) throw new Error("No matching tab to close");
				await closeTab(t.id);
				if (cached && cached.targetId === t.id) resetSession();
				await sleep(400);
				const rest = await listPageTargets();
				return {
					text: `Closed tab: ${t.title} — ${t.url}\nRemaining: ${rest.length}`,
					details: { ...details, closed: t.id },
				};
			}
			if (sub === "switch") {
				const targets = await listPageTargets();
				const t = Number.isInteger(p.index) ? targets[p.index] : null;
				if (!t) throw new Error("action=tabs tab=switch requires index (see tab=list)");
				activeTargetId = t.id;
				resetSession();
				const session = await getSession();
				const page = await pageState(session);
				return {
					text: `Switched to tab ${p.index}.\n\n${describePage(page, { maxChars: 1500 })}`,
					details: { ...details, url: page.url },
				};
			}
			const targets = await listPageTargets();
			const lines = targets.map(
				(t, i) => `${i}. ${t.id === activeTargetId ? "*" : " "} ${t.title || "(untitled)"} — ${t.url}`,
			);
			return {
				text: `Tabs (${targets.length}):\n${lines.join("\n") || "(none)"}`,
				details: { ...details, tabs: targets.length },
			};
		}

		case "back":
		case "forward": {
			const session = await getSession();
			const hist = await session.send("Page.getNavigationHistory");
			const idx = hist.currentIndex + (action === "back" ? -1 : 1);
			const entry = hist.entries?.[idx];
			if (!entry) return { text: `No ${action} entry in history.`, details };
			const loaded = session.once("Page.loadEventFired", 15000);
			await session.send("Page.navigateToHistoryEntry", { entryId: entry.id });
			await loaded;
			await sleep(500);
			await audit(action, {});
			const page = await pageState(session);
			return {
				text: `Went ${action} to ${entry.url}\n\n${describePage(page, { maxChars: 3000 })}`,
				details: { ...details, url: page.url, title: page.title },
			};
		}

		case "reload": {
			const session = await getSession();
			const loaded = session.once("Page.loadEventFired", 20000);
			await session.send("Page.reload", { ignoreCache: !!p.hard });
			await loaded;
			await sleep(500);
			await audit("reload", {});
			const page = await pageState(session);
			return {
				text: `Reloaded.\n\n${describePage(page, { maxChars: 2000 })}`,
				details: { ...details, url: page.url, title: page.title },
			};
		}

		case "quit": {
			if (!(await isRunning())) return { text: "Browser is not running.", details };
			try {
				const v = await fetchJson("/json/version");
				const s = await CdpSession.connect(v.webSocketDebuggerUrl);
				await s.send("Browser.close").catch(() => {});
				s.close();
			} catch {}
			resetSession();
			await sleep(800);
			const still = await isRunning();
			return {
				text: still ? "Sent close command; browser still responding." : "Browser closed.",
				details: { ...details, running: still },
			};
		}

		default:
			throw new Error(`Unknown action: ${action}`);
	}
}
