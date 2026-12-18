// Reading a WordPress site: our companion plugin (/wp-json/bizzcms-migrator/v1, connection key) when it is there,
// otherwise the public REST API (/wp-json/wp/v2), optionally with an application password for drafts and menus.
// Safe fetch: only http(s), no user/password in links, no IP addresses or internal names (except when this
// BizzCMS itself runs on localhost, for local tests), at most 3 redirects, size-limited answers.
import type { WpCreds, WpInfo, WpItem, WpMedia, WpTerm, WpMenu, WpRedirect, WpSeo } from './types'

const UA = 'BizzCMS-WP-Import/1.0 (+https://bizzcms.com)'

export class SourceError extends Error {}

/** Why a link may not be fetched, or null. `allowLocal`: this BizzCMS runs on localhost (development). */
export function unsafeUrl(raw: string, allowLocal: boolean): string | null {
  let u: URL
  try { u = new URL(raw) } catch { return 'not a valid address' }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'only http and https addresses'
  if (u.username || u.password) return 'no user name or password in the address'
  if (allowLocal) return null
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (/^\d+(\.\d+){3}$/.test(host) || host.includes(':') || host.startsWith('[')) return 'no IP addresses, use a host name'
  if (!host.includes('.') || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/.test(host)) return 'no internal host names'
  return null
}

/** Normalised site address: https://example.com/ (path kept for sites in a folder). */
export function siteBase(raw: string): string {
  let s = raw.trim()
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  const u = new URL(s)
  u.hash = ''; u.search = ''
  u.pathname = u.pathname.replace(/\/wp-json.*$/, '').replace(/\/wp-admin.*$/, '').replace(/\/+$/, '') + '/'
  return u.toString()
}

export async function safeFetch(url: string, init: RequestInit & { allowLocal: boolean; maxBytes?: number }): Promise<Response> {
  let target = url
  for (let hop = 0; hop <= 3; hop++) {
    const bad = unsafeUrl(target, init.allowLocal)
    if (bad) throw new SourceError(`address refused: ${bad}`)
    const res = await fetch(target, { ...init, redirect: 'manual', headers: { 'user-agent': UA, ...(init.headers as Record<string, string> ?? {}) } })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      // Credentials only go to the same host.
      const next = new URL(res.headers.get('location')!, target)
      if (next.host !== new URL(target).host && init.headers) init = { ...init, headers: { accept: (init.headers as Record<string, string>).accept ?? '*/*' } }
      target = next.toString()
      continue
    }
    return res
  }
  throw new SourceError('too many redirects')
}

export async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? '0') > maxBytes) throw new SourceError(`larger than ${Math.round(maxBytes / 1048576)} MB`)
  if (!res.body) return new Uint8Array()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) { await reader.cancel().catch(() => null); throw new SourceError(`larger than ${Math.round(maxBytes / 1048576)} MB`) }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.byteLength }
  return out
}

const decode = (s: unknown) => String(s ?? '').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&hellip;/g, '…').replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&rsquo;/g, '’').replace(/&lsquo;/g, '‘').replace(/&rdquo;/g, '”').replace(/&ldquo;/g, '“').replace(/&amp;/g, '&')
export const stripTags = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()

/** Path of a link on the source site (/about-us/), or null for other sites. */
export function pathOf(link: string | undefined | null, base: string): string | null {
  if (!link) return null
  try {
    const u = new URL(link, base), b = new URL(base)
    if (u.host.replace(/^www\./, '') !== b.host.replace(/^www\./, '')) return null
    let p = u.pathname
    const root = b.pathname.replace(/\/$/, '')
    if (root && p.startsWith(root)) p = p.slice(root.length) || '/'
    return p || '/'
  } catch { return null }
}

export interface Paged<T> { items: T[]; pages: number; total: number }

/** What the importer and the theme convert need from an old site, whatever it runs on. Every reader answers in the
 *  shapes of ./types (posts, pages, files, terms, menus, redirects), so everything after reading is shared. */
