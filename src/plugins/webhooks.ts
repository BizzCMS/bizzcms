// BizzCMS plugin: Webhooks. When content changes, BizzCMS calls the URLs you enter, so a site hosted
// elsewhere (Netlify, Vercel, Cloudflare Pages or any server) can rebuild or refresh itself.
// Admin › Plugins › Webhooks: install, add up to three URLs (for example a Netlify or Vercel build hook),
// pick the events, optionally a secret, activate. "Send a test call" checks the URLs; the last 20
// calls are listed under the form.
//
// What counts as a change:
// - Admin editor: saving, publishing, unpublishing, duplicating, bulk actions and deleting pages, posts and
//   other content (the engine does not announce admin saves, so we watch those requests: noteAdminWrite()).
// - REST API writes: the engine's content events (content:after:create/update/publish/delete).
// - MCP writes: the tool name src/mcp-extras.ts puts on a successful write's answer (noteMcpWrite()).
// Events from one save (for example "update" and "publish") are sent as one call. Calls go out after the
// editor's answer, so nobody waits for them; each call gives up after 10 seconds and is not retried.
//
// Each call is a POST with JSON: { "event": "publish", "events": ["update","publish"], "collection": "posts",
// "id": "…", "source": "admin" | "api" | "mcp", "site": "https://example.com", "at": "2026-12-02T10:00:00.000Z" }
// and the headers x-bizzcms-event and, when a secret is set, x-bizzcms-signature: sha256=<HMAC-SHA256 of the body>.
//
// GitHub (for example a site on GitHub Pages built by GitHub Actions): a URL of the form
// https://api.github.com/repos/<owner>/<repo>/dispatches gets GitHub's own format instead:
// { "event_type": "bizzcms", "client_payload": { the JSON above } } with the GitHub token setting as
// Authorization: Bearer. The repository's workflow listens with on: repository_dispatch: types: [bizzcms].
import { definePlugin, PluginServiceClass as PluginService, applySchemaDefaults, renderSchemaFields } from 'bizzcms-core'
import type { ConfigSchema } from 'bizzcms-core'
import { schemaOnce } from '../schema-once'

export const WEBHOOKS_PLUGIN_ID = 'webhooks'

const URL_HINT = 'For example a Netlify, Vercel or Cloudflare Pages build hook. Must start with https://'
const SCHEMA = {
  url1: { type: 'string', label: 'Webhook URL 1', description: URL_HINT, default: '', maxLength: 500, placeholder: 'https://api.netlify.com/build_hooks/…' },
  url2: { type: 'string', label: 'Webhook URL 2', description: 'Optional.', default: '', maxLength: 500 },
  url3: { type: 'string', label: 'Webhook URL 3', description: 'Optional.', default: '', maxLength: 500 },
  onSave: { type: 'boolean', label: 'On save', description: 'Content created, saved, duplicated or changed by a bulk action (drafts too).', default: true },
  onPublish: { type: 'boolean', label: 'On publish and unpublish', default: true },
  onDelete: { type: 'boolean', label: 'On delete', default: true },
  secret: { type: 'string', label: 'Secret (optional)', description: 'When set, each call is signed: header x-bizzcms-signature = sha256=HMAC-SHA256 of the body with this secret.', default: '', maxLength: 200, sensitive: true },
  githubToken: { type: 'string', label: 'GitHub token (only for GitHub)', description: 'Needed only for a URL https://api.github.com/repos/OWNER/REPO/dispatches (GitHub Actions, for example a site on GitHub Pages). A fine-grained token for that one repository with Contents: Read and write.', default: '', maxLength: 300, sensitive: true }
} satisfies ConfigSchema

type Settings = { url1?: unknown; url2?: unknown; url3?: unknown; onSave?: unknown; onPublish?: unknown; onDelete?: unknown; secret?: unknown; githubToken?: unknown }

/** https://api.github.com/repos/<owner>/<repo>/dispatches: GitHub's repository_dispatch, which starts a GitHub Actions workflow. */
export const isGitHubDispatch = (url: string) => /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/dispatches\/?$/.test(url)

/** GitHub accepts only event_type and client_payload (at most 10 top-level keys; ours has 7). */
export function gitHubBody(payload: string): string { return JSON.stringify({ event_type: 'bizzcms', client_payload: JSON.parse(payload) }) }
export type WebhookEvent = 'save' | 'publish' | 'unpublish' | 'delete' | 'test'
interface Change { event: WebhookEvent; collection?: string; id?: string; source: 'admin' | 'api' | 'mcp' }

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

