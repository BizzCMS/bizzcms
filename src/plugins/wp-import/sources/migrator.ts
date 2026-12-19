// The BizzCMS Migrator protocol, spoken by our companion modules for other systems (Drupal module today; the
// WordPress plugin speaks the same JSON under /wp-json/). Routes under the module's prefix, key in `x-bizzcms-key`:
//   GET info · terms?taxonomy=category|post_tag · items?type=post|page|attachment · menus · redirects · theme
// Paged routes take page and per_page and answer with X-Total / X-Total-Pages headers (X-WP-Total… also read).
// Answers use the shapes of ../types, so nothing is converted here. See docs/migrator-protocol.md.
import { BaseSource, SourceError, safeFetch, readLimited, type Paged } from '../source'
import type { SourceKind, WpCreds, WpInfo, WpItem, WpMedia, WpTerm, WpMenu, WpRedirect } from '../types'

export class MigratorSource extends BaseSource {
  constructor(readonly creds: WpCreds, allowLocal: boolean, readonly cms: SourceKind, private readonly prefix: string, private readonly hint: string) {
    super(creds.url, allowLocal)
  }
  get authed(): boolean { return true }

  private async call<T>(route: string, params: Record<string, string | number> = {}): Promise<{ data: T; total: number; pages: number }> {
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
    const url = `${this.base}${this.prefix}/${route}${qs.size ? `?${qs}` : ''}`
    const res = await safeFetch(url, { headers: { accept: 'application/json', 'x-bizzcms-key': this.creds.key ?? '' }, allowLocal: this.allowLocal })
    if (res.status === 401 || res.status === 403) throw new SourceError(`The connection key was not accepted. ${this.hint}`)
    if (res.status === 404) throw new SourceError(`The BizzCMS Migrator module is not active on that site. ${this.hint}`)
    const text = new TextDecoder().decode(await readLimited(res, 25 * 1048576))
    let data: unknown
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { throw new SourceError(`${route}: the site did not answer with JSON (HTTP ${res.status}).`) }
    if (!res.ok) throw new SourceError(`${route}: HTTP ${res.status}`)
    const h = (a: string, b: string) => Number(res.headers.get(a) ?? res.headers.get(b) ?? '0')
    return { data: data as T, total: h('x-total', 'x-wp-total'), pages: h('x-total-pages', 'x-wp-totalpages') }
  }

  async info(): Promise<WpInfo> {
    const { data } = await this.call<Omit<WpInfo, 'mode' | 'can' | 'url' | 'redirects'> & { redirects?: string | boolean | null }>('info')
    // Modules answer redirects as true/false (Drupal) or as the redirect plugin's name (WordPress).
    const r = data.redirects
    const redirects = typeof r === 'string' ? r : r ? 'Redirect module' : null
    return { ...data, redirects, url: this.base, mode: 'companion', cms: this.cms, can: { drafts: true, menus: true, redirects: Boolean(redirects) } }
  }
  async terms(taxonomy: 'category' | 'post_tag', page: number, perPage: number): Promise<Paged<WpTerm>> {
    const r = await this.call<WpTerm[]>('terms', { taxonomy, page, per_page: perPage }); return { items: r.data, pages: r.pages, total: r.total }
  }
  async media(page: number, perPage: number): Promise<Paged<WpMedia>> {
    const r = await this.call<WpMedia[]>('items', { type: 'attachment', page, per_page: perPage }); return { items: r.data, pages: r.pages, total: r.total }
  }
  async items(type: 'post' | 'page', page: number, perPage: number): Promise<Paged<WpItem>> {
    const r = await this.call<WpItem[]>('items', { type, page, per_page: perPage }); return { items: r.data, pages: r.pages, total: r.total }
  }
  async menus(): Promise<WpMenu[]> { return (await this.call<WpMenu[]>('menus')).data }
  async redirects(): Promise<WpRedirect[]> { try { return (await this.call<WpRedirect[]>('redirects')).data } catch { return [] } }
  async theme(): Promise<Record<string, unknown> | null> { try { return (await this.call<Record<string, unknown>>('theme')).data } catch { return null } }
}