export interface ImportSource {
  /** The site's address, ending in a slash. */
  readonly base: string
  /** Local addresses may be fetched (only when BizzCMS itself runs locally). */
  readonly allowLocal: boolean
  /** true when the connection can read menus (and usually drafts). */
  readonly authed: boolean
  /** Shown in the report when menus cannot be read this way. */
  readonly noMenus?: string
  info(): Promise<WpInfo>
  terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>>
  media(page: number, perPage: number): Promise<Paged<WpMedia>>
  items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>>
  menus(): Promise<WpMenu[]>
  redirects(): Promise<WpRedirect[]>
  theme(): Promise<Record<string, unknown> | null>
  html(url: string, max?: number): Promise<string>
}

/** A stable number for a text id (UUIDs and the like), so every source fits the numeric ids of ./types. */
export function numId(s: string | number | null | undefined): number {
  if (typeof s === 'number') return s
  if (!s) return 0
  if (/^\d{1,15}$/.test(s)) return Number(s)
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 ^ c, 2246822519) >>> 0 }
  return (h1 * 2 ** 20 + (h2 & 0xfffff)) || 1
}

/** Paging for APIs that give no total: one more page while pages come back full. */
export function pagedOpen<T>(items: T[], page: number, perPage: number, total = 0): Paged<T> {
  return { items, pages: items.length >= perPage ? page + 1 : page, total: total || (page - 1) * perPage + items.length }
}

/** Shared helpers for sources that read a JSON API and public pages. */
export abstract class BaseSource implements ImportSource {
  readonly base: string
  constructor(url: string, readonly allowLocal: boolean) { this.base = siteBase(url) }
  get authed(): boolean { return false }
  abstract info(): Promise<WpInfo>
  async terms(_t: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> { return pagedOpen([], page, perPage) }
  async media(page: number, perPage: number): Promise<Paged<WpMedia>> { return pagedOpen([], page, perPage) }
  abstract items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>>
  async menus(): Promise<WpMenu[]> { return [] }
  async redirects(): Promise<WpRedirect[]> { return [] }
  async theme(): Promise<Record<string, unknown> | null> { return null }
  /** GET JSON with a size limit; a clear error for HTML or failed answers. */
  protected async json<T>(url: string, headers: Record<string, string> = {}, what = 'The site'): Promise<T> {
    const res = await safeFetch(url, { headers: { accept: 'application/json', ...headers }, allowLocal: this.allowLocal })
    const text = new TextDecoder().decode(await readLimited(res, 25 * 1048576))
    let data: unknown
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new SourceError(`${what} did not answer with JSON (HTTP ${res.status}).`) }
    if (!res.ok) {
      const d = data as { message?: string; errors?: { title?: string; detail?: string; message?: string }[]; error?: string }
      const msg = d?.message || d?.errors?.[0]?.detail || d?.errors?.[0]?.title || d?.errors?.[0]?.message || d?.error
      throw new SourceError(`${what}: HTTP ${res.status}${msg ? ` – ${stripTags(String(msg))}` : ''}`)
    }
    return data as T
  }
  async html(url: string, max = 3 * 1048576): Promise<string> {
    const res = await safeFetch(url, { headers: { accept: 'text/html' }, allowLocal: this.allowLocal })
    if (!res.ok) throw new SourceError(`HTTP ${res.status} for ${url}`)
    return new TextDecoder().decode(await readLimited(res, max))
  }
  /** An absolute address on this site (or the given address when it is already absolute). */
  protected abs(u: string | null | undefined): string { if (!u) return ''; try { return new URL(u, this.base).toString() } catch { return '' } }
}

export class WpSource implements ImportSource {
  readonly base: string
  readonly allowLocal: boolean
  mode: 'companion' | 'rest' = 'rest'
  constructor(readonly creds: WpCreds, allowLocal: boolean) {
    this.base = siteBase(creds.url)
    this.allowLocal = allowLocal
    if (creds.key) this.mode = 'companion'
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json' }
    if (this.mode === 'companion' && this.creds.key) h['x-bizzcms-key'] = this.creds.key
    else if (this.creds.user && this.creds.password) h.authorization = 'Basic ' + btoa(unescape(encodeURIComponent(`${this.creds.user}:${this.creds.password.replace(/\s+/g, '')}`)))
    return h
  }
  get authed(): boolean { return this.mode === 'companion' || Boolean(this.creds.user && this.creds.password) }

