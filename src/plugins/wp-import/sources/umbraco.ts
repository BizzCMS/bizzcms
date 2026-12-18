// Umbraco 13–16 (12 through the older v1 routes) through the core Content Delivery API:
// {base}umbraco/delivery/api/v2/content and /media. The API must be on in appsettings (Umbraco:CMS:DeliveryApi:Enabled,
// media also under DeliveryApi:Media:Enabled); with PublicAccess off the key goes in the `Api-Key` header (creds.key).
// Connect scans all published content once (no expansion) to learn content types, the blog area, languages and tags;
// batches then page per content type and language with filter=contentType:<alias>, so every page is full and stable.
// Rich text must be HTML (RichTextOutputAsJson off) for best results; the JSON form is rendered best effort.
import { BaseSource, SourceError, safeFetch, readLimited, numId, pathOf, stripTags, type Paged } from '../source'
import type { WpCreds, WpInfo, WpItem, WpMedia, WpTerm, WpSeo } from '../types'

type Json = Record<string, unknown>
interface UItem { id: string; name?: string; contentType?: string; createDate?: string; updateDate?: string; route?: { path?: string; startItem?: { id?: string; path?: string } }; properties?: Json; cultures?: Record<string, { path?: string }> }
interface UMedia { id: string; name?: string; mediaType?: string; url?: string; extension?: string; path?: string; createDate?: string; updateDate?: string; properties?: Json }
interface Seg { c: string; a: string; n: number }

/** What connect found, kept on the import and handed back on every batch. */
interface UExtra {
  api: 'v2' | 'v1'
  /** Start item GUID when the install has several root sites (the largest one is read). */
  root?: string | null
  post: string[]
  page: string[]
  /** Items per culture ('' = default answer) and content type alias. */
  counts: Record<string, Record<string, number>>
  /** Cultures, default first; empty when the site has one language. */
  cultures: string[]
  tags: string[]
  categories: string[]
  /** Media folders whose children make up the library (null = media root), with their child counts. */
  media: { id: string | null; n: number; files: number }[]
  note?: string
}

// Connect stays under the 50 outgoing requests a Worker may make per call on the free plan.
const SCAN_TAKE = 100, SCAN_MAX = 25, FOLDER_MAX = 15
const POST_TYPE = /(post|article|newsitem|news-item|blogitem|blogentry|story|entry)/i
const BLOG_AREA = /(blog|news|article|post)/i
const IMAGE_EXT = /^(jpe?g|png|gif|webp|avif|svg|bmp|tiff?)$/i
const MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', zip: 'application/zip', txt: 'text/plain', csv: 'text/csv' }

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const slugify = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'tag'
const iso = (d: unknown) => { if (!d) return null; const t = new Date(String(d)); return isNaN(t.getTime()) ? null : t.toISOString() }
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** Property by the first matching alias (case-insensitive), in the order given. */
function prop(props: Json | undefined, aliases: string[]): unknown {
  if (!props) return undefined
  const keys = Object.keys(props)
  for (const a of aliases) { const k = keys.find(x => x.toLowerCase() === a.toLowerCase()); if (k && props[k] != null && props[k] !== '') return props[k] }
  return undefined
}
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const isRte = (v: unknown): v is Json => isObj(v) && (typeof v.markup === 'string' || (v.tag === '#root' && Array.isArray(v.elements)))
const isMediaList = (v: unknown): v is Json[] => Array.isArray(v) && v.length > 0 && isObj(v[0]) && typeof v[0].url === 'string' && 'mediaType' in v[0]
const isBlocks = (v: unknown): v is { items: Json[] } => isObj(v) && Array.isArray(v.items) && (v.items.length === 0 || isObj((v.items[0] as Json).content))
const strList = (v: unknown): string[] => Array.isArray(v) ? v.map(x => typeof x === 'string' ? x : isObj(x) ? str(x.name) : '').map(s => s.trim()).filter(Boolean) : typeof v === 'string' && v.includes(',') ? v.split(',').map(s => s.trim()).filter(Boolean) : []
const isImage = (m: Json) => IMAGE_EXT.test(String(m.extension ?? String(m.url ?? '').split('?')[0].split('.').pop() ?? '')) || /image/i.test(String(m.mediaType ?? ''))
const altOf = (m: Json) => str((m.properties as Json | undefined)?.altText) || str((m.properties as Json | undefined)?.alt) || str(m.name)