// The engine's content hooks carry no database or site address: index.ts hands them over on each request (same binding every time).
let boundDb: D1Database | null = null
let boundSite = ''
export function bindWebhooks(db: D1Database, request: Request): void { boundDb = db; boundSite = new URL(request.url).origin }

export const webhooksPlugin = definePlugin({
  id: WEBHOOKS_PLUGIN_ID,
  name: 'Webhooks',
  version: '1.0.0',
  description: 'Calls your URLs when content is saved, published or deleted, so a site on Netlify, Vercel, Cloudflare Pages or your own server can rebuild.',
  author: { name: 'BizzCMS', url: 'https://bizzcms.com' },
  capabilities: ['hooks.content:subscribe'],
  menu: [{ label: 'Webhooks', path: `/admin/plugins/${WEBHOOKS_PLUGIN_ID}`, icon: 'link', order: 92 }],
  configSchema: SCHEMA,
  hooks: {
    'content:after:create': p => apiChange('save', p.collection, p.id),
    'content:after:update': p => apiChange('save', p.collection, p.id),
    'content:after:publish': p => apiChange('publish', p.collection, p.id),
    'content:after:delete': p => apiChange('delete', p.collection, p.id)
  },
  settingsTabContent: {
    loadData: async (db: D1Database) => recentDeliveries(db),
    render: ({ settings, data }) => `<div class="bizz-plugin-settings space-y-8">
<form method="POST" action="/admin/plugins/${WEBHOOKS_PLUGIN_ID}/configure" class="space-y-5">${renderSchemaFields(SCHEMA, applySchemaDefaults(SCHEMA, settings ?? {}))}<div class="pt-2"><button type="submit" class="inline-flex items-center justify-center rounded-lg bg-zinc-950 px-3.5 py-2.5 text-sm font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-950">Save settings</button></div></form>
<form method="POST" action="/admin/plugins/${WEBHOOKS_PLUGIN_ID}/test"><button type="submit" class="inline-flex items-center justify-center rounded-lg border border-zinc-950/10 px-3.5 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-zinc-50 dark:border-white/15 dark:text-white dark:hover:bg-white/5">Send a test call</button><p class="mt-2 text-sm text-zinc-500 dark:text-zinc-400">Calls every URL above once with event "test". Save your changes first; the plugin must be active.</p></form>
${deliveriesTable(Array.isArray(data) ? data as Delivery[] : [])}</div>`
  }
})

let cache: { at: number; value: Settings | null } | null = null
async function activeSettings(db: D1Database): Promise<Settings | null> {
  if (cache && Date.now() - cache.at < 30_000) return cache.value
  let value: Settings | null = null
  try {
    const plugin = await new PluginService(db).getPlugin(WEBHOOKS_PLUGIN_ID) as { status?: string; settings?: Settings } | null
    if (plugin?.status === 'active') value = applySchemaDefaults(SCHEMA, plugin.settings ?? {}) as Settings
  } catch { value = null }
  cache = { at: Date.now(), value }
  return value
}

/** Only https URLs; plain http only for this machine (local testing). */
export function usableUrl(raw: unknown): string | null {
  const s = String(raw ?? '').trim()
  if (!s) return null
  try {
    const u = new URL(s)
    if (u.protocol === 'https:') return u.toString()
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname.endsWith('.localhost'))) return u.toString()
  } catch { /* not a URL */ }
  return null
}

/** A build hook URL is a secret (anyone with it can start a build): the log shows only the host and the end. */
export function maskUrl(url: string): string {
  try { const u = new URL(url); const tail = u.pathname.length > 6 ? `…${u.pathname.slice(-4)}` : u.pathname; return `${u.host}${tail}` } catch { return '…' }
}

const wanted = (s: Settings, event: WebhookEvent) =>
  event === 'test' || (event === 'save' ? s.onSave !== false : event === 'delete' ? s.onDelete !== false : s.onPublish !== false)

/** What the editor's form says before the save runs: the chosen status, the collection and whether the item was
 *  published until now. In the post and page editor, publishing is the Status field plus Save, not a separate request. */
export interface AdminProbe { status?: string; collection?: string; wasPublished?: boolean; type?: string }