  /** GET a REST route. Sites without pretty permalinks answer under ?rest_route=, which is tried when /wp-json/ 404s. */
  async api<T>(route: string, params: Record<string, string | number> = {}): Promise<{ data: T; total: number; pages: number }> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
    const tries = [`${this.base}wp-json${route}${qs.size ? `?${qs}` : ''}`, `${this.base}?rest_route=${encodeURIComponent(route)}${qs.size ? `&${qs}` : ''}`]
    let last = ''
    for (const url of tries) {
      let res: Response
      try { res = await safeFetch(url, { headers: this.headers(), allowLocal: this.allowLocal }) } catch (e) { last = (e as Error).message; continue }
      if (res.status === 404 && url === tries[0]) { last = 'not found'; continue }
      const text = new TextDecoder().decode(await readLimited(res, 25 * 1048576))
      let data: unknown
      try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new SourceError(`${route}: the site did not answer with JSON (HTTP ${res.status})`) }
      if (!res.ok) {
        const msg = (data as { message?: string })?.message
        throw new SourceError(`${route}: HTTP ${res.status}${msg ? ` – ${stripTags(msg)}` : ''}`)
      }
      return { data: data as T, total: Number(res.headers.get('x-wp-total') ?? '0'), pages: Number(res.headers.get('x-wp-totalpages') ?? '0') }
    }
    throw new SourceError(`${route}: ${last || 'no answer'}`)
  }

  private async count(route: string, extra: Record<string, string | number> = {}): Promise<number> {
    try { return (await this.api<unknown[]>(route, { per_page: 1, ...extra })).total } catch { return 0 }
  }

  /** Connect: find out what the site is and what can be read. */
  async info(): Promise<WpInfo> {
    if (this.mode === 'companion') {
      try {
        const { data } = await this.api<Omit<WpInfo, 'mode' | 'can'>>('/bizzcms-migrator/v1/info')
        return { ...data, url: this.base, mode: 'companion', can: { drafts: true, menus: true, redirects: Boolean(data.redirects) } }
      } catch (e) {
        if (/401/.test((e as Error).message)) throw new SourceError('The connection key was not accepted. Create a new one under Tools › Move to BizzCMS on the WordPress site.')
        if (/not found|404/.test((e as Error).message)) throw new SourceError('The BizzCMS Migrator plugin is not active on that site. Activate it, or leave the key empty to use the public REST API.')
        throw e
      }
    }
    const { data: root } = await this.api<{ name?: string; description?: string; url?: string; home?: string; namespaces?: string[]; site_logo?: number; site_icon_url?: string }>('/')
    const ns = root.namespaces ?? []
    const status: Record<string, string> = this.authed ? { status: 'publish,draft,pending,private,future' } : {}
    let authOk = false
    if (this.authed) {
      try { await this.api('/wp/v2/users/me', { context: 'edit' }); authOk = true } catch { throw new SourceError('The user name or application password was not accepted (Users › Profile › Application Passwords on the WordPress site).') }
    }
    const [post, page, attachment, category, post_tag] = await Promise.all([
      this.count('/wp/v2/posts', status), this.count('/wp/v2/pages', status), this.count('/wp/v2/media'), this.count('/wp/v2/categories'), this.count('/wp/v2/tags')
    ])
    let menu = 0
    if (authOk) menu = await this.count('/wp/v2/menus')
    return {
      mode: 'rest', name: decode(root.name ?? ''), description: decode(root.description ?? ''), url: this.base,
      counts: { post, page, attachment, category, post_tag, menu },
      seo: ns.includes('yoast/v1') ? 'yoast' : ns.some(n => n.startsWith('rankmath')) ? 'rankmath' : null,
      multilingual: ns.includes('pll/v1') ? { plugin: 'polylang', default: '', languages: [] } : null,
      icon: root.site_icon_url || null,
      can: { drafts: authOk, menus: authOk, redirects: false }
    }
  }

  /** One page of terms. */
  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<{ items: WpTerm[]; pages: number; total: number }> {
    if (this.mode === 'companion') {
      const r = await this.api<WpTerm[]>('/bizzcms-migrator/v1/terms', { taxonomy, page, per_page: perPage })
      return { items: r.data, pages: r.pages, total: r.total }
    }
    const r = await this.api<Record<string, unknown>[]>(taxonomy === 'category' ? '/wp/v2/categories' : '/wp/v2/tags', { page, per_page: perPage, orderby: 'id', order: 'asc' })
    return { items: r.data.map(t => restTerm(t, taxonomy, this.base)), pages: r.pages, total: r.total }
  }

  async media(page: number, perPage: number): Promise<{ items: WpMedia[]; pages: number; total: number }> {
    if (this.mode === 'companion') {
      const r = await this.api<WpMedia[]>('/bizzcms-migrator/v1/items', { type: 'attachment', page, per_page: perPage })
      return { items: r.data, pages: r.pages, total: r.total }
    }
    const r = await this.api<Record<string, unknown>[]>('/wp/v2/media', { page, per_page: perPage, orderby: 'id', order: 'asc', _embed: 'author' })
    return { items: r.data.map(m => restMedia(m, this.base)), pages: r.pages, total: r.total }
  }

  async items(type: 'post' | 'page', page: number, perPage: number): Promise<{ items: WpItem[]; pages: number; total: number }> {
    if (this.mode === 'companion') {
      const r = await this.api<WpItem[]>('/bizzcms-migrator/v1/items', { type, page, per_page: perPage })
      return { items: r.data, pages: r.pages, total: r.total }
    }
    const params: Record<string, string | number> = { page, per_page: perPage, orderby: 'id', order: 'asc', _embed: 'author,wp:featuredmedia' }
    if (this.authed) params.status = 'publish,draft,pending,private,future'
    const r = await this.api<Record<string, unknown>[]>(type === 'post' ? '/wp/v2/posts' : '/wp/v2/pages', params)
    return { items: r.data.map(p => restItem(p, type, this.base)), pages: r.pages, total: r.total }
  }

  async menus(): Promise<WpMenu[]> {
    if (this.mode === 'companion') return (await this.api<WpMenu[]>('/bizzcms-migrator/v1/menus')).data
    if (!this.authed) return []
    const menus = (await this.api<{ id: number; name: string; slug: string; locations?: string[] }[]>('/wp/v2/menus', { per_page: 100, context: 'edit' })).data
    const out: WpMenu[] = []
    for (const m of menus) {
      const items = (await this.api<Record<string, unknown>[]>('/wp/v2/menu-items', { menus: m.id, per_page: 100, context: 'edit' })).data
      out.push({ id: m.id, name: decode(m.name), slug: m.slug, locations: m.locations ?? [], items: items.map(i => ({
        id: Number(i.id), title: decode((i.title as { rendered?: string })?.rendered ?? ''), url: String(i.url ?? ''), path: pathOf(String(i.url ?? ''), this.base),
        parent: Number(i.parent ?? 0), order: Number(i.menu_order ?? 0), objectType: String(i.object ?? ''), objectId: Number(i.object_id ?? 0), target: String(i.target ?? '')
      })) })
    }
    return out
  }

  async redirects(): Promise<WpRedirect[]> {
    if (this.mode !== 'companion') return []
    return (await this.api<WpRedirect[]>('/bizzcms-migrator/v1/redirects')).data
  }

  async theme(): Promise<Record<string, unknown> | null> {
    if (this.mode !== 'companion') return null
    try { return (await this.api<Record<string, unknown>>('/bizzcms-migrator/v1/theme')).data } catch { return null }
  }

  /** A public page's HTML (for the theme convert). */
  async html(url: string, max = 3 * 1048576): Promise<string> {
    const res = await safeFetch(url, { headers: { accept: 'text/html' }, allowLocal: this.allowLocal })
    if (!res.ok) throw new SourceError(`HTTP ${res.status} for ${url}`)
    return new TextDecoder().decode(await readLimited(res, max))
  }
}

