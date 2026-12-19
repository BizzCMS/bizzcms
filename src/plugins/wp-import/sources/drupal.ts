// Drupal 9/10/11 through core JSON:API (/jsonapi, read-only, public reads of published content). Content types:
// "page" (Basic page) → pages, every other type → posts; the "tags" vocabulary → tags, other vocabularies →
// categories; file entities → media library. Relationship ids come from meta.drupal_internal__target_id (Drupal 9.3+),
// so terms, files and nodes keep Drupal's own numbers. JSON:API gives no totals: connect counts each type once
// (ids only) and keeps the counts in info.extra, so a batch can step across several content types.
// With a connection key the BizzCMS Migrator module is read instead (./migrator.ts): unpublished content, menus,
// redirects, translations and Metatag for every type.
import { BaseSource, SourceError, pathOf, type Paged } from '../source'
import type { WpCreds, WpInfo, WpItem, WpMedia, WpTerm, WpSeo } from '../types'

interface Res { type: string; id: string; attributes: Record<string, unknown>; relationships?: Record<string, { data: Rel | Rel[] | null }> }
interface Rel { type: string; id: string; meta?: { drupal_internal__target_id?: number; alt?: string; title?: string } }
interface Doc { data: Res[]; included?: Res[]; links?: { next?: { href: string } | string } }
interface Bucket { name: string; href: string; count: number; kind: 'post' | 'page' | 'category' | 'post_tag' }
interface Extra { nodes: Bucket[]; vocabs: Bucket[]; files: Bucket | null }

const LIMIT = 50
const MAX_COUNT_PAGES = 60 // 3,000 items per type counted at connect; the import still reads past it page by page

export class DrupalSource extends BaseSource {
  readonly noMenus = 'Drupal menus and redirects need the BizzCMS Migrator module; the theme convert takes the header menu from the page.'
  private extra: Extra | null
  private relCache = new Map<string, string>()
  constructor(readonly creds: WpCreds, allowLocal: boolean, info?: WpInfo | null) {
    super(creds.url, allowLocal)
    this.extra = (info?.extra as Extra | undefined) ?? null
  }

  private async get(url: string): Promise<Doc> {
    return this.json<Doc>(url, { accept: 'application/vnd.api+json' }, 'The Drupal site')
  }

  private async index(): Promise<Record<string, string>> {
    let root: { links?: Record<string, { href: string } | string> }
    try { root = await this.json(this.base + 'jsonapi', { accept: 'application/vnd.api+json' }, 'The Drupal site') } catch (e) {
      if (/404/.test((e as Error).message)) throw new SourceError('This Drupal site has no JSON:API (/jsonapi). Switch on the core "JSON:API" module (Extend), or install the BizzCMS Migrator module and use its key.')
      throw e
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(root.links ?? {})) out[k] = typeof v === 'string' ? v : v.href
    return out
  }

  /** Count a resource collection by paging over ids only. */
  private async count(href: string, type: string): Promise<number> {
    let n = 0
    let url: string | null = `${href}${href.includes('?') ? '&' : '?'}fields[${type}]=drupal_internal__nid&page[limit]=${LIMIT}`
    if (type.startsWith('taxonomy_term--')) url = url.replace('drupal_internal__nid', 'drupal_internal__tid')
    if (type === 'file--file') url = url.replace('drupal_internal__nid', 'drupal_internal__fid')
    for (let i = 0; url && i < MAX_COUNT_PAGES; i++) {
      const doc = await this.get(url)
      n += doc.data.length
      const next = doc.links?.next
      url = next ? (typeof next === 'string' ? next : next.href) : null
    }
    return n
  }

