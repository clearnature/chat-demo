import { transform } from 'sucrase'
import { API_ORIGIN } from '../api/client.js'
import { runPythonSandbox } from '../sandbox/pythonSandbox.js'
import { buildCanvasSrcDoc, buildModuleSrcDoc } from '../sandbox/canvasDocument.js'
import type {
  ClientToolDef,
  ClientToolUseBlock,
  ServerToolUseBlock,
  WebFetchToolResultBlock,
  WebSearchResult,
  WebSearchToolResultBlock,
} from '../api/types.js'
import type { ReplyBlock } from './types.js'
import {
  FOLLOWUP_SCHEMA,
  KNOWLEDGE_SCHEMA,
  PLAN_SCHEMA,
  parseFollowUps,
  parseKnowledge,
  parsePlan,
  readResponsesText,
  type RetrieveKnowledge,
} from './retrieveParse.js'

/**
 * OpenCode Anthropic 路径的客户端工具：web_search（本地 SearXNG）与 web_fetch（服务端正文抓取）。
 *
 * 归一化策略：把工具调用/结果映射成内部已有的 `server_tool_use` +
 * `web_search_tool_result` / `web_fetch_tool_result` 块，从而直接复用
 * view.ts 的搜索步骤、来源卡片与 history/toArchive、toLocal 的归档映射。
 */

/** 搜索最多回传的条数（限定 token 用量） */
const MAX_SEARCH_RESULTS = 8
/** 回传给模型的工具结果字符上限 */
const MAX_TOOL_CONTENT = 12000
/** SearXNG 主查询失败时换用的引擎子集（避开容易被 CAPTCHA 的主引擎） */
const FALLBACK_ENGINES = 'bing,wikipedia,mojeek,qwant'

export type ToolCall = {
  id: string
  name: string
  input: Record<string, unknown>
}

export type ToolOutcome = {
  /** 追加到回复里的内部结果块 */
  block: ReplyBlock
  /** 回传给模型的 tool_result 文本 */
  content: string
  ok: boolean
}

export const webSearchTool: ClientToolDef = {
  name: 'web_search',
  description:
    'Search the web and return titles, URLs and short snippets. Use it for recent or factual information, then cite the sources. Prefer this over guessing.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query, natural language is fine' },
    },
    required: ['query'],
  },
}

export const webFetchTool: ClientToolDef = {
  name: 'web_fetch',
  description:
    'Fetch an absolute http(s) URL and return its readable text content (HTML is reduced to text). Use it to read a page found by web_search, a documentation page, or a link provided by the user. Direct page fetch does not consume search-engine quota.',
  input_schema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Absolute URL beginning with http:// or https://' },
    },
    required: ['url'],
  },
}

/** 当前启用的工具定义；search 关闭时只提供 web_fetch（与 DeepSeek 始终声明 read_url 对齐） */
export const clientTools = (search: boolean): ClientToolDef[] =>
  search
    ? [webSearchTool, webFetchTool, retrieveInfoTool, pythonSandboxTool, renderArtifactTool]
    : [webFetchTool, pythonSandboxTool, renderArtifactTool]

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const clip = (value: string, limit = MAX_TOOL_CONTENT): string =>
  value.length > limit ? `${value.slice(0, limit)}…(truncated)` : value

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

const getJSON = async (url: string, signal: AbortSignal): Promise<unknown> => {
  const response = await fetch(url, { signal, headers: { Accept: 'application/json' } })
  if (!response.ok) {
    throw new Error(`request failed: ${response.status}`)
  }
  return response.json()
}

type SearxResult = {
  url?: unknown
  title?: unknown
  content?: unknown
  publishedDate?: unknown
  engine?: unknown
}
type SearxResponse = { results?: SearxResult[]; unresponsive_engines?: [string, string][] }

const readSearx = (payload: unknown): SearxResponse => {
  if (payload === null || typeof payload !== 'object') {
    return {}
  }
  const value = payload as SearxResponse
  return { results: Array.isArray(value.results) ? value.results : [], unresponsive_engines: value.unresponsive_engines }
}

const searxURL = (query: string, engines?: string): string => {
  const params = new URLSearchParams({ q: query, format: 'json' })
  if (engines) {
    params.set('engines', engines)
  }
  return `/searx/search?${params.toString()}`
}

/** 工具调用 → 内部 server_tool_use 块（供 UI/历史复用） */
export const toServerToolUseBlock = (call: ToolCall): ServerToolUseBlock => {
  if (call.name === 'retrieve_info') {
    const query = text(call.input.query)
    return {
      type: 'server_tool_use',
      id: call.id,
      name: 'deepseek_web_search',
      input: { action: 'search', queries: query ? [query] : [] },
      caller: { type: 'direct' },
      kind: 'deep_search',
      clientTool: 'retrieve_info',
    }
  }
  if (call.name === 'web_fetch') {
    return {
      type: 'server_tool_use',
      id: call.id,
      name: 'deepseek_read_url',
      input: { action: 'read_link', url: text(call.input.url) },
      caller: { type: 'direct' },
      kind: 'read_link',
    }
  }
  const query = text(call.input.query)
  return {
    type: 'server_tool_use',
    id: call.id,
    name: 'deepseek_web_search',
    input: { action: 'search', queries: query ? [query] : [] },
    caller: { type: 'direct' },
    kind: 'search',
  }
}