const EDITOR_SAVE = /^\/admin\/content(?:\/([^/]+))?$/
/** Read before the request goes to the engine (index.ts); only for editor saves, `undefined` for everything else. */
export async function probeAdminWrite(db: D1Database, request: Request, path: string): Promise<AdminProbe | undefined> {
  if (request.method !== 'POST' && request.method !== 'PUT') return undefined
  const m = path.match(EDITOR_SAVE)
  if (!m || ['duplicate', 'preview'].includes(m[1] ?? '')) return undefined
  if (!(await activeSettings(db))) return undefined
  // Content list › Bulk Actions sends JSON { action: 'publish' | 'draft' | 'archive' | 'delete' | …, ids: [...] }.
  if (m[1] === 'bulk-action') {
    const body = await request.clone().json().catch(() => null) as { action?: unknown } | null
    return { type: 'bulk', status: typeof body?.action === 'string' ? body.action : undefined }
  }
  const form = await request.clone().formData().catch(() => null)
  const probe: AdminProbe = { status: String(form?.get('status') ?? '') || undefined, collection: String(form?.get('collection_id') ?? '') || undefined }
  if (m[1]) {
    const row = await db.prepare('SELECT type_id, MAX(is_published) AS pub FROM documents WHERE root_id = ? GROUP BY type_id').bind(m[1]).first<{ type_id: string; pub: number }>().catch(() => null)
    if (row) { probe.wasPublished = row.pub === 1; probe.collection = probe.collection ?? row.type_id }
  }
  return probe
}

/** Which admin requests change content, and how. `null` for everything else (previews, settings, media, GETs). */
export function adminChange(method: string, path: string, probe?: AdminProbe): Change | null {
  if (method === 'GET' || method === 'HEAD' || !path.startsWith('/admin/content')) return null
  if (path === '/admin/content/preview' || path.endsWith('/preview')) return null
  const doc = path.match(/^\/admin\/content\/documents\/([^/]+)\/([^/]+)(?:\/(publish|unpublish|delete|new))?$/)
  if (doc) {
    const action = doc[3]
    return { event: action === 'publish' ? 'publish' : action === 'unpublish' ? 'unpublish' : action === 'delete' ? 'delete' : 'save', collection: doc[1], id: action === 'new' ? undefined : doc[2], source: 'admin' }
  }
  const plain = path.match(/^\/admin\/content\/([^/]+)$/)
  if (method === 'DELETE' && plain) return { event: 'delete', id: plain[1], source: 'admin' }
  if (probe?.type === 'bulk') {
    const a = probe.status ?? ''
    return { event: a === 'delete' ? 'delete' : a === 'publish' ? 'publish' : ['draft', 'unpublish', 'archive'].includes(a) ? 'unpublish' : 'save', source: 'admin' }
  }
  const id = plain && !['bulk-action', 'duplicate'].includes(plain[1]) ? plain[1] : undefined
  // Saved as Published = publish (also for an item that was published already: the public page changed);
  // a published item saved as Draft (or another status) = unpublish; everything else is a save.
  const event: WebhookEvent = probe?.status === 'published' ? 'publish' : probe?.wasPublished && probe.status ? 'unpublish' : 'save'
  return { event, collection: probe?.collection, id, source: 'admin' }
}

// Events from one save arrive within a few milliseconds of each other (update + publish): wait a moment and send them together.
let pending: { db: D1Database; site: string; changes: Change[]; done: Promise<void> } | null = null
function queue(db: D1Database, site: string, change: Change): Promise<void> {
  if (pending && pending.db === db && pending.site === site) { pending.changes.push(change); return pending.done }
  const batch = { db, site, changes: [change], done: Promise.resolve() }
  batch.done = new Promise<void>(resolve => setTimeout(resolve, 150)).then(() => { if (pending === batch) pending = null; return deliver(batch.db, batch.site, batch.changes) })
  pending = batch
  return batch.done
}

function apiChange(event: WebhookEvent, collection?: string, id?: string): Promise<void> | void {
  if (!boundDb) return
  // Returned to the engine's dispatch, which keeps the worker alive for it (waitUntil).
  return queue(boundDb, boundSite, { event, collection, id, source: 'api' }).catch(e => console.error('[webhooks]', e))
}

