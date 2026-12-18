// The import itself: jobs, batches, the WordPress-id → BizzCMS map, and writing documents, media, menus and redirects.
//
// Tables (site D1):
//   bizz_wp_jobs  one row per import (source, options, phase, cursor, counts)
//   bizz_wp_map   (source, kind, wp_id) → root_id / new path; doc_updated = updated_at right after our write, so a later
//                 edit in BizzCMS is noticed and never overwritten by a re-run ("kept your edit")
//   bizz_wp_log   report lines per job (warnings, errors, unknown shortcodes)
// A job runs one batch per request: the wizard calls "step" until the phase is "done". Export files are read in the
// browser and arrive as batches of items in the same shapes (ingest).
import { DocumentsService } from 'bizzcms-core'
import { addRedirects, type RedirectRow } from '../seo'
import { allMenus, saveMenus, type Menu, type MenuItem } from '../../menus'
import { schemaOnce } from '../../schema-once'
import { type ImportSource, safeFetch, readLimited, pathOf, stripTags, SourceError } from './source'
import { rawToHtml, rewriteHtml, collectUrls, fileKey, originalFile, leftShortcodes, isUploadUrl, slugify } from './content'
import { PHASES, type Phase, type WpInfo, type WpItem, type WpMedia, type WpTerm, type WpMenu, type WpRedirect } from './types'

export interface JobOptions {
  /** Keep the old addresses (themed BizzCMS site serves them) instead of /blog/<slug>/ + redirects. */
  keepUrls: boolean
  drafts: boolean
  media: boolean
  menus: boolean
  redirects: boolean
  section: 'blog' | 'news'
  /** Re-run: update items changed in WordPress since the last import (edited-in-BizzCMS items are kept). */
  sync: boolean
}
export interface JobCounts { created: number; updated: number; unchanged: number; kept: number; skipped: number; errors: number; files: number; redirects: number }
export interface Job {
  id: string; source: string; mode: WpInfo['mode']; options: JobOptions; info: WpInfo
  phase: Phase; page: number; totals: Partial<Record<Phase, number>>; done: Partial<Record<Phase, number>>; counts: JobCounts
  status: 'running' | 'done' | 'failed'; created_at: number; updated_at: number
}

/** Uploads one file to the media library; returns the media id and /files/… path. */
export type Uploader = (file: File, meta: { alt?: string; caption?: string; source?: string; credit?: string; license?: string; title?: string }) => Promise<{ id: string; path: string }>

export interface Ctx { db: D1Database; upload: Uploader; allowLocal: boolean; deadline: number }

const PER_PAGE: Partial<Record<Phase, number>> = { category: 100, post_tag: 100, attachment: 8, page: 10, post: 10 }
const MAX_FILE = 25 * 1048576
const MAX_LAZY_FILES = 12 // files downloaded while importing one batch of posts (not in the media library)
const FILE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg', 'application/pdf': 'pdf' }

export async function ensureTables(db: D1Database): Promise<void> {
  await schemaOnce('wp_import_tables', () => db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS bizz_wp_jobs (id TEXT PRIMARY KEY, source TEXT NOT NULL, data TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS bizz_wp_map (source TEXT NOT NULL, kind TEXT NOT NULL, wp_id TEXT NOT NULL, root_id TEXT, path TEXT, old_path TEXT, modified TEXT, doc_updated INTEGER, extra TEXT, PRIMARY KEY (source, kind, wp_id))'),
    db.prepare('CREATE INDEX IF NOT EXISTS bizz_wp_map_path ON bizz_wp_map (source, old_path)'),
    db.prepare('CREATE TABLE IF NOT EXISTS bizz_wp_log (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, level TEXT NOT NULL, kind TEXT, wp_id TEXT, title TEXT, message TEXT NOT NULL, at INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS bizz_wp_log_job ON bizz_wp_log (job_id, id)')
  ]))
}

// ---------- jobs ----------

export async function createJob(db: D1Database, info: WpInfo, options: JobOptions): Promise<Job> {
  await ensureTables(db)
  const now = Date.now()
  const totals: Partial<Record<Phase, number>> = { category: info.counts.category ?? 0, post_tag: info.counts.post_tag ?? 0, attachment: options.media ? info.counts.attachment ?? 0 : 0, page: info.counts.page ?? 0, post: info.counts.post ?? 0, menus: info.counts.menu ?? 0 }
  const job: Job = { id: crypto.randomUUID(), source: sourceKey(info.url), mode: info.mode, options, info, phase: 'category', page: 1, totals, done: {}, counts: { created: 0, updated: 0, unchanged: 0, kept: 0, skipped: 0, errors: 0, files: 0, redirects: 0 }, status: 'running', created_at: now, updated_at: now }
  await saveJob(db, job)
  return job
}

