// Sim (sim.ai), as an OpenCode provider plugin for magpie.
//
// Sim is not a model API: a Sim workspace holds workflows (graphs), and a
// model runs inside an Agent block whose model is fixed in the graph. This
// plugin puts an OpenAI-compatible face on that: the model picker lists Sim's
// own catalog (Claude Opus 5.6, GPT-6.3 Astra, Gemini 4 Neon, …), and the
// first request for a model lazily creates one small Sim workflow whose Agent
// block runs that model, then runs it with the chat's messages. Later requests
// reuse it. Chat completions come back as OpenAI JSON or SSE, with Sim's token
// counts mapped onto usage.
//
// Provider id: sim. Models: sim/auto, sim/opus, sim/astra, and every catalog
// id (sim/claude-opus-5-6, sim/gpt-6.3-astra, …); a workspace workflow is
// callable by its name too.
//
// Options (magpie plugin options sim '{"workspaceId":"…"}'):
//   workspaceId  the Sim workspace to list workflows from and create the
//                per-model agent workflows in
//                (default: 4f5036fc-7470-468a-b66c-8235f98f9ad7)
//   baseUrl      a self-hosted Sim's origin (default https://www.sim.ai)

const PROVIDER = "sim"
const BASE = "https://www.sim.ai"
const WORKSPACE = "4f5036fc-7470-468a-b66c-8235f98f9ad7"
const LIMIT = { context: 200000, output: 32000 }
const COST = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
const CACHE_MS = 60_000
const CATALOG_MS = 10 * 60_000

// the short names people say out loud; each is the same workflow as its model
const ALIASES = {
	auto: "sim-auto",
	opus: "claude-opus-5-6",
	sonnet: "claude-sonnet-5-6",
	haiku: "claude-haiku-5-5",
	astra: "gpt-6.3-astra",
	sol: "gpt-6.2-sol",
	luna: "gpt-6-luna",
	gemini: "gemini-4-neon",
	flash: "gemini-3.8-flash",
	grok: "grok-4.7",
	deepseek: "deepseek-v4-pro",
	glm: "glm-5.3",
	kimi: "kimi-k3.1-pro",
	qwen: "qwen4-max",
	mistral: "mistral-large-4",
}

// the fields a hand-built workflow's Start block may be waiting for
const PROMPT_FIELDS = ["message", "prompt", "query", "text", "content", "input", "question"]

const WORDS = {
	gpt: "GPT",
	glm: "GLM",
	ai: "AI",
	xl: "XL",
	oss: "OSS",
	zai: "Z.ai",
	deepseek: "DeepSeek",
}

const cache = new Map()
const creating = new Map()

function slug(name) {
	const s = String(name ?? "")
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "")
	return s || "workflow"
}

function prettyName(id) {
	if (id === "sim-auto") return "Sim Auto"
	const words = String(id)
		.split(/[-_]/)
		.filter(Boolean)
		.flatMap((w) => {
			const m = /^(qwen|glm|kimi|grok|gemini|claude|gpt|deepseek|mistral)(\d.*)$/iu.exec(w)
			return m ? [m[1], m[2]] : [w]
		})
		.map((w) => {
			const lower = w.toLowerCase()
			if (WORDS[lower]) return WORDS[lower]
			return lower.charAt(0).toUpperCase() + lower.slice(1)
		})
	// claude-opus-5-6 → 5.6; 0309 and the like stay their own word
	const out = []
	for (const w of words) {
		const prev = out[out.length - 1]
		if (/^\d$/.test(w) && /^\d+(\.\d+)*$/.test(prev ?? "")) out[out.length - 1] = `${prev}.${w}`
		else out.push(w)
	}
	return out.join(" ")
}

function settings(options) {
	return {
		baseUrl: String(options?.baseUrl ?? BASE).replace(/\/+$/, ""),
		workspaceId: String(options?.workspaceId ?? WORKSPACE),
	}
}

function httpError(res, text) {
	return Object.assign(new Error(`Sim answered ${res.status}: ${String(text).slice(0, 300)}`), {
		status: res.status,
		signIn: res.status === 401 || res.status === 403 ? "expired" : undefined,
	})
}

