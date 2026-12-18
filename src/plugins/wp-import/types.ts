// Shapes shared by every source (companion plugin, public REST API, export file parsed in the browser).
// The companion WordPress plugin (bizzcms-migrator) answers in exactly these shapes; the REST and export
// readers convert to them.

export interface WpAuthor { name: string; slug: string; url?: string }
export interface WpSeo { title?: string | null; description?: string | null; canonical?: string | null; noindex?: boolean; image?: string | null; focus?: string | null }

export interface WpItem {
  id: number
  type: 'post' | 'page'
  status: string
  slug: string
  link?: string
  path: string
  title: string
  html: string
  /** true: raw post_content from an export file (block comments, no paragraphs); false: rendered HTML. */
  raw?: boolean
  excerpt?: string
  date?: string | null
  modified?: string | null
  parent?: number
  order?: number
  author?: WpAuthor | null
  categories?: number[]
  tags?: number[]
  featured?: { id: number; url?: string | null; alt?: string } | null
  seo?: WpSeo
  lang?: string | null
  translations?: Record<string, number>
  sticky?: boolean
}

export interface WpMedia {
  id: number
  type: 'attachment'
  url: string
  title?: string
  alt?: string
  caption?: string
  mime?: string
  credit?: string | null
  license?: string | null
  link?: string
  path?: string | null
  date?: string | null
  modified?: string | null
}

export interface WpTerm {
  id: number
  taxonomy: 'category' | 'post_tag'
  name: string
  slug: string
  description?: string
  parent?: number
  count?: number
  path?: string | null
  seo?: WpSeo
  lang?: string | null
  translations?: Record<string, number>
}

export interface WpMenuItem { id: number; title: string; url: string; path?: string | null; parent: number; order: number; objectType?: string; objectId?: number; target?: string }
export interface WpMenu { id: number; name: string; slug: string; locations: string[]; items: WpMenuItem[] }
export interface WpRedirect { source: string; target: string; status?: number }

export interface WpInfo {
  /** 'companion' (our WordPress plugin), 'rest' (public REST, optionally with an application password) or 'wxr'. */
  mode: 'companion' | 'rest' | 'wxr'
  name: string
  description?: string
  url: string
  language?: string
  permalinks?: string
  showOnFront?: string
  pageOnFront?: number
  pageForPosts?: number
  logo?: string | null
  icon?: string | null
  theme?: string
  counts: Partial<Record<'post' | 'page' | 'attachment' | 'category' | 'post_tag' | 'menu' | 'redirect', number>>
  seo?: string | null
  multilingual?: { plugin: string; default: string; languages: string[] } | null
  redirects?: string | null
  /** What this connection can read: drafts, menus, redirects. */
  can: { drafts: boolean; menus: boolean; redirects: boolean }
}

/** Credentials sent by the wizard with every call; never stored. */
export interface WpCreds { url: string; key?: string; user?: string; password?: string }

export type Phase = 'category' | 'post_tag' | 'attachment' | 'page' | 'post' | 'menus' | 'redirects' | 'links' | 'done'
export const PHASES: Phase[] = ['category', 'post_tag', 'attachment', 'page', 'post', 'menus', 'redirects', 'links', 'done']
