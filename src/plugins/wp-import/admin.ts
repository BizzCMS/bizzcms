// Admin › Site import: the wizard (connect → preview → import in batches → report), the theme convert, AI
// settings and past imports. The page drives the import: it calls POST /admin/wp-import/api once per batch, so a
// large site never runs in one request. Site passwords and connection keys are sent with each call and never stored.
import { aiSettings, saveAiSettings, aiReady, aiChat, type AiEnv } from '../../ai'
import { loadTheme, saveTheme } from '../../site-theme'
import { siteBase, SourceError, unsafeUrl } from './source'
import { makeSource } from './sources'
import { createJob, loadJob, listJobs, jobLog, step, ingest, saveJob, sourceSummary, sourceKey, type Ctx, type JobOptions, type Uploader, type IngestBatch } from './importer'
import { convertTheme, screenshot, themeFiles } from './theme'
import { wpImportActive, WP_IMPORT_PLUGIN_ID } from './index'
import { SOURCE_KINDS, type WpCreds, type WpInfo } from './types'

type Fetcher = (r: Request) => Promise<Response>
export interface WpImportEnv extends AiEnv { BROWSER_RENDERING_TOKEN?: string; CF_ACCOUNT_ID?: string }

const json = (body: unknown, status = 200, changed = false) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...(changed ? { 'x-bizz-content-changed': '1' } : {}) } })

function authHeaders(request: Request): Headers {
  const h = new Headers()
  for (const k of ['authorization', 'x-api-key', 'cookie']) { const v = request.headers.get(k); if (v) h.set(k, v) }
  return h
}

/** Upload through the engine's media upload (R2 + media document), then the source fields. */
function uploader(request: Request, db: D1Database, upstream: Fetcher): Uploader {
  return async (file, meta) => {
    const form = new FormData()
    form.append('file', file)
    form.append('folder', 'wp-import')
    const res = await upstream(new Request(new URL('/api/media/upload', request.url), { method: 'POST', headers: authHeaders(request), body: form }))
    const j = await res.json().catch(() => null) as { success?: boolean; file?: { id: string; r2_key: string }; error?: string } | null
    if (!res.ok || !j?.success || !j.file) throw new Error(`upload refused${j?.error ? `: ${j.error}` : ` (HTTP ${res.status})`}`)
    await db.prepare("UPDATE documents SET data = json_set(data, '$.alt', ?, '$.caption', ?, '$.tags', json(?), '$.source', ?, '$.credit', ?, '$.license', ?) WHERE root_id = ? AND type_id = 'media_asset'")
      .bind(meta.alt ?? '', meta.caption ?? '', JSON.stringify(['wordpress-import']), meta.source ?? null, meta.credit ?? null, meta.license ?? null, j.file.id).run()
    return { id: j.file.id, path: `/files/${j.file.r2_key}` }
  }
}

const isLocal = (request: Request) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(request.url).hostname)

function credsOf(body: Record<string, unknown>): WpCreds {
  const c = (body.creds ?? {}) as Record<string, unknown>
  const s = (v: unknown, n = 300) => (typeof v === 'string' ? v.trim().slice(0, n) : '')
  const cms = SOURCE_KINDS.find(k => k === c.cms)
  return { url: s(c.url, 500), cms, key: s(c.key, 120) || undefined, user: s(c.user, 120) || undefined, password: s(c.password, 120) || undefined, token: s(c.token, 600) || undefined }
}

function options(o: Record<string, unknown> | undefined, info: WpInfo): JobOptions {
  const b = (k: string, d: boolean) => (typeof o?.[k] === 'boolean' ? (o[k] as boolean) : d)
  return {
    keepUrls: b('keepUrls', true), drafts: b('drafts', info.can.drafts) && info.can.drafts, media: b('media', true), menus: b('menus', info.can.menus), redirects: b('redirects', true),
    section: o?.section === 'news' ? 'news' : 'blog', sync: b('sync', false)
  }
}

/** Minimal ZIP (stored, no compression) for "Download theme files". */
function zip(files: { name: string; text: string }[]): Uint8Array {
  const enc = new TextEncoder()
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (d: Uint8Array) => { let c = 0xffffffff; for (const b of d) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const parts: Uint8Array[] = [], central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), c = crc(data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(8, 0, true); local.setUint32(14, c, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true); local.setUint16(26, name.length, true)
    const cen = new DataView(new ArrayBuffer(46))
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint32(16, c, true); cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true); cen.setUint16(28, name.length, true); cen.setUint32(42, offset, true)
    parts.push(new Uint8Array(local.buffer), name, data)
    central.push(new Uint8Array(cen.buffer), name)
    offset += 30 + name.length + data.length
  }
  const cenSize = central.reduce((n, p) => n + p.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cenSize, true); end.setUint32(16, offset, true)
  const all = [...parts, ...central, new Uint8Array(end.buffer)]
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of all) { out.set(p, at); at += p.length }
  return out
}

