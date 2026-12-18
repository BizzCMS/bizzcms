// Public pages drawn with the database theme (src/theme.ts), for sites without their own page code (for example a
// WordPress site moved with the WordPress Import plugin). Runs only while a theme is active, or for an administrator
// previewing the draft theme (?bizz-theme=preview).
// Routes: / (page with path "/" or the latest posts), pages and posts by their path (data.path; old WordPress
// addresses when they were kept), /blog/<slug>/, the posts list (/blog/ or the theme's postsPath), category, tag and
// author lists (/category/<slug>/, /tag/<slug>/, /author/<slug>/ and the same under /blog/), /page/<n>/ pagination.
// Old addresses that moved are answered by the SEO plugin's redirects first.
import { loadTheme, fill, baseCss, BASE, type Theme } from './site-theme'
import { siteMenu, menuHtml } from './menus'
import { seoSettings, seoHead, socialTags, seoRedirect, seoRobots, seoSitemap, seoLlms, seoFeed, seoIndexNowKey, setPublicRoutes, type SitemapRoutes } from './plugins/seo'

const LIVE = `tenant_id = 'default' AND is_published = 1 AND visible = 1 AND (deleted_at IS NULL OR deleted_at = '') AND (published_at IS NULL OR published_at <= unixepoch()) AND (expires_at IS NULL OR expires_at > unixepoch())`
const PER_PAGE = 10
interface Row { root_id: string; type_id: string; title: string; slug: string; data: string; published_at: number | null; updated_at: number | null }
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const parse = (r: Row): Record<string, unknown> => { try { return JSON.parse(r.data) } catch { return {} } }
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const day = (t: number | null, lang: string) => (t ? new Date(t * 1000).toLocaleDateString(lang === 'en' ? 'en-GB' : lang, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '')
const slugOf = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

/** Content HTML: a tag and attribute allowlist (no scripts, no event handlers); video embeds from known hosts only. */
async function safeContent(html: string): Promise<string> {
  const allowed = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins', 'sub', 'sup', 'small', 'mark', 'cite', 'q', 'abbr',
    'blockquote', 'a', 'br', 'hr', 'pre', 'code', 'img', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'div', 'span', 'dl', 'dt', 'dd', 'iframe', 'video', 'audio', 'source', 'details', 'summary'])
  const dropped = new Set(['script', 'style', 'object', 'embed', 'svg', 'math', 'template', 'form', 'input', 'button', 'select', 'textarea', 'noscript'])
  const out = new HTMLRewriter().on('*', { element(el) {
    if (dropped.has(el.tagName)) { el.remove(); return }
    if (!allowed.has(el.tagName)) { el.removeAndKeepContent(); return }
    if (el.tagName === 'iframe' && !/^https:\/\/(www\.)?(youtube(-nocookie)?\.com|player\.vimeo\.com|www\.google\.com\/maps|maps\.google\.com|open\.spotify\.com)\//i.test(el.getAttribute('src') ?? '')) { el.remove(); return }
    for (const [name, value] of [...el.attributes]) {
      const v = value.trim()
      if (name === 'href' && el.tagName === 'a' && /^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i.test(v)) continue
      if (name === 'src' && /^(https:\/\/|\/(?!\/))/i.test(v)) continue
      if (['alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'controls', 'allowfullscreen', 'loading', 'target', 'rel', 'start', 'reversed', 'type', 'open', 'scope', 'lang', 'dir'].includes(name)) continue
      el.removeAttribute(name)
    }
    if (el.tagName === 'img' && !el.getAttribute('loading')) el.setAttribute('loading', 'lazy')
    if (el.tagName === 'a' && el.getAttribute('target') === '_blank') el.setAttribute('rel', 'noopener')
  } }).transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
  return out.text()
}

async function byPath(db: D1Database, path: string): Promise<Row | null> {
  const p = path.endsWith('/') ? path : path + '/', bare = path.replace(/\/$/, '') || '/'
  return db.prepare(`SELECT root_id, type_id, title, slug, data, published_at, updated_at FROM documents WHERE ${LIVE} AND type_id IN ('pages','posts')
    AND (json_extract(data, '$.path') IN (?, ?) OR (type_id = 'posts' AND json_extract(data, '$.legacyPath') IN (?, ?) AND json_extract(data, '$.path') IS NULL)) ORDER BY type_id LIMIT 1`).bind(p, bare, p, bare).first<Row>()
}

async function bySlug(db: D1Database, type: string, slug: string): Promise<Row | null> {
  return db.prepare(`SELECT root_id, type_id, title, slug, data, published_at, updated_at FROM documents WHERE ${LIVE} AND type_id = ? AND slug = ? LIMIT 1`).bind(type, slug).first<Row>()
}

/** Public path of a post (its kept old address, else /blog/<slug>/). */
export const postPath = (r: Row) => { const d = parse(r); return str(d.path) || `/${str(d.section) || 'blog'}/${r.slug}/` }

async function postList(db: D1Database, where: string, binds: unknown[], page: number): Promise<{ rows: Row[]; more: boolean }> {
  const { results } = await db.prepare(`SELECT root_id, type_id, title, slug, data, published_at, updated_at FROM documents WHERE ${LIVE} AND type_id = 'posts' ${where} ORDER BY published_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, PER_PAGE + 1, (page - 1) * PER_PAGE).all<Row>()
  return { rows: results.slice(0, PER_PAGE), more: results.length > PER_PAGE }
}

export interface ThemedOptions { isAdmin: () => Promise<boolean> }

/** Public addresses on a themed site (sitemaps, feed, the admin's "View on site"). */
export const THEME_ROUTES: SitemapRoutes = {
  pages: (d, slug) => (typeof d.path === 'string' && d.path ? d.path : `/${slug}/`),
  posts: (d, slug) => (typeof d.path === 'string' && d.path ? d.path : `/${typeof d.section === 'string' && d.section ? d.section : 'blog'}/${slug}/`),
  categories: (_d, slug) => `/category/${slug}/`,
  tags: tag => `/tag/${slugOf(tag)}/`
}

/** A themed public page, or null when no theme applies or the path is not one of ours. */
export async function themedSite(request: Request, db: D1Database, opts: ThemedOptions, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const url = new URL(request.url)
  if (/^\/(admin|auth|api|files|mcp|_bz|brand)(\/|$)/.test(url.pathname)) return null
  const preview = url.searchParams.get('bizz-theme') === 'preview'
  let theme = await loadTheme(db, 'active')
  if (preview && (await opts.isAdmin())) theme = (await loadTheme(db, 'draft')) ?? theme
  if (!theme) return null
  setPublicRoutes(THEME_ROUTES)

  const moved = await seoRedirect(request, db, ctx)
  if (moved) return moved
  // Search engines and feeds (SEO plugin), with this site's addresses.
  if (url.pathname === '/robots.txt') return seoRobots(url, db)
  const key = await seoIndexNowKey(url, db)
  if (key) return key
  const map = await seoSitemap(url, db, THEME_ROUTES)
  if (map) return map
  if (url.pathname === '/llms.txt') { const llms = await seoLlms(db); if (llms) return llms }
  const feed = await seoFeed(url, db, THEME_ROUTES)
  if (feed) return feed
  if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) return null

  // /page/2/ (WordPress) or ?page=2
  let path = decodeURIComponent(url.pathname)
  let page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1)
  const pg = /^(.*?\/)page\/(\d+)\/?$/.exec(path)
  if (pg) { path = pg[1]; page = Math.max(1, Number(pg[2])) }

  const seo = await seoSettings(db)
  const lang = (seo.language || 'en').slice(0, 2)
  const r = await render(db, theme, path, page, url, seo, lang)
  if (!r) return null
  const html = await shell(db, theme, r, url, seo, lang, preview)
  return new Response(request.method === 'HEAD' ? null : html, { status: r.status, headers: { 'content-type': 'text/html; charset=utf-8', ...(preview ? { 'cache-control': 'no-store' } : {}) } })
}

interface Rendered { status: number; body: string; head: ReturnType<typeof seoHead>; data?: Record<string, unknown> }

async function render(db: D1Database, theme: Theme, path: string, page: number, url: URL, seo: Awaited<ReturnType<typeof seoSettings>>, lang: string): Promise<Rendered | null> {
  const origin = url.origin
  const pager = (more: boolean) => {
    if (page === 1 && !more) return ''
    const base = path.endsWith('/') ? path : path + '/'
    return `<nav class="bz-pages" aria-label="Pages">${page > 1 ? `<a href="${esc(page === 2 ? base : `${base}page/${page - 1}/`)}" rel="prev">← Newer</a>` : ''}${more ? `<a href="${esc(`${base}page/${page + 1}/`)}" rel="next">Older →</a>` : ''}</nav>`
  }
  const cards = (rows: Row[]) => rows.map(r => {
    const d = parse(r)
    const img = str(d.featuredImage)
    return fill(theme.card, { url: postPath(r), title: r.title, excerpt: str(d.excerpt) || '', date: day(r.published_at, lang), image: img ? `<img src="${esc(img)}" alt="${esc(str(d.featuredImageAlt))}" loading="lazy">` : '' })
  }).join('')
  const archive = async (title: string, description: string, where: string, binds: unknown[], kind: 'home' | 'list' | 'category', data?: Record<string, unknown>) => {
    const { rows, more } = await postList(db, where, binds, page)
    if (page > 1 && !rows.length) return null
    return { status: 200, data, head: seoHead({ origin, path: page > 1 ? `${path}page/${page}/` : path, kind, title, data, excerpt: description }, seo),
      body: fill(theme.archive, { title, description, posts: rows.length ? cards(rows) : '<p>No posts yet.</p>', pagination: pager(more) }) }
  }
  const single = async (row: Row): Promise<Rendered> => {
    const d = parse(row)
    const isPost = row.type_id === 'posts'
    const img = str(d.featuredImage)
    let categories = '', tags = ''
    if (isPost) {
      const ids = Array.isArray(d.categories) ? d.categories.map(String) : []
      if (ids.length) {
        const { results } = await db.prepare(`SELECT title, slug, data FROM documents WHERE ${LIVE} AND type_id = 'categories' AND root_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<{ title: string; slug: string; data: string }>()
        categories = results.map(c => `<a class="bz-term" href="/category/${esc(c.slug)}/">${esc(c.title)}</a>`).join(' ')
      }
      tags = (Array.isArray(d.tags) ? d.tags : []).map(t => `<a class="bz-term" href="/tag/${esc(slugOf(String(t)))}/">#${esc(t)}</a>`).join(' ')
    }
    const content = await safeContent(str(d.content))
    const isHome = str(d.path) === '/'
    const head = seoHead({ origin, path: isHome ? '/' : (isPost ? postPath(row) : str(d.path) || `/${row.slug}/`), kind: isHome ? 'home' : isPost ? 'post' : 'page', title: row.title, data: d, excerpt: str(d.excerpt), image: img || undefined,
      publishedAt: row.published_at, modifiedAt: row.updated_at, author: isPost && str(d.authorName) ? { name: str(d.authorName) } : undefined, tags: isPost && Array.isArray(d.tags) ? d.tags.map(String) : undefined }, seo)
    return { status: 200, data: d, head, body: fill(isPost ? theme.post : theme.page, {
      title: row.title, content, featured: img ? `<img src="${esc(img)}" alt="${esc(str(d.featuredImageAlt))}">` : '', date: isPost ? day(row.published_at, lang) : '',
      author: isPost ? str(d.authorName) : '', categories, tags
    }) }
  }

  // Home: a page whose path is "/", else the latest posts.
  if (path === '/') {
    const home = await byPath(db, '/')
    if (home && page === 1) return single(home)
    return archive(seo.siteName || theme.siteName || 'Home', seo.tagline || theme.tagline || '', '', [], 'home')
  }
  // A page of its own at this address wins over the built-in lists.
  const exact = await byPath(db, path)
  if (exact && page === 1) return single(exact)
  const postsPath = theme.postsPath || '/blog/'
  if (path === postsPath || path === postsPath.replace(/\/$/, '') || path === '/blog/' || path === '/blog') return archive('Blog', '', '', [], 'list')

  // Category, tag and author lists (WordPress addresses and the /blog/ ones).
  const term = /^\/(?:blog\/|news\/)?(category|tag|author)\/(.+?)\/?$/.exec(path)
  if (term) {
    const [, kind, raw] = term
    const slug = raw.split('/').pop()!
    if (kind === 'category') {
      const cat = await db.prepare(`SELECT root_id, title, data FROM documents WHERE ${LIVE} AND type_id = 'categories' AND slug = ? LIMIT 1`).bind(slug).first<{ root_id: string; title: string; data: string }>()
      if (cat) { const d = JSON.parse(cat.data || '{}'); return archive(cat.title, str(d.description), `AND EXISTS (SELECT 1 FROM json_each(json_extract(data, '$.categories')) WHERE value = ?)`, [cat.root_id], 'category', d) }
    } else if (kind === 'tag') {
      const known = await db.prepare(`SELECT extra FROM bizz_wp_map WHERE kind = 'tag' AND json_extract(extra, '$.slug') = ? LIMIT 1`).bind(slug).first<{ extra: string }>().catch(() => null)
      const name = known ? JSON.parse(known.extra).name as string : slug.replace(/-/g, ' ')
      return archive(`#${name}`, '', `AND EXISTS (SELECT 1 FROM json_each(json_extract(data, '$.tags')) WHERE lower(value) = lower(?))`, [name], 'list')
    } else {
      const who = await db.prepare(`SELECT json_extract(data, '$.authorName') AS n FROM documents WHERE ${LIVE} AND type_id = 'posts' AND json_extract(data, '$.authorSlug') = ? LIMIT 1`).bind(slug).first<{ n: string }>()
      if (who) return archive(who.n, '', `AND json_extract(data, '$.authorSlug') = ?`, [slug], 'list')
    }
  }

  const row = exact ?? (/^\/(blog|news)\/[^/]+\/?$/.test(path) ? await bySlug(db, 'posts', path.split('/').filter(Boolean)[1]) : null) ?? (/^\/[^/]+\/?$/.test(path) ? await bySlug(db, 'pages', path.replace(/\//g, '')) : null)
  if (row && page === 1) return single(row)
  return { status: 404, head: seoHead({ origin, path, kind: 'page', title: 'Page not found', data: { noindex: true } }, seo), body: theme.notFound }
}

async function shell(db: D1Database, theme: Theme, r: Rendered, url: URL, seo: Awaited<ReturnType<typeof seoSettings>>, lang: string, preview: boolean): Promise<string> {
  const [saved, footer] = await Promise.all([siteMenu(db, 'header'), siteMenu(db, 'footer')])
  const header = saved.length ? saved : (theme.menu ?? [])
  const site = seo.siteName || seo.orgName || theme.siteName || url.hostname
  const common = {
    'site.name': site, 'site.tagline': seo.tagline || theme.tagline, 'site.url': url.origin, year: new Date().getUTCFullYear(),
    'site.logo': theme.logo ? `<img src="${esc(theme.logo)}" alt="${esc(site)}">` : `<span>${esc(site)}</span>`,
    'menu.header': menuHtml(header, { currentPath: url.pathname }), 'menu.footer': menuHtml(footer, { currentPath: url.pathname })
  }
  const t = theme.tokens
  const h = r.head
  return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(h.title)}</title>${h.description ? `<meta name="description" content="${esc(h.description)}">` : ''}<link rel="canonical" href="${esc(h.canonical)}"><meta name="robots" content="${preview ? 'noindex,nofollow' : h.robots}">
${socialTags(h, r.data, site)}<script type="application/ld+json">${JSON.stringify(h.jsonLd).replace(/</g, '\\u003c')}</script>
${t.fontsUrl ? `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${esc(t.fontsUrl)}">` : ''}
<style>${baseCss(t)}\n${theme.css}</style></head><body class="bz-theme">${preview ? '<div style="position:sticky;top:0;z-index:99;background:#facc15;color:#111;text-align:center;font:600 14px system-ui;padding:6px">Theme preview – only you see this. <a href="/admin/wp-import?tab=theme" style="color:#111">Back to the theme</a></div>' : ''}
${fill(theme.header || BASE.header, common)}
${fill(r.body, common)}
${fill(theme.footer || BASE.footer, common)}
<script>(function(){var b=document.querySelector('.bz-nav-toggle'),n=document.querySelector('.bz-nav');if(b&&n)b.addEventListener('click',function(){n.classList.toggle('is-open')})})()</script></body></html>`
}