/** 内部 server_tool_use 块 → 回传模型用的 tool_use 块 */
export const toToolUseParam = (call: ToolCall): ClientToolUseBlock => ({
  type: 'tool_use',
  id: call.id,
  name: call.name,
  input: call.input,
})

const failedSearch = (id: string, reason: string): ToolOutcome => {
  const block: WebSearchToolResultBlock = {
    type: 'web_search_tool_result',
    tool_use_id: id,
    content: [{ type: 'web_search_tool_result_error', error_code: 'unavailable' }],
    kind: 'search',
  }
  return { block, content: JSON.stringify({ error: reason }), ok: false }
}

const failedFetch = (id: string, reason: string): ToolOutcome => {
  const block: WebFetchToolResultBlock = {
    type: 'web_fetch_tool_result',
    tool_use_id: id,
    kind: 'read_link',
    content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' },
  }
  return { block, content: JSON.stringify({ error: reason }), ok: false }
}

const toSearchResult = (item: SearxResult): WebSearchResult | null => {
  const url = text(item.url)
  if (!/^https?:\/\//i.test(url)) {
    return null
  }
  return {
    type: 'web_search_result',
    title: text(item.title) || url,
    url,
    snippet: text(item.content),
    site_icon: null,
    site_name: hostOf(url) || null,
    encrypted_content: '',
    page_age: text(item.publishedDate) || null,
  }
}