export const sourceKey = (url: string) => { try { const u = new URL(url); return (u.host.replace(/^www\./, '') + u.pathname.replace(/\/$/, '')).toLowerCase() } catch { return url } }

export async function saveJob(db: D1Database, job: Job): Promise<void> {
  job.updated_at = Date.now()
  await db.prepare('INSERT INTO bizz_wp_jobs (id, source, data, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, status = excluded.status, updated_at = excluded.updated_at')
    .bind(job.id, job.source, JSON.stringify(job), job.status, job.created_at, job.updated_at).run()
}

export async function loadJob(db: D1Database, id: string): Promise<Job | null> {
  await ensureTables(db)
  const row = await db.prepare('SELECT data FROM bizz_wp_jobs WHERE id = ?').bind(id).first<{ data: string }>()
  return row ? JSON.parse(row.data) as Job : null
}

export async function listJobs(db: D1Database, limit = 20): Promise<Job[]> {
  await ensureTables(db)
  const { results } = await db.prepare('SELECT data FROM bizz_wp_jobs ORDER BY created_at DESC LIMIT ?').bind(limit).all<{ data: string }>()
  return results.map(r => JSON.parse(r.data) as Job)
}

export async function jobLog(db: D1Database, jobId: string, afterId = 0, limit = 500): Promise<{ id: number; level: string; kind: string | null; wp_id: string | null; title: string | null; message: string; at: number }[]> {
  const { results } = await db.prepare('SELECT id, level, kind, wp_id, title, message, at FROM bizz_wp_log WHERE job_id = ? AND id > ? ORDER BY id LIMIT ?').bind(jobId, afterId, limit).all()
  return results as never
}

