// Reading a Joomla 4/5 site through its core Web Services API ({base}api/index.php/v1/…, JSON:API) with a Super User
// API token. Checked against joomla-cms 5.4: routes come from the "Web Services - Content / Tags / Menus / Redirect /
// Config / Users" plugins, lists page with page[offset] + page[limit] and answer data[].attributes, links.next and
// meta['total-pages'].
// Joomla only has articles. Articles opened by a "Single Article" menu item are read as pages (their address is the menu
// item's), all others as posts. SEF addresses are made by the menu router and are not in the API, so paths are rebuilt
// here: menu item route, else the nearest category menu route + sub-categories + alias, else /category-path/alias. Site
// settings (URL rewriting, suffix, IDs in URLs) are applied; language prefixes (/en/) and odd router plugins are not, so
// kept addresses and redirects may differ from the live site for some articles.
import { BaseSource, SourceError, numId, pathOf, stripTags, type Paged } from '../source'
import type { WpCreds, WpInfo, WpItem, WpMenu, WpMenuItem, WpRedirect, WpTerm } from '../types'

interface JRes { type: string; id: string; attributes: Record<string, unknown>; relationships?: Record<string, { data?: { type: string; id: string } | { type: string; id: string }[] | null }> }
interface JDoc { data: JRes[] | JRes; links?: { next?: string }; meta?: { 'total-pages'?: number } }

/** Facts found when connecting, handed back on every batch (info.extra) so paging and paths stay the same. */
interface JoomlaExtra {
  /** Article id → address, for articles opened by a published "Single Article" menu item (read as pages). */
  pages: Record<string, string>
  /** Category id → menu route ('/news') for categories with a published category blog/list menu item. */
  catRoutes: Record<string, string>
  /** Article shown by the home menu item, if it is a single article. */
  home: number | null
  /** Global SEF settings: index.php in addresses, .html suffix, ids in segments. */
  url: { rewrite: boolean; suffix: boolean; ids: boolean }
  /** Articles published/unpublished (the API's default list) and archived (listed separately). */
  active: number
  archived: number
}

interface Cat { id: number; title: string; alias: string; parent: number; description: string; count: number; lang: string | null; published: number }

const ARTICLE = /option=com_content&(?:amp;)?view=article&(?:amp;)?id=(\d+)/
const CATEGORY = /option=com_content&(?:amp;)?view=category(?:&(?:amp;)?layout=\w+)?&(?:amp;)?id=(\d+)/