  async info(): Promise<WpInfo> {
    const links = await this.index()
    const nodes: Bucket[] = [], vocabs: Bucket[] = []
    let files: Bucket | null = null
    for (const [name, href] of Object.entries(links)) {
      if (name.startsWith('node--')) {
        const bundle = name.slice(6)
        nodes.push({ name, href, count: await this.count(href, name), kind: bundle === 'page' ? 'page' : 'post' })
      } else if (name.startsWith('taxonomy_term--')) {
        const vocab = name.slice(15)
        vocabs.push({ name, href, count: await this.count(href, name), kind: vocab === 'tags' ? 'post_tag' : 'category' })
      } else if (name === 'file--file') {
        try { files = { name, href, count: await this.count(href, name), kind: 'post' } } catch { files = null }
      }
    }
    const sum = (b: Bucket[], k: Bucket['kind']) => b.filter(x => x.kind === k).reduce((a, x) => a + x.count, 0)
    let name = new URL(this.base).hostname, description = ''
    try {
      const home = await this.html(this.base, 1048576)
      name = home.match(/<meta[^>]+property=["']og:site_name["'][^>]*content=["']([^"']+)/i)?.[1] ?? home.match(/<title>([^<|–-]+)/i)?.[1]?.trim() ?? name
      description = home.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']+)/i)?.[1] ?? ''
    } catch { /* the name stays the host name */ }
    const extra: Extra = { nodes: nodes.filter(n => n.count), vocabs: vocabs.filter(v => v.count), files }
    this.extra = extra
    return {
      mode: 'rest', cms: 'drupal', name, description, url: this.base,
      counts: { post: sum(nodes, 'post'), page: sum(nodes, 'page'), category: sum(vocabs, 'category'), post_tag: sum(vocabs, 'post_tag'), attachment: files?.count ?? 0 },
      can: { drafts: false, menus: false, redirects: false },
      extra: extra as unknown as Record<string, unknown>
    }
  }

  private async ensureExtra(): Promise<Extra> {
    if (!this.extra) await this.info()
    return this.extra!
  }

  /** Read `want` resources starting at a global offset over several buckets of the same kind. */
  private async across(buckets: Bucket[], offset: number, want: number, query: (b: Bucket) => Promise<string>): Promise<{ doc: Doc; bucket: Bucket }[]> {
    const out: { doc: Doc; bucket: Bucket }[] = []
    let skip = offset
    for (const b of buckets) {
      if (want <= 0) break
      if (skip >= b.count) { skip -= b.count; continue }
      const take = Math.min(want, LIMIT, b.count - skip)
      const q = await query(b)
      const doc = await this.get(`${b.href}?page[offset]=${skip}&page[limit]=${take}&sort=drupal_internal__${b.name.startsWith('taxonomy') ? 'tid' : b.name === 'file--file' ? 'fid' : 'nid'}${q}`)
      out.push({ doc, bucket: b })
      want -= doc.data.length
      skip = 0
    }
    return out
  }

  private total(buckets: Bucket[]) { return buckets.reduce((a, b) => a + b.count, 0) }

  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> {
    const ex = await this.ensureExtra()
    const buckets = ex.vocabs.filter(v => v.kind === taxonomy)
    const total = this.total(buckets)
    const parts = await this.across(buckets, (page - 1) * perPage, perPage, async () => '')
    const items: WpTerm[] = []
    for (const { doc } of parts) for (const t of doc.data) {
      const a = t.attributes
      const parents = (t.relationships?.parent?.data as Rel[] | null) ?? []
      items.push({
        id: Number(a.drupal_internal__tid), taxonomy, name: String(a.name ?? ''), slug: slugOf(a), description: String((a.description as { processed?: string } | null)?.processed ?? ''),
        parent: Number(parents[0]?.meta?.drupal_internal__target_id ?? 0), path: aliasOf(a) ?? `/taxonomy/term/${a.drupal_internal__tid}`, lang: langOf(a)
      })
    }
    return { items, total, pages: Math.max(1, Math.ceil(total / perPage)) }
  }

  async media(page: number, perPage: number): Promise<Paged<WpMedia>> {
    const ex = await this.ensureExtra()
    if (!ex.files) return { items: [], pages: 1, total: 0 }
    const parts = await this.across([ex.files], (page - 1) * perPage, perPage, async () => '')
    const items: WpMedia[] = []
    for (const { doc } of parts) for (const f of doc.data) {
      const a = f.attributes
      const url = this.abs((a.uri as { url?: string } | null)?.url)
      if (!url) continue
      items.push({ id: Number(a.drupal_internal__fid), type: 'attachment', url, title: String(a.filename ?? ''), mime: String(a.filemime ?? ''), date: iso(a.created), modified: iso(a.changed), credit: null, license: null })
    }
    return { items, total: ex.files.count, pages: Math.max(1, Math.ceil(ex.files.count / perPage)) }
  }

  /** The relationships worth including for a content type (files, media, terms, author), found from one item. */
  private async includes(b: Bucket): Promise<string> {
    if (this.relCache.has(b.name)) return this.relCache.get(b.name)!
    const doc = await this.get(`${b.href}?page[limit]=1`)
    const rels = Object.entries(doc.data[0]?.relationships ?? {})
      .filter(([, r]) => { const d = Array.isArray(r.data) ? r.data[0] : r.data; return d && /^(file--|taxonomy_term--|user--)/.test(d.type) })
      .map(([k]) => k)
    const q = rels.length ? `&include=${rels.join(',')}` : ''
    this.relCache.set(b.name, q)
    return q
  }

  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    const ex = await this.ensureExtra()
    const buckets = ex.nodes.filter(n => n.kind === type)
    const total = this.total(buckets)
    const vocabKind = new Map(ex.vocabs.map(v => [v.name, v.kind]))
    let parts: { doc: Doc; bucket: Bucket }[]
    try { parts = await this.across(buckets, (page - 1) * perPage, perPage, b => this.includes(b)) } catch (e) {
      // A relationship the anonymous visitor may not include (for example authors): read without includes.
      if (!/HTTP 4\d\d/.test((e as Error).message)) throw e
      for (const b of buckets) this.relCache.set(b.name, '')
      parts = await this.across(buckets, (page - 1) * perPage, perPage, async () => '')
    }
    const items: WpItem[] = []
    for (const { doc, bucket } of parts) {
      const inc = new Map((doc.included ?? []).map(r => [`${r.type}:${r.id}`, r]))
      for (const n of doc.data) {
        const a = n.attributes
        const nid = Number(a.drupal_internal__nid)
        const body = a.body as { processed?: string; value?: string; summary?: string } | null
        const categories: number[] = [], tags: number[] = []
        let featured: WpItem['featured'] = null, author: WpItem['author'] = null
        for (const [field, r] of Object.entries(n.relationships ?? {})) {
          const list = (Array.isArray(r.data) ? r.data : r.data ? [r.data] : []) as Rel[]
          for (const d of list) {
            const target = Number(d.meta?.drupal_internal__target_id ?? 0)
            if (d.type.startsWith('taxonomy_term--')) {
              const tid = target || Number(inc.get(`${d.type}:${d.id}`)?.attributes.drupal_internal__tid ?? 0)
              if (tid) (vocabKind.get(d.type) === 'post_tag' ? tags : categories).push(tid)
            } else if (d.type === 'file--file' && !featured) {
              const f = inc.get(`${d.type}:${d.id}`)
              const url = this.abs((f?.attributes.uri as { url?: string } | undefined)?.url)
              if (url && /^image\//.test(String(f?.attributes.filemime ?? 'image/'))) featured = { id: target || Number(f?.attributes.drupal_internal__fid ?? 0), url, alt: d.meta?.alt ?? '' }
            } else if (d.type === 'user--user' && field === 'uid') {
              const u = inc.get(`${d.type}:${d.id}`)
              const nm = String(u?.attributes.display_name ?? u?.attributes.name ?? '')
              if (nm && nm !== 'Anonymous') author = { name: nm, slug: nm.toLowerCase().replace(/[^a-z0-9]+/g, '-') }
            }
          }
        }
        const path = aliasOf(a) ?? `/node/${nid}`
        items.push({
          id: nid, type, status: a.status === false ? 'draft' : 'publish', slug: path.split('/').filter(Boolean).pop() ?? String(nid),
          link: this.abs(path), path: pathOf(this.abs(path), this.base) ?? path,
          title: String(a.title ?? ''), html: body?.processed || body?.value || '', raw: false, excerpt: body?.summary ?? '',
          date: iso(a.created), modified: iso(a.changed), author, categories, tags, featured,
          seo: metatags(a), lang: langOf(a), sticky: a.sticky === true
        })
        void bucket
      }
    }
    return { items, total, pages: Math.max(1, Math.ceil(total / perPage)) }
  }
}

const iso = (v: unknown) => (typeof v === 'string' && v ? new Date(v).toISOString() : null)
const aliasOf = (a: Record<string, unknown>) => { const p = (a.path as { alias?: string | null } | null)?.alias; return p ? (p.startsWith('/') ? p : '/' + p) : null }
const langOf = (a: Record<string, unknown>) => { const l = String(a.langcode ?? ''); return l && !['und', 'zxx'].includes(l) ? l : null }
const slugOf = (a: Record<string, unknown>) => (aliasOf(a)?.split('/').filter(Boolean).pop() ?? String(a.name ?? '')).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')

/** SEO from the Metatag module's JSON:API field (2.x: metatag = [{tag, attributes}], 1.x: metatag_normalized). */
function metatags(a: Record<string, unknown>): WpSeo | undefined {
  const list = (Array.isArray(a.metatag) ? a.metatag : Array.isArray(a.metatag_normalized) ? a.metatag_normalized : []) as { tag?: string; attributes?: Record<string, string> }[]
  if (!list.length) return undefined
  const get = (k: string) => list.find(m => m.attributes?.name === k || m.attributes?.property === k)?.attributes?.content ?? null
  const canonical = list.find(m => m.tag === 'link' && m.attributes?.rel === 'canonical')?.attributes?.href ?? null
  return { title: get('title'), description: get('description'), canonical, noindex: /noindex/.test(get('robots') ?? ''), image: get('og:image') }
}
