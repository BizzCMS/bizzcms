// Reading a Ghost 5 site through its Content API (/ghost/api/content/, read-only, published content only) with a
// Content API key (Ghost: Settings › Integrations › Add custom integration). Posts, pages, public tags, the site
// settings and both navigation menus; images in content and featured images are fetched by the importer itself.
// Mapping: Ghost has tags only, no categories. Every public tag becomes a BizzCMS tag; categories stay empty
// (terms('category') answers [] and items carry no category ids), because turning primary tags into categories
// would need every post read first to know which tags are primary, and would list them twice.
import { BaseSource, SourceError, numId, pathOf, stripTags, type Paged } from '../source'
import type { WpCreds, WpInfo, WpItem, WpMenu, WpTerm } from '../types'

const VERSION = 'v5.0'
const KEY_HINT = 'Create one in Ghost under Settings › Integrations › Add custom integration and copy its Content API key.'

interface GhostMeta { pagination?: { page?: number; limit?: number | string; pages?: number; total?: number } }
interface GhostNav { label?: string; url?: string }
interface GhostSettings { title?: string; description?: string; logo?: string | null; icon?: string | null; lang?: string; url?: string; navigation?: GhostNav[]; secondary_navigation?: GhostNav[] }
interface GhostTag { id: string; name?: string; slug?: string; description?: string | null; visibility?: string; url?: string; meta_title?: string | null; meta_description?: string | null; canonical_url?: string | null; og_image?: string | null; count?: { posts?: number } }
interface GhostAuthor { name?: string; slug?: string; website?: string | null }
interface GhostPost {
  id: string; slug?: string; title?: string; html?: string | null; url?: string; custom_excerpt?: string | null; excerpt?: string | null
  published_at?: string | null; updated_at?: string | null; feature_image?: string | null; feature_image_alt?: string | null; featured?: boolean
  meta_title?: string | null; meta_description?: string | null; canonical_url?: string | null; og_image?: string | null
  tags?: GhostTag[]; authors?: GhostAuthor[]
}

/** Ghost dates (2019-10-29T08:52:25.000+00:00) as ISO with Z. */
const iso = (d: string | null | undefined) => { if (!d) return null; const t = new Date(d); return isNaN(t.getTime()) ? null : t.toISOString() }
const isPublicTag = (t: GhostTag) => t.visibility !== 'internal' && !String(t.name ?? '').startsWith('#')

export class GhostSource extends BaseSource {
  private settingsCache: GhostSettings | null = null
  constructor(private readonly creds: WpCreds, allowLocal: boolean, readonly known?: WpInfo | null) {
    super(creds.url, allowLocal)
  }
  get authed(): boolean { return true }