async function api(request: Request, db: D1Database, upstream: Fetcher, env: WpImportEnv): Promise<Response> {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null
  if (!body || typeof body.action !== 'string') return json({ error: 'Bad request' }, 400)
  const allowLocal = isLocal(request)
  const ctx = (): Ctx => ({ db, upload: uploader(request, db, upstream), allowLocal, deadline: Date.now() + 20_000 })
  try {
    switch (body.action) {
      case 'connect': {
        const creds = credsOf(body)
        if (!creds.url) return json({ error: 'Enter the WordPress site address.' }, 400)
        const bad = unsafeUrl(siteBase(creds.url), allowLocal)
        if (bad) return json({ error: `That address cannot be used: ${bad}.` }, 400)
        const info = { ...(await makeSource(creds, allowLocal).info()), cms: creds.cms ?? 'wordpress' }
        return json({ info, previous: await sourceSummary(db, sourceKey(info.url)) })
      }
      case 'previous': {
        const url = typeof body.url === 'string' ? body.url : ''
        return json({ previous: url ? await sourceSummary(db, sourceKey(url)) : {} })
      }
      case 'start': {
        const info = body.info as WpInfo | undefined
        if (!info?.url || !info.counts) return json({ error: 'Connect first.' }, 400)
        if (info.mode === 'wxr') info.can = { drafts: true, menus: true, redirects: false }
        const job = await createJob(db, info, options(body.options as Record<string, unknown>, info))
        return json({ job }, 200, true)
      }
      case 'step': {
        const job = await loadJob(db, String(body.jobId ?? ''))
        if (!job) return json({ error: 'Import not found.' }, 404)
        if (job.mode === 'wxr') return json({ error: 'This import reads an export file: keep the page open.' }, 400)
        const creds = credsOf(body)
        if (sourceKey(siteBase(creds.url || job.info.url)) !== job.source) return json({ error: 'The site address does not match this import.' }, 400)
        const src = makeSource({ ...creds, cms: creds.cms ?? job.info.cms, url: creds.url || job.info.url }, allowLocal, job.info)
        const before = Number(body.logAfter ?? 0)
        const next = await step(ctx(), job, src)
        return json({ job: next, log: await jobLog(db, job.id, before, 50) }, 200, true)
      }
      case 'ingest': {
        const job = await loadJob(db, String(body.jobId ?? ''))
        if (!job) return json({ error: 'Import not found.' }, 404)
        const batch = body.batch as IngestBatch | undefined
        if (!batch || !Array.isArray(batch.items) || batch.items.length > 200) return json({ error: 'Bad batch.' }, 400)
        const before = Number(body.logAfter ?? 0)
        const next = await ingest(ctx(), job, { ...batch, base: job.info.url })
        return json({ job: next, log: await jobLog(db, job.id, before, 50) }, 200, true)
      }
      case 'cancel': {
        const job = await loadJob(db, String(body.jobId ?? ''))
        if (!job) return json({ error: 'Import not found.' }, 404)
        if (job.status === 'running') { job.status = 'failed'; await saveJob(db, job) }
        return json({ job })
      }
      case 'report': {
        const job = await loadJob(db, String(body.jobId ?? ''))
        if (!job) return json({ error: 'Import not found.' }, 404)
        const log = await jobLog(db, job.id, Number(body.after ?? 0), 100)
        return json({ job, log, more: log.length === 100 })
      }
      case 'jobs': {
        const jobs = await listJobs(db, 20)
        return json({ jobs: jobs.map(j => ({ id: j.id, source: j.source, mode: j.mode, status: j.status, phase: j.phase, counts: j.counts, created_at: j.created_at, name: j.info.name })) })
      }
      case 'theme.get':
        return json({ draft: await loadTheme(db, 'draft'), active: await loadTheme(db, 'active') })
      case 'theme.convert': {
        const creds = credsOf(body)
        if (!creds.url) return json({ error: 'Enter the old site\'s address.' }, 400)
        const src = makeSource(creds, allowLocal)
        let info: { name: string; logo?: string | null; description?: string } = { name: '' }
        try { const i = await src.info(); info = { name: i.name, logo: i.logo, description: i.description } } catch { info = { name: new URL(src.base).hostname } }
        const shot = await screenshot(env, src.base)
        const theme = await convertTheme(db, env, src, info, { screenshot: shot })
        await saveTheme(db, 'draft', theme)
        return json({ draft: theme })
      }
      case 'theme.apply': {
        const draft = await loadTheme(db, 'draft')
        if (!draft) return json({ error: 'There is no new theme to apply.' }, 400)
        await saveTheme(db, 'active', draft)
        await saveTheme(db, 'draft', null)
        return json({ active: draft }, 200, true)
      }
      case 'theme.discard':
        await saveTheme(db, 'draft', null)
        return json({ ok: true })
      case 'theme.off':
        await saveTheme(db, 'active', null)
        return json({ ok: true }, 200, true)
      case 'ai.get': {
        const s = await aiSettings(db)
        return json({ settings: s, ready: aiReady(s, env), hasKey: Boolean(env.AI_API_KEY), hasBinding: Boolean(env.AI) })
      }
      case 'ai.save': {
        const s = body.settings as Record<string, unknown> | undefined
        const saved = await saveAiSettings(db, { provider: s?.provider as never, baseUrl: String(s?.baseUrl ?? ''), model: String(s?.model ?? ''), vision: s?.vision === true })
        return json({ settings: saved, ready: aiReady(saved, env) })
      }
      case 'ai.test': {
        const t0 = Date.now()
        const answer = await aiChat(db, env, [{ role: 'user', content: 'Answer with the JSON {"ok":true} and nothing else.' }], { maxTokens: 20, json: true, timeoutMs: 60_000 })
        return json({ ok: true, ms: Date.now() - t0, answer: answer.slice(0, 200) })
      }
    }
    return json({ error: 'Unknown action' }, 400)
  } catch (e) {
    const msg = e instanceof SourceError ? e.message : (e as Error).message ?? String(e)
    return json({ error: msg.slice(0, 500) }, 400)
  }
}