function yoastSeo(y: unknown): WpSeo | undefined {
  if (!y || typeof y !== 'object') return undefined
  const h = y as { title?: string; description?: string; canonical?: string; robots?: { index?: string }; og_image?: { url?: string }[] }
  return { title: h.title ? decode(h.title) : null, description: h.description ? decode(h.description) : null, canonical: h.canonical ?? null, noindex: h.robots?.index === 'noindex', image: h.og_image?.[0]?.url ?? null }
}

function restTerm(t: Record<string, unknown>, taxonomy: 'category' | 'post_tag', base: string): WpTerm {
  return {
    id: Number(t.id), taxonomy, name: decode(t.name), slug: String(t.slug ?? ''), description: String(t.description ?? ''), parent: Number(t.parent ?? 0), count: Number(t.count ?? 0),
    path: pathOf(String(t.link ?? ''), base), seo: yoastSeo(t.yoast_head_json), lang: typeof t.lang === 'string' ? t.lang : null,
    translations: t.translations && typeof t.translations === 'object' ? t.translations as Record<string, number> : undefined
  }
}

function restMedia(m: Record<string, unknown>, base: string): WpMedia {
  const author = (m._embedded as { author?: { name?: string }[] } | undefined)?.author?.[0]
  return {
    id: Number(m.id), type: 'attachment', url: String(m.source_url ?? ''), title: decode((m.title as { rendered?: string })?.rendered ?? ''), alt: String(m.alt_text ?? ''),
    caption: stripTags((m.caption as { rendered?: string })?.rendered ?? ''), mime: String(m.mime_type ?? ''), credit: author?.name ? decode(author.name) : null, license: null,
    link: String(m.link ?? ''), path: pathOf(String(m.link ?? ''), base), date: m.date_gmt ? `${m.date_gmt}Z` : null, modified: m.modified_gmt ? `${m.modified_gmt}Z` : null
  }
}