/** Joomla stores dates in UTC as 'Y-m-d H:i:s'; empty or zero dates are null. */
function iso(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.startsWith('0000')) return null
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(s)) return new Date(s).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return s.replace(' ', 'T') + 'Z'
}
const lang = (v: unknown) => (typeof v === 'string' && v && v !== '*' ? v : null)
/** A JSON string or object (metadata, images, params) as an object. */
function obj(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string' && v.trim().startsWith('{')) { try { return JSON.parse(v) as Record<string, unknown> } catch { return {} } }
  return {}
}
const relIds = (r: JRes, name: string): number[] => {
  const d = r.relationships?.[name]?.data
  return (Array.isArray(d) ? d : d ? [d] : []).map(x => Number(x.id)).filter(Boolean)
}

export class JoomlaSource extends BaseSource {
  private extraCache: JoomlaExtra | null
  private cats: Map<number, Cat> | null = null
  private users = new Map<number, string | null>()

  constructor(private readonly creds: WpCreds, allowLocal: boolean, info?: WpInfo | null) {
    super(creds.url, allowLocal)
    this.extraCache = (info?.extra as JoomlaExtra | undefined)?.url ? info!.extra as unknown as JoomlaExtra : null
  }

  get authed(): boolean { return true }

  // ---------- API ----------

  /** GET a JSON:API route. Both token headers are sent: hosts that drop Authorization still pass X-Joomla-Token. */
  private async api(route: string, params: Record<string, string | number> = {}): Promise<JDoc> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
    const token = (this.creds.token ?? '').trim()
    return this.json<JDoc>(`${this.base}api/index.php/v1/${route}${qs.size ? `?${qs}` : ''}`,
      { accept: 'application/vnd.api+json', authorization: `Bearer ${token}`, 'x-joomla-token': token }, `Joomla API (${route})`)
  }

  private list(d: JDoc): JRes[] { return Array.isArray(d.data) ? d.data : d.data ? [d.data] : [] }

  /** Every row of a list, 100 at a time (at most 5,000). */
  private async all(route: string, params: Record<string, string | number> = {}): Promise<JRes[]> {
    const out: JRes[] = []
    for (let offset = 0; offset < 5000; offset += 100) {
      const d = await this.api(route, { ...params, 'page[offset]': offset, 'page[limit]': 100 })
      const rows = this.list(d)
      out.push(...rows)
      if (rows.length < 100 || !d.links?.next) break
    }
    return out
  }

  /** Number of rows: with page[limit]=1, meta['total-pages'] is the total. */
  private async count(route: string, params: Record<string, string | number> = {}): Promise<number> {
    try { return Number((await this.api(route, { ...params, 'page[limit]': 1 })).meta?.['total-pages'] ?? 0) } catch { return 0 }
  }

  /** Merged attributes of a config list (each row carries one setting). */
  private async config(name: string): Promise<Record<string, unknown>> {
    try { return Object.assign({}, ...(await this.all(`config/${name}`)).map(r => r.attributes)) } catch { return {} }
  }

  // ---------- connect ----------

  async info(): Promise<WpInfo> {
    if (!(this.creds.token ?? '').trim()) throw new SourceError('Enter a Joomla API token (a Super User\'s profile › Joomla API Token tab).')
    try { await this.api('content/articles', { 'page[limit]': 1 }) } catch (e) {
      const m = (e as Error).message
      if (/HTTP 40[13]/.test(m)) throw new SourceError('The Joomla API token was not accepted. Copy it from a Super User\'s profile › Joomla API Token tab, and check that the plugins "API Authentication - Web Services Joomla Token" and "User - Joomla API Token" are enabled.')
      if (/HTTP 404|did not answer with JSON/.test(m)) throw new SourceError('No Joomla API at /api/index.php/v1/. It needs Joomla 4 or newer with the "Web Services - Content" plugin enabled.')
      throw e
    }
    const app = await this.config('application')
    const extra = await this.loadExtra(app)
    const [category, tags, menus, redirects] = await Promise.all([
      this.count('content/categories'), this.count('tags'), this.count('menus/site'),
      this.api('redirects', { 'page[limit]': 1 }).then(d => Number(d.meta?.['total-pages'] ?? 0)).catch(() => -1)
    ])
    const pages = Object.keys(extra.pages).length
    return {
      mode: 'rest', cms: 'joomla', extra: extra as unknown as Record<string, unknown>,
      name: String(app.sitename ?? '') || new URL(this.base).hostname, description: String(app.MetaDesc ?? ''), url: this.base,
      showOnFront: extra.home ? 'page' : 'posts', pageOnFront: extra.home ?? undefined,
      counts: { post: Math.max(0, extra.active + extra.archived - pages), page: pages, category, post_tag: Math.max(0, tags - 1), menu: menus, ...(redirects >= 0 ? { redirect: redirects } : {}) },
      redirects: redirects >= 0 ? 'com_redirect' : null,
      can: { drafts: true, menus: true, redirects: redirects >= 0 }
    }
  }

  /** Menu routes, SEF settings and article counts (once per connect; later batches get them from info.extra). */
  private async loadExtra(app?: Record<string, unknown>): Promise<JoomlaExtra> {
    if (this.extraCache) return this.extraCache
    const cfg = app ?? await this.config('application')
    const content = await this.config('com_content')
    const url = { rewrite: String(cfg.sef_rewrite ?? '0') === '1', suffix: String(cfg.sef_suffix ?? '0') === '1', ids: String(content.sef_ids ?? '1') === '0' }
    const pages: Record<string, string> = {}, catRoutes: Record<string, string> = {}
    let home: number | null = null
    for (const it of await this.menuItems()) {
      const a = it.attributes, link = String(a.link ?? '')
      if (String(a.type) !== 'component') continue
      const route = Number(a.home) === 1 ? '/' : `/${String(a.path ?? a.alias ?? '')}`
      const art = link.match(ARTICLE), cat = link.match(CATEGORY)
      if (art && !pages[art[1]!]) { pages[art[1]!] = route; if (route === '/') home = Number(art[1]) }
      else if (cat && !catRoutes[cat[1]!]) catRoutes[cat[1]!] = route
    }
    const [active, archived] = await Promise.all([this.count('content/articles'), this.count('content/articles', { 'filter[state]': 2 })])
    this.extraCache = { pages, catRoutes, home, url, active, archived }
    return this.extraCache
  }

  /** Published site menu items in tree order (the API lists published and unpublished; 'main' is left out by Joomla). */
  private async menuItems(): Promise<JRes[]> {
    return (await this.all('menus/site/items', { 'list[ordering]': 'a.lft', 'list[direction]': 'ASC' })).filter(r => Number(r.attributes.published) === 1)
  }

  // ---------- addresses ----------

  /** A route as the live site writes it: /index.php/… without URL rewriting, .html with the suffix option. */
  private address(route: string, x: JoomlaExtra): string {
    if (route === '/' || !route) return '/'
    const p = route.replace(/\/+$/, '')
    return `${x.url.rewrite ? '' : '/index.php'}${p}${x.url.suffix ? '.html' : ''}`
  }

  private seg(id: number, alias: string, x: JoomlaExtra) { return x.url.ids ? `${id}-${alias}` : alias }

  /** Route of a category: its own menu route, else the nearest parent's + the sub-category aliases, else the alias path. */
  private catRoute(catId: number, x: JoomlaExtra, cats: Map<number, Cat>): string {
    const segs: string[] = []
    for (let id = catId, guard = 0; id && guard < 20; guard++) {
      const own = x.catRoutes[String(id)]
      if (own) return (own === '/' ? '' : own) + (segs.length ? '/' + segs.join('/') : '')
      const c = cats.get(id)
      if (!c) break
      segs.unshift(this.seg(c.id, c.alias, x))
      id = c.parent
    }
    return segs.length ? '/' + segs.join('/') : ''
  }

  // ---------- categories and tags ----------

  private async allCats(): Promise<Map<number, Cat>> {
    if (this.cats) return this.cats
    const rows = await this.all('content/categories', { 'list[ordering]': 'a.lft', 'list[direction]': 'ASC' })
    this.cats = new Map(rows.map(r => {
      const a = r.attributes, parent = Number(a.parent_id ?? 0)
      return [Number(r.id), { id: Number(r.id), title: stripTags(String(a.title ?? '')), alias: String(a.alias ?? ''), parent: parent <= 1 ? 0 : parent,
        description: String(a.description ?? ''), count: Number(a.count_published ?? 0), lang: lang(a.language), published: Number(a.published ?? 1) }]
    }))
    return this.cats
  }

  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> {
    if (taxonomy === 'category') {
      const x = await this.loadExtra(), cats = await this.allCats()
      const list = [...cats.values()].filter(c => c.published !== -2)
      const items = list.slice((page - 1) * perPage, page * perPage).map((c): WpTerm => ({
        id: c.id, taxonomy, name: c.title, slug: c.alias, description: c.description, parent: c.parent, count: c.count,
        path: this.address(this.catRoute(c.id, x, cats), x), lang: c.lang
      }))
      return { items, pages: Math.max(1, Math.ceil(list.length / perPage)), total: list.length }
    }
    // Tags: one API page per call. ROOT (id 1, parent 0) is left out; tag addresses depend on a tags menu item, so none.
    const d = await this.api('tags', { 'page[offset]': (page - 1) * perPage, 'page[limit]': perPage, 'list[ordering]': 'a.lft', 'list[direction]': 'ASC' })
    const pages = Number(d.meta?.['total-pages'] ?? page)
    const items = this.list(d).filter(r => Number(r.id) > 1 && String(r.attributes.alias) !== 'root' && Number(r.attributes.published) !== -2).map((r): WpTerm => ({
      id: Number(r.id), taxonomy, name: stripTags(String(r.attributes.title ?? '')), slug: String(r.attributes.alias ?? ''), description: String(r.attributes.description ?? ''),
      parent: Number(r.attributes.parent_id ?? 1) <= 1 ? 0 : Number(r.attributes.parent_id), path: null, lang: lang(r.attributes.language)
    }))
    return { items, pages, total: (page - 1) * perPage + items.length + Math.max(0, pages - page) * perPage }
  }

  // ---------- articles ----------

  private async author(id: number): Promise<string | null> {
    if (!id) return null
    if (!this.users.has(id)) {
      try { const d = await this.api(`users/${id}`); this.users.set(id, String((this.list(d)[0]?.attributes.name) ?? '') || null) } catch { this.users.set(id, null) }
    }
    return this.users.get(id) ?? null
  }

  private async toItem(r: JRes, type: 'post' | 'page', x: JoomlaExtra, cats: Map<number, Cat>): Promise<WpItem> {
    const a = r.attributes, id = Number(r.id), alias = String(a.alias ?? '')
    const catId = relIds(r, 'category')[0] ?? Number(a.catid ?? 0)
    // States: 1 published, 0 unpublished, 2 archived (still public in Joomla's archive, so published here), -2 trashed.
    const state = Number(a.state ?? 1), access = Number(a.access ?? 1)
    let status = state === 1 || state === 2 ? 'publish' : state === -2 ? 'trash' : 'draft'
    if (status === 'publish' && ![1, 5].includes(access)) status = 'private' // registered/special access only
    const up = iso(a.publish_up)
    if (status === 'publish' && up && Date.parse(up) > Date.now()) status = 'future'
    const route = x.pages[String(id)] ?? `${this.catRoute(catId, x, cats)}/${this.seg(id, alias, x)}`
    const path = this.address(route, x)
    const img = obj(a.images)
    const src = String(img.image_fulltext || img.image_intro || '').replace(/#.*$/, '')
    const imgUrl = src ? this.abs(src) : ''
    const meta = obj(a.metadata)
    const authorName = String(a.created_by_alias ?? '').trim() || await this.author(relIds(r, 'created_by')[0] ?? Number(a.created_by ?? 0))
    const tags = relIds(r, 'tags')
    return {
      id, type, status, slug: alias, link: this.abs(path), path, title: stripTags(String(a.title ?? '')),
      // The API gives `text` = introtext + ' ' + fulltext after content plugins; the read-more split is not exposed.
      html: String(a.text ?? ''), raw: false,
      date: up || iso(a.created), modified: iso(a.modified) || iso(a.created),
      author: authorName ? { name: authorName, slug: '' } : null,
      categories: catId ? [catId] : [],
      tags: tags.length ? tags : Object.keys(obj(a.tags)).map(Number).filter(Boolean),
      featured: imgUrl ? { id: numId(imgUrl), url: imgUrl, alt: String((img.image_fulltext ? img.image_fulltext_alt : img.image_intro_alt) ?? '') } : null,
      seo: { description: String(a.metadesc ?? '') || null, noindex: /noindex/i.test(String(meta.robots ?? '')) },
      lang: lang(a.language), sticky: Number(a.featured) === 1
    }
  }

  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    const x = await this.loadExtra(), cats = await this.allCats()
    if (type === 'page') {
      // Articles behind "Single Article" menu items, read one by one.
      const ids = Object.keys(x.pages).map(Number).sort((a, b) => a - b)
      const out: WpItem[] = []
      for (const id of ids.slice((page - 1) * perPage, page * perPage)) {
        let d: JDoc
        try { d = await this.api(`content/articles/${id}`) } catch { continue } // deleted or not readable
        const r = this.list(d)[0]
        if (r) out.push(await this.toItem(r, 'page', x, cats))
      }
      return { items: out, pages: Math.max(1, Math.ceil(ids.length / perPage)), total: ids.length }
    }
    // Posts: the default list (published + unpublished) first, then archived articles (filter[state]=2), oldest id first.
    const pagesA = Math.ceil(x.active / perPage), pages = pagesA + Math.ceil(x.archived / perPage)
    const total = Math.max(0, x.active + x.archived - Object.keys(x.pages).length)
    for (let p = page; p <= Math.max(pages, 1); p++) {
      const archived = p > pagesA
      const offset = (archived ? p - pagesA - 1 : p - 1) * perPage
      if ((archived ? x.archived : x.active) <= offset) return { items: [], pages: Math.max(pages, 1), total }
      const d = await this.api('content/articles', { 'page[offset]': offset, 'page[limit]': perPage, 'list[ordering]': 'a.id', 'list[direction]': 'ASC', ...(archived ? { 'filter[state]': 2 } : {}) })
      const rows = this.list(d).filter(r => !x.pages[r.id])
      // A page made only of single-article pages would end the phase early: read on to the next one.
      if (!rows.length && p < pages) continue
      const items: WpItem[] = []
      for (const r of rows) items.push(await this.toItem(r, 'post', x, cats))
      return { items, pages: Math.max(pages, 1), total }
    }
    return { items: [], pages: Math.max(pages, 1), total }
  }

  // ---------- menus and redirects ----------

  async menus(): Promise<WpMenu[]> {
    const x = await this.loadExtra()
    const [menus, items] = await Promise.all([this.all('menus/site'), this.menuItems()])
    const byId = new Map(items.map(r => [Number(r.id), r]))
    const routeOf = (r: JRes) => Number(r.attributes.home) === 1 ? '/' : this.address(`/${String(r.attributes.path ?? '')}`, x)
    return menus.map((m): WpMenu => {
      const menutype = String(m.attributes.menutype ?? '')
      const own = items.filter(r => String(r.attributes.menutype) === menutype)
      return {
        id: Number(m.id), name: stripTags(String(m.attributes.title ?? menutype)), slug: menutype, locations: menutype === 'mainmenu' ? ['primary'] : [],
        items: own.map((r): WpMenuItem => {
          const a = r.attributes, link = String(a.link ?? ''), kind = String(a.type ?? '')
          const parent = Number(a.parent_id ?? 1)
          const base = { id: Number(r.id), title: stripTags(String(a.title ?? '')), parent: parent <= 1 ? 0 : parent, order: Number(a.lft ?? 0), ...(Number(a.browserNav) === 1 ? { target: '_blank' } : {}) }
          if (kind === 'url') return { ...base, url: link, path: pathOf(link, this.base) }
          if (kind === 'separator' || kind === 'heading') return { ...base, url: '' }
          if (kind === 'alias') {
            const target = byId.get(Number(obj(a.params).aliasoptions ?? 0))
            const url = target ? routeOf(target) : '#'
            return { ...base, url, path: target ? url : null }
          }
          const url = routeOf(r), art = link.match(ARTICLE), cat = link.match(CATEGORY)
          if (art) return { ...base, url, path: url, objectType: x.pages[art[1]!] ? 'page' : 'post', objectId: Number(art[1]) }
          if (cat) return { ...base, url, path: url, objectType: 'category', objectId: Number(cat[1]) }
          return { ...base, url, path: url }
        })
      }
    }).filter(m => m.items.length)
  }

  /** Published com_redirect links that have a target (Joomla also logs bare 404s there). */
  async redirects(): Promise<WpRedirect[]> {
    let rows: JRes[]
    try { rows = await this.all('redirects') } catch { return [] }
    return rows.filter(r => Number(r.attributes.published) === 1 && String(r.attributes.new_url ?? '').trim()).map(r => {
      const from = String(r.attributes.old_url ?? '').trim(), to = String(r.attributes.new_url ?? '').trim()
      const rel = (u: string) => /^[a-z]+:\/\//i.test(u) || u.startsWith('/') ? u : `/${u}`
      return { source: rel(from), target: rel(to), status: Number(r.attributes.header) || 301 }
    })
  }
}