/** Tag-like and category-like string-array properties. */
const tagProps = (props: Json | undefined) => Object.entries(props ?? {}).filter(([k]) => /tag|keyword/i.test(k) && !/meta|seo/i.test(k)).flatMap(([, v]) => Array.isArray(v) ? strList(v) : [])
const catProps = (props: Json | undefined) => Object.entries(props ?? {}).filter(([k]) => /^categor/i.test(k)).flatMap(([, v]) => strList(v))

/** Rich text as HTML: the markup (block placeholders replaced by their block content) or the JSON element tree. */
function rteHtml(v: Json): string {
  if (typeof v.markup === 'string') {
    const blocks = new Map<string, Json>()
    for (const b of (Array.isArray(v.blocks) ? v.blocks : []) as Json[]) { const c = b.content as Json | undefined; if (c?.id) blocks.set(String(c.id), c) }
    return v.markup.replace(/<umb-rte-block(?:-inline)?\b[^>]*data-content-(?:id|key)="([^"]+)"[^>]*>\s*<\/umb-rte-block(?:-inline)?>/gi, (_, id) => { const c = blocks.get(id); return c ? blockHtml(c) : '' })
  }
  const node = (n: Json): string => {
    if (n.tag === '#text') return esc(n.text)
    const kids = ((n.elements ?? []) as Json[]).map(node).join('')
    if (n.tag === '#root' || typeof n.tag !== 'string' || !/^[a-z][a-z0-9]*$/i.test(n.tag)) return kids
    const attrs = Object.entries(isObj(n.attributes) ? n.attributes : {}).filter(([, x]) => typeof x === 'string' || typeof x === 'number').map(([k, x]) => ` ${k.replace(/[^a-z0-9-]/gi, '')}="${esc(x)}"`).join('')
    return /^(br|hr|img)$/i.test(n.tag) ? `<${n.tag}${attrs}>` : `<${n.tag}${attrs}>${kids}</${n.tag}>`
  }
  return node(v)
}