const executeSearch = async (call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> => {
  const query = text(call.input.query).trim()
  if (!query) {
    return failedSearch(call.id, 'web_search: query is required')
  }
  try {
    let data = readSearx(await getJSON(searxURL(query), signal))
    // 主查询没有结果（常见于引擎限流/CAPTCHA）时换一组引擎重试一次
    if (!data.results?.length) {
      data = readSearx(await getJSON(searxURL(query, FALLBACK_ENGINES), signal))
    }
    const items = (data.results ?? [])
      .map(toSearchResult)
      .filter((item): item is WebSearchResult => item !== null)
      .slice(0, MAX_SEARCH_RESULTS)
    if (items.length === 0) {
      return failedSearch(call.id, 'web_search: no results (engines may be rate limited)')
    }
    const block: WebSearchToolResultBlock = {
      type: 'web_search_tool_result',
      tool_use_id: call.id,
      content: items,
      kind: 'search',
    }
    const summary = items.map((item) => ({
      title: item.title,
      url: item.url,
      snippet: item.snippet,
    }))
    return { block, content: clip(JSON.stringify({ results: summary })), ok: true }
  } catch (error) {
    return failedSearch(call.id, `web_search failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const executeFetch = async (call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> => {
  const raw = text(call.input.url).trim()
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return failedFetch(call.id, 'web_fetch: invalid url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return failedFetch(call.id, 'web_fetch: only http(s) urls are supported')
  }
  try {
    const payload = (await getJSON(`/read-api/?url=${encodeURIComponent(url.toString())}`, signal)) as {
      url?: unknown
      title?: unknown
      text?: unknown
      truncated?: unknown
      error?: unknown
    }
    if (typeof payload.error === 'string') {
      return failedFetch(call.id, `web_fetch: ${payload.error}`)
    }
    const body = text(payload.text)
    if (!body) {
      return failedFetch(call.id, 'web_fetch: empty page content')
    }
    const finalURL = text(payload.url) || url.toString()
    const title = text(payload.title) || null
    const block: WebFetchToolResultBlock = {
      type: 'web_fetch_tool_result',
      tool_use_id: call.id,
      kind: 'read_link',
      content: {
        type: 'web_fetch_result',
        url: finalURL,
        content: {
          type: 'document',
          source: { type: 'text', media_type: 'text/plain', data: body },
          title,
        },
        published_at: null,
      },
    }
    const content = clip(`URL: ${finalURL}\nTitle: ${title ?? ''}\n\n${body}`)
    return { block, content, ok: true }
  } catch (error) {
    return failedFetch(call.id, `web_fetch failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 代码看起来是 HTML/CSS/JS 标记（而不是 Python） */
const looksLikeMarkup = (code: string): boolean =>
  /<\s*(!doctype|html|head|body|style|script|canvas|div|svg|section|main|template)/i.test(code) ||
  // 纯 CSS 片段（没有标签）也属于画布内容，不应送进 Python
  /(^|\n)\s*[.#]?[\w-]+\s*\{[^}]*\b(position|display|margin|padding|color|background|font|width|height|transform|border|flex|grid)\s*:/i.test(code)

/** 代码看起来是 Python 语句 */
const looksLikePython = (code: string): boolean =>
  !looksLikeMarkup(code) &&
  /(^|\n)\s*(import\s+\w+|from\s+\w+\s+import|def\s+\w+\s*\(|print\s*\(|for\s+.+:\s*$|while\s+.+:\s*$)/m.test(code)

/** 执行一次工具调用，返回内部结果块与回传给模型的 tool_result 文本 */
export const executeToolCall = async (call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> => {
  if (call.name === 'python_sandbox') {
    const code = text((call.input as Record<string, unknown>).code)
    // 自动纠错：模型把 HTML/CSS/JS 误传给 Python 沙箱时，改走画布工具
    if (code && looksLikeMarkup(code)) {
      return executeRenderArtifact({
        ...call,
        name: 'render_frontend_artifact',
        input: { html_js_code: code, language: 'html', title: 'Canvas 产物' },
      })
    }
    return executePythonSandbox(call)
  }
  if (call.name === 'render_frontend_artifact') {
    const raw = text((call.input as Record<string, unknown>).html_js_code)
    // 自动纠错：把 Python 代码误传给画布工具时，改走 Python 沙箱
    if (raw && looksLikePython(raw)) {
      return executePythonSandbox({ ...call, name: 'python_sandbox', input: { code: raw } })
    }
    return executeRenderArtifact(call)
  }
  if (call.name === 'retrieve_info') {
    return executeRetrieve(call, signal)
  }
  return call.name === 'web_fetch' ? executeFetch(call, signal) : executeSearch(call, signal)
}

// ---------------- retrieve_info（DeepSeek Responses 深度研究检索） ----------------

/**
 * 移植自 Reasonix `internal/tool/builtin/retrieve.go` 的 retrieve_info：
 * 用 DeepSeek 官方 Responses API + 服务端 web_search 做一次深度研究检索，
 * 用 json_schema 约束模型返回结构化知识（答案 / 关键事实 / 来源），并在浏览器内缓存。
 * 这是「利用 DeepSeek 服务端能力搜索信息」的高层入口；没有官方 Key 时不暴露。
 */

const RETRIEVE_MODEL = 'deepseek-v4-pro'
const RETRIEVE_CACHE_TTL = 24 * 60 * 60 * 1000
const RETRIEVE_CACHE_LIMIT = 30
const RETRIEVE_TIMEOUT = 240 * 1000

const retrieveCache = new Map<string, { at: number; value: RetrieveKnowledge }>()

export const retrieveInfoTool: ClientToolDef = {
  name: 'retrieve_info',
  description:
    'Deep research retrieval (agentic, Google-Deep-Research style, two-phase): the FIRST call without `plan` returns only a research plan and waits for user confirmation; after the user confirms, call again with the approved `plan` (and optional `queries`) to run multiple rounds of parallel search + page reading, derive follow-up queries from gaps/conflicts, and return a structured Markdown report with numbered citations, key facts and sources. Uses DeepSeek server-side web search when an official key is configured; otherwise runs locally (SearXNG + reader). Slower/costlier than web_search: prefer web_search for simple/recent lookups and web_fetch for one specific page.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Research question or topic to investigate' },
      max_pages: {
        type: 'integer',
        description:
          'How many result pages to read (optional). Omit to let the tool decide based on the question; there is no fixed upper limit.',
      },
      plan: {
        type: 'array',
        items: { type: 'string' },
        description:
          'User-approved research sub-questions (only pass after the user confirms in the UI; the UI issues an approval token). Without a valid approval the tool returns a plan for confirmation.',
      },
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional user-edited first-round search queries. When provided, use them instead of auto-planning queries.',
      },
    },
    required: ['query'],
  },
}

/** 研究计划确认令牌：只有用户点击“开始研究”时前端才签发，模型无法自行伪造 */
const RESEARCH_APPROVAL_KEY = 'chat-demo:research-approvals'
const RESEARCH_APPROVAL_TTL = 60 * 60 * 1000

type ResearchApproval = { query: string; hash: string; at: number }

const planHash = (query: string, plan: string[]): string => {
  const text = `${query}\u0000${plan.join('\u0001')}`
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

const readApprovals = (): ResearchApproval[] => {
  try {
    const raw = localStorage.getItem(RESEARCH_APPROVAL_KEY)
    const value: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(value)
      ? value.filter(
          (item): item is ResearchApproval =>
            item !== null &&
            typeof item === 'object' &&
            typeof (item as ResearchApproval).query === 'string' &&
            typeof (item as ResearchApproval).hash === 'string' &&
            typeof (item as ResearchApproval).at === 'number'
        )
      : []
  } catch {
    return []
  }
}

const writeApprovals = (items: ResearchApproval[]): void => {
  try {
    localStorage.setItem(RESEARCH_APPROVAL_KEY, JSON.stringify(items.slice(-30)))
  } catch {
    // localStorage 不可用时忽略；本轮会再走一次计划确认
  }
}

/** 用户确认计划后调用：登记计划指纹，允许下一次 retrieve_info 真正执行 */
export const approveResearchPlan = (query: string, plan: string[]): void => {
  const now = Date.now()
  const fresh = readApprovals().filter((item) => now - item.at < RESEARCH_APPROVAL_TTL)
  fresh.push({ query, hash: planHash(query, plan), at: now })
  writeApprovals(fresh)
}

/** 工具执行前校验并消费令牌；没有令牌说明是模型自行填的 plan，仍需确认 */
const consumeResearchApproval = (query: string, plan: string[]): boolean => {
  const now = Date.now()
  const items = readApprovals().filter((item) => now - item.at < RESEARCH_APPROVAL_TTL)
  const hash = planHash(query, plan)
  const index = items.findIndex((item) => item.query === query && item.hash === hash)
  if (index === -1) {
    writeApprovals(items)
    return false
  }
  items.splice(index, 1)
  writeApprovals(items)
  return true
}

const readRetrieveCache = (query: string): RetrieveKnowledge | null => {
  const hit = retrieveCache.get(query)
  if (!hit) {
    return null
  }
  if (Date.now() - hit.at > RETRIEVE_CACHE_TTL) {
    retrieveCache.delete(query)
    return null
  }
  return hit.value
}

const writeRetrieveCache = (query: string, value: RetrieveKnowledge): void => {
  retrieveCache.set(query, { at: Date.now(), value })
  while (retrieveCache.size > RETRIEVE_CACHE_LIMIT) {
    const oldest = retrieveCache.keys().next().value
    if (oldest === undefined) {
      break
    }
    retrieveCache.delete(oldest)
  }
}

type RetrieveConfig = {
  /** DeepSeek 官方 Key：有则走服务端深度研究（Responses + web_search） */
  officialApiKey: string
  /** OpenCode Key：无官方 Key 时走客户端回退（SearXNG + web_fetch + 结构化综合） */
  opencodeApiKey: string
  /** 当前 OpenCode 模型 */
  model: string
  /** x-opencode-session */
  sessionId: string
}

let retrieveConfig: RetrieveConfig = {
  officialApiKey: '',
  opencodeApiKey: '',
  model: '',
  sessionId: '',
}

const toRetrieveBlock = (
  call: ToolCall,
  knowledge: RetrieveKnowledge,
  meta?: {
    plan?: string[]
    researchQueries?: string[]
    rounds?: number
    stats?: { queries: number; pages: number; sources: number }
  }
): WebSearchToolResultBlock => ({
  type: 'web_search_tool_result',
  tool_use_id: call.id,
  kind: 'deep_search',
  ...(meta
    ? {
        ...(meta.plan ? { plan: meta.plan } : {}),
        ...(meta.researchQueries ? { researchQueries: meta.researchQueries } : {}),
        ...(meta.rounds ? { rounds: meta.rounds } : {}),
        ...(meta.stats ? { stats: meta.stats } : {}),
      }
    : {}),
  content: knowledge.sources.map((source) => ({
    type: 'web_search_result' as const,
    title: source.title,
    url: source.url,
    snippet: '',
    site_icon: null,
    site_name: hostOf(source.url) || null,
    encrypted_content: '',
    page_age: null,
  })),
})

const retrieveRequest = (query: string, apiKey: string): RequestInit => ({
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    model: RETRIEVE_MODEL,
    input: [
      {
        role: 'user',
        content: `请使用联网搜索深入研究下面的问题，返回结构化知识（answer/facts/sources），sources 必须是真实可访问的网页链接；请尽可能多地聚合不同来源，不设网页数量上限：\n\n${query}`,
      },
    ],
    tools: [{ type: 'web_search' }],
    text: {
      format: { type: 'json_schema', name: 'knowledge_extract', schema: KNOWLEDGE_SCHEMA },
    },
  }),
})

const executeRetrieveOfficial = async (
  call: ToolCall,
  query: string,
  signal: AbortSignal
): Promise<ToolOutcome> => {
  try {
    const timeout = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(RETRIEVE_TIMEOUT) : signal
    const combined =
      typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
    const response = await fetch(`${API_ORIGIN}/responses`, {
      ...retrieveRequest(query, retrieveConfig.officialApiKey),
      signal: combined,
    })
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      return failedSearch(call.id, `retrieve_info: upstream ${response.status} ${body.slice(0, 200)}`)
    }
    const payload: unknown = await response.json()
    const raw = readResponsesText(payload)
    const knowledge = parseKnowledge(raw)
    if (!knowledge) {
      return failedSearch(
        call.id,
        `retrieve_info: response did not contain structured knowledge (raw: ${raw.slice(0, 160)})`
      )
    }
    writeRetrieveCache(query, knowledge)
    return {
      block: toRetrieveBlock(call, knowledge),
      content: JSON.stringify({ ...knowledge, cached: false, mode: 'official' }),
      ok: true,
    }
  } catch (error) {
    return failedSearch(
      call.id,
      `retrieve_info failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

// ---------------- retrieve_info 的 OpenCode 客户端回退 ----------------

/** 每个网页回传给综合模型的字符上限 */
const LOCAL_RETRIEVE_PAGE_CHARS = 3000

type GatherSource = { title: string; url: string; snippet: string }

/** 用 SearXNG 收集来源（复用 web_search 的引擎回退策略） */
const gatherSources = async (query: string, signal: AbortSignal): Promise<GatherSource[]> => {
  const read = async (engines: string): Promise<SearxResponse> =>
    readSearx(await getJSON(searxURL(query, engines || undefined), signal))
  let data = await read('')
  if (!data.results?.length) {
    data = await read(FALLBACK_ENGINES)
  }
  return (data.results ?? [])
    .map((item) => {
      const url = text(item.url)
      if (!/^https?:\/\//i.test(url)) {
        return null
      }
      return {
        title: text(item.title) || url,
        url,
        snippet: text(item.content),
      }
    })
    .filter((item): item is GatherSource => item !== null)
}

/** 抓取若干来源的正文（失败/空内容跳过） */
const gatherPages = async (
  sources: GatherSource[],
  limit: number,
  signal: AbortSignal
): Promise<{ url: string; title: string; text: string }[]> => {
  const targets = sources.slice(0, limit)
  const results: ({ url: string; title: string; text: string } | null)[] = new Array(targets.length).fill(null)
  let cursor = 0
  const CONCURRENCY = 6
  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const index = cursor
      cursor += 1
      const source = targets[index]
      if (!source) {
        continue
      }
      try {
        const payload = (await getJSON(
          `/read-api/?url=${encodeURIComponent(source.url)}`,
          signal
        )) as { url?: unknown; title?: unknown; text?: unknown }
        const body = text(payload.text)
        if (body) {
          results[index] = {
            url: text(payload.url) || source.url,
            title: text(payload.title) || source.title,
            text: body.slice(0, LOCAL_RETRIEVE_PAGE_CHARS),
          }
        }
      } catch {
        // 单个来源抓取失败不影响整体
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker))
  return results.filter((item): item is { url: string; title: string; text: string } => item !== null)
}

/** 通用：调 OpenCode Responses API 拿结构化 JSON 文本（支持 schema，失败退化提示 JSON） */
const responsesJSON = async (
  prompt: string,
  schema: unknown,
  signal: AbortSignal,
  maxOutputTokens?: number
): Promise<string | null> => {
  const timeout =
    typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(RETRIEVE_TIMEOUT) : signal
  const combined =
    typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${retrieveConfig.opencodeApiKey}`,
    'x-opencode-session': retrieveConfig.sessionId,
  }
  const requestOnce = async (payload: unknown): Promise<string | null> => {
    const response = await fetch('/oc-api/responses', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: combined,
    })
    if (!response.ok) {
      return null
    }
    const result: unknown = await response.json()
    const raw = readResponsesText(result)
    return raw.trim() ? raw : null
  }
  const structured = await requestOnce({
    model: retrieveConfig.model,
    input: [{ role: 'user', content: prompt }],
    ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}),
    text: { format: { type: 'json_schema', name: 'research_struct', schema } },
  })
  if (structured) {
    return structured
  }
  return requestOnce({
    model: retrieveConfig.model,
    input: [{ role: 'user', content: `${prompt}\n\n只输出 JSON，不要任何解释或 Markdown 代码块。` }],
  })
}

