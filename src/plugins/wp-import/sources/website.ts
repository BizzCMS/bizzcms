// Any public website (Wix, Squarespace pages, Blogger, Weebly, Kentico, Sitecore, Optimizely, DNN, Orchard, hand-made
// HTML): read the pages as a visitor sees them. Connect finds the page addresses (sitemaps named in robots.txt or at
// the usual places, else a short crawl from the home page) and keeps them on the import (info.extra); every batch
// then reads a few of those pages and cuts out the main content with extractPage(). No drafts, files or terms:
// images are fetched by the importer from the content, the header menu comes from the home page.
// "Update changed items" re-runs connect in the wizard, so new pages are found again then.
import { BaseSource, SourceError, numId, pathOf, readLimited, stripTags, unsafeUrl, type Paged } from '../source'
import type { WpCreds, WpInfo, WpItem, WpMenu } from '../types'
import { extractPage } from './extract'

const UA = 'BizzCMS-SiteImport/1.0 (+https://bizzcms.com)'
/** Workers stop a request after ~30 s of waiting; connect and every batch stay under this. */
const CONNECT_BUDGET = 17_000
const MAX_URLS = 2000
const MAX_SITEMAPS = 30 // with robots.txt and the home page, under the 50 outgoing requests a Worker may make per call on the free plan
const CRAWL_DEPTH = 3
const CRAWL_PAGES = 45 // same 50-request limit; links found but not read are still listed
/** Pages read per batch, whatever perPage the importer asks (it asks 10). Fixed, so batch N always covers the same
 *  addresses and nothing is skipped for time: 4 pages × 4.5 s timeout stays under ~18 s. */
const PER_BATCH = 4
const PAGE_TIMEOUT = 4_500

const FILE_EXT = /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|heic|mp[34]|m4a|wav|ogg|mov|avi|webm|wmv|zip|rar|7z|gz|tgz|tar|docx?|xlsx?|pptx?|odt|ods|csv|txt|xml|rss|atom|json|js|css|map|woff2?|ttf|otf|eot|exe|dmg|apk)$/i
const NON_CONTENT = /\/(tags?|category|categories|author|authors|search|label|cart|basket|checkout|login|log-in|logout|signin|sign-in|signup|sign-up|register|account|my-account|members?-area|wp-admin|wp-login\.php|feed|rss|amp|cdn-cgi)(\/|$)/i
const ARCHIVE_PAGE = /\/page\/\d+\/?$/i
const POST_PATH = /\/(blog|news|posts?|articles?)\/[^/]+|\/\d{4}\/\d{2}\//i
const POST_SITEMAP = /post|blog|article|news/i

const sameSite = (a: string, b: string) => a.toLowerCase().replace(/^www\./, '') === b.toLowerCase().replace(/^www\./, '')
const iso = (s: string | null | undefined) => { if (!s) return null; const t = Date.parse(s); return Number.isNaN(t) ? null : new Date(t).toISOString() }
const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)

interface Robots { sitemaps: string[]; allow: string[]; disallow: string[] }

/** robots.txt: Sitemap lines and the Allow/Disallow rules of the `*` group. */
function parseRobots(txt: string): Robots {
  const out: Robots = { sitemaps: [], allow: [], disallow: [] }
  let agents: string[] = [], lastWasAgent = false
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i)
    if (!m) continue
    const key = m[1]!.toLowerCase(), val = m[2]!.trim()
    if (key === 'sitemap') { if (val) out.sitemaps.push(val); continue }
    if (key === 'user-agent') { if (!lastWasAgent) agents = []; agents.push(val.toLowerCase()); lastWasAgent = true; continue }
    lastWasAgent = false
    if (!agents.includes('*') || !val) continue
    if (key === 'disallow') out.disallow.push(val.replace(/\*+$/, ''))
    else if (key === 'allow') out.allow.push(val.replace(/\*+$/, ''))
  }
  return out
}