async function log(db: D1Database, job: Job, level: 'info' | 'warn' | 'error', message: string, item?: { kind?: string; id?: number | string; title?: string }) {
  if (level === 'error') job.counts.errors++
  await db.prepare('INSERT INTO bizz_wp_log (job_id, level, kind, wp_id, title, message, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(job.id, level, item?.kind ?? null, item?.id != null ? String(item.id) : null, item?.title?.slice(0, 200) ?? null, message.slice(0, 1000), Date.now()).run().catch(() => null)
}

function nextPhase(job: Job) {
  let i = PHASES.indexOf(job.phase) + 1
  const o = job.options
  while (PHASES[i] && ((PHASES[i] === 'attachment' && !o.media) || (PHASES[i] === 'menus' && !o.menus) || (PHASES[i] === 'redirects' && !o.redirects))) i++
  job.phase = PHASES[i] ?? 'done'
  job.page = 1
  if (job.phase === 'done') job.status = 'done'
}

// ---------- map ----------

interface MapRow { root_id: string | null; path: string | null; old_path: string | null; modified: string | null; doc_updated: number | null; extra: string | null }

async function getMap(db: D1Database, source: string, kind: string, wpId: string | number): Promise<MapRow | null> {
  return db.prepare('SELECT root_id, path, old_path, modified, doc_updated, extra FROM bizz_wp_map WHERE source = ? AND kind = ? AND wp_id = ?').bind(source, kind, String(wpId)).first<MapRow>()
}

async function setMap(db: D1Database, source: string, kind: string, wpId: string | number, row: Partial<MapRow>) {
  await db.prepare(`INSERT INTO bizz_wp_map (source, kind, wp_id, root_id, path, old_path, modified, doc_updated, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, kind, wp_id) DO UPDATE SET root_id = excluded.root_id, path = excluded.path, old_path = excluded.old_path, modified = excluded.modified, doc_updated = excluded.doc_updated, extra = excluded.extra`)
    .bind(source, kind, String(wpId), row.root_id ?? null, row.path ?? null, row.old_path ?? null, row.modified ?? null, row.doc_updated ?? null, row.extra ?? null).run()
}

async function lastUpdated(db: D1Database, rootId: string): Promise<number | null> {
  const r = await db.prepare('SELECT MAX(updated_at) AS u FROM documents WHERE root_id = ? AND (deleted_at IS NULL OR deleted_at = \'\')').bind(rootId).first<{ u: number | null }>()
  return r?.u ?? null
}

async function fileMap(db: D1Database, source: string, keys: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const uniq = [...new Set(keys)]
  for (let i = 0; i < uniq.length; i += 80) {
    const part = uniq.slice(i, i + 80)
    const { results } = await db.prepare(`SELECT wp_id, path FROM bizz_wp_map WHERE source = ? AND kind = 'file' AND wp_id IN (${part.map(() => '?').join(',')})`).bind(source, ...part).all<{ wp_id: string; path: string }>()
    for (const r of results) out.set(r.wp_id, r.path)
  }
  return out
}

// ---------- step: one batch from the live site ----------

export async function step(ctx: Ctx, job: Job, src: ImportSource): Promise<Job> {
  const { db } = ctx
  if (job.status !== 'running') return job
  const phase = job.phase
  try {
    if (phase === 'category' || phase === 'post_tag') {
      const r = await src.terms(phase, job.page, PER_PAGE[phase]!)
      for (const t of r.items) await importTerm(ctx, job, t)
      job.totals[phase] = r.total || job.totals[phase]
      if (job.page >= r.pages || !r.items.length) nextPhase(job); else job.page++
    } else if (phase === 'attachment') {
      const r = await src.media(job.page, PER_PAGE.attachment!)
      for (const m of r.items) { if (Date.now() > ctx.deadline) break; await importMedia(ctx, job, m) }
      job.totals.attachment = r.total || job.totals.attachment
      if (job.page >= r.pages || !r.items.length) nextPhase(job); else job.page++
    } else if (phase === 'page' || phase === 'post') {
      const r = await src.items(phase, job.page, PER_PAGE[phase]!)
      const budget = { files: MAX_LAZY_FILES }
      for (const it of r.items) await importItem(ctx, job, it, src.base, budget)
      job.totals[phase] = r.total || job.totals[phase]
      if (job.page >= r.pages || !r.items.length) nextPhase(job); else job.page++
    } else if (phase === 'menus') {
      if (!src.authed) await log(db, job, 'info', src.noMenus ?? 'Menus need the BizzCMS Migrator plugin or an application password; the theme convert takes the header menu from the page instead.')
      else await importMenus(ctx, job, await src.menus(), src.base)
      nextPhase(job)
    } else if (phase === 'redirects') {
      await importRedirects(ctx, job, await src.redirects(), src.base)
      nextPhase(job)
    } else if (phase === 'links') {
      await finishLinks(ctx, job)
      nextPhase(job)
    }
  } catch (e) {
    const msg = e instanceof SourceError ? e.message : `${(e as Error).message ?? e}`
    await log(db, job, 'error', `${phase}, page ${job.page}: ${msg}`)
    // A failing page is skipped, not retried forever.
    if (phase === 'menus' || phase === 'redirects' || phase === 'links') nextPhase(job); else job.page++
    const totalPages = Math.ceil((job.totals[phase] ?? 0) / (PER_PAGE[phase] ?? 1))
    if (job.page > totalPages + 1) nextPhase(job)
  }
  await saveJob(db, job)
  return job
}

// ---------- ingest: one batch from an export file (parsed in the browser) ----------

export interface IngestBatch { phase: Phase; items: unknown[]; base: string; last?: boolean }

export async function ingest(ctx: Ctx, job: Job, batch: IngestBatch): Promise<Job> {
  const { db } = ctx
  const budget = { files: MAX_LAZY_FILES }
  try {
    if (batch.phase === 'category' || batch.phase === 'post_tag') for (const t of batch.items as WpTerm[]) await importTerm(ctx, job, t)
    else if (batch.phase === 'attachment') for (const m of batch.items as WpMedia[]) await importMedia(ctx, job, m)
    else if (batch.phase === 'page' || batch.phase === 'post') for (const it of batch.items as WpItem[]) await importItem(ctx, job, it, batch.base, budget)
    else if (batch.phase === 'menus') await importMenus(ctx, job, batch.items as WpMenu[], batch.base)
    else if (batch.phase === 'redirects') await importRedirects(ctx, job, batch.items as WpRedirect[], batch.base)
    else if (batch.phase === 'links') { await finishLinks(ctx, job); job.phase = 'done'; job.status = 'done' }
    if (batch.phase !== 'links') job.phase = batch.phase
  } catch (e) {
    await log(db, job, 'error', `${batch.phase}: ${(e as Error).message ?? e}`)
  }
  await saveJob(db, job)
  return job
}

const bump = (job: Job, phase: Phase) => { job.done[phase] = (job.done[phase] ?? 0) + 1 }
const seconds = (iso?: string | null) => { if (!iso) return null; const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z'); return Number.isFinite(t) ? Math.floor(t / 1000) : null }
const ensureSlash = (p: string) => (p.endsWith('/') || /\.[a-z0-9]{2,5}$/i.test(p) ? p : p + '/')

// ---------- terms ----------

async function importTerm(ctx: Ctx, job: Job, t: WpTerm) {
  const { db } = ctx
  const kind = t.taxonomy === 'category' ? 'category' : 'tag'
  const phase: Phase = t.taxonomy === 'category' ? 'category' : 'post_tag'
  bump(job, phase)
  const slug = slugify(t.slug || t.name) || `${kind}-${t.id}`
  const newPath = job.options.keepUrls && t.path ? ensureSlash(t.path) : `/${job.options.section}/${kind === 'category' ? 'category' : 'tag'}/${slug}/`
  const extra = JSON.stringify({ name: t.name, slug, lang: t.lang ?? null, translations: t.translations ?? null, parent: t.parent ?? 0 })
  if (kind === 'tag') {
    await setMap(db, job.source, 'tag', t.id, { path: newPath, old_path: t.path ?? null, extra })
    if (!job.options.keepUrls && t.path && t.path !== newPath && (t.count ?? 1) > 0) await redirect(db, job, t.path, newPath, 'tag')
    return
  }
  const data: Record<string, unknown> = { title: t.name, slug, section: job.options.section, description: stripTags(t.description ?? ''), wpPath: t.path ?? undefined,
    ...(t.seo?.title ? { seoTitle: t.seo.title } : {}), ...(t.seo?.description ? { seoDescription: t.seo.description } : {}), ...(t.seo?.noindex ? { noindex: true } : {}) }
  const existing = await getMap(db, job.source, 'category', t.id)
  const sig = JSON.stringify(data)
  const docs = new DocumentsService(db)
  let rootId = existing?.root_id ?? null
  if (rootId && !(await lastUpdated(db, rootId))) rootId = null // deleted in BizzCMS: create again
  if (rootId) {
    const last = await lastUpdated(db, rootId)
    if (existing?.doc_updated && last && last > existing.doc_updated) { job.counts.kept++; return }
    // Terms have no change date: compare what was imported last time.
    if (!job.options.sync || existing?.modified === sig) { job.counts.unchanged++; return }
    const d = await docs.saveDraft(rootId, { title: t.name, slug, data })
    await docs.publish(d.id)
    job.counts.updated++
  } else {
    // A category with the same slug made by hand is reused, not duplicated.
    const same = await db.prepare(`SELECT root_id FROM documents WHERE type_id = 'categories' AND slug = ? AND (deleted_at IS NULL OR deleted_at = '') LIMIT 1`).bind(slug).first<{ root_id: string }>()
    if (same) rootId = same.root_id
    else {
      const d = await docs.create({ typeId: 'categories', title: t.name, slug, data, publishOnCreate: true } as never)
      rootId = d.rootId
      job.counts.created++
    }
  }
  await setMap(db, job.source, 'category', t.id, { root_id: rootId, path: newPath, old_path: t.path ?? null, modified: sig, doc_updated: await lastUpdated(db, rootId!), extra })
  if (t.path && t.path !== newPath) await redirect(db, job, t.path, newPath, 'category')
}

// ---------- media ----------

async function downloadFile(ctx: Ctx, url: string): Promise<{ bytes: Uint8Array; type: string } | string> {
  try {
    const res = await safeFetch(url, { headers: { accept: 'image/*,application/pdf;q=0.9,*/*;q=0.5' }, allowLocal: ctx.allowLocal })
    if (!res.ok) return `HTTP ${res.status}`
    let type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!FILE_TYPES[type]) {
      const ext = /\.([a-z0-9]{2,5})(\?|$)/i.exec(url)?.[1]?.toLowerCase()
      const byExt = Object.entries(FILE_TYPES).find(([, e]) => e === (ext === 'jpeg' ? 'jpg' : ext))
      if (!byExt) return `file type ${type || 'unknown'} is not imported`
      type = byExt[0]
    }
    return { bytes: await readLimited(res, MAX_FILE), type }
  } catch (e) { return (e as Error).message }
}

const fileName = (url: string) => { try { return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? 'file').replace(/\.[a-z0-9]+$/i, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9.-]+/g, '-').slice(0, 80) || 'file' } catch { return 'file' } }