/** 阶段一：研究规划（子问题 + 首批检索词） */
const planResearch = async (
  query: string,
  signal: AbortSignal
): Promise<{ subquestions: string[]; queries: string[] }> => {
  const prompt = [
    '你是深度研究规划器。把下面的研究问题拆成 3-6 个正交子问题，再给出第一轮并行检索用的 2-5 个搜索词。',
    '只输出 JSON：{"subquestions":["..."],"queries":["..."]}',
    `\n研究问题：${query}`,
  ].join('\n')
  try {
    const raw = await responsesJSON(prompt, PLAN_SCHEMA, signal, 1200)
    const plan = raw ? parsePlan(raw) : null
    if (plan) {
      return plan
    }
  } catch {
    // 规划失败不阻塞检索
  }
  return { subquestions: [], queries: [query] }
}

/** 阶段二：阅读后基于缺口派生下一轮查询（DFS） */
const generateFollowUps = async (
  query: string,
  plan: string[],
  pages: { url: string; title: string; text: string }[],
  signal: AbortSignal
): Promise<string[]> => {
  const excerpts = pages
    .slice(0, 8)
    .map((page) => `【${page.title}】${page.url}\n${page.text.slice(0, 1200)}`)
    .join('\n\n')
  const prompt = [
    '你是深度研究执行者。下面是研究问题、研究计划和已经读过的网页摘录。',
    '请找出尚未覆盖的信息缺口、数据矛盾或需要交叉验证的点，给出下一轮补搜的 1-4 个具体查询；没有缺口则返回空数组。',
    '只输出 JSON：{"queries":["..."]}',
    `\n研究问题：${query}`,
    plan.length > 0 ? `\n研究计划：\n${plan.map((item, i) => `${i + 1}. ${item}`).join('\n')}` : '',
    `\n已读网页：\n${excerpts}`,
  ].join('\n')
  try {
    const raw = await responsesJSON(prompt, FOLLOWUP_SCHEMA, signal, 1200)
    return raw ? parseFollowUps(raw).slice(0, 4) : []
  } catch {
    return []
  }
}

