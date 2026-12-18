// Reading a Webflow site with the Data API v2 (https://api.webflow.com/v2) and a site API token (Site settings ›
// Apps & integrations › API access; read scopes: sites:read, pages:read, cms:read, assets:read).
// Posts = the live items of the main CMS collection (the one with a RichText field and the most items), categories
// and tags = the collections its Reference / MultiReference fields point to, pages = static pages (the API has no
// page content, so the public page is read and its main content kept), files = site assets.
// What connecting found (site id, collection ids, field slugs) is kept in info.extra and handed back on every batch.
import { BaseSource, SourceError, safeFetch, readLimited, numId, stripTags, type Paged } from '../source'
import type { WpCreds, WpInfo, WpItem, WpMedia, WpTerm } from '../types'
import { extractPage } from './extract'

const API = 'https://api.webflow.com/v2'

interface WfSite { id: string; displayName?: string; shortName?: string; customDomains?: { url?: string }[]; timeZone?: string; locales?: { primary?: { tag?: string } } }
interface WfField { id: string; slug?: string; displayName?: string; type: string; validations?: { collectionId?: string } | null }
interface WfCollection { id: string; displayName?: string; slug?: string; fields?: WfField[] }
interface WfItem { id: string; createdOn?: string; lastUpdated?: string; lastPublished?: string; isArchived?: boolean; isDraft?: boolean; fieldData?: Record<string, unknown> }
interface WfPage { id: string; title?: string; slug?: string; collectionId?: string | null; publishedPath?: string; draft?: boolean; archived?: boolean; createdOn?: string; lastUpdated?: string; seo?: { title?: string | null; description?: string | null } | null; openGraph?: { title?: string | null; description?: string | null } | null }
interface WfAsset { id: string; contentType?: string; hostedUrl?: string; originalFileName?: string; displayName?: string; altText?: string | null; createdOn?: string; lastUpdated?: string }
interface WfList { pagination?: { total?: number } }

/** What info() chose; stored in info.extra. */
interface WfExtra {
  siteId: string
  posts?: { id: string; slug: string; body: string; excerpt?: string; image?: string; date?: string; seoTitle?: string; seoDescription?: string; category?: string; tags?: string }
  category?: { id: string; slug: string }
  tags?: { id: string; slug: string }
}

const host = (u: string) => { try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, '') } catch { return '' } }
const pick = (fields: WfField[], types: string[], re?: RegExp) => fields.find(f => types.includes(f.type) && f.slug && (!re || re.test(f.slug)))
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** Utility pages Webflow adds to every site (password, not found, search results); none of them is content. */
const UTILITY = /^(401|404|search|password|access-denied|sign-up|log-in|reset-password|update-password|user-account)$/i

export class WebflowSource extends BaseSource {
  private extra: WfExtra | null
  constructor(private readonly creds: WpCreds, allowLocal: boolean, info?: WpInfo | null) {
    super(creds.url, allowLocal)
    this.extra = (info?.extra as WfExtra | undefined)?.siteId ? info!.extra as unknown as WfExtra : null
  }