/** Downloads a file once (keyed by its original address) and returns its /files/… path, or null. */
async function importFile(ctx: Ctx, job: Job, url: string, meta: { alt?: string; caption?: string; credit?: string | null; license?: string | null; title?: string; wpId?: number }): Promise<string | null> {
  const { db } = ctx
  const key = fileKey(url)
  const known = await getMap(db, job.source, 'file', key)
  if (known?.path) return known.path
  const original = originalFile(url)
  // The original first; when it is gone, the size variant that was linked.
  let file = await downloadFile(ctx, original)
  if (typeof file === 'string' && original !== url) file = await downloadFile(ctx, url)
  if (typeof file === 'string') { await log(db, job, 'warn', `File not imported (${file}): ${original}`, { kind: 'media', id: meta.wpId, title: meta.title }); return null }
  const ext = FILE_TYPES[file.type]
  let source = original
  try { const u = new URL(original); u.search = ''; source = u.toString().slice(0, 500) } catch { /* keep */ }
  const up = await ctx.upload(new File([file.bytes], `${fileName(original)}.${ext}`, { type: file.type }), {
    alt: meta.alt?.slice(0, 300), caption: meta.caption?.slice(0, 300), title: meta.title, source,
    credit: meta.credit?.slice(0, 200) || undefined, license: meta.license?.slice(0, 200) || 'From the previous website'
  })
  await setMap(db, job.source, 'file', key, { root_id: up.id, path: up.path, old_path: pathOf(original, job.info.url) })
  job.counts.files++
  return up.path
}