/** 多查询并行检索并去重 */
const searchMany = async (queries: string[], signal: AbortSignal): Promise<GatherSource[]> => {
  const unique = [...new Set(queries.map((item) => item.trim()).filter(Boolean))].slice(0, 4)
  const lists = await Promise.all(
    unique.map(async (item) => {
      try {
        return await gatherSources(item, signal)
      } catch {
        return [] as GatherSource[]
      }
    })
  )
  const seen = new Set<string>()
  const merged: GatherSource[] = []
  for (const list of lists) {
    for (const source of list) {
      if (!seen.has(source.url)) {
        seen.add(source.url)
        merged.push(source)
      }
    }
  }
  // 单轮最多保留 12 个来源，避免阅读阶段过慢
  return merged.slice(0, 12)
}

/** 阶段五：综合成带引用、冲突说明与分节结构的研究报告 */
const synthesizeKnowledge = async (
  query: string,
  sources: GatherSource[],
  pages: { url: string; title: string; text: string }[],
  plan: string[],
  rounds: number,
  queryCount: number,
  signal: AbortSignal
): Promise<RetrieveKnowledge | null> => {
  const parts: string[] = [
    '你是深度研究助手。基于下面的搜索结果与网页正文，输出结构化研究报告。',
    '要求：answer 用 Markdown 分节（结论 / 分点论证 / 冲突与不确定 / 局限），行内引用用 [n] 对应 sources 顺序；',
    '遇到信源冲突要显式列出并说明采信理由（优先官方、一手、权威来源），不得编造；sources 只能使用给定 URL。',
    `\n研究问题：${query}`,
    `\n研究计划（子问题）：\n${plan.length > 0 ? plan.map((item, i) => `${i + 1}. ${item}`).join('\n') : '（未生成）'}`,
    `\n检索统计：${rounds} 轮、${queryCount} 个查询、${sources.length} 个来源、${pages.length} 个已读网页。`,
    '\n搜索结果：',
    ...sources.map((source, index) => `${index + 1}. ${source.title} — ${source.url}\n   摘要：${source.snippet}`),
  ]
  if (pages.length > 0) {
    parts.push('\n网页正文：')
    for (const page of pages) {
      parts.push(`\n【${page.title}】 ${page.url}\n${page.text}`)
    }
  }
  parts.push('\n请输出 JSON：{"answer":"...","facts":["..."],"sources":[{"title":"...","url":"..."}]}')
  const raw = await responsesJSON(parts.join('\n'), KNOWLEDGE_SCHEMA, signal, 12000)
  return raw ? parseKnowledge(raw) : null
}

