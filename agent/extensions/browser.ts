/**
 * Browser extension for Pi.
 *
 * Drives a dedicated, persistent Chromium profile (Chrome / Brave / Edge) over the
 * Chrome DevTools Protocol. The profile lives at ~/.pi/browser-profile, so logins
 * survive across sessions: open a site with action=open, ask the user to sign in
 * once in the visible window, and every later call reuses that session.
 *
 * Core implementation: ~/.pi/browser/core.mjs
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
// @ts-ignore - plain ESM module, resolved by jiti at runtime
import { PORT, PROFILE_DIR, ensureBrowser, findBrowser, isRunning, runAction } from "../../browser/core.mjs";

const ACTIONS = [
	"status",
	"open",
	"read",
	"snapshot",
	"click",
	"type",
	"press",
	"eval",
	"screenshot",
	"tabs",
	"back",
	"forward",
	"reload",
	"quit",
] as const;

export default function browserExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "browser",
		label: "Browser",
		description:
			"Control a real Chromium browser running in a dedicated persistent profile. " +
			"Actions: status | open <url> | read | snapshot | click {ref|selector|text} | type {ref|selector|text,value,submit} | " +
			"press {key} | eval {expression} | screenshot {fullPage} | tabs {tab:list|new|close|switch,index,url} | back | forward | reload | quit. " +
			"Use snapshot to get [ref] handles for clickable/typable elements; refs stay valid until the DOM changes. " +
			"The profile keeps cookies and logins between sessions, and supports JavaScript-heavy pages that web_fetch cannot read.",
		promptSnippet:
			"Drive a real Chromium window (dedicated persistent profile): open pages, snapshot elements, click, type, screenshot",
		promptGuidelines: [
			"Use browser with action=open to load a URL, action=snapshot to get [ref] element handles, then action=click ref=<n> or action=type ref=<n> value=... to interact.",
			"Prefer browser over web_fetch when a page needs JavaScript, an existing login, or multi-step interaction; prefer web_search/web_fetch for plain read-only lookups.",
			"When the user must log in or complete a captcha/2FA, use browser action=open and ask them to finish it in the visible window; the dedicated profile keeps the session for later calls.",
		],
		parameters: Type.Object({
			action: StringEnum(ACTIONS),
			url: Type.Optional(Type.String({ description: "URL for action=open or tabs tab=new" })),
			ref: Type.Optional(Type.Number({ description: "Element ref from action=snapshot" })),
			selector: Type.Optional(Type.String({ description: "CSS selector for click/type" })),
			text: Type.Optional(Type.String({ description: "Visible text to locate an element for click/type" })),
			value: Type.Optional(Type.String({ description: "Text to type (action=type)" })),
			expression: Type.Optional(Type.String({ description: "JavaScript expression (action=eval), result returned as JSON" })),
			key: Type.Optional(Type.String({ description: "Key for action=press, e.g. Enter, Tab, Escape, ArrowDown" })),
			tab: Type.Optional(StringEnum(["list", "new", "close", "switch"] as const)),
			index: Type.Optional(Type.Number({ description: "Tab index for tabs tab=close|switch (see tab=list)" })),
			newTab: Type.Optional(Type.Boolean({ description: "Open the URL in a new tab" })),
			submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
			clear: Type.Optional(Type.Boolean({ description: "Clear the field before typing (default true)" })),
			fullPage: Type.Optional(Type.Boolean({ description: "Capture the full scrollable page" })),
			hard: Type.Optional(Type.Boolean({ description: "Ignore cache on reload" })),
			maxChars: Type.Optional(Type.Number({ description: "Max characters of page text/eval output to return" })),
			waitMs: Type.Optional(Type.Number({ description: "Extra wait after click/press, in ms" })),
		}),
		executionMode: "sequential",

		async execute(_toolCallId, params, signal) {
			if (signal?.aborted) throw new Error("Cancelled");
			const { text, details } = await runAction(params.action, params);
			return { content: [{ type: "text" as const, text }], details };
		},
	});

	pi.registerCommand("browser", {
		description: "Show browser status (launches it if needed)",
		handler: async (_args, ctx) => {
			try {
				const running = await isRunning();
				if (!running) {
					ctx.ui.notify("Launching browser…", "info");
					await ensureBrowser();
				}
				const { text } = await runAction("status", {});
				ctx.ui.notify(text.replace(/\n/g, " · "), "info");
			} catch (err) {
				ctx.ui.notify(`Browser error: ${(err as Error).message}`, "error");
			}
		},
	});

	pi.registerCommand("browser-login", {
		description: "Open a URL in the visible browser window for a one-time login (use: /browser-login <url>)",
		handler: async (args, ctx) => {
			const url = (args || "").trim() || "https://accounts.google.com";
			try {
				const { text } = await runAction("open", { url, maxChars: 1500 });
				ctx.ui.notify(
					`Opened ${url} in the Pi browser profile (${PROFILE_DIR}). Log in there; the session is reused automatically.`,
					"info",
				);
				void text;
			} catch (err) {
				ctx.ui.notify(`Login open failed: ${(err as Error).message}`, "error");
			}
		},
	});

	// Surface the profile in the footer while the browser is up.
	pi.registerShortcut("ctrl+shift+b", {
		description: "Browser status",
		handler: async (ctx) => {
			const running = await isRunning();
			const bin = findBrowser();
			ctx.ui.notify(
				running
					? `Browser running on :${PORT} · profile ${PROFILE_DIR}`
					: `Browser idle · binary ${bin ?? "not found"} · profile ${PROFILE_DIR}`,
				"info",
			);
		},
	});
}