function restItem(p: Record<string, unknown>, type: 'post' | 'page', base: string): WpItem {
  const emb = (p._embedded ?? {}) as { author?: { name?: string; slug?: string; url?: string }[]; 'wp:featuredmedia'?: { id?: number; source_url?: string; alt_text?: string }[] }
  const a = emb.author?.[0], f = emb['wp:featuredmedia']?.[0]
  const r = (k: string) => (p[k] as { rendered?: string; raw?: string } | undefined)
  return {
    id: Number(p.id), type, status: String(p.status ?? 'publish'), slug: String(p.slug ?? ''), link: String(p.link ?? ''), path: pathOf(String(p.link ?? ''), base) ?? `/${p.slug}/`,
    title: decode(r('title')?.rendered ?? ''), html: r('content')?.rendered ?? '', raw: false, excerpt: stripTags(r('excerpt')?.rendered ?? ''),
    date: p.date_gmt ? `${p.date_gmt}Z` : null, modified: p.modified_gmt ? `${p.modified_gmt}Z` : null, parent: Number(p.parent ?? 0), order: Number(p.menu_order ?? 0),
    author: a?.name ? { name: decode(a.name), slug: a.slug ?? '', url: a.url || undefined } : null,
    categories: Array.isArray(p.categories) ? p.categories.map(Number) : [], tags: Array.isArray(p.tags) ? p.tags.map(Number) : [],
    featured: Number(p.featured_media) ? { id: Number(p.featured_media), url: f?.source_url ?? null, alt: f?.alt_text ?? '' } : null,
    seo: yoastSeo(p.yoast_head_json), lang: typeof p.lang === 'string' ? p.lang : null,
    translations: p.translations && typeof p.translations === 'object' ? p.translations as Record<string, number> : undefined, sticky: Boolean(p.sticky)
  }
}