/**
 * 无官方 Key 时的客户端回退，按 Google Deep Research 的五阶段实现：
 * 规划（子问题/查询）→ 第一轮并行检索+阅读 → 基于缺口派生追问（DFS）→ 第二轮补搜 →
 * 带引用/冲突处理的结构化报告综合。
 */
const executeRetrieveLocal = async (
  call: ToolCall,
  query: string,
  signal: AbortSignal
): Promise<ToolOutcome> => {
  try {
    const startedAt = Date.now()
    const inputPlan = Array.isArray(call.input.plan)
      ? call.input.plan.map((item) => text(item)).filter(Boolean).slice(0, 10)
      : []
    const inputQueries = Array.isArray(call.input.queries)
      ? call.input.queries.map((item) => text(item)).filter(Boolean).slice(0, 8)
      : []
    const baseSearch = searchMany([query], signal)
    const plan =
      inputPlan.length > 0
        ? { subquestions: inputPlan, queries: inputQueries }
        : await planResearch(query, signal)
    const firstQueries = plan.queries.length > 0 ? plan.queries : inputQueries.length > 0 ? inputQueries : [query]
    const planned = await searchMany(firstQueries, signal)
    const base = await baseSearch
    const sourceSeen = new Set<string>()
    let sources: GatherSource[] = []
    for (const source of [...base, ...planned]) {
      if (!sourceSeen.has(source.url)) {
        sourceSeen.add(source.url)
        sources.push(source)
      }
    }
    sources = sources.slice(0, 12)
    if (sources.length === 0) {
      return failedSearch(
        call.id,
        'retrieve_info: local search returned no results (engines may be rate limited); try web_fetch with a known URL'
      )
    }
    const requested = Number(call.input.max_pages)
    const pageLimitFor = (total: number): number => {
      const cap = 6
      if (Number.isFinite(requested) && requested >= 1) {
        return Math.min(Math.floor(requested), total)
      }
      return Math.min(cap, total)
    }
    let pages = await gatherPages(sources, pageLimitFor(sources.length), signal)
    let rounds = 1
    let queryCount = firstQueries.length
    let extraQueries: string[] = []

    // 深度优先：读完后找信息缺口/矛盾，再补一轮检索（整体时间预算内）
    const withinBudget = Date.now() - startedAt < RETRIEVE_TIMEOUT * 0.6
    if (pages.length > 0 && withinBudget) {
      const followUps = await generateFollowUps(query, plan.subquestions, pages, signal)
      if (followUps.length > 0) {
        rounds = 2
        extraQueries = followUps
        queryCount += followUps.length
        const extraSources = await searchMany(followUps, signal)
        const knownUrls = new Set(sources.map((source) => source.url))
        const fresh = extraSources.filter((source) => !knownUrls.has(source.url))
        if (fresh.length > 0) {
          sources = [...sources, ...fresh]
          const extraPages = await gatherPages(fresh, pageLimitFor(fresh.length), signal)
          const knownPages = new Set(pages.map((page) => page.url))
          pages = [...pages, ...extraPages.filter((page) => !knownPages.has(page.url))]
        }
      }
    }

    const knowledge = await synthesizeKnowledge(
      query,
      sources,
      pages,
      plan.subquestions,
      rounds,
      queryCount,
      signal
    )
    const fallbackKnowledge: RetrieveKnowledge = {
      answer: [
        '## 检索结果（自动整理）',
        '综合模型暂时不可用，以下为已检索来源的要点摘录，可重试获得更完整的报告。',
        ...pages.slice(0, 8).map((page, index) => `\n### ${index + 1}. ${page.title}\n${page.text.slice(0, 320)}`),
      ].join('\n'),
      facts: pages.slice(0, 8).map((page) => `${page.title}: ${page.text.slice(0, 140)}`),
      sources: sources.map(({ title, url }) => ({ title, url })),
    }
    const finalKnowledge: RetrieveKnowledge = knowledge
      ? knowledge.sources.length > 0
        ? knowledge
        : { ...knowledge, sources: fallbackKnowledge.sources }
      : fallbackKnowledge
    writeRetrieveCache(query, finalKnowledge)
    const meta = {
      plan: plan.subquestions,
      researchQueries: [...new Set([...firstQueries, ...(extraQueries ?? [])])],
      rounds,
      stats: { queries: queryCount, pages: pages.length, sources: sources.length },
    }
    return {
      block: toRetrieveBlock(call, finalKnowledge, meta),
      content: JSON.stringify({ ...finalKnowledge, ...meta, cached: false, mode: 'local' }),
      ok: true,
    }
  } catch (error) {
    return failedSearch(
      call.id,
      `retrieve_info (local) failed: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

const executeRetrieve = async (call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> => {
  const query = text(call.input.query).trim()
  if (!query) {
    return failedSearch(call.id, 'retrieve_info: query is required')
  }
  const cached = readRetrieveCache(query)
  if (cached) {
    return {
      block: toRetrieveBlock(call, cached),
      content: clip(JSON.stringify({ ...cached, cached: true })),
      ok: true,
    }
  }
  const inputPlan = Array.isArray(call.input.plan)
    ? call.input.plan.map((item) => text(item)).filter(Boolean).slice(0, 10)
    : []
  const approved = inputPlan.length > 0 && consumeResearchApproval(query, inputPlan)
  // 阶段一：没有用户确认后的 plan（或令牌无效）→ 只生成研究计划并等待确认
  if ((inputPlan.length === 0 || !approved) && retrieveConfig.opencodeApiKey) {
    try {
      const plan = await planResearch(query, signal)
      const block = toRetrieveBlock(
        call,
        { answer: '', facts: [], sources: [] },
        {
          plan: plan.subquestions,
          researchQueries: plan.queries,
          rounds: 0,
          stats: { queries: 0, pages: 0, sources: 0 },
        }
      )
      block.planOnly = true
      return {
        block,
        content: JSON.stringify({
          plan: plan.subquestions,
          queries: plan.queries,
          awaitingConfirmation: true,
          instruction:
            '研究计划已生成，正在等待用户确认。本轮不要再次调用 retrieve_info，直接结束回复；用户确认后会带上 plan 参数再次调用。',
        }),
        ok: true,
      }
    } catch {
      // 计划生成失败时退回直接执行
    }
  }
  if (retrieveConfig.officialApiKey) {
    const official = await executeRetrieveOfficial(call, query, signal)
    if (official.ok) {
      return official
    }
    // 官方 Responses 未返回结构化知识时，自动降级到本地检索 + 综合
    if (retrieveConfig.opencodeApiKey) {
      return executeRetrieveLocal(call, query, signal)
    }
    return official
  }
  if (retrieveConfig.opencodeApiKey) {
    return executeRetrieveLocal(call, query, signal)
  }
  return failedSearch(call.id, 'retrieve_info: no API key configured; use web_search/web_fetch instead')
}

/** 注入 retrieve_info 的凭据与当前模型（由 opencodeLoop 在每次请求前调用） */
export const configureRetrieve = (config: Partial<RetrieveConfig>): void => {
  retrieveConfig = { ...retrieveConfig, ...config }
}

/** 是否有可用凭据（官方 Key 或 OpenCode Key） */
export const hasRetrieveCredentials = (): boolean =>
  retrieveConfig.officialApiKey.trim().length > 0 || retrieveConfig.opencodeApiKey.trim().length > 0

export const retrieveInfoAvailable = (): boolean => hasRetrieveCredentials()

// ---------------- 浏览器沙箱工具（Python 执行 / 前端产物渲染） ----------------

export const pythonSandboxTool: ClientToolDef = {
  name: 'python_sandbox',
  description:
    'Execute Python 3 code in the user browser sandbox (Pyodide/WebAssembly) and return stdout/stderr/return value. numpy/pandas/matplotlib are supported and matplotlib figures are captured as images. Use it for calculations, data analysis, plotting, or algorithm verification. Only pass valid Python source here; NEVER pass HTML/CSS/JS (use render_frontend_artifact for markup). No server-side execution.',
  input_schema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'Valid Python 3 source code to execute' },
      timeout_seconds: {
        type: 'integer',
        description: 'Optional execution timeout in seconds (default 120, max 300)',
      },
    },
    required: ['code'],
  },
}

export const renderArtifactTool: ClientToolDef = {
  name: 'render_frontend_artifact',
  description:
    'Render HTML/CSS/JavaScript/TypeScript in a sandboxed iframe inside the chat UI. Use it for interactive charts, UI demos, canvas/WebGL and 3D visualizations (e.g. Three.js via a CDN import). Provide a complete HTML document for language=html, or JS/TS module code for language=javascript/typescript (it runs inside <script type="module">). Only pass markup/JS here; NEVER pass Python (use python_sandbox for Python). The iframe has allow-scripts only (no same-origin access).',
  input_schema: {
    type: 'object',
    properties: {
      html_js_code: {
        type: 'string',
        description: 'Complete HTML, or JS/TS module code when language is javascript/typescript',
      },
      language: {
        type: 'string',
        description: 'html (default), javascript, or typescript',
      },
      title: { type: 'string', description: 'Optional title shown on the preview card' },
    },
    required: ['html_js_code'],
  },
}

const executePythonSandbox = async (call: ToolCall): Promise<ToolOutcome> => {
  const code = text(call.input.code)
  if (!code.trim()) {
    return {
      block: {
        type: 'sandbox',
        id: call.id,
        kind: 'python',
        code,
        output: '',
        images: [],
        status: 'failed',
        error: 'python_sandbox: code is required',
        createdAt: Date.now(),
      },
      content: JSON.stringify({ error: 'python_sandbox: code is required' }),
      ok: false,
    }
  }
  const rawTimeout = Number(call.input.timeout_seconds)
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(Math.floor(rawTimeout), 10), 300) * 1000
    : 120000
  const result = await runPythonSandbox(code, timeoutMs)
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  const returnValue = result.result ?? ''
  const parts = [
    stdout.trim(),
    stderr.trim() ? `[stderr]\n${stderr.trim()}` : '',
    returnValue.trim() ? `[Return] ${returnValue.trim()}` : '',
  ].filter(Boolean)
  const output = parts.join('\n')
  return {
    block: {
      type: 'sandbox',
      id: call.id,
      kind: 'python',
      code,
      output,
      images: result.images,
      status: result.ok ? 'done' : 'failed',
      ...(result.ok ? {} : { error: result.error ?? 'Python execution failed' }),
      createdAt: Date.now(),
    },
    content: clip(output || result.error || '(Python 执行完成，无输出)'),
    ok: result.ok,
  }
}

const executeRenderArtifact = async (call: ToolCall): Promise<ToolOutcome> => {
  const raw = text(call.input.html_js_code)
  if (!raw.trim()) {
    return {
      block: {
        type: 'sandbox',
        id: call.id,
        kind: 'html',
        code: raw,
        status: 'failed',
        error: 'render_frontend_artifact: html_js_code is required',
        createdAt: Date.now(),
      },
      content: JSON.stringify({ error: 'render_frontend_artifact: html_js_code is required' }),
      ok: false,
    }
  }
  const requested = text(call.input.language).toLowerCase()
  const language: 'html' | 'javascript' | 'typescript' =
    requested === 'typescript' || requested === 'ts'
      ? 'typescript'
      : requested === 'javascript' || requested === 'js'
        ? 'javascript'
        : 'html'
  const title = text(call.input.title) || 'Frontend artifact'
  try {
    let html = raw
    if (language === 'typescript') {
      html = buildModuleSrcDoc(transform(raw, { transforms: ['typescript'] }).code, call.id)
    } else if (language === 'javascript') {
      html = buildModuleSrcDoc(raw, call.id)
    } else if (!/<html|<!doctype|<body/i.test(raw)) {
      html = buildModuleSrcDoc(raw, call.id)
    } else {
      html = buildCanvasSrcDoc(raw, call.id)
    }
    return {
      block: {
        type: 'sandbox',
        id: call.id,
        kind: 'html',
        title,
        code: raw,
        html,
        language,
        status: 'done',
        createdAt: Date.now(),
      },
      content: JSON.stringify({ rendered: true, title, language }),
      ok: true,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      block: {
        type: 'sandbox',
        id: call.id,
        kind: 'html',
        title,
        code: raw,
        language,
        status: 'failed',
        error: message,
        createdAt: Date.now(),
      },
      content: JSON.stringify({ error: `artifact render failed: ${message}` }),
      ok: false,
    }
  }
}

