// WordPress HTML → BizzCMS HTML.
// - Export-file content (raw post_content): block comments removed, paragraphs added (wpautop), [caption] → <figure>,
//   [embed] → a link. Other shortcodes are listed in the report and left as text.
// - Images and file links: the original file (size variants such as photo-300x200.jpg and photo-scaled.jpg point to
//   photo.jpg) is looked up in the import map, downloaded when missing, and the address replaced by /files/….
//   srcset and sizes are dropped (the original is used).
// - Links to the old site become site paths (/about-us/), so they follow the new site.
// - WordPress-only attributes (class, id, style, data-*, loading, decoding …) are removed.

/** The address of the original file for a WordPress media URL: no size suffix, no -scaled, no query. */
export function originalFile(url: string): string {
  try {
    const u = new URL(url)
    u.search = ''; u.hash = ''
    u.pathname = u.pathname.replace(/-\d{2,5}x\d{2,5}(?=\.[a-z0-9]{2,5}$)/i, '').replace(/-scaled(?=\.[a-z0-9]{2,5}$)/i, '')
    return u.toString()
  } catch { return url }
}

/** Key for the file map: host without www and protocol, path of the original file. */
export function fileKey(url: string): string {
  try { const u = new URL(originalFile(url)); return `${u.host.replace(/^www\./, '')}${decodeURIComponent(u.pathname)}`.toLowerCase() } catch { return url.toLowerCase() }
}

export const isUploadUrl = (url: string) => /\/wp-content\/uploads\/|\/files\/\d{4}\/\d{2}\//i.test(url) || /\.(jpe?g|png|gif|webp|avif|svg|pdf)(\?|$)/i.test(url)

const SHORTCODE = /\[(\/?)([a-zA-Z][\w-]*)([^\]]*)\]/g
const KNOWN_GONE = new Set(['caption', 'embed', 'wp_caption'])

/** Shortcode names left in the HTML (not rendered by WordPress or not convertible). */
export function leftShortcodes(html: string): string[] {
  const text = html.replace(/<(pre|code)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')
  const names = new Set<string>()
  for (const m of text.matchAll(SHORTCODE)) if (!m[1] && !KNOWN_GONE.has(m[2].toLowerCase()) && m[3].length < 300 && !/^\d+$/.test(m[2])) names.add(m[2].toLowerCase())
  return [...names]
}

/** WordPress's wpautop, simplified: blank lines become paragraphs, single newlines <br>. Block-level tags stay as they are. */
export function autop(text: string): string {
  if (!text.trim()) return ''
  const blocks = 'table|thead|tfoot|caption|col|colgroup|tbody|tr|td|th|div|dl|dd|dt|ul|ol|li|pre|form|map|area|blockquote|address|math|style|p|h[1-6]|hr|fieldset|legend|section|article|aside|hgroup|header|footer|nav|figure|figcaption|details|menu|summary|iframe|video|audio|object|embed'
  let t = text.replace(/\r\n?/g, '\n')
  // Keep <pre> untouched.
  const pres: string[] = []
  t = t.replace(/<pre[\s\S]*?<\/pre>/gi, m => { pres.push(m); return `<!--pre${pres.length - 1}-->` })
  t = t.replace(new RegExp(`(<(?:${blocks})[\\s/>])`, 'gi'), '\n\n$1').replace(new RegExp(`(</(?:${blocks})>)`, 'gi'), '$1\n\n')
  t = t.replace(/\n\s*\n+/g, '\n\n')
  t = t.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).map(p => new RegExp(`^</?(?:${blocks})[\\s/>]`, 'i').test(p) || /^<!--pre\d+-->$/.test(p) ? p : `<p>${p.replace(/\n/g, '<br>\n')}</p>`).join('\n')
  return t.replace(/<!--pre(\d+)-->/g, (_, i) => pres[Number(i)])
}

/** Export-file content to HTML. */
export function rawToHtml(raw: string): string {
  let t = raw.replace(/<!--\s*\/?wp:[\s\S]*?-->/g, '')
  t = t.replace(/\[caption[^\]]*\]([\s\S]*?)\[\/caption\]/gi, (_, inner: string) => {
    const img = /<a[^>]*>\s*<img[^>]*>\s*<\/a>|<img[^>]*>/i.exec(inner)?.[0] ?? ''
    const text = inner.replace(img, '').trim()
    return `<figure>${img}${text ? `<figcaption>${text}</figcaption>` : ''}</figure>`
  })
  t = t.replace(/\[embed\](.*?)\[\/embed\]/gi, (_, u: string) => `<p><a href="${u.trim()}">${u.trim()}</a></p>`)
  // A bare link on its own line is an oEmbed in WordPress: keep it as a link.
  t = t.replace(/^(https?:\/\/\S+)$/gm, '<a href="$1">$1</a>')
  return autop(t)
}

/** All file and link URLs in the HTML that point to the old site or its uploads. */
export function collectUrls(html: string): { files: string[]; links: string[] } {
  const files = new Set<string>(), links = new Set<string>()
  for (const m of html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) files.add(m[1])
  for (const m of html.matchAll(/<(?:source|video|audio)\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) files.add(m[1])
  for (const m of html.matchAll(/<a\b[^>]*?\shref\s*=\s*["']([^"'#][^"']*)["']/gi)) (isUploadUrl(m[1]) ? files : links).add(m[1])
  return { files: [...files], links: [...links] }
}

const DROP_ATTR = /^(class|id|style|srcset|sizes|loading|decoding|fetchpriority|data-.*|aria-describedby|onclick|onload|onerror|on\w+)$/i

/** Rewrites file URLs (map: fileKey → new path) and links (link resolver) and removes WordPress attributes. */
export async function rewriteHtml(html: string, opts: { base: string; files: Map<string, string>; link: (url: string) => string | null }): Promise<string> {
  const abs = (u: string) => { try { return new URL(u.replace(/&amp;/g, '&'), opts.base).toString() } catch { return u } }
  const fileFor = (u: string) => opts.files.get(fileKey(abs(u)))
  const out = new HTMLRewriter()
    .on('script, noscript, style, link, meta', { element(el) { el.remove() } })
    .on('*', { element(el) {
      for (const [name] of [...el.attributes]) if (DROP_ATTR.test(name)) el.removeAttribute(name)
      const tag = el.tagName
      if (tag === 'img' || tag === 'source' || tag === 'video' || tag === 'audio') {
        const src = el.getAttribute('src')
        if (src) el.setAttribute('src', fileFor(src) ?? abs(src))
      }
      if (tag === 'a') {
        const href = el.getAttribute('href')
        if (href && !href.startsWith('#') && !/^(mailto|tel):/i.test(href)) {
          // Files: the imported copy, else the old site's full address (never a broken local path).
          const to = isUploadUrl(href) ? (fileFor(href) ?? abs(href)) : opts.link(abs(href))
          if (to) el.setAttribute('href', to)
        }
      }
    } })
    .transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
  return (await out.text()).replace(/<p>\s*(&nbsp;)?\s*<\/p>/g, '').trim()
}

export const slugify = (s: string) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
  .replace(/&/g, ' and ').replace(/[.'’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120)
