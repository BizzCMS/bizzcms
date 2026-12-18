// AI provider for BizzCMS features (WordPress Import theme convert today). Not tied to one vendor:
// - "openai": any OpenAI-compatible chat endpoint (OpenAI, Anthropic's compatible endpoint, OpenRouter, Mistral,
//   Groq, a local Ollama at http://localhost:11434/v1 …). Base URL + model in the settings; the API key only as the
//   Worker secret AI_API_KEY (never in the database).
// - "workers-ai": the Cloudflare Workers AI binding (`[ai] binding = "AI"` in wrangler.toml), no key needed.
// - "none": AI switched off; features fall back to their rule-based result.
// Settings live in bizz_settings ('ai.settings').
import { schemaOnce } from './schema-once'

export interface AiSettings { provider: 'none' | 'openai' | 'workers-ai'; baseUrl: string; model: string; vision: boolean }
export interface AiEnv { AI_API_KEY?: string; AI?: { run(model: string, input: unknown): Promise<unknown> } }
export type AiMessage = { role: 'system' | 'user' | 'assistant'; content: string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] }

const KEY = 'ai.settings'
const DEFAULTS: AiSettings = { provider: 'none', baseUrl: '', model: '', vision: false }

async function table(db: D1Database) {
  await schemaOnce('bizz_settings', () => db.prepare('CREATE TABLE IF NOT EXISTS bizz_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)').run())
}

export async function aiSettings(db: D1Database): Promise<AiSettings> {
  await table(db)
  const row = await db.prepare('SELECT value FROM bizz_settings WHERE key = ?').bind(KEY).first<{ value: string }>().catch(() => null)
  try { return { ...DEFAULTS, ...(row ? JSON.parse(row.value) : {}) } } catch { return { ...DEFAULTS } }
}

export async function saveAiSettings(db: D1Database, s: Partial<AiSettings>): Promise<AiSettings> {
  const next: AiSettings = { ...(await aiSettings(db)), ...s }
  if (!['none', 'openai', 'workers-ai'].includes(next.provider)) next.provider = 'none'
  next.baseUrl = next.baseUrl.trim().replace(/\/+$/, '').slice(0, 300)
  if (next.baseUrl && !/^https?:\/\//i.test(next.baseUrl)) next.baseUrl = ''
  next.model = next.model.trim().slice(0, 200)
  await db.prepare('INSERT INTO bizz_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(KEY, JSON.stringify(next), Date.now()).run()
  return next
}

/** Whether AI can be used, and why not. */
export function aiReady(s: AiSettings, env: AiEnv): { ok: boolean; why?: string } {
  if (s.provider === 'none') return { ok: false, why: 'AI is switched off.' }
  if (!s.model) return { ok: false, why: 'No model is set.' }
  if (s.provider === 'workers-ai') return env.AI ? { ok: true } : { ok: false, why: 'The Workers AI binding (AI) is missing in wrangler.toml.' }
  if (!s.baseUrl) return { ok: false, why: 'No API address is set.' }
  // Local servers (Ollama, LM Studio) need no key.
  if (!env.AI_API_KEY && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(s.baseUrl)) return { ok: false, why: 'The Worker secret AI_API_KEY is not set.' }
  return { ok: true }
}

/** One chat answer as text. Throws with a short reason on failure. */
export async function aiChat(db: D1Database, env: AiEnv, messages: AiMessage[], opts: { maxTokens?: number; json?: boolean; timeoutMs?: number } = {}): Promise<string> {
  const s = await aiSettings(db)
  const ready = aiReady(s, env)
  if (!ready.ok) throw new Error(ready.why)
  // Models without vision get text only.
  const msgs = s.vision ? messages : messages.map(m => ({ ...m, content: typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => (p as { text: string }).text).join('\n') }))
  if (s.provider === 'workers-ai') {
    const out = await env.AI!.run(s.model, { messages: msgs, max_tokens: opts.maxTokens ?? 4000 }) as { response?: unknown }
    const r = out?.response
    return typeof r === 'string' ? r : JSON.stringify(r ?? '')
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 120_000)
  try {
    const res = await fetch(`${s.baseUrl}/chat/completions`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...(env.AI_API_KEY ? { authorization: `Bearer ${env.AI_API_KEY}` } : {}) },
      body: JSON.stringify({ model: s.model, messages: msgs, temperature: 0.2, max_tokens: opts.maxTokens ?? 4000, ...(opts.json ? { response_format: { type: 'json_object' } } : {}) })
    })
    const body = await res.json().catch(() => null) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } } | null
    if (!res.ok) throw new Error(`AI answered ${res.status}${body?.error?.message ? `: ${body.error.message.slice(0, 200)}` : ''}`)
    const text = body?.choices?.[0]?.message?.content
    if (typeof text !== 'string') throw new Error('AI gave no answer')
    return text
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw new Error('AI took too long')
    throw e
  } finally { clearTimeout(timer) }
}

/** The first JSON object in a model answer (models sometimes wrap it in ``` fences or text). */
export function parseJsonAnswer<T>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const raw = fenced ? fenced[1] : text
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(raw.slice(start, end + 1)) as T } catch { return null }
}