/** Best effort for Block List / Block Grid: headings, rich text, plain text, images and nested blocks inside each block, in order. */
function blocksHtml(v: { items: Json[] }): string {
  let out = ''
  for (const it of v.items) {
    if (isObj(it.content)) out += blockHtml(it.content)
    for (const area of (Array.isArray(it.areas) ? it.areas : []) as Json[]) if (Array.isArray(area.items)) out += blocksHtml({ items: area.items as Json[] })
  }
  return out
}
function blockHtml(content: Json): string {
  let out = ''
  for (const [k, v] of Object.entries((content.properties ?? {}) as Json)) {
    if (isRte(v)) out += rteHtml(v)
    else if (isBlocks(v)) out += blocksHtml(v)
    else if (isMediaList(v)) out += v.filter(isImage).map(m => `<figure><img src="${esc(m.url)}" alt="${esc(altOf(m))}"></figure>`).join('')
    else if (typeof v === 'string' && v.trim() && !/^[\[{]/.test(v.trim())) {
      if (/^(heading|title|headline|header|subtitle|subheading)$/i.test(k)) out += `<h2>${esc(v.trim())}</h2>`
      else if (/^(text|body|bodytext|content|description|lead|intro|caption|quote|paragraph)$/i.test(k)) out += v.includes('<') ? v : `<p>${esc(v.trim()).replace(/\n+/g, '</p><p>')}</p>`
    }
  }
  return out
}

export class UmbracoSource extends BaseSource {
  readonly noMenus = "Umbraco menus come from the site's pages; the theme convert takes the header menu from the page."
  private x: UExtra | null

  constructor(private readonly creds: WpCreds, allowLocal: boolean, info?: WpInfo | null) {
    super(creds.url, allowLocal)
    this.x = (info?.extra as UExtra | undefined)?.api ? info!.extra as unknown as UExtra : null
  }

  get authed(): boolean { return false }

  /** GET a Delivery API route. 401/404 and non-JSON answers become clear errors; the key never appears in them. */
  private async get<T>(api: 'v2' | 'v1', route: string, params: Record<string, string | number | undefined>, culture = ''): Promise<T> {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.append(k.replace(/#\d+$/, ''), String(v))
    const headers: Record<string, string> = { accept: 'application/json' }
    if (this.creds.key) headers['Api-Key'] = this.creds.key
    if (culture) headers['Accept-Language'] = culture
    const res = await safeFetch(`${this.base}umbraco/delivery/api/${api}/${route}${qs.size ? `?${qs}` : ''}`, { headers, allowLocal: this.allowLocal })
    if (res.status === 401 || res.status === 403) throw new SourceError(this.creds.key ? 'The API key was not accepted (Umbraco:CMS:DeliveryApi:ApiKey in appsettings).' : 'The Delivery API is not public. Enter its API key (Umbraco:CMS:DeliveryApi:ApiKey), or set PublicAccess to true.')
    if (res.status === 404) throw new SourceError('404')
    const text = new TextDecoder().decode(await readLimited(res, 25 * 1048576))
    let data: unknown
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new SourceError(`The Umbraco Delivery API did not answer with JSON (HTTP ${res.status}).`) }
    if (!res.ok) {
      const d = data as { title?: string; detail?: string }
      throw new SourceError(`Umbraco Delivery API: HTTP ${res.status}${d?.detail || d?.title ? ` – ${stripTags(String(d.detail || d.title))}` : ''}`)
    }
    return data as T
  }

  private expandAll(api: 'v2' | 'v1') { return api === 'v2' ? 'properties[$all]' : 'all' }

  async info(): Promise<WpInfo> {
    // Which API version answers (v2: Umbraco 13+, v1: 12 and early 13).
    let api: 'v2' | 'v1' = 'v2'
    let first: { total: number; items: UItem[] }
    try { first = await this.get('v2', 'content', { skip: 0, take: SCAN_TAKE, sort: 'createDate:asc' }) } catch (e) {
      if ((e as Error).message !== '404') throw e
      try { api = 'v1'; first = await this.get('v1', 'content', { skip: 0, take: SCAN_TAKE, sort: 'createDate:asc' }) } catch (e2) {
        if ((e2 as Error).message === '404') throw new SourceError('The Umbraco Content Delivery API is not switched on. Set Umbraco:CMS:DeliveryApi:Enabled to true in appsettings.json (and rebuild the DeliveryApiContentIndex under Settings › Examine Management).')
        throw e2
      }
    }

    // One pass over all published content (default culture), properties not expanded.
    const all: UItem[] = [...(first.items ?? [])]
    let truncated = false
    for (let i = 1; all.length < first.total; i++) {
      if (i >= SCAN_MAX) { truncated = true; break }
      const r = await this.get<{ items: UItem[] }>(api, 'content', { skip: i * SCAN_TAKE, take: SCAN_TAKE, sort: 'createDate:asc' })
      if (!r.items?.length) break
      all.push(...r.items)
    }

    // Several root sites: read the largest one only (paths of different roots overlap).
    const byRoot = new Map<string, UItem[]>()
    for (const it of all) { const r = it.route?.startItem?.id ?? ''; byRoot.set(r, [...(byRoot.get(r) ?? []), it]) }
    const roots = [...byRoot.entries()].sort((a, b) => b[1].length - a[1].length)
    const root = roots.length > 1 ? roots[0][0] : null
    const items = root ? roots[0][1] : all

    // Blog area: post-like type aliases, or blog/news/article types that never have children, or the children of a blog/news node.
    const paths = new Map(items.map(i => [i.route?.path ?? '', i]))
    const parentOf = (p: string) => { const s = p.replace(/\/$/, '').split('/'); s.pop(); const q = s.join('/') + '/'; return paths.get(q) ?? paths.get(q.replace(/\/$/, '')) }
    const hasKids = new Set<string>()
    for (const it of items) { const p = parentOf(it.route?.path ?? ''); if (p?.contentType && p !== it) hasKids.add(p.contentType) }
    const types = new Map<string, number>()
    for (const it of items) if (it.contentType) types.set(it.contentType, (types.get(it.contentType) ?? 0) + 1)
    const post = new Set<string>()
    for (const t of types.keys()) if (POST_TYPE.test(t) || (BLOG_AREA.test(t) && !hasKids.has(t))) post.add(t)
    for (const it of items) {
      const p = parentOf(it.route?.path ?? '')
      if (it.contentType && p?.contentType && BLOG_AREA.test(p.contentType) && !hasKids.has(it.contentType) && (types.get(it.contentType) ?? 0) > 1) post.add(it.contentType)
    }
    // A post type that also holds posts (a blog list page) stays a page.
    for (const t of [...post]) if (hasKids.has(t) && !POST_TYPE.test(t)) post.delete(t)

    // Languages: the culture whose path matches the default answer is the default.
    const votes = new Map<string, number>(), langs = new Set<string>()
    for (const it of items) for (const [c, v] of Object.entries(it.cultures ?? {})) { if (!c) continue; langs.add(c); if (v?.path === it.route?.path) votes.set(c, (votes.get(c) ?? 0) + 1) }
    const def = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? [...langs][0] ?? ''
    const cultures = langs.size > 1 ? [def, ...[...langs].filter(l => l !== def).sort()] : []

    const counts: Record<string, Record<string, number>> = { '': Object.fromEntries(types) }
    const fetch = root ? `descendants:${root}` : undefined
    if (truncated) for (const t of types.keys()) counts[''][t] = (await this.get<{ total: number }>(api, 'content', { fetch, filter: `contentType:${t}`, take: 0 })).total
    for (const c of cultures.slice(1)) {
      counts[c] = {}
      for (const t of types.keys()) counts[c][t] = (await this.get<{ total: number }>(api, 'content', { fetch, filter: `contentType:${t}`, take: 0 }, c)).total
    }

    // Tags and categories from posts (string arrays on tag-like / category-like properties).
    const tags = new Set<string>(), cats = new Set<string>()
    for (const it of items) if (it.contentType && post.has(it.contentType)) { tagProps(it.properties).forEach(t => tags.add(t)); catProps(it.properties).forEach(t => cats.add(t)) }

    // Media library: the root and its folders (the API lists children only).
    const media: UExtra['media'] = []
    let note: string | undefined
    try {
      const queue: (string | null)[] = [null]
      while (queue.length && media.length < FOLDER_MAX) {
        const id = queue.shift()!
        const sel = `children:${id ?? '/'}`
        const n = (await this.get<{ total: number }>(api, 'media', { fetch: sel, take: 0 })).total
        let folders = 0
        for (let skip = 0; n; skip += 100) {
          const f = await this.get<{ total: number; items: UMedia[] }>(api, 'media', { fetch: sel, filter: 'mediaType:Folder', skip, take: 100 })
          folders = f.total
          queue.push(...(f.items ?? []).map(m => m.id))
          if (!f.items?.length || skip + 100 >= f.total) break
        }
        media.push({ id, n, files: Math.max(0, n - folders) })
      }
      if (queue.length) note = `Only the first ${FOLDER_MAX} media folders are read.`
    } catch (e) {
      if (/401|key|public/i.test((e as Error).message)) throw e
      media.length = 0
      note = 'The Media Delivery API is off (Umbraco:CMS:DeliveryApi:Media:Enabled); images are taken from the pages instead.'
    }

    this.x = { api, root, post: [...post].sort(), page: [...types.keys()].filter(t => !post.has(t)).sort(), counts, cultures, tags: [...tags].sort(), categories: [...cats].sort(), media, note }
    const sum = (list: string[]) => (cultures.length ? cultures : ['']).reduce((s, c) => s + list.reduce((t, a) => t + ((c ? counts[c] ?? counts[''] : counts[''])[a] ?? 0), 0), 0) + (list === this.x!.page && root ? Math.max(1, cultures.length) : 0)
    const home = (root ? items.find(i => i.route?.startItem?.id === root) : items.find(i => i.route?.path === '/')) ?? items[0]
    const rootName = home?.route?.startItem?.path ?? ''
    return {
      mode: 'rest', cms: 'umbraco', extra: this.x as unknown as Record<string, unknown>,
      name: home?.name || rootName || new URL(this.base).hostname, url: this.base,
      language: def || undefined,
      counts: { post: sum(this.x.post), page: sum(this.x.page), attachment: media.reduce((s, m) => s + m.files, 0), post_tag: this.x.tags.length, category: this.x.categories.length },
      multilingual: cultures.length ? { plugin: 'umbraco', default: def, languages: cultures } : null,
      can: { drafts: false, menus: false, redirects: false }
    }
  }

  private ext(): UExtra {
    if (!this.x) throw new SourceError('Connect to the Umbraco site first.')
    return this.x
  }

  /** Segments (culture × content type) that make up one type's list, in a fixed order. */
  private segs(type: 'post' | 'page'): Seg[] {
    const x = this.ext()
    const out: Seg[] = []
    for (const c of x.cultures.length ? x.cultures : ['']) {
      const counts = x.counts[c === x.cultures[0] ? '' : c] ?? x.counts['']
      if (type === 'page' && x.root) out.push({ c, a: '@root', n: 1 })
      for (const a of x[type]) if (counts[a]) out.push({ c, a, n: counts[a] })
    }
    return out
  }

  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    const x = this.ext(), segs = this.segs(type)
    const total = segs.reduce((s, g) => s + g.n, 0)
    const def = x.cultures[0] ?? ''
    const out: WpItem[] = []
    // Language versions of invariant items are skipped, so a window can come back empty: read on (the importer stops at an empty page).
    for (let offset = (page - 1) * perPage, tries = 0; !out.length && offset < total && tries < 5; tries++, offset += perPage) {
      let at = 0
      for (const g of segs) {
        const start = Math.max(offset, at), end = Math.min(offset + perPage, at + g.n)
        if (start < end) for (const it of await this.slice(g, start - at, end - start)) if (!g.c || g.c === def || it.cultures?.[g.c]) out.push(this.item(it, type, g.c))
        at += g.n
      }
    }
    return { items: out, pages: Math.ceil(total / perPage), total }
  }

  private async slice(g: Seg, skip: number, take: number): Promise<UItem[]> {
    const x = this.ext()
    if (take <= 0) return []
    if (g.a === '@root') return skip ? [] : [await this.get<UItem>(x.api, `content/item/${x.root}`, { expand: this.expandAll(x.api) }, g.c)]
    const r = await this.get<{ items: UItem[] }>(x.api, 'content', { fetch: x.root ? `descendants:${x.root}` : undefined, filter: `contentType:${g.a}`, sort: 'createDate:asc', skip, take, expand: this.expandAll(x.api) }, g.c)
    return r.items ?? []
  }

  private item(it: UItem, type: 'post' | 'page', culture: string): WpItem {
    const x = this.ext(), p = it.properties ?? {}
    const def = x.cultures[0] ?? ''
    const idOf = (c: string) => numId(c && c !== def ? `${it.id}:${c}` : it.id)

    // Body: the preferred rich text, else the first one, else the text of Block List / Block Grid properties.
    const pref = prop(p, ['bodyText', 'content', 'mainContent', 'body', 'richText', 'text', 'articleBody', 'postContent'])
    const rte = isRte(pref) ? pref : Object.values(p).find(isRte)
    let html = rte ? rteHtml(rte) : typeof pref === 'string' && pref.includes('<') ? pref : ''
    if (!html) html = Object.values(p).filter(isBlocks).map(blocksHtml).join('\n')

    const exV = prop(p, ['excerpt', 'summary', 'introduction', 'intro', 'teaser', 'lead', 'abstract', 'subtitle', 'description'])
    const excerpt = isRte(exV) ? stripTags(rteHtml(exV)) : stripTags(str(exV))

    const pics = [...['featuredImage', 'mainImage', 'heroImage', 'coverImage', 'image', 'thumbnail', 'teaserImage', 'listImage', 'photo', 'picture'].map(a => prop(p, [a])), ...Object.values(p)].find(isMediaList) as Json[] | undefined
    const pic = pics?.find(isImage)

    const seo: WpSeo = {
      title: str(prop(p, ['metaTitle', 'seoTitle', 'browserTitle', 'ogTitle'])) || null,
      description: str(prop(p, ['metaDescription', 'seoDescription', 'ogDescription', 'description'])) || null,
      noindex: prop(p, ['noIndex', 'hideFromSearch', 'robotsNoIndex', 'seoNoIndex']) === true,
      focus: str(prop(p, ['focusKeyword', 'metaKeywords', 'seoKeywords'])) || null
    }
    const ogImg = prop(p, ['ogImage', 'shareImage', 'socialImage', 'metaImage'])
    if (isMediaList(ogImg)) seo.image = this.abs(String(ogImg[0].url))

    const authorV = prop(p, ['author', 'authorName', 'writer'])
    const author = typeof authorV === 'string' ? authorV : Array.isArray(authorV) && isObj(authorV[0]) ? str(authorV[0].name) : isObj(authorV) ? str(authorV.name) : ''
    const path = it.route?.path || '/'
    const translations = x.cultures.length ? Object.fromEntries(x.cultures.filter(c => c === def || it.cultures?.[c]).map(c => [c, idOf(c)])) : undefined

    return {
      id: idOf(culture), type, status: 'publish', slug: path.replace(/\/$/, '').split('/').pop() || '', link: this.abs(path), path,
      title: str(prop(p, ['title', 'pageTitle', 'heading', 'headline'])) || it.name || '', html, raw: false, excerpt,
      date: iso(prop(p, ['publishDate', 'articleDate', 'postDate', 'date', 'publishedDate'])) ?? iso(it.createDate), modified: iso(it.updateDate),
      author: author ? { name: author, slug: slugify(author) } : null,
      categories: catProps(p).map(c => numId('cat:' + slugify(c))), tags: tagProps(p).map(t => numId('tag:' + slugify(t))),
      featured: pic ? { id: numId(String(pic.id ?? pic.url)), url: this.abs(String(pic.url)), alt: altOf(pic) } : null,
      seo, lang: culture || (x.cultures.length ? def : null), translations
    }
  }

  /** Tags and categories as found on posts when connecting (string-array properties; Umbraco has no category tree). */
  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> {
    const x = this.ext()
    const list = taxonomy === 'post_tag' ? x.tags : x.categories
    const pre = taxonomy === 'post_tag' ? 'tag:' : 'cat:'
    const seen = new Set<string>()
    const all = list.filter(n => { const s = slugify(n); if (seen.has(s)) return false; seen.add(s); return true })
    const items = all.slice((page - 1) * perPage, page * perPage).map(name => ({ id: numId(pre + slugify(name)), taxonomy, name, slug: slugify(name), path: null }))
    return { items, pages: Math.ceil(all.length / perPage), total: all.length }
  }

  /** The media library: children of the root and of every folder, folders themselves left out. */
  async media(page: number, perPage: number): Promise<Paged<WpMedia>> {
    const x = this.ext()
    const total = x.media.reduce((s, m) => s + m.n, 0)
    const out: WpMedia[] = []
    // Folders are listed with the files and left out, so a window can come back empty: read on.
    for (let offset = (page - 1) * perPage, tries = 0; !out.length && offset < total && tries < 5; tries++, offset += perPage) {
      let at = 0
      for (const f of x.media) {
        const start = Math.max(offset, at), end = Math.min(offset + perPage, at + f.n)
        at += f.n
        if (start >= end) continue
        const r = await this.get<{ items: UMedia[] }>(x.api, 'media', { fetch: `children:${f.id ?? '/'}`, sort: 'createDate:asc', skip: start - (at - f.n), take: end - start })
        for (const m of r.items ?? []) {
          if (!m.url || m.mediaType === 'Folder') continue
          const url = this.abs(m.url), ext = String(m.extension ?? m.url.split('?')[0].split('.').pop() ?? '').toLowerCase()
          out.push({
            id: numId(m.id), type: 'attachment', url, title: m.name ?? '', alt: str(m.properties?.altText) || str(m.properties?.alt),
            caption: str(m.properties?.caption), mime: MIME[ext] ?? '', path: pathOf(url, this.base), date: iso(m.createDate), modified: iso(m.updateDate)
          })
        }
      }
    }
    return { items: out, pages: Math.ceil(total / perPage), total }
  }
}