async function importMedia(ctx: Ctx, job: Job, m: WpMedia) {
  const { db } = ctx
  bump(job, 'attachment')
  if (!m.url) return
  const path = await importFile(ctx, job, m.url, { alt: m.alt, caption: m.caption, credit: m.credit, license: m.license, title: m.title, wpId: m.id })
  if (!path) { job.counts.skipped++; return }
  await setMap(db, job.source, 'media', m.id, { path, old_path: m.path ?? null })
  // The attachment page of the old site goes to the file.
  if (m.path && m.path !== '/' && !isUploadUrl(m.path)) await redirect(db, job, m.path, path, 'attachment page')
}

// ---------- posts and pages ----------

async function newPathFor(db: D1Database, job: Job, it: WpItem, slug: string): Promise<string> {
  const front = it.type === 'page' && job.info.pageOnFront && it.id === job.info.pageOnFront
  if (front) return '/'
  if (job.options.keepUrls) return ensureSlash(it.path || `/${slug}/`)
  if (it.type === 'post') return `/${job.options.section}/${slug}/`
  // Pages keep their parent folder (/services/web-design/) when the parent was imported.
  if (it.parent) {
    const parent = await getMap(db, job.source, 'page', it.parent)
    if (parent?.path && parent.path !== '/') return `${parent.path.replace(/\/$/, '')}/${slug}/`
  }
  return `/${slug}/`
}

async function uniqueSlug(db: D1Database, type: string, slug: string, rootId: string | null, wpId: number): Promise<string> {
  const taken = await db.prepare(`SELECT root_id FROM documents WHERE type_id = ? AND slug = ? AND (deleted_at IS NULL OR deleted_at = '') LIMIT 1`).bind(type, slug).first<{ root_id: string }>()
  return !taken || taken.root_id === rootId ? slug : `${slug}-${wpId}`
}

