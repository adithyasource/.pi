/**
 * DeepSeek Web Search & Fetch tools for Pi.
 *
 * Uses DeepSeek's native web APIs (https://api-docs.deepseek.com/guides/search):
 *   POST /v1/tools/search  -> ranked web results
 *   POST /v1/tools/fetch   -> single page as Markdown
 *
 * Auth: DEEPSEEK_API_KEY (same key as the deepseek provider).
 */
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const BASE_URL = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/+$/, "");

function getApiKey(): string {
	const key = process.env.DEEPSEEK_API_KEY;
	if (!key) {
		throw new Error("DEEPSEEK_API_KEY is not set; cannot call DeepSeek web tools.");
	}
	return key;
}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
	const res = await fetch(`${BASE_URL}${path}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${getApiKey()}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
		signal,
	});
	const text = await res.text();
	if (!res.ok) {
		throw new Error(`DeepSeek ${path} failed (${res.status}): ${text.slice(0, 500)}`);
	}
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new Error(`DeepSeek ${path} returned invalid JSON: ${text.slice(0, 300)}`);
	}
}

interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	summary: string;
	content: string;
	site_name: string | null;
	date: string | null;
	authority: number;
	rerank_score: number;
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web using DeepSeek's search engine. Returns ranked results with title, URL, snippet summary, site, publish date and authority tier. Supports query operators: site:, -site:, \"exact phrase\", -term, lang:zh,en, after:2025-01-01, before:2026. Set need_content=true to include page text.",
		parameters: Type.Object({
			query: Type.String({ description: "Search query (1-128 chars). Supports site:, -site:, quoted phrases, lang:, after:, before:." }),
			count: Type.Optional(Type.Number({ description: "Number of results, 1-50 (default 8).", minimum: 1, maximum: 50 })),
			need_content: Type.Optional(Type.Boolean({ description: "Include full page content for each result (larger output). Default false." })),
			ori_question: Type.Optional(Type.String({ description: "The original user question that triggered this search, for better query understanding." })),
		}),
		async execute(_toolCallId, params, signal) {
			const body: Record<string, unknown> = {
				query: params.query,
				count: params.count ?? 8,
				need_content: params.need_content ?? false,
			};
			if (params.ori_question) body.ori_question = params.ori_question;

			const data = await post<{ results?: SearchResult[] }>("/v1/tools/search", body, signal);
			const results = data.results ?? [];

			if (results.length === 0) {
				return {
					content: [{ type: "text" as const, text: `No results for: ${params.query}` }],
					details: { query: params.query, results: [] },
				};
			}

			const text = results
				.map((r, i) => {
					const meta = [r.site_name, r.date?.slice(0, 10), r.authority >= 0 ? `authority ${r.authority}` : undefined]
						.filter(Boolean)
						.join(" · ");
					const lines = [`${i + 1}. ${r.title}`, `   ${r.url}`, meta ? `   ${meta}` : "", `   ${r.summary || r.snippet}`];
					if (r.content) lines.push(`   ---\n${r.content}`);
					return lines.filter(Boolean).join("\n");
				})
				.join("\n\n");

			return {
				content: [{ type: "text" as const, text: `Results for "${params.query}":\n\n${text}` }],
				details: { query: params.query, results },
			};
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a single web page through DeepSeek and return its title and content converted to Markdown. Use after web_search to read a promising result in full.",
		parameters: Type.Object({
			url: Type.String({ description: "HTTP or HTTPS URL to fetch (max 8192 chars)." }),
		}),
		async execute(_toolCallId, params, signal) {
			const data = await post<{ title: string; content: string }>("/v1/tools/fetch", { url: params.url }, signal);
			const content = (data.content ?? "").slice(0, 200_000);
			const header = data.title ? `# ${data.title}\n${params.url}\n\n` : `${params.url}\n\n`;
			return {
				content: [{ type: "text" as const, text: header + content }],
				details: { url: params.url, title: data.title, length: content.length },
			};
		},
	});
}