/** A new item's id: after "create" the editor is sent on to /admin/content/<id>/edit (redirect or htmx redirect). */
export function createdId(response: Response): string | undefined {
  const to = response.headers.get('location') ?? response.headers.get('hx-redirect') ?? ''
  return to.match(/\/admin\/content\/([^/?#]+)\/edit/)?.[1]
}

/** Called by index.ts after a successful admin request; sends the webhooks once the editor has the answer. */
export function noteAdminWrite(db: D1Database, request: Request, response: Response, ctx: { waitUntil(p: Promise<unknown>): void }, probe?: AdminProbe): void {
  if (response.status >= 400) return
  const change = adminChange(request.method, new URL(request.url).pathname, probe)
  if (change && !change.id && probe && !probe.type) change.id = createdId(response)
  if (change) ctx.waitUntil(queue(db, new URL(request.url).origin, change).catch(e => console.error('[webhooks]', e)))
}

/** Called by index.ts with an MCP answer. Successful writes carry the tool name in the x-bizz-content-changed header
 *  (src/mcp-extras.ts): create_posts, update_pages, publish_posts, unpublish_posts. Media uploads are not sent. */
export function noteMcpWrite(db: D1Database, request: Request, response: Response, ctx: { waitUntil(p: Promise<unknown>): void }): void {
  const tool = response.headers.get('x-bizz-content-changed') ?? ''
  const m = tool.match(/^(create|update|publish|unpublish|delete)_(.+)$/)
  if (!m) return
  const event: WebhookEvent = m[1] === 'publish' ? 'publish' : m[1] === 'unpublish' ? 'unpublish' : m[1] === 'delete' ? 'delete' : 'save'
  ctx.waitUntil(queue(db, new URL(request.url).origin, { event, collection: m[2], source: 'mcp' }).catch(e => console.error('[webhooks]', e)))
}

async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))
  return [...mac].map(b => b.toString(16).padStart(2, '0')).join('')
}

const RANK: Record<WebhookEvent, number> = { test: 5, delete: 4, unpublish: 3, publish: 2, save: 1 }