async function importItem(ctx: Ctx, job: Job, it: WpItem, base: string, budget: { files: number }) {
  const { db } = ctx
  const phase: Phase = it.type
  bump(job, phase)
  const type = it.type === 'post' ? 'posts' : 'pages'
  const title = (it.title || '').trim() || '(no title)'
  const ref = { kind: it.type, id: it.id, title }
  if (['trash', 'auto-draft', 'inherit'].includes(it.status)) { job.counts.skipped++; return }
  if (it.status !== 'publish' && !job.options.drafts) { job.counts.skipped++; return }

  const existing = await getMap(db, job.source, it.type, it.id)
  let rootId = existing?.root_id ?? null
  if (rootId && !(await lastUpdated(db, rootId))) rootId = null
  if (rootId) {
    const last = await lastUpdated(db, rootId)
    if (existing?.doc_updated && last && last > existing.doc_updated) { job.counts.kept++; await log(db, job, 'info', 'Edited in BizzCMS after the import: kept your version.', ref); return }
    // Same change time (any date format: the plugin, the REST API and export files write it differently).
    if (!job.options.sync || (existing?.modified && it.modified && seconds(existing.modified) === seconds(it.modified))) { job.counts.unchanged++; return }
  }

  // Content: files first (map, then download what is missing, within this batch's budget), then rewrite.
  let html = it.raw ? rawToHtml(it.html || '') : (it.html || '')
  const unknown = leftShortcodes(html)
  if (unknown.length) await log(db, job, 'warn', `Shortcodes left as text (a WordPress plugin made them): [${unknown.join('], [')}]`, ref)
  const { files: fileUrls } = collectUrls(html)
  const absFiles = fileUrls.map(u => { try { return new URL(u.replace(/&amp;/g, '&'), base).toString() } catch { return u } })
  const sameSite = absFiles.filter(u => pathOf(u, base) !== null || /\/wp-content\/uploads\//.test(u))
  const map = await fileMap(db, job.source, sameSite.map(fileKey))
  for (const u of sameSite) {
    if (map.has(fileKey(u))) continue
    if (budget.files <= 0 || Date.now() > ctx.deadline) { await log(db, job, 'warn', `Image left on the old site (time limit of this batch; run Sync to fetch it): ${u}`, ref); continue }
    budget.files--
    const p = await importFile(ctx, job, u, { title, wpId: it.id, credit: it.author?.name })
    if (p) map.set(fileKey(u), p)
  }
  const linkMap = new Map<string, string>()
  html = await rewriteHtml(html, { base, files: map, link: url => {
    const p = pathOf(url, base)
    if (p === null) return null
    const hit = linkMap.get(p)
    return hit ?? (job.options.keepUrls ? p : p) // links are fixed again in the "links" phase once every item has its new path
  } })

  // Featured image.
  let featuredImage: string | undefined, featuredImageAlt: string | undefined
  if (it.featured?.id) {
    const m = await getMap(db, job.source, 'media', it.featured.id)
    featuredImage = m?.path ?? undefined
    if (!featuredImage && it.featured.url) featuredImage = (await importFile(ctx, job, it.featured.url, { alt: it.featured.alt, title, wpId: it.featured.id, credit: it.author?.name })) ?? undefined
    featuredImageAlt = it.featured.alt || undefined
    if (!featuredImage) await log(db, job, 'warn', 'Featured image not imported.', ref)
  }

  // Categories (root ids) and tags (names).
  const categories: string[] = []
  for (const c of it.categories ?? []) { const m = await getMap(db, job.source, 'category', c); if (m?.root_id) categories.push(m.root_id) }
  const tags: string[] = []
  for (const t of it.tags ?? []) { const m = await getMap(db, job.source, 'tag', t); if (m?.extra) tags.push(JSON.parse(m.extra).name) }

  const slugBase = slugify(it.slug || title) || `${it.type}-${it.id}`
  const slug = await uniqueSlug(db, type, slugBase, rootId, it.id)
  const newPath = await newPathFor(db, job, it, slug)
  const seo = it.seo ?? {}
  const data: Record<string, unknown> = {
    title, slug, content: html,
    ...(it.type === 'post' ? {
      section: job.options.section, categories, tags, excerpt: it.excerpt ? stripTags(it.excerpt).slice(0, 1000) : '',
      ...(featuredImage ? { featuredImage, featuredImageAlt } : {}),
      ...(it.author?.name ? { authorName: it.author.name, authorSlug: slugify(it.author.slug || it.author.name), ...(it.author.url ? { authorUrl: it.author.url } : {}) } : {}),
      legacyId: it.id
    } : { ...(featuredImage ? { featuredImage, featuredImageAlt } : {}) }),
    legacyPath: it.path,
    ...(job.options.keepUrls || it.type === 'page' ? { path: newPath } : {}),
    ...(seo.title ? { seoTitle: seo.title } : {}), ...(seo.description ? { seoDescription: seo.description } : {}),
    ...(seo.focus ? { focusKeyphrase: seo.focus } : {}), ...(seo.noindex ? { noindex: true } : {}),
    ...(seo.canonical && pathOf(seo.canonical, base) === null ? { canonical: seo.canonical } : {}),
    ...(it.lang ? { language: it.lang } : {}),
    ...(it.status === 'private' ? { wpPrivate: true } : {})
  }
  if (seo.image) {
    const m = isUploadUrl(seo.image) ? await fileMap(db, job.source, [fileKey(seo.image)]) : new Map()
    const p = m.get(fileKey(seo.image))
    if (p && p !== featuredImage) data.seoImage = p
  }
  const publish = it.status === 'publish'
  const docs = new DocumentsService(db)
  try {
    if (rootId) {
      const d = await docs.saveDraft(rootId, { title, slug, data })
      if (publish) await docs.publish(d.id)
      job.counts.updated++
    } else {
      const d = await docs.create({ typeId: type, title, slug, data, publishOnCreate: publish, sortOrder: it.order ?? 0 } as never)
      rootId = d.rootId
      job.counts.created++
    }
    const created = seconds(it.date), modified = seconds(it.modified) ?? created
    if (created) await db.prepare(`UPDATE documents SET created_at = ?, published_at = CASE WHEN is_published = 1 THEN ? ELSE published_at END, updated_at = ? WHERE root_id = ?`).bind(created, created, modified ?? created, rootId).run()
  } catch (e) {
    await log(db, job, 'error', `Not saved: ${(e as Error).message}`, ref)
    return
  }
  if (it.status === 'future') await log(db, job, 'info', 'Scheduled in WordPress: imported as a draft.', ref)
  if (it.status === 'private') await log(db, job, 'info', 'Private in WordPress: imported as a draft.', ref)
  await setMap(db, job.source, it.type, it.id, { root_id: rootId, path: newPath, old_path: it.path, modified: it.modified ?? null, doc_updated: await lastUpdated(db, rootId!),
    extra: JSON.stringify({ lang: it.lang ?? null, translations: it.translations ?? null, type, parent: it.parent ?? 0 }) })
  if (publish && it.path && it.path !== newPath) await redirect(db, job, it.path, newPath, it.type)
}

// ---------- menus ----------

async function importMenus(ctx: Ctx, job: Job, menus: WpMenu[], base: string) {
  const { db } = ctx
  const kindOf: Record<string, string> = { page: 'page', post: 'post', category: 'category', post_tag: 'tag' }
  const out: Menu[] = []
  for (const m of menus) {
    const byParent = new Map<number, typeof m.items>()
    for (const i of m.items) { const l = byParent.get(i.parent) ?? []; l.push(i); byParent.set(i.parent, l) }
    const build = async (parent: number, depth: number): Promise<MenuItem[]> => {
      const list = (byParent.get(parent) ?? []).sort((a, b) => a.order - b.order)
      const items: MenuItem[] = []
      for (const i of list) {
        let url = i.url
        const kind = i.objectType ? kindOf[i.objectType] : undefined
        if (!url || url.startsWith('#')) url = url || '#' // a heading without a link in WordPress
        else if (kind && i.objectId) { const row = await getMap(db, job.source, kind, i.objectId); if (row?.path) url = row.path }
        else { const p = pathOf(i.url, base); if (p !== null) url = (await mappedPath(db, job, p)) ?? p }
        items.push({ id: String(i.id), label: i.title, url, ...(i.target === '_blank' ? { target: '_blank' } : {}), ...(depth < 3 ? { children: await build(i.id, depth + 1) } : {}) })
      }
      return items
    }
    const loc = m.locations.map(l => l.toLowerCase())
    const location: Menu['location'] = loc.some(l => /primary|main|header|top|menu-1|nav/.test(l)) ? 'header' : loc.some(l => /footer|bottom|secondary|social/.test(l)) ? 'footer' : ''
    out.push({ slug: `wp-${m.slug}`.slice(0, 60), name: m.name, location, items: await build(0, 1) })
    bump(job, 'menus')
  }
  if (!out.length) return
  // Imported menus replace earlier imports of the same menu; menus made in BizzCMS stay.
  const kept = (await allMenus(db)).filter(m => !out.some(o => o.slug === m.slug))
  // A location already used by a BizzCMS menu stays with it.
  for (const o of out) if (o.location && kept.some(k => k.location === o.location && !k.slug.startsWith('wp-'))) o.location = ''
  await saveMenus(db, [...kept, ...out])
  await log(db, job, 'info', `${out.length} menu(s) imported: ${out.map(m => `${m.name}${m.location ? ` (${m.location})` : ''}`).join(', ')}. Edit them under Menus.`)
}

async function mappedPath(db: D1Database, job: Job, oldPath: string): Promise<string | null> {
  const p = ensureSlash(oldPath)
  const r = await db.prepare('SELECT path FROM bizz_wp_map WHERE source = ? AND (old_path = ? OR old_path = ?) AND path IS NOT NULL LIMIT 1').bind(job.source, p, oldPath).first<{ path: string }>()
  return r?.path ?? null
}

// ---------- redirects ----------

async function redirect(db: D1Database, job: Job, from: string, to: string, what: string) {
  if (!from || from === to || from === '/') return
  const n = await addRedirects(db, [{ source: from, target: to, status: 301, note: `Site import (${what})` }])
  job.counts.redirects += n
}

async function importRedirects(ctx: Ctx, job: Job, rows: WpRedirect[], base: string) {
  const { db } = ctx
  const list: RedirectRow[] = []
  for (const r of rows) {
    const source = r.source.startsWith('/') ? r.source : pathOf(r.source, base)
    if (!source) continue
    let target = r.target
    const p = pathOf(r.target, base)
    if (p !== null) target = (await mappedPath(db, job, p)) ?? p
    list.push({ source, target, status: [301, 302, 307, 308].includes(Number(r.status)) ? Number(r.status) : 301, note: 'WordPress redirect' })
  }
  if (list.length) job.counts.redirects += await addRedirects(db, list)
  if (rows.length) await log(db, job, 'info', `${list.length} redirect(s) from the old site's redirect plugin.`)
}

// ---------- links: internal links, translations, page parents ----------

async function finishLinks(ctx: Ctx, job: Job) {
  const { db } = ctx
  const { results } = await db.prepare(`SELECT kind, wp_id, root_id, path, old_path, extra FROM bizz_wp_map WHERE source = ? AND kind IN ('post','page') AND root_id IS NOT NULL`).bind(job.source).all<{ kind: string; wp_id: string; root_id: string; path: string; old_path: string; extra: string }>()
  const byOld = new Map<string, string>(), byId = new Map<string, typeof results[number]>()
  for (const r of results) { if (r.old_path && r.path) byOld.set(ensureSlash(r.old_path), r.path); byId.set(`${r.kind}:${r.wp_id}`, r) }
  // Category and tag paths too.
  const terms = await db.prepare(`SELECT old_path, path FROM bizz_wp_map WHERE source = ? AND kind IN ('category','tag') AND old_path IS NOT NULL`).bind(job.source).all<{ old_path: string; path: string }>()
  for (const t of terms.results) byOld.set(ensureSlash(t.old_path), t.path)
  const docs = new DocumentsService(db)
  const changedLinks = !job.options.keepUrls
  const lang = job.info.multilingual
  let fixed = 0, translated = 0
  for (const r of results) {
    const extra = JSON.parse(r.extra || '{}') as { lang?: string | null; translations?: Record<string, number> | null; type?: string }
    const patch: Record<string, unknown> = {}
    // Translations: the language versions point to the main language's page (Languages plugin: "Translation of").
    if (lang && extra.translations && extra.lang && extra.lang !== lang.default) {
      const origId = extra.translations[lang.default]
      const orig = origId ? byId.get(`${r.kind}:${origId}`) : undefined
      if (orig?.path) { patch.translationOf = orig.path; translated++ }
    }
    let docRow: { id: string; data: string; updated_at: number } | null = null
    if (changedLinks || Object.keys(patch).length) {
      docRow = await db.prepare(`SELECT id, data, updated_at FROM documents WHERE root_id = ? AND is_current_draft = 1 AND (deleted_at IS NULL OR deleted_at = '') LIMIT 1`).bind(r.root_id).first()
      if (!docRow) continue
      const data = JSON.parse(docRow.data) as Record<string, unknown>
      if (changedLinks && typeof data.content === 'string') {
        const html = data.content.replace(/href="(\/[^"#?]*)([^"]*)"/g, (m, p: string, rest: string) => { const n = byOld.get(ensureSlash(p)); return n ? `href="${n}${rest}"` : m })
        if (html !== data.content) { patch.content = html; fixed++ }
      }
      if (!Object.keys(patch).length) continue
      const published = await db.prepare('SELECT 1 FROM documents WHERE root_id = ? AND is_published = 1 LIMIT 1').bind(r.root_id).first()
      const d = await docs.saveDraft(r.root_id, { data: { ...data, ...patch } })
      if (published) await docs.publish(d.id)
      await db.prepare('UPDATE bizz_wp_map SET doc_updated = ? WHERE source = ? AND kind = ? AND wp_id = ?').bind(await lastUpdated(db, r.root_id), job.source, r.kind, r.wp_id).run()
    }
  }
  if (fixed) await log(db, job, 'info', `Internal links updated to the new addresses in ${fixed} item(s).`)
  if (lang) {
    await log(db, job, 'info', `Multilingual site (${lang.plugin}: ${[lang.default, ...lang.languages.filter(l => l !== lang.default)].join(', ')}). ${translated} translation(s) linked. Switch on Plugins › Languages with these codes, main language first.`)
  }
  if (job.info.pageForPosts) {
    const blog = byId.get(`page:${job.info.pageForPosts}`)
    if (blog?.path) await log(db, job, 'info', `The old posts page was ${blog.old_path}; the blog list is at ${job.options.keepUrls ? blog.path : `/${job.options.section}/`}.`)
  }
}

/** Summary counts of what the site holds for a source (for the re-run screen). */
export async function sourceSummary(db: D1Database, source: string): Promise<Record<string, number>> {
  await ensureTables(db)
  const { results } = await db.prepare('SELECT kind, COUNT(*) AS n FROM bizz_wp_map WHERE source = ? GROUP BY kind').bind(source).all<{ kind: string; n: number }>()
  return Object.fromEntries(results.map(r => [r.kind, r.n]))
}