  /** GET a Content API route; the key goes in the query string and never into messages. */
  private async api<T>(route: string, params: Record<string, string | number> = {}): Promise<T & { meta?: GhostMeta }> {
    if (!this.creds.key) throw new SourceError(`A Content API key is needed. ${KEY_HINT}`)
    const qs = new URLSearchParams({ key: this.creds.key, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) })
    try {
      return await this.json<T & { meta?: GhostMeta }>(`${this.base}ghost/api/content/${route}?${qs}`, { 'accept-version': VERSION }, 'The Ghost Content API')
    } catch (e) {
      const m = (e as Error).message
      if (/HTTP 40[13]\b/.test(m)) throw new SourceError(`The Content API key was not accepted. ${KEY_HINT}`)
      if (/HTTP 404\b|did not answer with JSON/.test(m)) throw new SourceError('No Ghost Content API at this address (/ghost/api/content/). Enter the address of the Ghost site itself.')
      throw e
    }
  }

  private async settings(): Promise<GhostSettings> {
    if (!this.settingsCache) this.settingsCache = (await this.api<{ settings: GhostSettings }>('settings/')).settings ?? {}
    return this.settingsCache
  }

  private async total(route: string, extra: Record<string, string | number> = {}): Promise<number> {
    try { return Number((await this.api<Record<string, unknown>>(route, { limit: 1, fields: 'id', ...extra })).meta?.pagination?.total ?? 0) } catch { return 0 }
  }

  async info(): Promise<WpInfo> {
    const s = await this.settings() // also checks the key: a wrong one throws here
    const [post, page, post_tag] = await Promise.all([this.total('posts/'), this.total('pages/'), this.total('tags/', { filter: 'visibility:public' })])
    const menu = (s.navigation?.length ? 1 : 0) + (s.secondary_navigation?.length ? 1 : 0)
    return {
      mode: 'rest', cms: 'ghost', name: s.title ?? '', description: s.description ?? '', url: this.base, language: s.lang || undefined,
      logo: s.logo ? this.abs(s.logo) : null, icon: s.icon ? this.abs(s.icon) : null,
      counts: { post, page, post_tag, category: 0, menu },
      can: { drafts: false, menus: true, redirects: false }
    }
  }

  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> {
    if (taxonomy === 'category') return { items: [], pages: 0, total: 0 }
    const r = await this.api<{ tags: GhostTag[] }>('tags/', { filter: 'visibility:public', include: 'count.posts', limit: Math.min(perPage, 100), page })
    const items = (r.tags ?? []).filter(isPublicTag).map((t): WpTerm => ({
      id: numId(t.id), taxonomy: 'post_tag', name: t.name ?? '', slug: t.slug ?? '', description: stripTags(t.description ?? ''), parent: 0, count: t.count?.posts ?? 0,
      path: pathOf(t.url, this.base), seo: { title: t.meta_title ?? null, description: t.meta_description ?? null, canonical: t.canonical_url ?? null, image: t.og_image ?? null }
    }))
    return { items, pages: r.meta?.pagination?.pages ?? page, total: r.meta?.pagination?.total ?? items.length }
  }

  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    const route = type === 'post' ? 'posts/' : 'pages/'
    const r = await this.api<{ posts?: GhostPost[]; pages?: GhostPost[] }>(route, { include: 'tags,authors', formats: 'html', limit: Math.min(perPage, 100), page, order: 'published_at asc' })
    const list = (type === 'post' ? r.posts : r.pages) ?? []
    const items = list.map((p): WpItem => {
      const a = p.authors?.[0]
      return {
        id: numId(p.id), type, status: 'publish', slug: p.slug ?? '', link: p.url ?? '', path: pathOf(p.url, this.base) ?? `/${p.slug}/`,
        title: p.title ?? '', html: p.html ?? '', raw: false, excerpt: (p.custom_excerpt || p.excerpt || '').trim(),
        date: iso(p.published_at), modified: iso(p.updated_at) ?? iso(p.published_at),
        author: a?.name ? { name: a.name, slug: a.slug ?? '', url: a.website || undefined } : null,
        categories: [], tags: (p.tags ?? []).filter(isPublicTag).map(t => numId(t.id)),
        featured: p.feature_image ? { id: numId(this.abs(p.feature_image)), url: this.abs(p.feature_image), alt: p.feature_image_alt ?? '' } : null,
        seo: { title: p.meta_title ?? null, description: p.meta_description ?? null, canonical: p.canonical_url ?? null, image: p.og_image ? this.abs(p.og_image) : null },
        sticky: Boolean(p.featured)
      }
    })
    return { items, pages: r.meta?.pagination?.pages ?? page, total: r.meta?.pagination?.total ?? items.length }
  }

  /** Ghost's two flat menus: navigation (header) and secondary navigation (footer). */
  async menus(): Promise<WpMenu[]> {
    const s = await this.settings()
    const menu = (id: number, slug: string, name: string, location: string, nav: GhostNav[] | undefined): WpMenu | null => {
      if (!nav?.length) return null
      return { id, name, slug, locations: [location], items: nav.map((n, i) => {
        const url = n.url ? (n.url.startsWith('#') ? n.url : this.abs(n.url) || n.url) : '#'
        return { id: numId(`${slug}:${i}:${n.url ?? ''}`), title: n.label ?? '', url, path: url.startsWith('#') ? null : pathOf(url, this.base), parent: 0, order: i }
      }) }
    }
    return [menu(1, 'primary', 'Navigation', 'primary', s.navigation), menu(2, 'secondary', 'Secondary navigation', 'footer', s.secondary_navigation)].filter((m): m is WpMenu => m !== null)
  }
}