  /** GET an API route with the token. The token never goes into an error message. */
  private async api<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
    if (!this.creds.token) throw new SourceError('A Webflow site API token is needed (Site settings › Apps & integrations › API access, read access to sites, pages, CMS and assets).')
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
    const res = await safeFetch(`${API}${path}${qs.size ? `?${qs}` : ''}`, { headers: { accept: 'application/json', authorization: `Bearer ${this.creds.token.trim()}` }, allowLocal: false })
    if (res.status === 429) throw new SourceError('Webflow: too many requests for this token. Wait a minute and continue the import; it resumes where it stopped.')
    if (res.status === 401) throw new SourceError('Webflow did not accept the API token. Create a new site token under Site settings › Apps & integrations › API access.')
    const text = new TextDecoder().decode(await readLimited(res, 25 * 1048576))
    let data: unknown
    try { data = JSON.parse(text) } catch { throw new SourceError(`Webflow did not answer with JSON (HTTP ${res.status}).`) }
    if (res.status === 403) throw new SourceError('The Webflow token lacks a read scope (it needs sites, pages, CMS and assets read access).')
    if (!res.ok) {
      const msg = (data as { message?: string })?.message
      throw new SourceError(`Webflow: HTTP ${res.status}${msg ? ` – ${stripTags(String(msg))}` : ''}`)
    }
    return data as T
  }

  /** One page of a list route (offset/limit, at most 100 per request). */
  private async list<T>(path: string, key: string, page: number, perPage: number): Promise<Paged<T>> {
    const items: T[] = []
    let total = 0, offset = (page - 1) * perPage
    const end = offset + perPage
    while (offset < end) {
      const limit = Math.min(100, end - offset)
      const r = await this.api<WfList & Record<string, unknown>>(path, { offset, limit })
      const got = (r[key] as T[] | undefined) ?? []
      items.push(...got)
      total = Number(r.pagination?.total ?? 0)
      offset += got.length
      if (got.length < limit) break
    }
    if (!total) return { items, pages: items.length >= perPage ? page + 1 : page, total: (page - 1) * perPage + items.length }
    return { items, pages: Math.max(1, Math.ceil(total / perPage)), total }
  }

  private async liveCount(collectionId: string): Promise<number> {
    try { return Number((await this.api<WfList>(`/collections/${collectionId}/items/live`, { limit: 1 })).pagination?.total ?? 0) } catch (e) {
      if (/too many requests/.test((e as Error).message)) throw e
      return 0
    }
  }

  /** All pages of the site (a few requests: 100 per request). */
  private async allPages(siteId: string): Promise<WfPage[]> {
    const out: WfPage[] = []
    for (let offset = 0; offset < 5000; offset += 100) {
      const r = await this.api<{ pages?: WfPage[] } & WfList>(`/sites/${siteId}/pages`, { offset, limit: 100 })
      out.push(...(r.pages ?? []))
      if ((r.pages ?? []).length < 100) break
    }
    return out
  }

  /** Static content pages: no collection templates, drafts, archived or utility pages. */
  private staticPages(pages: WfPage[]): WfPage[] {
    return pages.filter(p => !p.collectionId && !p.draft && !p.archived && !UTILITY.test(p.slug ?? '') && p.publishedPath !== undefined && p.publishedPath !== null)
  }

  private async ensureExtra(): Promise<WfExtra> {
    if (!this.extra) this.extra = (await this.info()).extra as unknown as WfExtra
    return this.extra
  }

  async info(): Promise<WpInfo> {
    const sites = (await this.api<{ sites?: WfSite[] }>('/sites')).sites ?? []
    if (!sites.length) throw new SourceError('The Webflow token gives access to no site.')
    const want = host(this.base)
    const site = sites.find(s => (s.customDomains ?? []).some(d => host(d.url ?? '') === want) || (s.shortName && `${s.shortName}.webflow.io` === want))
      ?? (sites.length === 1 ? sites[0] : null)
    if (!site) throw new SourceError(`No Webflow site of this token has the address ${want}. Sites: ${sites.map(s => s.displayName || s.shortName || s.id).join(', ')}.`)

    // Collections with their fields; the posts collection is the one with a RichText field and the most live items.
    const list = (await this.api<{ collections?: { id: string }[] }>(`/sites/${site.id}/collections`)).collections ?? []
    const cols: WfCollection[] = []
    for (const c of list) cols.push(await this.api<WfCollection>(`/collections/${c.id}`))
    const byId = new Map(cols.map(c => [c.id, c]))
    const rich = cols.filter(c => (c.fields ?? []).some(f => f.type === 'RichText'))
    const counted: { c: WfCollection; n: number }[] = []
    for (const c of rich) counted.push({ c, n: await this.liveCount(c.id) })
    const blogLike = (c: WfCollection) => /^(blog|blogs|posts?|news|articles?|journal|stories)$/i.test(c.slug ?? '') ? 1 : 0
    counted.sort((a, b) => blogLike(b.c) - blogLike(a.c) || b.n - a.n)
    const main = counted[0]

    const extra: WfExtra = { siteId: site.id }
    const counts: WpInfo['counts'] = { post: 0, category: 0, post_tag: 0 }
    if (main) {
      const fields = main.c.fields ?? []
      const body = fields.find(f => f.type === 'RichText' && /(body|content|post|article|text)/i.test(f.slug ?? '')) ?? fields.find(f => f.type === 'RichText')!
      // References to other collections (not to the posts collection itself, e.g. "related posts", and not to authors).
      const refs = fields.filter(f => (f.type === 'Reference' || f.type === 'MultiReference') && f.validations?.collectionId && f.validations.collectionId !== main.c.id
        && byId.has(f.validations.collectionId) && !/(author|writer|team|people|person)/i.test(byId.get(f.validations.collectionId)!.slug ?? ''))
      const refSlug = (f: WfField) => byId.get(f.validations!.collectionId!)!.slug ?? ''
      const multi = refs.filter(f => f.type === 'MultiReference')
      const catField = refs.find(f => f.type === 'Reference') ?? multi.find(f => /categor/i.test(refSlug(f)))
      const tagField = multi.filter(f => f !== catField && f.validations!.collectionId !== catField?.validations?.collectionId).sort((a, b) => Number(/tag/i.test(refSlug(b))) - Number(/tag/i.test(refSlug(a))))[0]
      extra.posts = {
        id: main.c.id, slug: main.c.slug ?? '', body: body.slug!,
        excerpt: pick(fields, ['PlainText'], /(summary|excerpt|intro|teaser|lead|subtitle|short|description)/i)?.slug,
        image: (pick(fields, ['Image'], /(main|featured|thumb|cover|hero|header|image)/i) ?? pick(fields, ['Image']))?.slug,
        date: pick(fields, ['DateTime'], /(publish|post-date|^date$|date)/i)?.slug,
        seoTitle: pick(fields, ['PlainText'], /(seo|meta).*title/i)?.slug,
        seoDescription: pick(fields, ['PlainText'], /(seo|meta).*desc/i)?.slug,
        category: catField?.slug, tags: tagField?.slug
      }
      if (extra.posts.excerpt && extra.posts.excerpt === extra.posts.seoDescription) extra.posts.excerpt = undefined
      if (catField) { const c = byId.get(catField.validations!.collectionId!)!; extra.category = { id: c.id, slug: c.slug ?? '' }; counts.category = await this.liveCount(c.id) }
      if (tagField) { const c = byId.get(tagField.validations!.collectionId!)!; extra.tags = { id: c.id, slug: c.slug ?? '' }; counts.post_tag = await this.liveCount(c.id) }
      counts.post = main.n
    }

    const pages = this.staticPages(await this.allPages(site.id))
    counts.page = pages.length
    const home = pages.find(p => p.publishedPath === '/' || p.slug === 'index' || p.slug === '')
    try { counts.attachment = Number((await this.api<WfList>(`/sites/${site.id}/assets`, { limit: 1 })).pagination?.total ?? 0) } catch (e) {
      if (/too many requests/.test((e as Error).message)) throw e
      counts.attachment = 0
    }
    this.extra = extra
    return {
      mode: 'rest', cms: 'webflow', extra: extra as unknown as Record<string, unknown>, name: site.displayName ?? site.shortName ?? want, url: this.base,
      language: site.locales?.primary?.tag || undefined,
      ...(home ? { showOnFront: 'page', pageOnFront: numId(home.id) } : {}),
      counts, can: { drafts: false, menus: false, redirects: false }
    }
  }

  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> {
    const x = await this.ensureExtra()
    const col = taxonomy === 'category' ? x.category : x.tags
    if (!col) return { items: [], pages: page, total: 0 }
    const r = await this.list<WfItem>(`/collections/${col.id}/items/live`, 'items', page, perPage)
    return { ...r, items: r.items.filter(i => !i.isDraft && !i.isArchived).map(i => {
      const d = i.fieldData ?? {}, slug = str(d.slug)
      return { id: numId(i.id), taxonomy, name: str(d.name) || slug, slug, description: str(d.description) || str(d.summary), parent: 0, path: slug ? `/${col.slug}/${slug}/` : null }
    }) }
  }

  async media(page: number, perPage: number): Promise<Paged<WpMedia>> {
    const x = await this.ensureExtra()
    const r = await this.list<WfAsset>(`/sites/${x.siteId}/assets`, 'assets', page, perPage)
    return { ...r, items: r.items.filter(a => a.hostedUrl).map(a => ({
      id: numId(a.id), type: 'attachment' as const, url: a.hostedUrl!, title: a.displayName || a.originalFileName || '', alt: a.altText ?? '', mime: a.contentType ?? '',
      path: null, date: a.createdOn ?? null, modified: a.lastUpdated ?? null
    })) }
  }

  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    const x = await this.ensureExtra()
    return type === 'post' ? this.posts(x, page, perPage) : this.pages(x, page, perPage)
  }

  private async posts(x: WfExtra, page: number, perPage: number): Promise<Paged<WpItem>> {
    const p = x.posts
    if (!p) return { items: [], pages: page, total: 0 }
    // Live items = published only; drafts and archived items are filtered again in case the API returns them.
    const r = await this.list<WfItem>(`/collections/${p.id}/items/live`, 'items', page, perPage)
    const ids = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : []).filter(s => typeof s === 'string' && s).map(s => numId(s as string))
    return { ...r, items: r.items.filter(i => !i.isDraft && !i.isArchived).map(i => {
      const d = i.fieldData ?? {}, slug = str(d.slug)
      const img = p.image ? d[p.image] as { fileId?: string; url?: string; alt?: string | null } | undefined : undefined
      const seoTitle = p.seoTitle ? str(d[p.seoTitle]) : '', seoDesc = p.seoDescription ? str(d[p.seoDescription]) : ''
      return {
        id: numId(i.id), type: 'post' as const, status: 'publish', slug,
        // Webflow's default collection template address: /<collection slug>/<item slug>.
        path: `/${p.slug}/${slug}/`, link: this.abs(`/${p.slug}/${slug}`),
        title: str(d.name), html: str(d[p.body]), raw: false, excerpt: p.excerpt ? str(d[p.excerpt]) : '',
        date: (p.date ? str(d[p.date]) : '') || i.createdOn || i.lastPublished || null, modified: i.lastUpdated || i.lastPublished || null,
        categories: p.category ? ids(d[p.category]) : [], tags: p.tags ? ids(d[p.tags]) : [],
        featured: img?.url ? { id: numId(img.fileId || img.url), url: img.url, alt: img.alt ?? '' } : null,
        seo: seoTitle || seoDesc ? { title: seoTitle || null, description: seoDesc || null } : undefined,
        lang: null
      }
    }) }
  }

  private async pages(x: WfExtra, page: number, perPage: number): Promise<Paged<WpItem>> {
    // The pages API has no filter for static pages: list all, filter, then cut out the requested page.
    const all = this.staticPages(await this.allPages(x.siteId))
    const slice = all.slice((page - 1) * perPage, page * perPage)
    const items: WpItem[] = []
    for (const pg of slice) {
      const path = pg.publishedPath || '/'
      const url = new URL(path, this.base).toString()
      let facts: ReturnType<typeof extractPage> | null = null
      try { facts = extractPage(await this.html(url)) } catch { facts = null } // password-protected or unpublished: imported without content
      const seoTitle = pg.seo?.title || pg.openGraph?.title || null
      const seoDesc = pg.seo?.description || pg.openGraph?.description || facts?.description || null
      items.push({
        id: numId(pg.id), type: 'page', status: 'publish', slug: pg.slug ?? '', link: url, path,
        title: pg.title || facts?.title || pg.slug || '', html: facts?.html ?? '', raw: false,
        date: pg.createdOn ?? null, modified: pg.lastUpdated ?? null, parent: 0, order: 0,
        seo: { title: seoTitle, description: seoDesc, canonical: facts?.canonical ?? null, noindex: facts?.noindex ?? false, image: facts?.image ?? null },
        lang: facts?.lang ?? null
      })
    }
    return { items, pages: Math.max(1, Math.ceil(all.length / perPage)), total: all.length }
  }
}
