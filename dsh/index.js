// dsh-opencode-models — host half.
//
// Serves the "update model list" flow for an OpenAI-compatible aggregator
// provider (default: the `opencode-go` route of the llm-pi-ai adapter):
//
//   POST /opencode-models/refresh  → start a background refresh run
//   GET  /opencode-models/status   → progress + last result (JSON)
//
// A refresh run:
//   1. reads the target route (baseURL, apiKeyEnv, current models) from the
//      `llm-pi-ai` settings document,
//   2. resolves the API key through the dsh credentials service,
//   3. lists the server's model ids (GET {baseURL}/models),
//   4. probes every id with tiny real requests (concurrency-limited): one
//      plain text ping for availability, one image ping for vision, — both
//      carrying the route's provider-level headers (e.g. an aggregator's
//      x-opencode-session),
//   5. writes the merged catalog back with settings.mutate, preserving the
//      name/contextWindow/maxTokens of surviving hand-maintained entries.
//
// Sync adds verified models. Partial catalogs never authorize deleting user settings.
//
// Zero dependencies (node builtins only). Loaded via cordis.patch.yml.
// The browser half is dsh/client.js (lazy-CJS ModuleLoader protocol).
import { fromPanel } from './panel.js'

class Notice extends Error {}

const validId = (id) => typeof id === 'string' &&
  /^[a-z0-9][a-z0-9._:+/@-]{0,159}$/i.test(id) &&
  !['constructor', 'prototype', '__proto__'].includes(id)

function validateEndpoint(raw) {
  let url
  try { url = new URL(raw) } catch {}
  if (!url || url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' &&
       !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Notice('请配置 HTTPS 服务地址或本机回环地址，地址中不要携带凭据或查询参数。')
  }
  return url.href.replace(/\/+$/, '')
}

async function limitedText(res, limit) {
  if (!res.body) return ''
  const chunks = []
  let size = 0
  for await (const part of res.body) {
    size += part.byteLength
    if (size > limit) throw new Notice('服务响应过大，已停止同步。')
    chunks.push(part)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function safeHeaders(headers) {
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([k, v]) =>
    /^[a-z0-9-]+$/i.test(k) && !/^(authorization|proxy-authorization|cookie|host|content-length|transfer-encoding|x-api-key|connection)$/i.test(k) &&
    typeof v === 'string' && !/[\r\n]/.test(v)))
}
export const name = 'dsh-opencode-models'
export const inject = ['settings', 'credentials']

// 0.2.0: harness SettingsForms 对 Config 做 'toJSON' in schema' 判断，
// null 会炸掉整个设置表单枚举（"加载提供商目录失败"）；undefined = 无 schema。
export const Config = undefined

const NS = 'llm-pi-ai'
// The namespace llm-pi-ai is registered under its ENTRY ID, which is
// `ctx.fiber.entry?.options.id ?? 'llm-pi-ai'` on the adapter's side
// (llm-pi-ai/src/index.ts) and `entry.options.id` on the settings side.
// dsh's bundle manifest normally pins it to `llm-pi-ai`, but the loader falls
// back to a generated id when a row omits one, so a hardcoded NS can silently
// miss the section (false "no route") and make discoverModels throw
// NO_DISCOVERY — which would put back the all-or-nothing failure of issue #1.
// Resolve it from the live entries instead, and only fall back to the constant.

/** 1x1 transparent PNG used for the vision probe. */
const PING_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/**
 * Route-name suffix per wire protocol, for the companion routes that carry
 * catalog-undescribed models.
 *
 * Why companion routes at all: a route that names no `api` can only serve
 * models the installed catalog describes (issue #1), and a route that DOES name
 * one forces that protocol onto EVERY model on it — measured, after declaring
 * api the catalog metadata survives but grok-4.6/grok-4.7 (responses-only) and
 * claude-haiku-5-5 (anthropic-only) start answering 400 on completions. So one
 * route cannot hold both kinds.
 *
 * The split is chosen to keep metadata loss at zero: the main route (a real
 * catalog provider name) keeps the catalog-described models with their full
 * specs, and only catalog-undescribed models — which have no catalog metadata
 * to lose — move to these companion routes.
 */
const PROTO_SUFFIX = {
  'openai-completions': 'completions',
  'openai-responses': 'responses',
  'anthropic-messages': 'anthropic',
}

/**
 * Shipped defaults for the providers this plugin knows, used for exactly two
 * jobs: creating a missing route, and resolving a baseURL the route omits.
 *
 * `api` and `headers` are deliberately absent. A catalog-backed route must NOT
 * name `api`: that switches provider construction from the catalog provider —
 * which injects the gateway's per-conversation `x-opencode-session` header — to
 * the raw protocol implementation, and every chat request then fails. The
 * installed catalog supplies the base URL, protocol and session header.
 */
const PROVIDER_DEFAULTS = {
  'opencode-go': {
    baseURL: 'https://opencode.ai/zen/go/v1',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    // This gateway wants a session id on EVERY wire request: /models and all
    // three protocol endpoints answer 400 MissingSessionID without one
    // (measured 2026-10-22). dsh's catalog provider injects the per-conversation
    // id for chat, but the plugin issues its own requests, so it supplies a
    // stable one when the route does not. Used for probes only — never written
    // into the config, where a fixed value would replace the per-conversation
    // id that chat relies on.
    probedHeaders: { 'x-opencode-session': 'dsh-opencode-models' },
  },
}

