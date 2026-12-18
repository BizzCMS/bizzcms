// Reads one rendered page of an old site: the main content without header, menus, sidebars and footer, plus title,
// description, canonical, social image, publish date, language and the links in the header menu. Used by readers
// that have no content API for a page (any website, Webflow static pages). The importer cleans the HTML further.

export interface PageFacts {
  title: string
  html: string
  description: string | null
  canonical: string | null
  image: string | null
  published: string | null
  modified: string | null
  lang: string | null
  noindex: boolean
  author: string | null
  /** true when the page looks like an article (og:type article, <article> with a date, Article structured data). */
  article: boolean
  /** Links of the first <nav> inside <header> (or the first <nav>): label + href as written. */
  nav: { label: string; href: string }[]
}

const decode = (s: string) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
const text = (html: string) => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()

function meta(html: string, key: string): string | null {
  const re = new RegExp(`<meta\\b[^>]*(?:name|property|itemprop)\\s*=\\s*["']${key.replace(/[:.]/g, '\\$&')}["'][^>]*>`, 'i')
  const tag = html.match(re)?.[0]
  const v = tag?.match(/\bcontent\s*=\s*(["'])([\s\S]*?)\1/i)?.[2]
  return v ? decode(v).trim() || null : null
}

/** Remove whole elements (with their content) by tag name. Non-nested enough for page chrome. */
function drop(html: string, tags: string[]): string {
  let out = html
  for (const t of tags) out = out.replace(new RegExp(`<${t}\\b[\\s\\S]*?</${t}>`, 'gi'), '')
  return out
}

/** The inner HTML of the first element matching an opening-tag pattern, following nesting of the same tag name. */
function inner(html: string, open: RegExp): string | null {
  const m = open.exec(html)
  if (!m) return null
  const tag = (m[0].match(/^<([a-z0-9]+)/i)?.[1] ?? 'div').toLowerCase()
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi')
  re.lastIndex = m.index + m[0].length
  let depth = 1, r: RegExpExecArray | null
  while ((r = re.exec(html))) {
    if (r[0].endsWith('/>')) continue
    depth += r[1] ? -1 : 1
    if (depth === 0) return html.slice(m.index + m[0].length, r.index)
  }
  return html.slice(m.index + m[0].length)
}

/** The block with the most text among the candidates (main, article, role=main, common content classes). */
function mainContent(body: string): string {
  const candidates = [
    /<main\b[^>]*>/i, /<[a-z0-9]+\b[^>]*\brole\s*=\s*["']main["'][^>]*>/i, /<article\b[^>]*>/i,
    /<[a-z0-9]+\b[^>]*\b(?:id|class)\s*=\s*["'][^"']*\b(?:entry-content|post-content|article-content|article-body|post-body|page-content|content-body|main-content|blog-item-content|rich-text|w-richtext|field--name-body|item-page|node__content)\b[^"']*["'][^>]*>/i,
    /<[a-z0-9]+\b[^>]*\bid\s*=\s*["'](?:content|main|primary)["'][^>]*>/i
  ]
  let best = '', bestLen = 0
  for (const c of candidates) {
    const h = inner(body, c)
    if (!h) continue
    const len = text(h).length
    if (len > bestLen * 1.1) { best = h; bestLen = len }
  }
  return bestLen > 80 ? best : body
}

export function extractPage(html: string): PageFacts {
  const head = inner(html, /<head\b[^>]*>/i) ?? html
  const bodyRaw = inner(html, /<body\b[^>]*>/i) ?? html
  const ld = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1] ?? '')
  const ldText = ld.join('\n')
  const ldDate = (k: string) => ldText.match(new RegExp(`"${k}"\\s*:\\s*"([^"]+)"`))?.[1] ?? null
  const ldAuthor = ldText.match(/"author"\s*:\s*(?:\[\s*)?\{[^{}]*?"name"\s*:\s*"([^"]+)"/)?.[1] ?? null
  // Menu links before the chrome is removed.
  const headerHtml = inner(bodyRaw, /<header\b[^>]*>/i) ?? ''
  const navHtml = inner(headerHtml, /<nav\b[^>]*>/i) ?? inner(bodyRaw, /<nav\b[^>]*>/i) ?? ''
  const nav = [...navHtml.matchAll(/<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a>/gi)]
    .map(m => ({ href: decode(m[2] ?? ''), label: text(m[3] ?? '') }))
    .filter(l => l.label && l.label.length < 60 && !/^(#|javascript:|mailto:|tel:)/i.test(l.href))
    .slice(0, 40)
  const body = drop(bodyRaw.replace(/<!--[\s\S]*?-->/g, ''), ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form', 'button', 'select'])
  let content = mainContent(drop(body, ['header', 'nav', 'footer', 'aside']))
  // The title is shown by the theme: drop the first <h1> of the content when it repeats it.
  const h1 = content.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)
  const title = meta(head, 'og:title') || (h1 ? text(h1[1] ?? '') : '') || text(head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '')
  if (h1 && text(h1[1] ?? '') === title) content = content.replace(h1[0], '')
  const robots = (meta(head, 'robots') ?? '').toLowerCase()
  const published = meta(head, 'article:published_time') || ldDate('datePublished') || html.match(/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["']/i)?.[1] || null
  const ogType = (meta(head, 'og:type') ?? '').toLowerCase()
  return {
    title: title.replace(/\s+[|–—-]\s+[^|–—]{2,60}$/, '').trim() || title,
    html: content.trim(),
    description: meta(head, 'description') || meta(head, 'og:description'),
    canonical: head.match(/<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*>/i)?.[0].match(/href\s*=\s*["']([^"']+)/i)?.[1] ?? null,
    image: meta(head, 'og:image') || meta(head, 'twitter:image'),
    published,
    modified: meta(head, 'article:modified_time') || ldDate('dateModified'),
    lang: html.match(/<html\b[^>]*\blang\s*=\s*["']([a-zA-Z-]+)["']/i)?.[1]?.toLowerCase() ?? null,
    noindex: /noindex/.test(robots),
    author: meta(head, 'author') || meta(head, 'article:author') || ldAuthor,
    article: ogType === 'article' || /"@type"\s*:\s*"(?:BlogPosting|NewsArticle|Article)"/.test(ldText) || (/<article\b/i.test(body) && Boolean(published)),
    nav
  }
}