async function deliver(db: D1Database, site: string, changes: Change[], settings?: Settings | null): Promise<void> {
  const s = settings === undefined ? await activeSettings(db) : settings
  if (!s) return
  const relevant = changes.filter(c => wanted(s, c.event))
  if (!relevant.length) return
  const urls = [...new Set([s.url1, s.url2, s.url3].map(usableUrl).filter((u): u is string => !!u))]
  if (!urls.length) return
  const main = relevant.reduce((a, b) => (RANK[b.event] > RANK[a.event] ? b : a))
  const body = JSON.stringify({ event: main.event, events: [...new Set(relevant.map(c => c.event))], collection: main.collection ?? null, id: main.id ?? null, source: main.source, site, at: new Date().toISOString() })
  const secret = String(s.secret ?? '').trim()
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'BizzCMS-Webhooks/1.0', 'x-bizzcms-event': main.event }
  if (secret) headers['x-bizzcms-signature'] = `sha256=${await sign(secret, body)}`
  const githubToken = String(s.githubToken ?? '').trim()
  await Promise.all(urls.map(async url => {
    const started = Date.now()
    let status = 0, error = ''
    try {
      const github = isGitHubDispatch(url)
      if (github && !githubToken) throw new Error('Add a GitHub token in the settings above')
      const init = github
        ? { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${githubToken}`, 'content-type': 'application/json', 'user-agent': 'BizzCMS-Webhooks/1.0', 'x-github-api-version': '2022-11-28' }, body: gitHubBody(body) }
        : { headers, body }
      const res = await fetch(url, { method: 'POST', ...init, signal: AbortSignal.timeout(10_000) })
      status = res.status
      await res.body?.cancel().catch(() => null)
      if (!res.ok) error = `HTTP ${res.status}`
    } catch (e) { error = e instanceof Error ? (e.name === 'TimeoutError' ? 'No answer within 10 seconds' : e.message) : String(e) }
    await logDelivery(db, { at: started, target: maskUrl(url), event: main.event, status, ms: Date.now() - started, error }).catch(e => console.error('[webhooks] log', e))
  }))
}

// ---------------- Delivery log (bizz_webhook_log, last 200 calls)

interface Delivery { at: number; target: string; event: string; status: number; ms: number; error: string }

async function ensureTable(db: D1Database) {
  await schemaOnce('bizz_webhook_log', () => db.prepare('CREATE TABLE IF NOT EXISTS bizz_webhook_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, target TEXT NOT NULL, event TEXT NOT NULL, status INTEGER NOT NULL, ms INTEGER NOT NULL, error TEXT)').run())
}

async function logDelivery(db: D1Database, d: Delivery): Promise<void> {
  await ensureTable(db)
  await db.prepare('INSERT INTO bizz_webhook_log (at, target, event, status, ms, error) VALUES (?, ?, ?, ?, ?, ?)').bind(d.at, d.target, d.event, d.status, d.ms, d.error.slice(0, 300)).run()
  if (Math.random() < 0.1) await db.prepare('DELETE FROM bizz_webhook_log WHERE id NOT IN (SELECT id FROM bizz_webhook_log ORDER BY id DESC LIMIT 200)').run()
}

async function recentDeliveries(db: D1Database): Promise<Delivery[]> {
  try {
    await ensureTable(db)
    const rows = await db.prepare('SELECT at, target, event, status, ms, error FROM bizz_webhook_log ORDER BY id DESC LIMIT 20').all<Delivery>()
    return rows.results ?? []
  } catch { return [] }
}

function deliveriesTable(rows: Delivery[]): string {
  const head = '<h3 class="text-base font-semibold text-zinc-950 dark:text-white">Last calls</h3>'
  if (!rows.length) return `<div>${head}<p class="mt-2 text-sm text-zinc-500 dark:text-zinc-400">No calls yet.</p></div>`
  const cell = 'px-3 py-2 text-sm text-zinc-700 dark:text-zinc-300'
  const body = rows.map(r => {
    const ok = !r.error && r.status >= 200 && r.status < 300
    return `<tr class="border-t border-zinc-950/5 dark:border-white/5"><td class="${cell} whitespace-nowrap">${esc(new Date(r.at).toISOString().replace('T', ' ').slice(0, 19))} UTC</td><td class="${cell}">${esc(r.event)}</td><td class="${cell} whitespace-nowrap">${esc(r.target)}</td><td class="${cell} whitespace-nowrap"><span class="${ok ? 'text-green-700 dark:text-green-400' : 'text-red-700 dark:text-red-400'} font-semibold">${ok ? 'OK' : 'Failed'}</span> ${r.status ? esc(r.status) : ''}</td><td class="${cell} whitespace-nowrap">${esc(r.ms)} ms</td><td class="${cell}">${esc(r.error)}</td></tr>`
  }).join('')
  return `<div>${head}<div class="mt-3 overflow-x-auto rounded-lg border border-zinc-950/10 dark:border-white/10"><table class="min-w-full text-left"><thead><tr class="bg-zinc-50 dark:bg-white/5"><th class="${cell} font-semibold">Time</th><th class="${cell} font-semibold">Event</th><th class="${cell} font-semibold">URL</th><th class="${cell} font-semibold">Result</th><th class="${cell} font-semibold">Took</th><th class="${cell} font-semibold">Error</th></tr></thead><tbody>${body}</tbody></table></div></div>`
}

/** Admin routes, answered before upstream (same as the other plugins): back to the plugin page after saving,
 *  "Install" for this code-registered plugin and "Send a test call". All need an admin session. */
export async function webhooksAdminRoute(request: Request, path: string, db: D1Database, isAdmin: () => Promise<boolean>): Promise<Response | null> {
  const page = (q: string) => Response.redirect(new URL(`/admin/plugins/${WEBHOOKS_PLUGIN_ID}?${q}`, request.url).toString(), 302)
  if (request.method === 'GET' && path === `/admin/plugins/${WEBHOOKS_PLUGIN_ID}/configure`) { cache = null; return page('saved=1') }
  if (request.method === 'POST' && path === `/admin/plugins/${WEBHOOKS_PLUGIN_ID}/test`) {
    if (!(await isAdmin())) return new Response('Access denied', { status: 403 })
    cache = null
    const s = await activeSettings(db)
    if (!s) return page('message=' + encodeURIComponent('Activate the plugin first.'))
    if (![s.url1, s.url2, s.url3].some(usableUrl)) return page('message=' + encodeURIComponent('Add at least one https:// URL first.'))
    await deliver(db, new URL(request.url).origin, [{ event: 'test', source: 'admin' }], s)
    return page('message=' + encodeURIComponent('Test call sent. The result is under "Last calls".'))
  }
  if (request.method === 'POST' && path === '/admin/plugins/install') {
    const body = await request.clone().json().catch(() => null) as { name?: string; id?: string } | null
    if (body?.name !== WEBHOOKS_PLUGIN_ID && body?.id !== WEBHOOKS_PLUGIN_ID) return null
    if (!(await isAdmin())) return Response.json({ error: 'Access denied' }, { status: 403 })
    const plugin = await new PluginService(db).ensurePlugin(WEBHOOKS_PLUGIN_ID, { displayName: 'Webhooks', version: '1.0.0', description: webhooksPlugin.description, author: 'BizzCMS' })
    cache = null
    return Response.json({ success: true, plugin })
  }
  return null
}