/**
 * How much of a model's context window may be reserved for OUTPUT.
 *
 * dsh sizes each request as `max_tokens = min(model.maxTokens, contextWindow −
 * estimatedPrompt)`. When `maxTokens` is close to the window that expression
 * fills the window EXACTLY, leaving no reserve — and the estimate behind
 * `estimatedPrompt` counts the text but not what images really cost. An
 * image-heavy session therefore overshoots the window, and the gateway answers
 * `400 {"model":"<id>"}` with no explanation at all, after ~30 s of upstream
 * work. That is not a request-shape bug, so nothing in the body hints at it.
 *
 * Keep the output reserve conservative on large image-heavy requests.
 */
const OUTPUT_BUDGET_DIVISOR = 5

/**
 * No cap ever squeezes the output budget below this, however small the window.
 * A fifth of a 204800-token window would be 40960 — a real cut that no
 * measurement justifies, since the headroom has to cover the tokens images
 * really cost (an absolute quantity, not a fraction of the window). Measured
 * 200000-safe / 230000-fatal at a 1 M window, so a fifth is the share that
 * survived; 131072 is the floor below which there is no evidence at all, and a
 * model already documented at or under it is never rewritten.
 */
const OUTPUT_BUDGET_FLOOR = 131072

/** Largest safe `max_tokens` for a model with this context window. */
const outputCeiling = (contextWindow) =>
  Math.max(Math.floor(contextWindow / OUTPUT_BUDGET_DIVISOR), OUTPUT_BUDGET_FLOOR)

const FRIENDLY = {
  gpt: 'GPT',
  glm: 'GLM',
  minimax: 'MiniMax',
  mimo: 'MiMo',
  deepseek: 'DeepSeek',
  ai: 'AI',
}

/** `qwen3.8-flash` → `Qwen3.8 Flash`; known acronyms keep their shape. */
function displayName(id) {
  return id
    .split('-')
    .map((seg) => {
      const lower = seg.toLowerCase()
      if (Object.hasOwn(FRIENDLY, lower)) return FRIENDLY[lower]
      if (/^[0-9]/.test(seg)) return seg
      return seg.charAt(0).toUpperCase() + seg.slice(1)
    })
    .join(' ')
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  async function worker() {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await fn(items[index], index)
    }
  }
  // Drain workers on cancellation so no late probe can touch the next run.
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker())
  const failed = (await Promise.allSettled(workers)).find(row => row.status === 'rejected')
  if (failed) throw failed.reason
  return results
}

async function fetchWithRetry(url, init, tries, timeoutMs) {
  let lastError
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) })
    } catch (error) {
      if (init.signal.aborted) throw init.signal.reason
      lastError = error
      if (attempt < tries) await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
    }
  }
  throw lastError
}