/** Simple prefix match; the longer Allow rule wins over a Disallow. */
function disallowed(path: string, r: Robots): boolean {
  const d = Math.max(-1, ...r.disallow.filter(p => path.startsWith(p)).map(p => p.length))
  if (d < 0) return false
  return Math.max(-1, ...r.allow.filter(p => path.startsWith(p)).map(p => p.length)) < d
}

/** The <loc> addresses of a sitemap file. */
const locs = (xml: string) => [...xml.matchAll(/<loc\b[^>]*>\s*(?:<!\[CDATA\[)?\s*([\s\S]*?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map(m => stripTags(m[1] ?? ''))

/** Link targets of <a href> as written. */
const links = (html: string) => [...html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])([\s\S]*?)\1/gi)].map(m => (m[2] ?? '').replace(/&amp;/g, '&').trim())

function siteName(html: string): string {
  const tag = html.match(/<meta\b[^>]*(?:property|name)\s*=\s*["']og:site_name["'][^>]*>/i)?.[0]
  const v = tag?.match(/\bcontent\s*=\s*(["'])([\s\S]*?)\1/i)?.[2]
  return v ? stripTags(v) : ''
}
const titleTag = (html: string) => stripTags(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')

interface Found { origin: string; page: string[]; post: string[]; found: 'sitemap' | 'crawl' }

export class WebsiteSource extends BaseSource {
  private readonly found: Found | null
  constructor(readonly creds: WpCreds, allowLocal: boolean, info?: WpInfo | null) {
    super(creds.url, allowLocal)
    const e = info?.extra as Partial<Found> | undefined
    this.found = e && Array.isArray(e.page) && Array.isArray(e.post) ? { origin: String(e.origin || new URL(this.base).origin), page: e.page, post: e.post, found: e.found ?? 'sitemap' } : null
  }
  /** Menus are read from the home page, so the importer asks for them. */
  get authed(): boolean { return true }

  /** One GET, one request at a time, our own user agent, at most 3 redirects. Returns the final address too. */
  private async get(url: string, accept: string, timeout: number): Promise<{ res: Response; url: string }> {
    let target = url
    for (let hop = 0; hop <= 3; hop++) {
      const bad = unsafeUrl(target, this.allowLocal)
      if (bad) throw new SourceError(`address refused: ${bad}`)
      const res = await fetch(target, { redirect: 'manual', headers: { accept, 'user-agent': UA }, signal: AbortSignal.timeout(Math.max(500, timeout)) })
      const loc = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && loc) { await res.body?.cancel().catch(() => null); target = new URL(loc, target).toString(); continue }
      return { res, url: target }
    }
    throw new SourceError('too many redirects')
  }

  /** Text of an OK answer, or null (error status, wrong type, unreadable). */
  private async text(url: string, accept: string, timeout: number, max: number, type?: RegExp): Promise<{ body: string; url: string } | null> {
    try {
      const { res, url: final } = await this.get(url, accept, timeout)
      const ct = res.headers.get('content-type') ?? ''
      if (!res.ok || (type && ct && !type.test(ct))) { await res.body?.cancel().catch(() => null); return null }
      return { body: new TextDecoder().decode(await readLimited(res, max)), url: final }
    } catch { return null }
  }

  async html(url: string, max = 3 * 1048576): Promise<string> {
    const { res } = await this.get(url, 'text/html', 15_000)
    if (!res.ok) { await res.body?.cancel().catch(() => null); throw new SourceError(`HTTP ${res.status} for ${url}`) }
    return new TextDecoder().decode(await readLimited(res, max))
  }

  /** Connect: read the home page, then find the page addresses (sitemaps, else a crawl). */
  async info(): Promise<WpInfo> {
    const deadline = Date.now() + CONNECT_BUDGET
    const left = (cap: number) => Math.min(cap, deadline - Date.now())
    const baseHost = new URL(this.base).host
    const home = await this.text(this.base, 'text/html', left(8000), 3 * 1048576, /html/i)
    if (!home) throw new SourceError('The home page could not be read (no answer, an error, or not an HTML page).')
    const homeUrl = new URL(home.url)
    if (!sameSite(homeUrl.host, baseHost)) throw new SourceError(`The site sends visitors on to ${homeUrl.host}; enter that address instead.`)
    const origin = homeUrl.origin
    const root = new URL(this.base).pathname.replace(/\/$/, '')

    const page: string[] = [], post: string[] = [], seen = new Set<string>()
    /** Keep a same-site content address; returns its absolute form (for the crawl) or null. */
    const add = (raw: string, from: string, postHint = false): string | null => {
      let u: URL
      try { u = new URL(raw, from) } catch { return null }
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !sameSite(u.host, baseHost) || u.search) return null
      const p = u.pathname || '/'
      if (root && p !== root && !p.startsWith(root + '/')) return null
      if (FILE_EXT.test(p) || NON_CONTENT.test(p) || ARCHIVE_PAGE.test(p)) return null
      // /about and /about/ are one page, and /index.html is its folder.
      const key = p.replace(/\/index\.(html?|php|aspx?)$/i, '/').replace(/\/+$/, '') || '/'
      const abs = origin + p
      if (seen.has(key)) return abs
      if (page.length + post.length >= MAX_URLS) return null
      seen.add(key)
      ;(postHint || POST_PATH.test(p.slice(root.length)) ? post : page).push(p)
      return abs
    }

    const robotsTxt = await this.text(`${origin}/robots.txt`, 'text/plain', left(4000), 512 * 1024)
    const robots = parseRobots(robotsTxt && !/<html/i.test(robotsTxt.body) ? robotsTxt.body : '')

    // 1. Sitemaps: those robots.txt names, else the usual places; indexes are followed.
    const queue = robots.sitemaps.length ? [...robots.sitemaps] : ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml'].map(p => origin + root + p)
    const done = new Set<string>()
    while (queue.length && done.size < MAX_SITEMAPS && left(5000) > 1000 && page.length + post.length < MAX_URLS) {
      const sm = queue.shift()!
      if (done.has(sm) || /\.gz($|\?)/i.test(sm)) continue
      done.add(sm)
      const r = await this.text(sm, 'application/xml,text/xml;q=0.9,*/*;q=0.5', left(5000), 10 * 1048576)
      if (!r) continue
      if (/<sitemapindex\b/i.test(r.body)) { queue.push(...locs(r.body).filter(l => !done.has(l))); continue }
      if (!/<urlset\b/i.test(r.body)) continue
      const hint = POST_SITEMAP.test(new URL(r.url).pathname.split('/').pop() ?? '')
      for (const l of locs(r.body)) add(l, origin, hint)
    }
    let found: Found['found'] = 'sitemap'

    // 2. No sitemap: follow same-site links from the home page, breadth first, honouring robots.txt.
    if (!page.length && !post.length) {
      found = 'crawl'
      add(home.url, origin)
      const visited = new Set<string>([home.url.replace(/\/+$/, '')])
      let fetched = 1
      const next: { url: string; depth: number }[] = []
      const follow = (html: string, from: string, depth: number) => {
        for (const href of links(html)) {
          if (/^(#|javascript:|mailto:|tel:|data:)/i.test(href)) continue
          let path: string
          try { path = new URL(href, from).pathname } catch { continue }
          if (disallowed(path, robots)) continue
          const abs = add(href, from)
          if (!abs || depth > CRAWL_DEPTH) continue
          const k = abs.replace(/\/+$/, '')
          if (!visited.has(k)) { visited.add(k); next.push({ url: abs, depth }) }
        }
      }
      follow(home.body, home.url, 1)
      while (next.length && fetched < CRAWL_PAGES && left(5000) > 1000) {
        const { url, depth } = next.shift()!
        fetched++
        const r = await this.text(url, 'text/html', left(5000), 3 * 1048576, /html/i)
        if (!r || !sameSite(new URL(r.url).host, baseHost)) continue
        if (depth < CRAWL_DEPTH) follow(r.body, r.url, depth + 1)
      }
      // Addresses found but not read yet stay listed; a batch skips those that are not HTML pages.
    }
    // The home page is always imported (it becomes the new front page).
    const homePath = root + '/'
    if (!seen.has(root || '/')) { seen.add(root || '/'); page.unshift(homePath) }

    const facts = extractPage(home.body)
    const nav = facts.nav.length
    return {
      mode: 'crawl', cms: 'website', url: this.base,
      name: siteName(home.body) || facts.title || titleTag(home.body) || homeUrl.hostname,
      description: facts.description ?? undefined, language: facts.lang ?? undefined, logo: null,
      pageOnFront: page.some(p => (p.replace(/\/+$/, '') || '/') === (root || '/')) ? numId(pathOf(origin + homePath, this.base) ?? '/') : undefined,
      counts: { post: post.length, page: page.length, menu: nav ? 1 : 0 },
      can: { drafts: false, menus: true, redirects: false },
      extra: { origin, found, page, post } satisfies Found
    }
  }

  /** A few listed pages read and cut to their content; see PER_BATCH for why perPage is not followed. */
  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    void perPage
    const list = this.found?.[type] ?? []
    const total = list.length, pages = Math.ceil(total / PER_BATCH)
    const out: WpItem[] = []
    const baseHost = new URL(this.base).host
    for (const [i, p] of list.slice((page - 1) * PER_BATCH, page * PER_BATCH).entries()) {
      const url = this.found!.origin + p
      const r = await this.text(url, 'text/html', PAGE_TIMEOUT, 3 * 1048576, /html/i)
      if (!r || !sameSite(new URL(r.url).host, baseHost)) continue
      const f = extractPage(r.body)
      const path = pathOf(url, this.base) ?? p
      const seg = path.replace(/\/+$/, '').split('/').pop() ?? ''
      let last = seg
      try { last = decodeURIComponent(seg) } catch { /* keep as written */ }
      last = last.replace(/\.(html?|php|aspx?|jsp)$/i, '')
      const slug = path === '/' ? 'home' : slugify(last) || `page-${numId(path)}`
      const abs = (u: string | null) => (u ? this.abs(u) || null : null)
      const canon = abs(f.canonical)
      const norm = (u: string) => { try { const x = new URL(u); return `${x.host.replace(/^www\./, '')}${x.pathname.replace(/\/+$/, '')}` } catch { return u } }
      const image = abs(f.image)
      out.push({
        id: numId(path), type, status: 'publish', slug, link: url, path,
        title: f.title || titleTag(r.body) || slug, html: f.html, raw: false, excerpt: f.description ?? '',
        date: iso(f.published), modified: iso(f.modified) ?? iso(f.published), parent: 0, order: (page - 1) * PER_BATCH + i,
        author: f.author ? { name: f.author, slug: slugify(f.author) } : null,
        categories: [], tags: [],
        featured: type === 'post' && image ? { id: numId(image), url: image, alt: '' } : null,
        seo: { title: titleTag(r.body) || null, description: f.description, canonical: canon && norm(canon) !== norm(r.url) ? canon : null, noindex: f.noindex, image },
        lang: f.lang
      })
    }
    return { items: out, pages, total }
  }

  /** The home page's header menu as one menu. */
  async menus(): Promise<WpMenu[]> {
    const home = await this.text(this.found?.origin ? this.found.origin + new URL(this.base).pathname : this.base, 'text/html', 10_000, 3 * 1048576, /html/i)
    if (!home) return []
    const nav = extractPage(home.body).nav
    if (!nav.length) return []
    const items = nav.flatMap((l, i) => {
      let url: string
      try { url = new URL(l.href, home.url).toString() } catch { return [] }
      return [{ id: i + 1, title: l.label, url, path: pathOf(url, this.base), parent: 0, order: i }]
    })
    return items.length ? [{ id: 1, name: 'Main menu', slug: 'primary', locations: ['primary'], items }] : []
  }
}