async function simGet(key, path, base) {
	return fetch(`${base}${path}`, { headers: { "x-api-key": key, accept: "application/json" } })
}

function planName(plan) {
	if (!plan) return "Sim"
	const s = String(plan)
	if (/^pro(?:_|$)/u.test(s)) return "Pro"
	if (/^team(?:_|$)/u.test(s)) return "Team"
	if (/^enterprise(?:_|$)/u.test(s)) return "Enterprise"
	if (/^free(?:_|$)/u.test(s)) return "Free"
	return s.charAt(0).toUpperCase() + s.slice(1)
}

function bytesText(bytes) {
	if (!Number.isFinite(bytes)) return "?"
	const units = ["B", "KB", "MB", "GB", "TB"]
	let value = Number(bytes)
	let i = 0
	while (value >= 1024 && i < units.length - 1) {
		value /= 1024
		i++
	}
	return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`
}

async function simSend(key, path, body, base, signal) {
	return fetch(`${base}${path}`, {
		method: "POST",
		headers: { "x-api-key": key, "content-type": "application/json", accept: "application/json" },
		body: JSON.stringify(body),
		signal,
	})
}

async function readJson(res) {
	const text = await res.text()
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

function cacheKey(kind, key, conf) {
	return `${kind}|${conf.baseUrl}|${conf.workspaceId}|${key.slice(-8)}`
}

// the workspace's workflows, cached briefly so a conversation's turns don't
// list them every time
async function listWorkflows(key, conf, fresh = false) {
	const id = cacheKey("workflows", key, conf)
	const hit = cache.get(id)
	if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value
	const res = await simGet(key, `/api/v2/workflows?workspaceId=${encodeURIComponent(conf.workspaceId)}`, conf.baseUrl)
	if (!res.ok) throw httpError(res, await res.text())
	const body = await res.json()
	const list = Array.isArray(body?.data) ? body.data : []
	cache.set(id, { at: Date.now(), value: list })
	return list
}

function isDecisionModel(id) {
	return /(^jev-)|decision/iu.test(id)
}

// Sim's model picker, as the Agent block lists it: the provider's own models
// (no prefix) plus Auto, without the decision-model family
async function listCatalog(key, conf) {
	const id = cacheKey("catalog", key, conf)
	const hit = cache.get(id)
	if (hit && Date.now() - hit.at < CATALOG_MS) return hit.value
	const res = await simGet(key, `/api/v2/blocks/agent?workspaceId=${encodeURIComponent(conf.workspaceId)}`, conf.baseUrl)
	if (!res.ok) throw httpError(res, await res.text())
	const body = await readJson(res)
	const field = (body?.data?.inputSchema ?? []).find((f) => f?.id === "model")
	const list = (field?.options ?? [])
		.filter((o) => o?.id && (o.id === "sim-auto" || (!o.id.includes("/") && !isDecisionModel(o.id))))
		.map((o) => ({ id: o.id, label: o.label || o.id }))
	if (!list.length) throw new Error("Sim's Agent block listed no models")
	cache.set(id, { at: Date.now(), value: list })
	return list
}

function entry(id, name) {
	return { name: name ?? prettyName(id), id, limit: LIMIT, reasoning: false, tool_call: false, cost: COST }
}

function modelsOf(catalog, workflows) {
	const models = {}
	for (const [alias, target] of Object.entries(ALIASES)) {
		if (!catalog.some((m) => m.id === target)) continue
		models[alias] = entry(target, `${prettyName(target)} · ${alias}`)
	}
	for (const m of catalog) {
		if (models[m.id]) continue
		models[m.id] = entry(m.id, prettyName(m.id))
	}
	for (const w of workflows) {
		const id = slug(w.name ?? w.id)
		if (models[id] || id.startsWith("magpie-")) continue
		models[id] = { name: w.name ?? id, id, limit: LIMIT, reasoning: false, tool_call: false, cost: COST }
	}
	return models
}

function findWorkflow(workflows, model) {
	const wanted = String(model ?? "").replace(/^sim\//u, "").trim()
	if (!wanted) return undefined
	const bySlug = workflows.find((w) => slug(w.name ?? w.id) === wanted)
	if (bySlug) return bySlug
	return workflows.find((w) => w.id === wanted) ?? workflows.find((w) => w.name === wanted)
}

function textOf(content) {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.filter((p) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string")
			.map((p) => p.text)
			.join("")
	}
	return ""
}

// a chat's messages, split into the system part and the conversation
function promptOf(messages) {
	const turns = []
	const system = []
	for (const m of Array.isArray(messages) ? messages : []) {
		const text = textOf(m?.content)
		if (!text) continue
		if (m.role === "system" || m.role === "developer") system.push(text)
		else if (m.role === "assistant") turns.push(`Assistant: ${text}`)
		else if (m.role === "tool") turns.push(`Tool result: ${text}`)
		else turns.push(text)
	}
	return { system: system.join("\n\n"), prompt: turns.join("\n\n") }
}

function outputText(output) {
	if (output == null) return ""
	if (typeof output === "string") return output
	if (typeof output === "number" || typeof output === "boolean") return String(output)
	if (Array.isArray(output)) return output.map(outputText).filter(Boolean).join("\n")
	if (typeof output === "object") {
		for (const k of ["content", "result", "message", "text", "answer", "response", "output"]) {
			if (typeof output[k] === "string" && output[k].trim()) return output[k]
		}
		return Object.values(output)
			.map(outputText)
			.filter(Boolean)
			.join("\n")
	}
	return ""
}

function usageOf(output) {
	const t = output?.tokens
	if (!t) return undefined
	const prompt_tokens = Number(t.input) || 0
	const completion_tokens = Number(t.output) || 0
	return { prompt_tokens, completion_tokens, total_tokens: Number(t.total) || prompt_tokens + completion_tokens }
}

function sourceFor(name, model) {
	return [
		"// @sim-sdk 1",
		"import { agent, t, trigger, workflow } from '@sim/workflow-sdk'",
		"",
		`export default workflow('${name}', { description: 'Sim ${model} behind magpie' }, () => {`,
		"  const start = trigger.start('Start', { inputFormat: { system: 'string', prompt: 'string' } })",
		"  const answer = agent('Answer', {",
		`    model: '${model}',`,
		"    messages: [",
		"      { role: 'system', content: t`<start.system>` },",
		"      { role: 'user', content: t`<start.prompt>` },",
		"    ],",
		"  })",
		"  start.to(answer)",
		"})",
		"",
	].join("\n")
}

// one small workflow per model, created the first time the model is asked for
async function agentWorkflow(key, conf, model, workflows) {
	const name = `magpie-${slug(model)}`
	const found = workflows.find((w) => w.name === name || slug(w.name ?? "") === name)
	if (found) return found
	if (creating.has(name)) return creating.get(name)
	const job = (async () => {
		const res = await simSend(
			key,
			`/api/v2/workspaces/${encodeURIComponent(conf.workspaceId)}/workflows/source`,
			{ files: { "workflow.ts": sourceFor(name, model) }, folderPath: "/" },
			conf.baseUrl,
		)
		if (res.status === 409) {
			const fresh = await listWorkflows(key, conf, true)
			const there = fresh.find((w) => w.name === name || slug(w.name ?? "") === name)
			if (there) return there
		}
		const body = await readJson(res)
		if (!res.ok) throw httpError(res, body?.error?.message ?? JSON.stringify(body ?? {}))
		const workflow = { id: body?.data?.workflowId, name }
		workflows.push(workflow)
		return workflow
	})()
	creating.set(name, job)
	try {
		return await job
	} finally {
		creating.delete(name)
	}
}

function errorResponse(status, message) {
	const headers = { "content-type": "application/json" }
	if (status === 401 || status === 403) headers["x-magpie-sign-in"] = "expired"
	return new Response(JSON.stringify({ error: { message, type: "sim_error", code: String(status) } }), { status, headers })
}

function completion(id, model, text, usage) {
	const body = {
		id,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
	}
	if (usage) body.usage = usage
	return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}

function completionStream(id, model, text, usage) {
	const encoder = new TextEncoder()
	const created = Math.floor(Date.now() / 1000)
	const base = { id, object: "chat.completion.chunk", created, model }
	const frame = (o) => encoder.encode(`data: ${JSON.stringify(o)}\n\n`)
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }))
			controller.enqueue(frame({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }))
			controller.enqueue(frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }))
			if (usage) controller.enqueue(frame({ ...base, choices: [], usage }))
			controller.enqueue(encoder.encode("data: [DONE]\n\n"))
			controller.close()
		},
	})
	return new Response(stream, {
		status: 200,
		headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
	})
}

export const SimAuthPlugin = async (_input, options) => {
	const conf = settings(options)

	return {
		config: async (cfg) => {
			cfg.provider ??= {}
			cfg.provider[PROVIDER] ??= {
				name: "Sim",
				npm: "@ai-sdk/openai-compatible",
				api: `${conf.baseUrl}/api/v1`,
				models: {},
			}
		},

		auth: {
			provider: PROVIDER,
			methods: [{ type: "api", label: "Sim API key", placeholder: "sk-sim-…" }],
			async loader(getAuth) {
				const auth = await getAuth()
				if (auth?.type !== "api" || !auth.key) return {}
				const key = auth.key
				return {
					baseURL: `${conf.baseUrl}/api/v1`,
					apiKey: key,
					async fetch(input, init) {
						const url = new URL(String(input))
						const sessionId =
							init?.headers instanceof Headers
								? (init.headers.get("x-magpie-session") ?? init.headers.get("x-session-id"))
								: undefined
						if (url.pathname.endsWith("/models")) {
							try {
								const [catalog, workflows] = await Promise.all([listCatalog(key, conf), listWorkflows(key, conf)])
								return Response.json({
									object: "list",
									data: Object.keys(modelsOf(catalog, workflows)).map((id) => ({ id, object: "model", owned_by: "sim" })),
								})
							} catch (error) {
								return errorResponse(error.status ?? 502, error.message)
							}
						}
						if (!/\/chat\/completions$|\/completions$/u.test(url.pathname)) {
							return errorResponse(404, `Sim's plugin serves chat completions, not ${url.pathname}`)
						}
						let body
						try {
							const raw = init?.body
							body = typeof raw === "string" ? JSON.parse(raw) : JSON.parse(new TextDecoder().decode(raw))
						} catch {
							return errorResponse(400, "The request body isn't JSON")
						}
						const id = `chatcmpl-${crypto.randomUUID().replace(/-/gu, "").slice(0, 24)}`
						try {
							const [catalog, workflows] = await Promise.all([listCatalog(key, conf), listWorkflows(key, conf)])
							const asked = String(body?.model ?? "").replace(/^sim\//u, "").trim()
							const model = ALIASES[asked] ?? asked
							const { system, prompt } = promptOf(body.messages)
							let run
							if (catalog.some((m) => m.id === model)) {
								const workflow = await agentWorkflow(key, conf, model, workflows)
								const input = { system: system || " ", prompt }
								if (sessionId) input.conversationId = sessionId
								const res = await simSend(
									key,
									`/api/v2/workflows/${workflow.id}/execute`,
									{ input, run: { source: "draft" } },
									conf.baseUrl,
									init?.signal,
								)
								const got = await readJson(res)
								if (!res.ok) throw httpError(res, got?.error?.message ?? "no body")
								run = got?.data ?? {}
								const text = outputText(run.output) || outputText(run.blockOutputs)
								const usage = usageOf(run.output)
								if (body?.stream) return completionStream(id, body.model, text, usage)
								return completion(id, body.model, text, usage)
							}
							// a workflow of the user's own, called by its name
							const workflow = findWorkflow(workflows, model)
							if (!workflow) {
								const names = catalog.map((m) => m.id)
								return errorResponse(404, `No Sim model or workflow ${JSON.stringify(body?.model)}; try sim/opus, sim/astra, or ${names.slice(0, 6).join(", ")}`)
							}
							const input = {}
							for (const field of PROMPT_FIELDS) input[field] = prompt
							if (system) input.system = system
							if (sessionId) input.conversationId = sessionId
							const payload = { input }
							if (!workflow.isDeployed) payload.run = { source: "draft" }
							const res = await simSend(
								key,
								`/api/v2/workflows/${workflow.id}/execute`,
								payload,
								conf.baseUrl,
								init?.signal,
							)
							const got = await readJson(res)
							if (!res.ok) throw httpError(res, got?.error?.message ?? "no body")
							run = got?.data ?? {}
							const text = outputText(run.output) || outputText(run.blockOutputs)
							if (body?.stream) return completionStream(id, body.model, text, usageOf(run.output ?? run.blockOutputs))
							return completion(id, body.model, text, usageOf(run.output ?? run.blockOutputs))
						} catch (error) {
							if (init?.signal?.aborted) return errorResponse(499, "The request was aborted")
							return errorResponse(error.status ?? 502, error instanceof Error ? error.message : String(error))
						}
					},
				}
			},
			async usage(getAuth) {
				const auth = await getAuth()
				if (auth?.type !== "api" || !auth.key) return { windows: [] }
				try {
					const query = conf.workspaceId ? `?workspaceId=${encodeURIComponent(conf.workspaceId)}` : ""
					const res = await fetch(`${conf.baseUrl}/api/v2/billing/status${query}`, {
						headers: { "x-api-key": auth.key, accept: "application/json" },
					})
					const got = await readJson(res)
					if (!res.ok) {
						return { windows: [], error: got?.error?.message ?? `HTTP ${res.status}` }
					}
					const bill = got?.data ?? {}
					const credits = bill.credits
					const period = bill.period ?? {}
					const out = {
						plan: planName(bill.plan),
						until: period.end,
						windows: [],
					}
					if (bill.status && bill.status !== "active") out.error = `Billing ${bill.status}`
					if (credits && Number.isFinite(credits.limit)) {
						const used = Number(credits.used ?? 0)
						const limit = Number(credits.limit)
						const remaining = Number.isFinite(credits.remaining) ? credits.remaining : Math.max(0, limit - used)
						out.balance = `${remaining} credits`
						const span = period.start && period.end ? Math.round((Date.parse(period.end) - Date.parse(period.start)) / 1000) : undefined
						out.windows.push({
							name: "Credits",
							used: limit > 0 ? (used / limit) * 100 : 0,
							startsAt: period.start,
							resetsAt: period.end,
							span,
							display: `${used} / ${limit} credits`,
							amount: used,
							limit,
							unit: "credits",
						})
					}
					if (bill.storage && Number.isFinite(bill.storage.usedBytes) && Number.isFinite(bill.storage.limitBytes) && bill.storage.limitBytes > 0) {
						const pct = (bill.storage.usedBytes / bill.storage.limitBytes) * 100
						out.windows.push({
							name: "Storage",
							used: pct,
							display: `${bytesText(bill.storage.usedBytes)} / ${bytesText(bill.storage.limitBytes)}`,
							amount: bill.storage.usedBytes,
							limit: bill.storage.limitBytes,
							unit: "bytes",
							aside: true,
						})
					}
					return out
				} catch (error) {
					return { windows: [], error: error instanceof Error ? error.message : String(error) }
				}
			},
		},

		provider: {
			id: PROVIDER,
			async models(provider, { auth } = {}) {
				if (auth?.type !== "api" || !auth.key) return provider.models
				try {
					const [catalog, workflows] = await Promise.all([listCatalog(auth.key, conf), listWorkflows(auth.key, conf)])
					return modelsOf(catalog, workflows)
				} catch {
					return provider.models
				}
			},
		},

		"chat.headers": async (input, output) => {
			if (input?.model?.providerID !== PROVIDER) return
			if (input.sessionID) output.headers["x-session-id"] = input.sessionID
		},
	}
}

export default { id: "opencode-sim-auth", server: SimAuthPlugin }

export const _internal = { slug, prettyName, modelsOf, findWorkflow, promptOf, outputText, sourceFor, planName, bytesText }