export function apply(ctx, config = {}) {
  const provider = String(config.provider || 'opencode-go')
  if (!validId(provider) || /[/@:+]/.test(provider)) throw new Notice('模型路由名无效。')
  const concurrency = Math.floor(Math.max(1, Math.min(8, Number(config.concurrency) || 3)))
  const timeoutMs = Math.round(Math.max(5000, Math.min(60000, Number(config.timeoutMs) || 25000)))
  const lifetime = new AbortController()
  ctx.effect?.(() => () => lifetime.abort(), 'opencode-models: cancel pending probes')
  let signal

  // One refresh run at a time; survives plugin-fiber restarts of the module
  // scope as in-memory state only (the result is also visible from settings).
  const state = {
    phase: 'idle', // idle | listing | probing | writing | done | error
    detail: '',
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
  }

  const setStatus = (phase, detail) => {
    state.phase = phase
    if (detail !== undefined) state.detail = detail
  }

  const modelsUrl = (baseURL) => baseURL.replace(/\/+$/, '') + '/models'

  /** List the server's model ids. Returns [{ id, raw }]. */
  async function listModels(baseURL, apiKey, extraHeaders) {
    const url = modelsUrl(baseURL)
    const response = await fetchWithRetry(
      url,
      {
        signal,
        headers: {
          ...(extraHeaders || {}),
          Authorization: 'Bearer ' + apiKey,
          Accept: 'application/json',
        },
      },
      3,
      timeoutMs,
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Notice(`模型列表请求失败（HTTP ${response.status}），请检查服务地址、授权与额度。`)
    }
    const text = await limitedText(response, 2 * 1024 * 1024)
    let body
    try { body = JSON.parse(text) }
    catch { throw new Notice('服务未返回有效的 JSON 模型列表。') }
    const container = Array.isArray(body)
      ? body
      : Array.isArray(body?.data)
        ? body.data
        : Array.isArray(body?.models)
          ? body.models
          : undefined
    if (!container) throw new Notice('模型列表格式不受支持，请确认服务地址。')
    const seen = new Set()
    const listed = []
    for (const row of container) {
      const id = typeof row === 'string' ? row : row && row.id
      if (!validId(id) || seen.has(id)) continue
      if ((apiKey.length >= 6 && id.includes(apiKey)) || id === apiKey || Object.values(extraHeaders).some((v) => v.length >= 8 && id.includes(v))) {
        throw new Notice('模型列表含敏感信息，已停止同步。')
      }
      if (seen.size >= 128) throw new Notice('模型列表超过 128 个，已停止批量探测，避免意外消耗。')
      seen.add(id)
      listed.push({ id })
    }
    return listed
  }

  /**
   * The three wire protocols this gateway can expose a model on.
   *
   * dsh routes each model to the protocol named by the installed catalog (or,
   * for a catalog-undescribed id, by the route's `api`) — the plugin cannot
   * choose that and must not try to. It only needs to know whether a model
   * answers AT ALL, which means it has to speak all three.
   *
   * Probing just `openai-completions` misreads every model the catalog routes
   * elsewhere. Measured against the live gateway: chat/completions answers 400
   * `ModelProtocolUnsupported` for grok-4.6 and grok-4.7 (catalog:
   * openai-responses), claude-haiku-5-5 and minimax-m2.7 (anthropic-messages) —
   * and every one of them answers 200 on its own protocol. The old single-
   * protocol probe classified those working models as "served refused them" and
   * deleted them from the user's config.
   *
   * `anthropic-messages` also authenticates differently: it wants `x-api-key`
   * (Bearer answers 401 "Go requires a credential").
   */
  const PROTOCOLS = [
    {
      id: 'openai-completions',
      path: '/chat/completions',
      auth: (apiKey) => ({ Authorization: 'Bearer ' + apiKey }),
      body: (model, content) => ({ model, max_tokens: 1, messages: [{ role: 'user', content }] }),
      vision: (png) => [
        { type: 'text', text: 'hi' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } },
      ],
    },
    {
      id: 'openai-responses',
      path: '/responses',
      auth: (apiKey) => ({ Authorization: 'Bearer ' + apiKey }),
      body: (model, content) => ({ model, max_output_tokens: 16, input: content }),
      vision: (png) => [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'hi' },
          { type: 'input_image', image_url: 'data:image/png;base64,' + png },
        ],
      }],
    },
    {
      id: 'anthropic-messages',
      path: '/messages',
      auth: (apiKey) => ({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }),
      body: (model, content) => ({ model, max_tokens: 1, messages: [{ role: 'user', content }] }),
      vision: (png) => [{
        role: 'user',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
        ],
      }],
    },
  ]

  /** Whether a failure means "this endpoint isn't this model's protocol" rather than a verdict about the model. */
  function isWrongProtocol(probe) {
    if (probe.status === 404 || probe.status === 405) return true
    if (probe.status !== 400) return false
    return /ModelProtocolUnsupported|does not support this protocol/i.test(String(probe.snippet || ''))
  }

  /** One tiny request on ONE protocol. */
  async function sendOnce(protocol, model, apiKey, baseURL, vision, extraHeaders) {
    const payload = protocol.body(model, vision ? protocol.vision(PING_PNG) : 'hi')
    const body = JSON.stringify(payload)
    try {
      const response = await fetchWithRetry(
        baseURL.replace(/\/+$/, '') + protocol.path,
        {
          signal,
          method: 'POST',
          headers: {
            ...(extraHeaders || {}),
            ...protocol.auth(apiKey),
            'Content-Type': 'application/json',
          },
          body,
        },
        1, // Do not replay possibly billable POSTs.
        timeoutMs,
      )
      if (response.ok) {
        const data = JSON.parse(await limitedText(response, 256 * 1024))
        const valid = !data?.error && (protocol.id === 'openai-completions' ? Array.isArray(data?.choices) && data.choices.length > 0
          : protocol.id === 'openai-responses' ? Array.isArray(data?.output) : Array.isArray(data?.content))
        return { status: response.status, kind: valid ? 'ok' : 'unknown', protocol: protocol.id }
      }
      let snippet = ''
      try {
        snippet = (await limitedText(response, 16384)).slice(0, 300)
      } catch {
        /* body unreadable; status is enough */
      }
      return { status: response.status, kind: 'http', snippet, protocol: protocol.id }
    } catch (error) {
      signal.throwIfAborted()
      return {
        status: 0,
        kind: 'network',
        protocol: protocol.id,
      }
    }
  }

  /**
   * Probe one model, trying each protocol until one answers.
   * @param preferred - the protocol that already answered for this model.
   * @returns the first real verdict, carrying the protocol that produced it.
   */
  async function ping(model, apiKey, baseURL, vision, extraHeaders, preferred) {
    const ordered = preferred === undefined
      ? PROTOCOLS
      : [PROTOCOLS.find((p) => p.id === preferred), ...PROTOCOLS.filter((p) => p.id !== preferred)].filter(Boolean)
    let last
    for (const protocol of ordered) {
      const probe = await sendOnce(protocol, model, apiKey, baseURL, vision, extraHeaders)
      if (probe.kind === 'ok') return probe
      last = probe
      // A region block, an opt-in demand or a 5xx is a verdict about the model,
      // not a hint to try another endpoint.
      if (!isWrongProtocol(probe)) return probe
    }
    return last ?? { status: 0, kind: 'network', message: 'no protocol attempted' }
  }

  /**
   * Turn one probe into a verdict. The wording here matches what the live
   * gateway actually returns, which differs from the obvious guess:
   *   - a region block is 403 `RegionError` "not available in your country"
   *     (not a data-policy opt-in, which the old 403 => 'opt-in' rule claimed);
   *   - a data-policy opt-in is 400 "trains on request data" (not 403);
   *   - "ModelProtocolUnsupported" arrives as 400 and means only that THIS
   *     endpoint isn't the model's protocol — ping() already tried the others,
   *     so if it survives to here the model really is unavailable.
   */
  function classify(probe) {
    if (probe.kind === 'ok') return 'available'
    if (probe.kind === 'network') return 'unknown' // never a verdict by itself
    const text = String(probe.snippet || '')
    if (/RegionError|not available in your country|unsupported_country_region/i.test(text)) return 'region'
    if (/DataPolicy|trains on request data|Allow paid endpoints|opt[- ]?in/i.test(text)) return 'opt-in'
    if (probe.status === 402) return 'unknown' // "Endpoint is unavailable": not a verdict
    if (probe.status === 401) return 'rejected'
    if (probe.status === 403) return 'unknown' // forbidden for an unstated reason: keep
    if (probe.status === 404 || probe.status === 400) return 'rejected'
    if (probe.status >= 500) return 'flaky' // transient server fault: keep
    return 'unknown'
  }

  /**
   * The settings namespace llm-pi-ai is registered under its ENTRY ID, which is
   * `ctx.fiber.entry?.options.id ?? 'llm-pi-ai'` on the adapter's side and
   * `entry.options.id` on the settings side. dsh's bundle manifest normally pins
   * it to `llm-pi-ai`, but the loader falls back to a generated id when a row
   * omits one. A hardcoded NS would then miss the section (false "no route") and
   * make discoverModels throw NO_DISCOVERY, silently putting back the
   * all-or-nothing failure of issue #1. So find the live namespace, and only
   * fall back to the constant when nothing is visible.
   * @param rows - namespaces reported by settings.describe().
   * @returns the namespace to read and to pass to discoverModels.
   */
  function settingsNamespace(rows) {
    if (rows?.some((row) => row?.ns === NS)) return NS
    const matches = rows?.filter((row) => typeof row?.ns === 'string' &&
      /(?:^|[/.:])(?:dsh-)?llm-pi-ai$/.test(row.ns))
    return matches?.length === 1 ? matches[0].ns : NS
  }

  async function run() {
    signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(180000)])
    state.startedAt = Date.now()
    state.finishedAt = null
    state.result = null
    state.error = null
    try {
      // 1. Route configuration.
      setStatus('listing', '读取 provider 配置…')
      // Read the llm-pi-ai route through describe(), NOT get().
      //
      // dsh 0.1.x exposed settings.get(ns) (returning the namespace's resolved
      // value); 0.2.0 removed it — SettingsForms now exposes only configure /
      // writable / documentPath / prepareDocument / describe / update / replace /
      // mutate. Calling get() on 0.2.0 throws "ctx.settings.get is not a
      // function" before a single probe runs.
      //
      // describe() exists on BOTH (0.1.2 onward) and its per-namespace `value`
      // is the same resolved section get() used to return, so this one call is
      // forward- and backward-compatible. It is also the path the settings
      // service itself uses internally, and what dsh's own session-controller
      // uses to read another plugin's config.
      const described = ctx.settings.describe?.({ redactSecrets: true })
      const ns = settingsNamespace(described)
      const descriptor = described?.find((row) => row.ns === ns)
      const revision = descriptor?.revision
      const section = structuredClone(descriptor?.value)
      const initial = JSON.stringify(section?.providers)
      if (section === undefined) {
        throw new Notice('未找到 llm-pi-ai 配置，请先在当前配置中启用模型适配器。')
      }
      let route = Object.hasOwn(section.providers ?? {}, provider) ? section.providers[provider] : undefined
      let createdRoute = false
      if (route === undefined) {
        const template = Object.hasOwn(PROVIDER_DEFAULTS, provider) ? PROVIDER_DEFAULTS[provider] : undefined
        if (!template) throw new Notice('请在 llm-pi-ai 中配置目标路由、服务地址和凭据引用。')
        // Defer creation until probes and validation have all succeeded.
        route = { baseURL: template.baseURL, apiKeyEnv: template.apiKeyEnv }
        createdRoute = true
      }
      // A route may omit baseURL: a catalog-backed provider takes its baseUrl
      // from the installed catalog, so dsh chats fine without it — measured on
      // this profile, whose whole llm-pi-ai config is one `apiKeyEnv` line while
      // chat works. The plugin builds its own URLs, so it resolves the same
      // value locally instead of demanding config that dsh does not.
      const defaults = Object.hasOwn(PROVIDER_DEFAULTS, provider) ? PROVIDER_DEFAULTS[provider] : {}
      const baseURL = validateEndpoint(route.baseURL || defaults.baseURL)
      if (!route.apiKeyEnv && defaults.baseURL && new URL(baseURL).origin !== new URL(defaults.baseURL).origin) {
        throw new Notice('自定义服务地址需要明确设置 apiKeyEnv，请核对服务地址及凭据引用。')
      }
      const keyEnv = route.apiKeyEnv ? String(route.apiKeyEnv) : (defaults.apiKeyEnv ?? null)
      let apiKey = null
      if (keyEnv) {
        const resolved = await ctx.credentials.resolve(keyEnv)
        apiKey = resolved?.value || null
      }
      if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Notice('请先在 DSH 设置中配置目标路由的 API 凭据。')
      const currentModels = route.models ?? []
      if (!Array.isArray(currentModels) || currentModels.some(m => !m || typeof m.id !== 'string') ||
          new Set(currentModels.map(m => m.id)).size !== currentModels.length) {
        throw new Notice('现有模型列表含无效或重复条目，请先在设置中核对。')
      }
      const byId = new Map()
      for (const entry of currentModels) {
        if (entry && typeof entry.id === 'string') byId.set(entry.id, entry)
      }
      // Provider-level headers (e.g. an aggregator-gateway session id) apply
      // to every wire request the plugin makes, exactly as the llm adapter
      // applies them to chat calls. Gaps are filled from the shipped defaults,
      // so a minimal route (the `apiKeyEnv`-only shape dsh itself accepts) is
      // still probeable.
      const routeHeaders = safeHeaders(route.headers)
      for (const [name, value] of Object.entries(defaults.probedHeaders ?? {})) {
        const present = Object.keys(routeHeaders).some((key) => key.toLowerCase() === name.toLowerCase())
        if (!present) routeHeaders[name] = value
      }

      // 2. Server listing.
      setStatus('listing', '拉取模型列表…')
      const listed = await listModels(baseURL, apiKey, routeHeaders)
      if (listed.length === 0) {
        throw new Notice('模型列表为空，未更改配置。')
      }

      // 3. Probe availability, then vision for the available ones.
      const verdict = new Map() // id → { available, vision, note }
      setStatus('probing', `可用性探测 0/${listed.length}`)
      let doneCount = 0
      const availability = await mapLimit(listed, concurrency, async (row) => {
        const probe = await ping(row.id, apiKey, baseURL, false, routeHeaders, route.api)
        doneCount++
        setStatus('probing', `可用性探测 ${doneCount}/${listed.length}`)
        return [row.id, probe]
      })
      for (const [id, probe] of availability) {
        const note = route.api && probe.kind === 'ok' && route.api !== probe.protocol
          ? 'mismatch' : classify(probe)
        verdict.set(id, {
          available: note === 'available',
          vision: false,
          note,
          // The protocol that answered, so the vision probe asks the same
          // endpoint instead of re-discovering it.
          protocol: probe.protocol,
        })
      }

      const availableIds = availability.filter(([id]) => verdict.get(id).available).map(([id]) => id)
      if (availableIds.length > 0) {
        doneCount = 0
        setStatus('probing', `视觉探测 0/${availableIds.length}`)
        const visions = await mapLimit(availableIds, concurrency, async (id) => {
          const known = verdict.get(id)
          const probe = await sendOnce(PROTOCOLS.find(p => p.id === known.protocol), id, apiKey, baseURL, true, routeHeaders)
          doneCount++
          setStatus('probing', `视觉探测 ${doneCount}/${availableIds.length}`)
          return [id, probe]
        })
        for (const [id, probe] of visions) {
          const entry = verdict.get(id)
          if (entry) entry.vision = classify(probe) === 'available'
        }
      }

      // 4. Abort on network-level mass failure — settings stay untouched.
      const unknownCount = [...verdict.values()].filter((v) => ['unknown', 'flaky'].includes(v.note)).length
      if (!availableIds.length || unknownCount > listed.length / 2) {
        throw new Notice('可用模型过少或服务暂时异常。请检查凭据、网络和额度后重试，配置未更改。')
      }
      // Retain existing settings even if the server returned a partial list.
      const advertised = new Set(listed.map((row) => row.id))
      // 5. Merge: server order, probe-filtered, hand metadata preserved.
      const nextModels = []
      const added = []
      const kept = []
      const removed = []
      const unavailable = []
      for (const row of listed) {
        const v = verdict.get(row.id) || { available: false, vision: false, note: 'unknown' }
        if (!v.available) {
          const reason =
            v.note === 'mismatch' ? '与当前路由的显式协议不一致' : v.note === 'region'
              ? '地区不可用（403 RegionError）'
              : v.note === 'opt-in'
                ? '需要数据政策 opt-in（上游要求同意用请求数据训练）'
                : v.note === 'rejected'
                  ? '服务端拒绝请求，请检查授权与模型配置'
                  : v.note === 'flaky'
                    ? '5xx 暂时故障（保留）'
                    : '暂时无法判定'
          unavailable.push({ id: row.id, reason })
          if (byId.has(row.id)) {
            nextModels.push(byId.get(row.id))
            kept.push(row.id)
          }
          continue
        }
        const existing = byId.get(row.id)
        const model = existing
          ? { ...existing }
          : {
              id: row.id,
              name: displayName(row.id),
              // Deliberately no contextWindow/maxTokens: dsh materializes an
              // unspecified capacity from the installed pi-ai catalog — the
              // model's real spec — and falls back to the route defaults only
              // for a model the catalog does not describe. Writing a guess
              // here would freeze a wrong number forever, because a later sync
              // preserves every field the entry already sets.
            }
        // Only add a confirmed capability. Preserve manual input and transient failures.
        if (v.vision && !model.input) model.input = ['text', 'image']
        // Reasoning: the gateway accepts reasoning_effort on every model probed
        // (2026-09, OpenAI-completions wire), and dsh omits the parameter
        // entirely while the selector sits on 'off'. The ladder offers
        // off/minimal/low/medium/high/max — every rung named exactly what it
        // does. A handful
        // of upstreams reject effort=max (qwen3.7 series, grok-4.5, ...) —
        // drop the `max` key by hand for those; sync preserves manual edits.
        // An explicit `false` (or any hand-set value) is the user's opt-out
        // and is preserved by the spread above. The ladder itself is filled in
        // after the repair pass below, so a cleaned-up entry converges in ONE
        // run instead of gaining its ladder on the next sync.
        nextModels.push(model)
        if (existing) kept.push(row.id)
        else added.push(row.id)
      }
      for (const [id, entry] of byId) {
        if (!advertised.has(id)) {
          nextModels.push(entry)
          kept.push(id)
        }
      }

      // Repair carried-over reasoningEfforts in place. A config synced by an
      // older version still holds `minimal: null`, and entries are preserved
      // field-by-field, so without this the SAME invalid value would be written
      // back and dsh would refuse every future sync — the user would be stuck
      // until they hand-edited YAML.
      for (const model of nextModels) {
        const efforts = model.reasoningEfforts
        if (efforts === null || typeof efforts !== 'object' || Array.isArray(efforts)) continue
        for (const level of Object.keys(efforts)) {
          if (level === 'off') continue
          if (efforts[level] === null || efforts[level] === '') delete efforts[level]
        }
        // Only "off" left is just as invalid ("offers no level beyond off"):
        // drop the field so the installed catalog's capability applies.
        if (!Object.keys(efforts).some((level) => level !== 'off')) delete model.reasoningEfforts
      }

      // Now declare the ladder for anything still unset — new models AND entries
      // whose illegal value the repair just removed. Doing it here (rather than
      // inside the merge loop) keeps one sync sufficient: a repair that erased an
      // empty/illegal map would otherwise read as "never declared" on the next
      // run and gain its ladder then, so config churned twice for one outcome.
      // Hide a rung by OMITTING it; only "off" may hold a null wire value.
      for (const model of nextModels) {
        if (!byId.has(model.id) && model.reasoningEfforts === undefined) {
          model.reasoningEfforts = { low: 'low', medium: 'medium', high: 'high', max: 'max' }
        }
      }

      // 6. Write back — whenever merged content differs from what is on disk
      // (additions, removals, or newly declared fields like reasoningEfforts),
      // not only when the id set changed.
      // Which of these can this route actually serve? A route that names no
      // `api` can only serve models the installed catalog describes: the
      // harness resolves `api ?? catalog entry's api ?? the one protocol every
      // catalog model agrees on`, and a catalog spanning several protocols
      // (opencode-go ships anthropic-messages, openai-completions and
      // openai-responses) has no such shared answer. One server-side addition
      // the catalog has not caught up with therefore used to sink the ENTIRE
      // list — issue #1. Catalog-known models are now written as usual and the
      // rest are reported, so a sync is no longer all-or-nothing.
      let catalogIds = null
      const catalogSpecs = new Map() // id → { contextWindow, maxTokens }
      try {
        const llm = ctx.get?.('llm')
        // A catalog route answers this from the installed catalog: no network.
        if (llm && typeof llm.discoverModels === 'function') {
          const rows = await llm.discoverModels(ns, { provider })
          catalogIds = new Set((rows || []).map((row) => row && row.id).filter((id) => typeof id === 'string'))
          // Keep the real capacity figures too: the output-budget cap below needs
          // both values for models the catalog describes, and re-deriving them
          // from a second call would be another round of discovery for nothing.
          for (const row of rows || []) {
            if (row && typeof row.id === 'string') {
              catalogSpecs.set(row.id, { contextWindow: row.contextWindow, maxTokens: row.maxTokens })
            }
          }
        }
      } catch { catalogIds = null } // unknown: fall back to writing everything

      const undescribed = catalogIds !== null && route.api === undefined
        ? nextModels.filter((model) => !byId.has(model.id) && !catalogIds.has(model.id))
        : []
      const writable = undescribed.length > 0
        ? nextModels.filter((model) => byId.has(model.id) || catalogIds.has(model.id))
        : nextModels

      // Leave the model some headroom instead of letting it fill the window.
      //
      // Catalog-described models normally inherit `maxTokens` from the installed
      // catalog. Add a cap only if the documented maximum exceeds the
      // reserve and the user has not supplied their own limit.
      for (const model of writable) {
        const spec = catalogSpecs.get(model.id)
        const context = model.contextWindow ?? spec?.contextWindow
        const documented = spec?.maxTokens
        if (typeof context !== 'number' || context <= 0) continue
        if (typeof documented !== 'number' || documented <= 0) continue
        const ceiling = Math.min(context, outputCeiling(context))
        if (documented <= ceiling) continue
        if (model.maxTokens === undefined) {
          model.maxTokens = ceiling
        }
      }

      // Companion routes: one per protocol, carrying only catalog-undescribed
      // models. They declare an `api` (so dsh can resolve a protocol for an id it
      // does not know) and therefore cannot be the catalog route — which is why
      // the described models stay behind on `provider`, where the catalog still
      // supplies their real specs, vision support and reasoning capability.
      // `verdict.protocol` is the endpoint that actually answered during probing,
      // so a model lands on the route that can serve it.
      const extraGroups = new Map() // routeName → { protocol, models, headers }
      if (undescribed.length > 0) {
        const baseHeaders = { ...(defaults.probedHeaders ?? {}) } // Do not duplicate custom credentials.
        for (const model of undescribed) {
          const protocol = verdict.get(model.id)?.protocol
          const suffix = PROTO_SUFFIX[protocol]
          if (suffix === undefined) continue // unknown protocol: leave it skipped
          const name = `${provider}-${suffix}`
          if (!extraGroups.has(name)) extraGroups.set(name, { protocol, models: [], headers: baseHeaders })
          extraGroups.get(name).models.push(model)
        }
      }
      // Real capacity for companion-route models. They are not in this route's
      // catalog, so without this they inherit dsh's blanket defaults
      // (262144 / 32768). OpenCode publishes the same model ids in its sibling
      // Zen catalog, and runtime discovery can read that without touching files:
      // two values were verified against this endpoint exactly (kimi-k2.6
      // 262144, minimax-m2.5 204800).
      //
      // Only values at or BELOW the default are written. Over-reporting context
      // makes dsh build prompts the endpoint rejects — a hard failure — while
      // under-reporting merely forgoes capacity. Measured case in point:
      // glm-5.1 is 204800 in the Zen catalog yet this endpoint accepts
      // max_tokens=1048576, so the catalog value is a conservative floor, not a
      // ceiling. A model the sibling catalog lacks keeps the defaults.
      if (extraGroups.size > 0) {
        const caps = new Map()
        try {
          const llm = ctx.get?.('llm')
          if (llm && typeof llm.discoverModels === 'function') {
            for (const sibling of ['opencode']) {
              for (const row of (await llm.discoverModels(ns, { provider: sibling })) ?? []) {
                if (row && typeof row.id === 'string') caps.set(row.id, row)
              }
            }
          }
        } catch { /* no sibling catalog: keep the defaults */ }
        const DEFAULT_CONTEXT = 262144
        for (const group of extraGroups.values()) {
          for (const model of group.models) {
            const cap = caps.get(model.id)
            if (cap === undefined) continue
            if (model.contextWindow === undefined
              && Number.isSafeInteger(cap.contextWindow) && cap.contextWindow > 0 && cap.contextWindow <= DEFAULT_CONTEXT) {
              model.contextWindow = cap.contextWindow
            }
            // Output cap: the model's own documented figure, never larger than
            // the context we just settled on (output can never exceed it) and
            // never more than the headroom share — same rule as the main route,
            // for the same reason.
            const context = model.contextWindow ?? DEFAULT_CONTEXT
            if (model.maxTokens === undefined
              && typeof cap.maxTokens === 'number' && cap.maxTokens > 0) {
              const ceiling = Math.min(context, outputCeiling(context))
              model.maxTokens = Math.min(cap.maxTokens, ceiling)
            }
          }
        }
      }


      const changed = JSON.stringify(currentModels) !== JSON.stringify(writable)
      if (!writable.length && !extraGroups.size) throw new Notice('本次没有可写入的模型，已保留原配置。')
      // the main route half-written.
      const ops = []
      if (createdRoute) {
        ops.push({ op: 'set', path: ['providers', provider], value: { ...route, ...(writable.length ? { models: writable } : {}) } })
      } else if (changed) {
        // A route that declares `api` but omits baseURL is refused by dsh for any
        // undescribed model ("needs a baseURL"). The plugin knows the endpoint,
        // so it completes the route in the same write rather than failing.
        ops.push({ op: 'set', path: ['providers', provider, 'models'], value: writable })
        if ((typeof route.baseURL !== 'string' || route.baseURL.length === 0) && defaults.baseURL) {
          ops.push({ op: 'set', path: ['providers', provider, 'baseURL'], value: defaults.baseURL })
        }
      }
      const extraReport = []
      for (const [name, group] of extraGroups) {
        // Preserve hand-edited entries by id, exactly like the main route does.
        const previous = section.providers?.[name]
        if (previous && (previous.api !== group.protocol || previous.baseURL !== baseURL ||
            previous.apiKeyEnv !== keyEnv || !Array.isArray(previous.models))) {
          throw new Notice('扩展路由与已有配置冲突。请先检查同名路由，本次未写入。')
        }
        const before = previous?.models ?? []
        const present = new Set(before.map((m) => m.id))
        const merged = [...before, ...group.models.filter((m) => !present.has(m.id))]
        if (!previous) {
          const value = { api: group.protocol, baseURL, apiKeyEnv: keyEnv, models: merged }
          if (Object.keys(group.headers).length) value.headers = group.headers
          ops.push({ op: 'set', path: ['providers', name], value })
        } else if (merged.length !== before.length) {
          ops.push({ op: 'set', path: ['providers', name, 'models'], value: merged })
        }
        if (group.models.length > 0) {
          extraReport.push({
            provider: name,
            protocol: group.protocol,
            models: group.models.map((model) => model.id),
          })
        }
      }
      if (ops.length > 0) {
        setStatus('writing', `写入 settings（主路由 ${writable.length} 个模型${extraReport.length > 0 ? `，另有 ${extraReport.length} 条扩展路由` : ''}）…`)
        signal.throwIfAborted()
        const latest = ctx.settings.describe?.({ redactSecrets: true })?.find((row) => row.ns === ns)?.value
        if (!latest || JSON.stringify(latest.providers) !== initial) {
          throw new Notice('探测期间配置已更改，请重新同步。')
        }
        try { await ctx.settings.mutate(ns, ops, revision) }
        catch { throw new Notice('写入失败，请检查配置权限和模型协议后重试。') }
      } else {
        setStatus('writing', '无需写入（列表无变化）')
      }

      state.phase = 'done'
      // Report what actually reached the file, not what was merely available.
      // `added`/`kept` are built while merging, BEFORE the catalog-undescribed
      // filter narrows `writable`, so an undescribed model was listed as BOTH
      // 新增 and 未纳入 — the same 8 models in two groups, under a
      // "本次配置 28 个" that was really 20. Counts must match the write.
      const extraIds = new Set(extraReport.flatMap((group) => group.models))
      const writtenIds = new Set([...writable.map((model) => model.id), ...extraIds])
      // A companion model is "already there" when its route already lists it.
      // `byId` — which decides 新增 vs 保留 — is built from the MAIN route only,
      // so a companion model looked new on every sync: the write was a genuine
      // no-op, yet the page announced the same 8 as 新增 each time.
      const existingCompanionIds = new Set()
      for (const suffix of Object.values(PROTO_SUFFIX)) {
        const companion = section.providers?.[`${provider}-${suffix}`]
        for (const model of (Array.isArray(companion?.models) ? companion.models : [])) {
          if (model && typeof model.id === 'string') existingCompanionIds.add(model.id)
        }
      }
      state.detail = `完成：共 ${listed.length}，写入 ${writable.length}${extraIds.size > 0 ? ` + 扩展路由 ${extraIds.size}` : ''} 个`
      state.finishedAt = Date.now()
      state.result = {
        serverCount: listed.length,
        configuredCount: writable.length,
        extraCount: extraIds.size,
        extraRoutes: extraReport,
        createdRoute,
        added: added.filter((id) => writtenIds.has(id) && !existingCompanionIds.has(id)),
        kept: [
          ...kept.filter((id) => writtenIds.has(id)),
          ...added.filter((id) => writtenIds.has(id) && existingCompanionIds.has(id)),
        ],
        removed,
        unavailable,
        // Catalog-undescribed models that STILL could not be placed: only a
        // protocol this build has no companion route for. Normally empty, since
        // they now go to their own per-protocol route instead of being dropped.
        skipped: undescribed
          .filter((model) => !extraIds.has(model.id))
          .map((model) => ({
            id: model.id,
            reason: 'catalog 未收录，且无法为它确定可用的 wire 协议',
          })),
        written: ops.length > 0,
      }
    } catch (error) {
      state.phase = 'error'
      state.error = error instanceof Notice ? error.message :
        signal.aborted ? '同步超时或已停止，请稍后重试。' : '同步失败，请检查服务地址、网络、授权和配置。'
      state.finishedAt = Date.now()
    }
  }

  let running = false

  // The routes only make sense under the web profile; ride a scoped inject so
  // a headless profile never waits on webServer.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      // The web server outlives this plugin. Release each route on a hot disable.
      const register = route => {
        const dispose = scope.webServer.register(route)
        if (typeof dispose === 'function') scope.effect(() => dispose)
      }
      const json = (res, code, payload) => {
        const body = JSON.stringify(payload)
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(body)
      }
      register({
        kind: 'exact',
        path: '/opencode-models/status',
        handler: (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: '请使用 GET 查询。' })
          if (!fromPanel(req, name, config.allowedOrigin)) return json(res, 403, { error: '请从本机设置页重新打开。' })
          json(res, 200, {
            provider,
            ...state,
          })
        },
      })
      register({
        kind: 'exact',
        path: '/opencode-models/refresh',
        handler: (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 同步。' })
          if (!fromPanel(req, name, config.allowedOrigin)) return json(res, 403, { error: '请从本机设置页发起同步。' })
          if (running || (state.phase !== 'idle' && state.phase !== 'done' && state.phase !== 'error')) {
            json(res, 409, { started: false, error: '已有一次刷新在进行中' })
            return
          }
          running = true
          json(res, 200, { started: true })
          void run().finally(() => {
            running = false
          })
        },
      })
    })
  }

  ctx.logger?.info?.('[dsh-opencode-models] 模型同步已就绪')
}