/** GET /admin/wp-import, POST /admin/wp-import/api, GET /admin/wp-import/theme.zip. Admins only. */
export async function wpImportAdminRoute(request: Request, path: string, db: D1Database, upstream: Fetcher, isAdmin: () => Promise<boolean>, env: WpImportEnv): Promise<Response | null> {
  if (path !== '/admin/wp-import' && !path.startsWith('/admin/wp-import/')) return null
  if (!(await isAdmin())) return request.method === 'GET' ? Response.redirect(new URL(`/auth/login?redirect=${encodeURIComponent(path)}`, request.url).toString(), 302) : json({ error: 'Access denied' }, 403)
  if (!(await wpImportActive(db))) {
    if (request.method !== 'GET') return json({ error: 'Install Site import under Plugins first.' }, 400)
    return Response.redirect(new URL(`/admin/plugins/${WP_IMPORT_PLUGIN_ID}`, request.url).toString(), 302)
  }
  if (path === '/admin/wp-import/api' && request.method === 'POST') return api(request, db, upstream, env)
  if (path === '/admin/wp-import/theme.zip' && request.method === 'GET') {
    const which = new URL(request.url).searchParams.get('which') === 'active' ? 'active' : 'draft'
    const t = await loadTheme(db, which)
    if (!t) return new Response('No theme', { status: 404 })
    return new Response(zip(themeFiles(t)), { headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="bizzcms-theme-${which}.zip"`, 'cache-control': 'no-store' } })
  }
  if (path !== '/admin/wp-import' || request.method !== 'GET') return null
  const frame = await upstream(new Request(new URL('/admin/dashboard', request.url), { headers: request.headers }))
  if (!frame.ok || !frame.headers.get('content-type')?.includes('text/html')) return frame
  return new HTMLRewriter()
    .on('main > div.grow', { element: el => { el.setInnerContent(PAGE, { html: true }) } })
    .on('title', { element: el => { el.setInnerContent('Site import - BizzCMS') } })
    .transform(new Response(frame.body, frame))
}

const PAGE = `<div class="bzw">
<div class="mb-6"><h1 class="text-2xl/8 font-semibold text-zinc-950 dark:text-white">Site import</h1>
<p class="mt-1 text-sm/6 text-zinc-500 dark:text-zinc-400">Move a site here from WordPress, Drupal, Joomla, Ghost, Webflow, Umbraco, Squarespace or any other website: posts, pages, categories, tags, images, SEO, menus and redirects. Then convert its theme.</p></div>
<nav class="bzw-tabs" role="tablist"><button data-tab="import" class="on">Import</button><button data-tab="theme">Theme</button><button data-tab="ai">AI</button><button data-tab="history">Past imports</button></nav>

<section data-pane="import">
 <div class="bzw-steps"><span data-s="1" class="on">1 Connect</span><span data-s="2">2 Check</span><span data-s="3">3 Import</span><span data-s="4">4 Report</span></div>
 <div data-step="1" class="bzw-card">
  <label>The old site runs on<select id="w-cms">
   <option value="wordpress">WordPress</option><option value="drupal">Drupal</option><option value="joomla">Joomla</option><option value="ghost">Ghost</option><option value="webflow">Webflow</option><option value="umbraco">Umbraco</option><option value="squarespace">Squarespace</option><option value="website">Something else (any website)</option>
  </select></label>
  <div class="bzw-radio" id="w-srcpick"><label><input type="radio" name="src" value="site" checked> From the live site</label><label><input type="radio" name="src" value="file"> From an export file (.xml)</label></div>
  <div data-src="site">
   <label>Site address<input id="w-url" placeholder="https://example.com" autocomplete="off"></label>
   <details open id="w-conn"><summary>Connection</summary>
    <p class="bzw-help" id="w-help"></p>
    <label data-f="key"><span id="w-keyl">Connection key</span><input id="w-key" autocomplete="off" placeholder="bzm_…"></label>
    <div class="bzw-row" data-f="user"><label>User name<input id="w-user" autocomplete="off"></label><label>Application password<input id="w-pass" type="password" autocomplete="new-password"></label></div>
    <label data-f="token"><span id="w-tokenl">API token</span><input id="w-token" type="password" autocomplete="new-password"></label>
   </details>
  </div>
  <div data-src="file" hidden>
   <p class="bzw-help">In WordPress: Tools › Export › All content. Images are downloaded from the old site, so keep it online until the import is done. The file is read in this browser and sent in batches.</p>
   <label>Export file<input id="w-file" type="file" accept=".xml,text/xml"></label>
  </div>
  <div class="bzw-actions"><button class="bzw-btn" id="w-connect">Connect</button><span class="bzw-msg" id="w-msg1" role="status"></span></div>
 </div>
 <div data-step="2" class="bzw-card" hidden>
  <h2 id="w-site"></h2><p class="bzw-help" id="w-siteinfo"></p>
  <table class="bzw-table"><thead><tr><th>What</th><th>Found</th></tr></thead><tbody id="w-counts"></tbody></table>
  <div id="w-prev" class="bzw-note" hidden></div>
  <fieldset class="bzw-opts"><legend>Options</legend>
   <label><input type="checkbox" id="o-keep" checked> Keep the old addresses (with the converted theme the site answers on the same links; best for SEO). Off: posts move to /blog/… and the old links redirect.</label>
   <label><input type="checkbox" id="o-media" checked> Images and files (downloaded into the media library, with source, author and licence)</label>
   <label><input type="checkbox" id="o-drafts"> Drafts, scheduled and private items (imported as drafts)</label>
   <label><input type="checkbox" id="o-menus"> Menus</label>
   <label><input type="checkbox" id="o-redirects" checked> Redirects (from the old site's redirect plugin, and for every address that changes)</label>
   <label id="o-sync-l" hidden><input type="checkbox" id="o-sync" checked> Update items changed in WordPress since the last import (items you edited here are kept)</label>
   <label>Posts go to <select id="o-section"><option value="blog">Blog</option><option value="news">News</option></select></label>
  </fieldset>
  <div class="bzw-actions"><button class="bzw-btn-light" id="w-back">Back</button><button class="bzw-btn" id="w-start">Start import</button><span class="bzw-msg" id="w-msg2" role="status"></span></div>
 </div>
 <div data-step="3" class="bzw-card" hidden>
  <h2>Importing <span id="w-run-site"></span></h2><p class="bzw-help">Keep this page open. It imports a small batch at a time; you can pause and continue.</p>
  <div id="w-bars"></div>
  <p class="bzw-now" id="w-now"></p>
  <div class="bzw-actions"><button class="bzw-btn-light" id="w-pause">Pause</button><button class="bzw-btn-light" id="w-stop">Stop</button></div>
  <ul class="bzw-log" id="w-log"></ul>
 </div>
 <div data-step="4" class="bzw-card" hidden>
  <h2 id="w-done-title">Import finished</h2>
  <div class="bzw-stats" id="w-stats"></div>
  <div class="bzw-actions"><a class="bzw-btn-light" href="/admin/content">Open content</a><a class="bzw-btn-light" href="/admin/menus">Menus</a><a class="bzw-btn-light" href="/admin/seo?tab=redirects">Redirects</a><button class="bzw-btn" id="w-to-theme">Convert the theme</button><button class="bzw-btn-light" id="w-again">New import</button></div>
  <h3>Report</h3><div class="bzw-filter"><label><input type="checkbox" id="r-warn" checked> Warnings</label><label><input type="checkbox" id="r-info" checked> Notes</label></div>
  <table class="bzw-table"><thead><tr><th>Type</th><th>Item</th><th>Message</th></tr></thead><tbody id="w-report"></tbody></table>
  <button class="bzw-btn-light" id="w-more" hidden>Load more</button>
 </div>
</section>

<section data-pane="theme" hidden>
 <div class="bzw-card">
  <h2>Theme</h2>
  <p class="bzw-help">Reads the old site's pages and makes a BizzCMS theme with the same colours, fonts, logo, header, menu and footer. With AI set up (AI tab) it also copies the layout. Nothing changes for visitors until you apply it. Applying a theme makes BizzCMS draw the public pages, menus and old addresses.</p>
  <label>Old site address<input id="t-url" placeholder="https://example.com"></label>
  <div class="bzw-actions"><button class="bzw-btn" id="t-convert">Convert the theme</button><span class="bzw-msg" id="t-msg" role="status"></span></div>
 </div>
 <div class="bzw-card" id="t-draft" hidden></div>
 <div class="bzw-card" id="t-active" hidden></div>
</section>

<section data-pane="ai" hidden>
 <div class="bzw-card">
  <h2>AI for the theme convert</h2>
  <p class="bzw-help">Any OpenAI-compatible service (OpenAI, Anthropic, OpenRouter, Mistral, Groq, a local model on this computer …) or Cloudflare Workers AI. The API key is never stored here: set it as the Worker secret <code>AI_API_KEY</code>. A local model at http://localhost needs no key. Without AI the theme is made from the old site's colours, fonts and menu.</p>
  <label>Provider<select id="a-provider"><option value="none">Off</option><option value="openai">OpenAI-compatible API</option><option value="workers-ai">Cloudflare Workers AI</option></select></label>
  <label data-a="openai">API address<input id="a-base" placeholder="https://api.openai.com/v1"></label>
  <label>Model<input id="a-model" placeholder="gpt-4.1-mini, claude-sonnet-5-5, @cf/meta/llama-3.3-70b-instruct-fp8-fast …"></label>
  <label class="bzw-inline"><input type="checkbox" id="a-vision"> The model can read images (a screenshot of the old site is sent when Browser Rendering is set up)</label>
  <p class="bzw-note" id="a-state"></p>
  <div class="bzw-actions"><button class="bzw-btn" id="a-save">Save</button><button class="bzw-btn-light" id="a-test">Test</button><span class="bzw-msg" id="a-msg" role="status"></span></div>
 </div>
</section>

<section data-pane="history" hidden>
 <div class="bzw-card"><h2>Past imports</h2><table class="bzw-table"><thead><tr><th>When</th><th>Site</th><th>Source</th><th>Status</th><th>New</th><th>Updated</th><th>Kept</th><th>Errors</th><th></th></tr></thead><tbody id="h-rows"></tbody></table></div>
</section>
</div>
<style>
.bzw [hidden]{display:none!important}.bzw{max-width:980px}.bzw-tabs{display:flex;gap:4px;border-bottom:1px solid rgb(0 0 0/.1);margin-bottom:20px}.bzw-tabs button{padding:8px 14px;font-size:14px;border-bottom:2px solid transparent;color:#71717a}.bzw-tabs button.on{border-color:#09090b;color:#09090b;font-weight:600}
.dark .bzw-tabs button.on{border-color:#fff;color:#fff}
.bzw-card{border:1px solid rgb(0 0 0/.1);border-radius:12px;padding:20px;margin-bottom:16px;background:#fff;display:grid;gap:14px}.dark .bzw-card{background:#18181b;border-color:rgb(255 255 255/.1)}
.bzw h2{font-size:18px;font-weight:600}.bzw h3{font-size:15px;font-weight:600;margin-top:8px}
.bzw label{display:grid;gap:4px;font-size:14px}.bzw label.bzw-inline,.bzw-opts label,.bzw-radio label,.bzw-filter label{display:flex;gap:8px;align-items:flex-start}
.bzw input:not([type=checkbox]):not([type=radio]),.bzw select{border:1px solid rgb(0 0 0/.2);border-radius:8px;padding:8px 10px;font-size:14px;background:transparent}
.bzw-row{display:grid;grid-template-columns:1fr 1fr;gap:12px}.bzw-radio{display:flex;gap:20px}.bzw-help{font-size:13px;color:#71717a}.bzw details{display:grid;gap:10px}.bzw summary{cursor:pointer;font-size:14px;font-weight:500}
.bzw-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.bzw-btn{background:#09090b;color:#fff;border-radius:8px;padding:8px 14px;font-weight:600;font-size:14px}.dark .bzw-btn{background:#fff;color:#09090b}.bzw-btn-light{border:1px solid rgb(0 0 0/.2);border-radius:8px;padding:8px 14px;font-size:14px}
.bzw-btn[disabled]{opacity:.5}.bzw-msg{font-size:14px;color:#71717a}.bzw-msg.err{color:#b91c1c}
.bzw-steps{display:flex;gap:8px;margin-bottom:12px;font-size:13px}.bzw-steps span{padding:4px 10px;border-radius:999px;background:rgb(0 0 0/.05);color:#71717a}.bzw .bzw-steps span.on{background:#09090b;color:#fff}
.bzw-table{width:100%;font-size:14px;border-collapse:collapse}.bzw-table th,.bzw-table td{text-align:left;padding:6px 8px;border-bottom:1px solid rgb(0 0 0/.08);vertical-align:top}.bzw-table th{font-weight:600;color:#71717a;font-size:12px;text-transform:uppercase}
.bzw-note{font-size:14px;background:rgb(59 130 246/.08);border-radius:8px;padding:10px 12px}.bzw-opts{display:grid;gap:8px;border:0;padding:0}.bzw-opts legend{font-weight:600;font-size:14px;margin-bottom:6px}
.bzw-bar{display:grid;grid-template-columns:120px 1fr 90px;gap:10px;align-items:center;font-size:14px}.bzw-bar i{display:block;height:8px;border-radius:4px;background:rgb(0 0 0/.08);overflow:hidden}.bzw-bar i b{display:block;height:100%;background:#16a34a;width:0;transition:width .3s}
.bzw-now{font-size:14px;color:#71717a}.bzw-log{font-size:13px;max-height:220px;overflow:auto;display:grid;gap:2px}.bzw-log .error{color:#b91c1c}.bzw-log .warn{color:#a16207}
.bzw-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}.bzw-stats div{border:1px solid rgb(0 0 0/.08);border-radius:10px;padding:10px}.bzw-stats b{display:block;font-size:22px}.bzw-stats span{font-size:12px;color:#71717a}
.bzw-sw{display:flex;flex-wrap:wrap;gap:8px}.bzw-sw span{display:flex;align-items:center;gap:6px;font-size:12px}.bzw-sw i{width:22px;height:22px;border-radius:6px;border:1px solid rgb(0 0 0/.15)}
.bzw-filter{display:flex;gap:16px;font-size:14px}.lvl-error{color:#b91c1c;font-weight:600}.lvl-warn{color:#a16207}
</style>
<script>${CLIENT_JS()}</script>`

function CLIENT_JS(): string {
  return `(function(){
var $=function(s){return document.querySelector(s)},$$=function(s){return Array.prototype.slice.call(document.querySelectorAll(s))};
function e(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return'&#'+c.charCodeAt(0)+';'})}
function call(action,data){return fetch('/admin/wp-import/api',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({action:action},data||{}))}).then(function(r){return r.json().then(function(j){if(!r.ok||j.error)throw new Error(j.error||('HTTP '+r.status));return j})})}
function msg(id,t,err){var m=$(id);m.textContent=t||'';m.className='bzw-msg'+(err?' err':'')}
var LABEL={category:'Categories',post_tag:'Tags',attachment:'Images and files',page:'Pages',post:'Posts',menus:'Menus',redirects:'Redirects',links:'Links and translations'};
var state={creds:null,info:null,wxr:null,job:null,paused:false,logAfter:0,reportAfter:0};
// Tabs
$$('.bzw-tabs button').forEach(function(b){b.onclick=function(){$$('.bzw-tabs button').forEach(function(x){x.classList.toggle('on',x===b)});$$('[data-pane]').forEach(function(p){p.hidden=p.dataset.pane!==b.dataset.tab});if(b.dataset.tab==='theme')loadTheme();if(b.dataset.tab==='ai')loadAi();if(b.dataset.tab==='history')loadJobs()}});
function tab(name){$('.bzw-tabs [data-tab="'+name+'"]').click()}
function show(n){$$('[data-step]').forEach(function(s){s.hidden=s.dataset.step!=String(n)});$$('.bzw-steps span').forEach(function(s){s.classList.toggle('on',s.dataset.s==String(n))})}
$$('input[name=src]').forEach(function(r){r.onchange=function(){$$('[data-src]').forEach(function(d){d.hidden=d.dataset.src!==document.querySelector('input[name=src]:checked').value})}});
function creds(){return{cms:$('#w-cms').value,url:$('#w-url').value.trim(),key:$('#w-key').value.trim(),user:$('#w-user').value.trim(),password:$('#w-pass').value,token:$('#w-token').value.trim()}}
// What each system asks for. Nothing typed here is stored: keys and tokens travel with each batch only.
var CMS={
 wordpress:{f:['key','user'],file:1,key:'Connection key',help:'Best: install the free <b>BizzCMS Migrator</b> plugin on the WordPress site and paste its connection key (Tools › Move to BizzCMS). Or use a WordPress user name and an application password (Users › Profile). Without either, published posts and pages are read from the public API.'},
 drupal:{f:['key'],key:'Connection key (optional)',help:'Published content is read through the JSON:API of Drupal (switch on the core <b>JSON:API</b> module). For drafts, menus, redirects and translations install the <b>BizzCMS Migrator</b> module and paste its key (Configuration › Web services › Move to BizzCMS).'},
 joomla:{f:['token'],token:'Joomla API token',help:'In Joomla 4 or 5 open your Super User profile › <b>Joomla API Token</b> tab and copy the token. The plugins “API Authentication - Web Services Joomla Token” and “User - Joomla API Token” must be on.'},
 ghost:{f:['key'],key:'Content API key',help:'In Ghost: Settings › Integrations › <b>Add custom integration</b>, then copy the Content API key. Published posts, pages, tags and navigation are read.'},
 webflow:{f:['token'],token:'Site API token',help:'In Webflow: Site settings › Apps &amp; integrations › <b>API access</b> › Generate API token, with read access to Sites, Pages, CMS and Assets.'},
 umbraco:{f:['key'],key:'Delivery API key (if set)',help:'Umbraco 13 or newer: switch on the <b>Content Delivery API</b> in appsettings.json (Umbraco:CMS:DeliveryApi:Enabled). Paste its API key if public access is off.'},
 squarespace:{f:[],file:1,help:'Best: in Squarespace open Settings › Import &amp; export › <b>Export</b> (WordPress format) and choose “From an export file” above. From the live site, pages are read as visitors see them.'},
 website:{f:[],help:'Pages are read as visitors see them, using the site map (sitemap.xml) or the links from the home page. Works for Wix, Blogger, Weebly and any other site. Drafts and menus behind a login cannot be read.'}
};
function cmsUi(){var c=CMS[$('#w-cms').value]||CMS.wordpress;
 $('#w-srcpick').hidden=!c.file;if(!c.file)document.querySelector('input[name=src][value=site]').checked=true;
 document.querySelectorAll('[data-src]').forEach(function(el){el.hidden=el.getAttribute('data-src')!==(document.querySelector('input[name=src]:checked').value)});
 $('#w-help').innerHTML=c.help;$('#w-conn').hidden=!c.f.length&&!c.help;
 document.querySelectorAll('[data-f]').forEach(function(el){el.hidden=c.f.indexOf(el.getAttribute('data-f'))<0});
 if(c.key)$('#w-keyl').textContent=c.key;if(c.token)$('#w-tokenl').textContent=c.token;$('#w-key').placeholder=$('#w-cms').value==='wordpress'||$('#w-cms').value==='drupal'?'bzm_…':''}
$('#w-cms').onchange=cmsUi;cmsUi();

// ---------- export file (WXR) reader ----------
function txt(el,tag){var x=el.getElementsByTagName(tag)[0];return x?x.textContent:''}
function pathOf(link,base){try{var u=new URL(link,base),b=new URL(base);if(u.host.replace(/^www\\./,'')!==b.host.replace(/^www\\./,''))return null;var p=u.pathname,root=b.pathname.replace(/\\/$/,'');if(root&&p.indexOf(root)===0)p=p.slice(root.length)||'/';return p||'/'}catch(x){return null}}
function gmt(s){return s&&s!=='0000-00-00 00:00:00'?s.replace(' ','T')+'Z':null}
function seoVars(s,title,site){if(!s)return null;return s.replace(/%%title%%/g,title).replace(/%%sitename%%/g,site).replace(/%%sep%%/g,'-').replace(/%%page%%|%%primary_category%%|%%excerpt%%/g,'').replace(/%title%/g,title).replace(/%sitename%/g,site).replace(/%sep%/g,'-').replace(/%%?[a-z_]+%%?/g,'').replace(/\\s+/g,' ').replace(/\\s+-\\s*$/,'').trim()||null}
function readWxr(text){
 var doc=new DOMParser().parseFromString(text,'text/xml');
 if(doc.getElementsByTagName('parsererror').length)throw new Error('The file is not a WordPress export (XML could not be read).');
 var ch=doc.getElementsByTagName('channel')[0];if(!ch||!doc.getElementsByTagName('wp:wxr_version').length)throw new Error('The file is not a WordPress export.');
 var site=txt(ch,'title'),base=(txt(ch,'wp:base_blog_url')||txt(ch,'link')).replace(/\\/?$/,'/');
 var cats=[],tags=[],catBySlug={},tagBySlug={},menusById={},menuBySlug={};
 Array.prototype.forEach.call(ch.getElementsByTagName('wp:category'),function(c){var t={id:+txt(c,'wp:term_id'),taxonomy:'category',name:txt(c,'wp:cat_name'),slug:txt(c,'wp:category_nicename'),description:txt(c,'wp:category_description'),parentSlug:txt(c,'wp:category_parent'),path:null,count:1};cats.push(t);catBySlug[t.slug]=t});
 cats.forEach(function(c){c.parent=c.parentSlug&&catBySlug[c.parentSlug]?catBySlug[c.parentSlug].id:0;var chain=[c.slug],p=c;while(p.parentSlug&&catBySlug[p.parentSlug]){p=catBySlug[p.parentSlug];chain.unshift(p.slug)}c.path='/category/'+chain.join('/')+'/';delete c.parentSlug});
 Array.prototype.forEach.call(ch.getElementsByTagName('wp:tag'),function(t){var x={id:+txt(t,'wp:term_id'),taxonomy:'post_tag',name:txt(t,'wp:tag_name'),slug:txt(t,'wp:tag_slug'),path:'/tag/'+txt(t,'wp:tag_slug')+'/',count:1};tags.push(x);tagBySlug[x.slug]=x});
 Array.prototype.forEach.call(ch.getElementsByTagName('wp:term'),function(t){if(txt(t,'wp:term_taxonomy')==='nav_menu'){var m={id:+txt(t,'wp:term_id'),name:txt(t,'wp:term_name'),slug:txt(t,'wp:term_slug'),locations:[],items:[]};menusById[m.id]=m;menuBySlug[m.slug]=m}});
 var media=[],pages=[],posts=[],menuItems=[],attById={},titleById={},authors={};
 Array.prototype.forEach.call(ch.getElementsByTagName('wp:author'),function(a){authors[txt(a,'wp:author_login')]={name:txt(a,'wp:author_display_name')||txt(a,'wp:author_login'),slug:txt(a,'wp:author_login')}});
 Array.prototype.forEach.call(ch.getElementsByTagName('item'),function(it){
  var type=txt(it,'wp:post_type'),id=+txt(it,'wp:post_id'),meta={};
  Array.prototype.forEach.call(it.getElementsByTagName('wp:postmeta'),function(m){meta[txt(m,'wp:meta_key')]=txt(m,'wp:meta_value')});
  var title=txt(it,'title'),link=txt(it,'link');titleById[id]=title;
  if(type==='attachment'){var a={id:id,type:'attachment',url:txt(it,'wp:attachment_url'),title:title,alt:meta._wp_attachment_image_alt||'',caption:txt(it,'excerpt:encoded'),credit:(authors[txt(it,'dc:creator')]||{}).name||null,license:null,link:link,path:pathOf(link,base),date:gmt(txt(it,'wp:post_date_gmt'))};media.push(a);attById[id]=a;return}
  if(type==='nav_menu_item'){var menuSlug=null;Array.prototype.forEach.call(it.getElementsByTagName('category'),function(c){if(c.getAttribute('domain')==='nav_menu')menuSlug=c.getAttribute('nicename')});menuItems.push({menu:menuSlug,id:id,title:title,url:meta._menu_item_url||'',parent:+(meta._menu_item_menu_item_parent||0),order:+txt(it,'wp:menu_order'),objectType:meta._menu_item_object||'',objectId:+(meta._menu_item_object_id||0),kind:meta._menu_item_type||'',target:meta._menu_item_target||''});return}
  if(type!=='post'&&type!=='page')return;
  var c=[],t=[];Array.prototype.forEach.call(it.getElementsByTagName('category'),function(x){var d=x.getAttribute('domain'),n=x.getAttribute('nicename');if(d==='category'&&catBySlug[n])c.push(catBySlug[n].id);if(d==='post_tag'&&tagBySlug[n])t.push(tagBySlug[n].id)});
  var thumb=+(meta._thumbnail_id||0);
  var item={id:id,type:type,status:txt(it,'wp:status'),slug:txt(it,'wp:post_name'),link:link,path:pathOf(link,base)||('/'+txt(it,'wp:post_name')+'/'),title:title,html:txt(it,'content:encoded'),raw:true,excerpt:txt(it,'excerpt:encoded'),
   date:gmt(txt(it,'wp:post_date_gmt')),modified:gmt(txt(it,'wp:post_modified_gmt'))||gmt(txt(it,'wp:post_date_gmt')),parent:+txt(it,'wp:post_parent'),order:+txt(it,'wp:menu_order'),author:authors[txt(it,'dc:creator')]||null,categories:c,tags:t,
   featured:thumb?{id:thumb,url:null,alt:''}:null,seo:{title:seoVars(meta._yoast_wpseo_title||meta.rank_math_title,title,site),description:seoVars(meta._yoast_wpseo_metadesc||meta.rank_math_description,title,site),focus:meta._yoast_wpseo_focuskw||meta.rank_math_focus_keyword||null,noindex:meta['_yoast_wpseo_meta-robots-noindex']==='1'||/noindex/.test(meta.rank_math_robots||''),canonical:meta._yoast_wpseo_canonical||meta.rank_math_canonical_url||null},sticky:false};
  if(!item.path||item.path.indexOf('?')>=0||/^\\/\\?p=/.test(item.path))item.path='/'+(item.slug||id)+'/';
  (type==='post'?posts:pages).push(item)});
 posts.concat(pages).forEach(function(p){if(p.featured&&attById[p.featured.id]){p.featured.url=attById[p.featured.id].url;p.featured.alt=attById[p.featured.id].alt}});
 var typeMap={page:'page',post:'post',category:'category',post_tag:'post_tag'};
 menuItems.forEach(function(i){var m=menuBySlug[i.menu];if(!m)return;var url=i.url;if(i.kind==='post_type'||i.kind==='taxonomy'){var obj=(i.objectType==='page'?pages:i.objectType==='post'?posts:[]).filter(function(p){return p.id===i.objectId})[0];if(obj)url=obj.link;if(i.objectType==='category'){var cc=cats.filter(function(x){return x.id===i.objectId})[0];if(cc)url=base.replace(/\\/$/,'')+cc.path}}
  m.items.push({id:i.id,title:i.title||titleById[i.objectId]||'',url:url,path:pathOf(url,base),parent:i.parent,order:i.order,objectType:typeMap[i.objectType]||'',objectId:i.objectId,target:i.target})});
 var menus=Object.keys(menusById).map(function(k){var m=menusById[k];if(!m.locations.length&&/main|primary|header|top/i.test(m.name+m.slug))m.locations=['primary'];if(/footer/i.test(m.name+m.slug))m.locations=['footer'];return m}).filter(function(m){return m.items.length});
 var counts={category:cats.length,post_tag:tags.length,attachment:media.length,page:pages.length,post:posts.length,menu:menus.length};
 var info={mode:'wxr',name:site,description:txt(ch,'description'),url:base,language:txt(ch,'language'),counts:counts,seo:null,multilingual:null,can:{drafts:true,menus:true,redirects:false}};
 return{info:info,data:{category:cats,post_tag:tags,attachment:media,page:pages,post:posts,menus:menus}};
}

// ---------- 1 connect ----------
$('#w-connect').onclick=function(){
 var file=document.querySelector('input[name=src]:checked').value==='file';msg('#w-msg1','Connecting…');this.disabled=true;var btn=this;
 var done=function(){btn.disabled=false};
 if(file){var f=$('#w-file').files[0];if(!f){msg('#w-msg1','Choose the export file.',true);return done()}
  f.text().then(function(t){var w=readWxr(t);w.info.cms=$('#w-cms').value;state.wxr=w;state.info=w.info;state.creds={url:w.info.url};return call('previous',{url:w.info.url})}).then(function(r){preview(r.previous);msg('#w-msg1','');done()}).catch(function(x){msg('#w-msg1',x.message,true);done()});return}
 state.wxr=null;state.creds=creds();call('connect',{creds:state.creds}).then(function(r){state.info=r.info;preview(r.previous);msg('#w-msg1','');done()}).catch(function(x){msg('#w-msg1',x.message,true);done()})};
function preview(prev){
 var i=state.info;$('#w-site').textContent=i.name||i.url;
 var how=i.mode==='companion'?'BizzCMS Migrator':i.mode==='wxr'?'export file':i.mode==='crawl'?'public pages':(i.cms&&i.cms!=='wordpress')?'its own API':(i.can.drafts?'REST API with application password':'public REST API (published content only)');
 $('#w-siteinfo').textContent=i.url+' · read through: '+how+(i.seo?' · SEO plugin: '+i.seo:'')+(i.multilingual?' · languages: '+i.multilingual.plugin+(i.multilingual.languages&&i.multilingual.languages.length?' ('+i.multilingual.languages.join(', ')+')':''):'');
 var rows=[['Posts','post'],['Pages','page'],['Images and files','attachment'],['Categories','category'],['Tags','post_tag'],['Menus','menu'],['Redirects','redirect']];
 $('#w-counts').innerHTML=rows.filter(function(r){return i.counts[r[1]]!=null}).map(function(r){return'<tr><td>'+r[0]+'</td><td>'+e(i.counts[r[1]])+'</td></tr>'}).join('');
 var had=prev&&(prev.post||prev.page);$('#w-prev').hidden=!had;
 if(had)$('#w-prev').textContent='This site was imported before: '+(prev.post||0)+' posts, '+(prev.page||0)+' pages, '+(prev.file||0)+' files. Running again adds what is new; with the box below it also updates what changed. Items you edited here are never overwritten.';
 $('#o-sync-l').hidden=!had;$('#o-drafts').checked=i.can.drafts;$('#o-drafts').disabled=!i.can.drafts;$('#o-menus').checked=i.can.menus;$('#o-menus').disabled=!i.can.menus;
 show(2)}
$('#w-back').onclick=function(){show(1)};

// ---------- 3 run ----------
var ORDER=['category','post_tag','attachment','page','post','menus','redirects','links'];
function bars(job){$('#w-bars').innerHTML=ORDER.filter(function(p){return!(p==='attachment'&&!job.options.media)&&!(p==='menus'&&!job.options.menus)&&!(p==='redirects'&&!job.options.redirects)}).map(function(p){
 var total=job.totals[p]||0,done=job.done[p]||0,idx=ORDER.indexOf(p),cur=ORDER.indexOf(job.phase),pct=job.phase==='done'||idx<cur?100:idx===cur&&total?Math.min(99,Math.round(done*100/total)):0;
 return'<div class="bzw-bar"><span>'+LABEL[p]+'</span><i><b style="width:'+pct+'%"></b></i><span>'+(total?Math.min(done,total)+' / '+total:(pct===100?'done':''))+'</span></div>'}).join('')}
function addLog(lines){var ul=$('#w-log');(lines||[]).forEach(function(l){state.logAfter=Math.max(state.logAfter,l.id);var li=document.createElement('li');li.className=l.level;li.textContent=(l.title?l.title+': ':'')+l.message;ul.insertBefore(li,ul.firstChild)})}
function startRun(){
 var o={keepUrls:$('#o-keep').checked,media:$('#o-media').checked,drafts:$('#o-drafts').checked,menus:$('#o-menus').checked,redirects:$('#o-redirects').checked,section:$('#o-section').value,sync:!$('#o-sync-l').hidden&&$('#o-sync').checked};
 msg('#w-msg2','Starting…');
 call('start',{info:state.info,options:o}).then(function(r){state.job=r.job;state.paused=false;state.logAfter=0;$('#w-log').innerHTML='';$('#w-run-site').textContent=state.info.name||state.info.url;show(3);bars(r.job);msg('#w-msg2','');state.wxr?runFile():loop()}).catch(function(x){msg('#w-msg2',x.message,true)})}
$('#w-start').onclick=startRun;
function now(job){var p=job.phase;$('#w-now').textContent=p==='done'?'Done.':'Working on: '+(LABEL[p]||p)+'…'}
function loop(){
 if(state.paused)return;
 var job=state.job;if(job.status!=='running'){return finish()}
 now(job);
 call('step',{jobId:job.id,creds:state.creds,logAfter:state.logAfter}).then(function(r){state.job=r.job;bars(r.job);addLog(r.log);setTimeout(loop,50)}).catch(function(x){addLog([{id:state.logAfter,level:'error',message:x.message+' – retrying in 5 s'}]);setTimeout(loop,5000)})}
var SIZE={category:100,post_tag:100,attachment:5,page:10,post:10,menus:50};
function runFile(){
 var d=state.wxr.data,job=state.job,queue=[];
 ['category','post_tag'].concat(job.options.media?['attachment']:[]).concat(['page','post']).concat(job.options.menus?['menus']:[]).forEach(function(p){var list=d[p]||[];for(var i=0;i<list.length;i+=SIZE[p])queue.push({phase:p,items:list.slice(i,i+SIZE[p])})});
 queue.push({phase:'links',items:[]});
 state.queue=queue;state.qi=0;state.job.totals={category:d.category.length,post_tag:d.post_tag.length,attachment:job.options.media?d.attachment.length:0,page:d.page.length,post:d.post.length,menus:d.menus.length};
 nextBatch()}
function nextBatch(){
 if(state.paused)return;
 var b=state.queue[state.qi];if(!b){return finish()}
 var totals=state.job.totals;now({phase:b.phase});
 call('ingest',{jobId:state.job.id,batch:b,logAfter:state.logAfter}).then(function(r){r.job.totals=Object.assign(r.job.totals||{},totals);state.job=r.job;bars(r.job);addLog(r.log);state.qi++;setTimeout(nextBatch,50)}).catch(function(x){addLog([{id:state.logAfter,level:'error',message:x.message+' – retrying in 5 s'}]);setTimeout(nextBatch,5000)})}
$('#w-pause').onclick=function(){state.paused=!state.paused;this.textContent=state.paused?'Continue':'Pause';if(!state.paused)(state.wxr?nextBatch:loop)()};
$('#w-stop').onclick=function(){if(!confirm('Stop this import? What is imported stays; you can run it again later.'))return;state.paused=true;call('cancel',{jobId:state.job.id}).then(function(r){state.job=r.job;finish()})};

// ---------- 4 report ----------
function finish(){show(4);var c=state.job.counts;$('#w-done-title').textContent=state.job.status==='done'?'Import finished':'Import stopped';
 var cells=[['created','New'],['updated','Updated'],['unchanged','Already here'],['kept','Kept your edit'],['skipped','Skipped'],['files','Files'],['redirects','Redirects'],['errors','Errors']];
 $('#w-stats').innerHTML=cells.map(function(x){return'<div><b>'+e(c[x[0]]||0)+'</b><span>'+x[1]+'</span></div>'}).join('');
 $('#t-url').value=state.info.url;state.reportAfter=0;$('#w-report').innerHTML='';report()}
function report(){call('report',{jobId:state.job.id,after:state.reportAfter}).then(function(r){
 r.log.forEach(function(l){state.reportAfter=l.id;var tr=document.createElement('tr');tr.dataset.level=l.level;tr.innerHTML='<td class="lvl-'+e(l.level)+'">'+(l.level==='error'?'Error':l.level==='warn'?'Warning':'Note')+'</td><td>'+e(l.title||l.kind||'')+'</td><td>'+e(l.message)+'</td>';$('#w-report').appendChild(tr)});
 $('#w-more').hidden=!r.more;filter()})}
function filter(){$$('#w-report tr').forEach(function(tr){var l=tr.dataset.level;tr.hidden=(l==='warn'&&!$('#r-warn').checked)||(l==='info'&&!$('#r-info').checked)})}
$('#r-warn').onchange=filter;$('#r-info').onchange=filter;$('#w-more').onclick=report;
$('#w-again').onclick=function(){show(1)};$('#w-to-theme').onclick=function(){tab('theme')};

// ---------- theme ----------
function swatches(t){var k=t.tokens;return'<div class="bzw-sw">'+['bg','text','primary','accent','headerBg','footerBg'].map(function(n){return'<span><i style="background:'+e(k[n])+'"></i>'+n+'</span>'}).join('')+'</div><p class="bzw-help">Fonts: '+e(k.fontBody)+' / '+e(k.fontHeading)+'</p>'}
function loadTheme(){call('theme.get').then(function(r){
 var d=$('#t-draft'),a=$('#t-active');d.hidden=!r.draft;a.hidden=!r.active;
 if(r.draft)d.innerHTML='<h2>New theme (not live)</h2><p class="bzw-help">'+e(r.draft.name)+(r.draft.ai?' · made with AI ('+e(r.draft.model||'')+')':' · made from colours, fonts and menu')+'</p>'+swatches(r.draft)+(r.draft.notes&&r.draft.notes.length?'<ul class="bzw-help">'+r.draft.notes.map(function(n){return'<li>'+e(n)+'</li>'}).join('')+'</ul>':'')+'<div class="bzw-actions"><a class="bzw-btn-light" href="/?bizz-theme=preview" target="_blank" rel="noopener">Preview</a><button class="bzw-btn" id="t-apply">Apply to the site</button><a class="bzw-btn-light" href="/admin/wp-import/theme.zip">Download files</a><button class="bzw-btn-light" id="t-discard">Discard</button></div>';
 if(r.active)a.innerHTML='<h2>Theme in use</h2><p class="bzw-help">'+e(r.active.name)+'. BizzCMS draws the public pages with it.</p>'+swatches(r.active)+'<div class="bzw-actions"><a class="bzw-btn-light" href="/admin/wp-import/theme.zip?which=active">Download files</a><button class="bzw-btn-light" id="t-off">Stop using it</button></div>';
 var ap=$('#t-apply');if(ap)ap.onclick=function(){if(!confirm('Apply this theme? Visitors see it at once.'))return;call('theme.apply').then(loadTheme).catch(function(x){msg('#t-msg',x.message,true)})};
 var di=$('#t-discard');if(di)di.onclick=function(){call('theme.discard').then(loadTheme)};
 var of=$('#t-off');if(of)of.onclick=function(){if(!confirm('Stop using this theme? The site goes back to its built-in pages.'))return;call('theme.off').then(loadTheme)}}).catch(function(x){msg('#t-msg',x.message,true)})}
$('#t-convert').onclick=function(){var u=$('#t-url').value.trim();if(!u){msg('#t-msg','Enter the old site address.',true);return}
 var c=state.creds&&state.creds.url&&!state.wxr?Object.assign({},state.creds,{url:u}):{url:u};var b=this;b.disabled=true;msg('#t-msg','Reading the old site and building the theme… (with AI this can take a minute)');
 call('theme.convert',{creds:c}).then(function(){msg('#t-msg','Done. Check it with Preview.');b.disabled=false;loadTheme()}).catch(function(x){msg('#t-msg',x.message,true);b.disabled=false})};

// ---------- AI ----------
function aiState(r){var s=r.ready;$('#a-state').textContent=s.ok?'Ready.':'Not ready: '+s.why+(r.hasKey?'':' (no AI_API_KEY secret set)')}
function loadAi(){call('ai.get').then(function(r){var s=r.settings;$('#a-provider').value=s.provider;$('#a-base').value=s.baseUrl;$('#a-model').value=s.model;$('#a-vision').checked=s.vision;toggleAi();aiState(r)})}
function toggleAi(){$('[data-a=openai]').hidden=$('#a-provider').value!=='openai'}
$('#a-provider').onchange=toggleAi;
$('#a-save').onclick=function(){call('ai.save',{settings:{provider:$('#a-provider').value,baseUrl:$('#a-base').value,model:$('#a-model').value,vision:$('#a-vision').checked}}).then(function(r){msg('#a-msg','Saved.');call('ai.get').then(aiState)}).catch(function(x){msg('#a-msg',x.message,true)})};
$('#a-test').onclick=function(){msg('#a-msg','Asking the model…');call('ai.test').then(function(r){msg('#a-msg','Works ('+r.ms+' ms).')}).catch(function(x){msg('#a-msg',x.message,true)})};

// ---------- history ----------
function loadJobs(){call('jobs').then(function(r){$('#h-rows').innerHTML=r.jobs.length?r.jobs.map(function(j){var c=j.counts;return'<tr><td>'+e(new Date(j.created_at).toLocaleString())+'</td><td>'+e(j.name||j.source)+'</td><td>'+e(j.mode)+'</td><td>'+e(j.status)+'</td><td>'+c.created+'</td><td>'+c.updated+'</td><td>'+c.kept+'</td><td>'+c.errors+'</td><td><button class="bzw-btn-light" data-job="'+e(j.id)+'">Report</button></td></tr>'}).join(''):'<tr><td colspan="9">No imports yet.</td></tr>';
 $$('[data-job]').forEach(function(b){b.onclick=function(){call('report',{jobId:b.dataset.job}).then(function(r){state.job=r.job;state.info=r.job.info;tab('import');finish()})}})})}
})()`
}
