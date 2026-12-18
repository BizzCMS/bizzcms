// Theme convert: read the old site's rendered pages, find its design (colours, fonts, logo, header and footer, menu),
// and make a BizzCMS theme (src/theme.ts) that looks like it.
// 1. Rules (always): CSS colours and fonts by how often they are used, theme.json palette from the companion plugin,
//    Google Fonts links, the logo, the main menu links, header/footer background colours.
// 2. AI (when set up under the AI tab; any OpenAI-compatible model or Workers AI): gets the facts from step 1 and
//    trimmed header/footer/article HTML, answers with tokens + CSS + templates as JSON. Everything it returns is
//    cleaned (src/theme.ts) and every template part that fails falls back to the built-in one.
// 3. Optional page screenshot (Cloudflare Browser Rendering, when BROWSER_RENDERING_TOKEN + account id are set) is
//    sent to vision models.
import { aiChat, aiReady, aiSettings, parseJsonAnswer, type AiEnv } from '../../ai'
import { BASE, DEFAULT_TOKENS, cleanTokens, safeCss, safeTemplate, safeFontsUrl, type Theme, type ThemeTokens } from '../../site-theme'
import { type ImportSource, safeFetch, readLimited, pathOf, stripTags } from './source'

export interface Extract {
  site: string; url: string; logo: string | null; colors: { value: string; uses: number }[]; fonts: { family: string; uses: number }[]
  fontsUrl: string | null; palette: { name: string; color: string }[]; headerBg: string | null; footerBg: string | null; bodyBg: string | null; text: string | null; link: string | null
  menu: { label: string; url: string }[]; headerHtml: string; footerHtml: string; articleHtml: string; pages: string[]; notes: string[]
}

const MAX_CSS = 400_000
const WP_DEFAULT_COLORS = ['#f78da7', '#cf2e2e', '#ff6900', '#fcb900', '#7bdcb5', '#00d084', '#8ed1fc', '#0693e3', '#abb8c3', '#9b51e0', '#eeeeee', '#a9b8c3', '#313131', '#32373c', '#555d66', '#0073aa', '#00a0d2']

function hexOf(c: string): string | null {
  const s = c.trim().toLowerCase()
  let m = /^#([0-9a-f]{3})$/.exec(s)
  if (m) return '#' + m[1].split('').map(x => x + x).join('')
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(s)
  if (m) return m[2] === '00' ? null : '#' + m[1]
  m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(s)
  if (m) { if (m[4] && parseFloat(m[4]) === 0) return null; return '#' + [m[1], m[2], m[3]].map(n => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('') }
  return null
}
const lum = (hex: string) => { const n = parseInt(hex.slice(1), 16); const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
const sat = (hex: string) => { const n = parseInt(hex.slice(1), 16); const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255]; return (Math.max(...c) - Math.min(...c)) / 255 }
const contrastOn = (bg: string) => (lum(bg) > 0.4 ? '#111827' : '#ffffff')

/** CSS custom properties (first value wins) and var() resolution with fallbacks. */
function varMap(css: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const x of css.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) if (!m.has(x[1])) m.set(x[1], x[2].trim())
  return m
}
function resolveVars(v: string, vars: Map<string, string>, depth = 0): string {
  if (depth > 8 || !v.includes('var(')) return v
  return resolveVars(v.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/g, (_, name: string, fb?: string) => vars.get(name) ?? fb?.trim() ?? ''), vars, depth + 1)
}
let VARS = new Map<string, string>()

/** First background colour set for selectors that match a pattern (header, footer, body). */
function bgFor(css: string, sel: RegExp): string | null {
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!sel.test(m[1])) continue
    const bg = /background(?:-color)?\s*:\s*([^;!}]+)/i.exec(m[2])?.[1]
    if (!bg) continue
    const v = hexOf(resolveVars(bg, VARS).trim().split(/\s+(?![^(]*\))/)[0])
    if (v) return v
  }
  return null
}

function varValue(_css: string, name: string): string | null {
  const v = VARS.get(name)
  return v ? hexOf(resolveVars(v, VARS)) : null
}

async function outer(html: string, selector: string, max = 12_000): Promise<string> {
  let done = false
  // HTMLRewriter has no "get outer HTML": rebuild a light copy from text + tag events within the first match.
  let inside = false
  const parts: string[] = []
  const rw2 = new HTMLRewriter()
    .on(selector, { element(el) {
      if (done || inside) return
      inside = true
      try { el.onEndTag(() => { inside = false; done = true }) } catch { inside = false }
    } })
    .on('*', { element(el) {
      if (!inside || done) return
      if (['script', 'style', 'svg', 'noscript', 'iframe'].includes(el.tagName)) return
      const keep = ['class', 'id', 'href', 'src', 'alt', 'role', 'aria-label']
      const attrs = [...el.attributes].filter(([n]) => keep.includes(n)).map(([n, v]) => ` ${n}="${v.slice(0, 120).replace(/"/g, '&quot;')}"`).join('')
      parts.push(`<${el.tagName}${attrs}>`)
      if (!['img', 'br', 'hr', 'input', 'meta', 'link', 'source'].includes(el.tagName)) { try { el.onEndTag(t => { if (inside) parts.push(`</${t.name}>`) }) } catch { /* no end tag */ } }
    } })
    .on('*', { text(t) { if (inside && !done && t.text.trim()) parts.push(t.text.replace(/\s+/g, ' ').slice(0, 200)) } })
  await rw2.transform(new Response(html)).text()
  return parts.join('').slice(0, max)
}

/** Reads the old site and finds its design. */
export async function extractDesign(src: ImportSource, info: { name: string; logo?: string | null; description?: string }): Promise<Extract> {
  const notes: string[] = []
  const base = src.base
  const pages: string[] = [base]
  // A post and a page for the article layout.
  try { const p = await src.items('post', 1, 1); if (p.items[0]?.link) pages.push(p.items[0].link) } catch { /* optional */ }
  try { const p = await src.items('page', 1, 1); if (p.items[0]?.link) pages.push(p.items[0].link) } catch { /* optional */ }
  const htmls: string[] = []
  for (const u of pages.slice(0, 3)) { try { htmls.push(await src.html(u)) } catch (e) { notes.push(`Could not read ${u}: ${(e as Error).message}`) } }
  if (!htmls.length) throw new Error('The old site\'s pages could not be read.')
  const home = htmls[0]

  // Stylesheets (same site and Google Fonts), inline styles.
  const sheetUrls = new Set<string>()
  let fontsUrl: string | null = null
  for (const m of home.matchAll(/<link\b[^>]*rel=["']?stylesheet[^>]*>/gi)) {
    const href = /href=["']([^"']+)["']/i.exec(m[0])?.[1]
    if (!href) continue
    const abs = new URL(href.replace(/&amp;/g, '&'), base).toString()
    if (/fonts\.googleapis\.com/.test(abs)) { fontsUrl ??= safeFontsUrl(abs.replace(/^http:/, 'https:')) ?? null; continue }
    if (pathOf(abs, base) !== null && !/admin-bar|dashicons|wp-block-library-theme/.test(abs)) sheetUrls.add(abs)
  }
  let css = [...home.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n')
  for (const u of [...sheetUrls].slice(0, 8)) {
    if (css.length > MAX_CSS) break
    try { const r = await safeFetch(u, { headers: { accept: 'text/css' }, allowLocal: src.allowLocal }); if (r.ok) css += '\n' + new TextDecoder().decode(await readLimited(r, 600_000)) } catch { /* skip */ }
  }
  css = css.slice(0, MAX_CSS)
  VARS = varMap(css)
  if (!fontsUrl) { const g = /@import\s+url\(["']?(https:\/\/fonts\.googleapis\.com[^"')]+)/.exec(css)?.[1]; if (g) fontsUrl = safeFontsUrl(g) ?? null }

  // Colours by use (ignoring near-white/near-black greys counts separately).
  const colorCount = new Map<string, number>()
  for (const m of css.matchAll(/(?:^|[;{\s])(?:color|background(?:-color)?|border(?:-color)?|fill)\s*:\s*([^;}!]+)/gi)) { const h = hexOf(resolveVars(m[1], VARS).trim()); if (h) colorCount.set(h, (colorCount.get(h) ?? 0) + 1) }
  // WordPress's own default block colours (in every site's CSS) say nothing about the design.
  for (const d of WP_DEFAULT_COLORS) colorCount.delete(d)
  const colors = [...colorCount].map(([value, uses]) => ({ value, uses })).sort((a, b) => b.uses - a.uses).slice(0, 24)
  const fontCount = new Map<string, number>()
  for (const m of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    const f = resolveVars(m[1].replace(/!important/, '').trim(), VARS).trim()
    if (!f || /var\(|inherit|initial|dashicons|icon|awesome|genericons|monospace/i.test(f)) continue
    fontCount.set(f, (fontCount.get(f) ?? 0) + 1)
  }
  const fonts = [...fontCount].map(([family, uses]) => ({ family, uses })).sort((a, b) => b.uses - a.uses).slice(0, 8)

  // theme.json palette (companion plugin) and WordPress preset variables.
  const palette: { name: string; color: string }[] = []
  const theme = await src.theme()
  const pal = (theme as { palette?: { name?: string; slug?: string; color?: string }[] } | null)?.palette
  if (Array.isArray(pal)) for (const p of pal.slice(0, 16)) { const h = p.color ? hexOf(p.color) : null; if (h) palette.push({ name: String(p.name ?? p.slug ?? ''), color: h }) }
  for (const m of css.matchAll(/--wp--preset--color--([\w-]+)\s*:\s*([^;}]+)/g)) { const h = hexOf(resolveVars(m[2], VARS)); if (h && !WP_DEFAULT_COLORS.includes(h) && !palette.some(p => p.name === m[1]) && palette.length < 16) palette.push({ name: m[1], color: h }) }

  // Logo: custom logo, an <img> in the header, or the plugin's logo.
  let logo: string | null = (theme as { logo?: string } | null)?.logo ?? info.logo ?? null
  if (!logo) {
    const header = /<header[\s\S]*?<\/header>/i.exec(home)?.[0] ?? home.slice(0, 20_000)
    const img = /<img\b[^>]*class=["'][^"']*(custom-logo|logo)[^"']*["'][^>]*>/i.exec(header)?.[0] ?? /<a[^>]*(?:class=["'][^"']*(?:logo|brand)[^"']*["'])[^>]*>\s*<img\b[^>]*>/i.exec(header)?.[0]
    const s = img ? /\ssrc=["']([^"']+)["']/i.exec(img)?.[1] : null
    if (s) logo = new URL(s, base).toString()
  }

  // Main menu: links in the first <nav> (or header).
  // Pagination, breadcrumbs and post navigation are not the menu.
  const navs = (html: string) => [...html.matchAll(/<nav\b[\s\S]*?<\/nav>/gi)].map(m => m[0]).filter(n => !/pagination|nav-links|navigation post|breadcrumb|post-navigation|screen-reader-text">Posts/i.test(n.slice(0, 300)))
  const navHtml = navs(/<header[\s\S]*?<\/header>/i.exec(home)?.[0] ?? '')[0] ?? navs(home)[0] ?? ''
  const menu: { label: string; url: string }[] = []
  for (const m of navHtml.matchAll(/<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const label = stripTags(m[2]); if (!label || label.length > 60 || /\/page\/\d+\/?$/.test(m[1])) continue
    const p = pathOf(m[1], base)
    menu.push({ label, url: p ?? m[1] })
    if (menu.length >= 12) break
  }

  const headerSel = /(^|[\s,>])(header|\.site-header|#masthead|\.header|#header|\.main-header|\.elementor-location-header)\b/i
  const footerSel = /(^|[\s,>])(footer|\.site-footer|#colophon|\.footer|#footer|\.elementor-location-footer)\b/i
  const bodyBg = bgFor(css, /(^|[\s,])(body|html)\s*($|[,{])/i) ?? varValue(css, '--global--color-background')
  const text = (() => { for (const m of css.matchAll(/(^|})\s*body\s*\{([^}]*)\}/gi)) { const c = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(m[2])?.[1]; const h = c ? hexOf(resolveVars(c, VARS)) : null; if (h) return h } return varValue(css, '--global--color-primary') })()
  const link = (() => { for (const m of css.matchAll(/(?:^|[},])\s*a(?::link)?\s*(?:,[^{}]*)?\{([^}]*)\}/gi)) { const c = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(m[1])?.[1]; const h = c ? hexOf(resolveVars(c, VARS)) : null; if (h) return h } return null })()

  return {
    site: info.name, url: base, logo, colors, fonts, fontsUrl, palette, headerBg: bgFor(css, headerSel), footerBg: bgFor(css, footerSel), bodyBg, text, link, menu,
    headerHtml: await outer(home, 'header, #masthead, .site-header', 8000), footerHtml: await outer(home, 'footer, #colophon, .site-footer', 6000),
    articleHtml: htmls[1] ? await outer(htmls[1], 'article, main, .entry-content', 6000) : '', pages: pages.slice(0, htmls.length), notes
  }
}

/** The rule-based theme: tokens from what the old site uses most. */
export function ruleTheme(x: Extract): ThemeTokens {
  const t = { ...DEFAULT_TOKENS }
  const bg = x.bodyBg ?? (x.colors.find(c => lum(c.value) > 0.85)?.value ?? '#ffffff')
  t.bg = bg
  t.text = x.text ?? (lum(bg) > 0.4 ? '#1f2937' : '#f3f4f6')
  t.muted = lum(bg) > 0.4 ? '#6b7280' : '#9ca3af'
  // The link colour is the site's own choice; then the theme palette; then the most used saturated colour.
  const brand = (x.link && x.link !== bg ? x.link : null) ?? x.palette.find(p => sat(p.color) > 0.3)?.color ?? x.colors.find(c => sat(c.value) > 0.3 && lum(c.value) > 0.04 && lum(c.value) < 0.8)?.value
  if (brand) t.primary = brand
  const accent = x.palette.find(p => sat(p.color) > 0.3 && p.color !== t.primary)?.color ?? x.colors.find(c => sat(c.value) > 0.3 && c.value !== t.primary)?.value
  if (accent) t.accent = accent
  t.border = lum(bg) > 0.4 ? '#e5e7eb' : '#374151'
  t.headerBg = x.headerBg ?? bg
  t.headerText = contrastOn(t.headerBg)
  t.footerBg = x.footerBg ?? (lum(bg) > 0.4 ? '#111827' : '#000000')
  t.footerText = contrastOn(t.footerBg)
  const body = x.fonts[0]?.family, heading = x.fonts.find(f => f.family !== body)?.family
  if (body) t.fontBody = `${body}, system-ui, sans-serif`.replace(/,\s*(sans-serif|serif)\s*,\s*system-ui, sans-serif$/, ', $1')
  if (heading) t.fontHeading = heading
  else t.fontHeading = t.fontBody
  if (x.fontsUrl) t.fontsUrl = x.fontsUrl
  return cleanTokens(t)
}

const SYSTEM = `You convert a website's design into a theme for a small CMS. Answer with ONE JSON object only, no prose, with keys:
"tokens": {bg,text,muted,primary,accent,border,headerBg,headerText,footerBg,footerText (CSS colours), fontBody,fontHeading (CSS font-family lists), radius (e.g. "6px"), width (content width, e.g. "1140px")},
"css": extra CSS (max 6000 chars) using the variables --bz-bg --bz-text --bz-muted --bz-primary --bz-accent --bz-border --bz-header-bg --bz-header-text --bz-footer-bg --bz-footer-text --bz-font --bz-font-h --bz-radius --bz-width,
"header", "footer", "page", "post", "archive", "card": HTML templates.
Template rules: no <script>, <style>, <iframe>, inline event handlers or external images. Use only these placeholders:
everywhere {{site.name}} {{site.logo}} {{menu.header}} {{menu.footer}} {{year}}; page/post {{title}} {{content}} {{featured}} {{date}} {{author}} {{categories}} {{tags}};
archive {{title}} {{description}} {{posts}} {{pagination}}; card {{url}} {{title}} {{excerpt}} {{date}} {{image}}. {{#if name}}…{{/if}} shows a part only when it has a value.
Keep the base classes so the built-in layout still works: header root class "bz-header" with a ".bz-wrap" inside, nav class "bz-nav" containing {{menu.header}} and a button class "bz-nav-toggle"; main class "bz-main bz-wrap"; article class "bz-article"; content div class "bz-content"; archive list div class "bz-cards"; footer root class "bz-footer". Match the old site's look: colours, fonts, header layout (logo left/centre, menu position), footer style, card style.`

export async function convertTheme(db: D1Database, env: AiEnv, src: ImportSource, info: { name: string; logo?: string | null; description?: string }, opts: { screenshot?: string | null } = {}): Promise<Theme> {
  const x = await extractDesign(src, info)
  const tokens = ruleTheme(x)
  const theme: Theme = { name: `${x.site || 'Imported'} theme`, source: x.url, createdAt: Date.now(), ai: false, tokens, logo: x.logo ?? undefined, css: '', ...BASE, notes: [...x.notes],
    siteName: x.site || undefined, tagline: info.description || undefined, menu: x.menu.map((m, i) => ({ id: `t${i}`, label: m.label, url: m.url })) }
  const settings = await aiSettings(db)
  if (!aiReady(settings, env).ok) { theme.notes!.push('Made from the old site\'s colours, fonts and menu. Set up AI (AI tab) for a closer copy of the layout.'); return theme }
  const facts = {
    site: x.site, colorsByUse: x.colors.slice(0, 16), palette: x.palette, fonts: x.fonts, googleFonts: x.fontsUrl, headerBackground: x.headerBg, footerBackground: x.footerBg,
    pageBackground: x.bodyBg, textColor: x.text, linkColor: x.link, menu: x.menu, suggestedTokens: tokens
  }
  const user = `Facts found on ${x.url}:\n${JSON.stringify(facts)}\n\nHeader HTML (trimmed):\n${x.headerHtml}\n\nFooter HTML (trimmed):\n${x.footerHtml}\n\nArticle HTML (trimmed):\n${x.articleHtml.slice(0, 3000)}`
  try {
    const content: unknown = opts.screenshot && settings.vision ? [{ type: 'text', text: user }, { type: 'image_url', image_url: { url: opts.screenshot } }] : user
    const answer = await aiChat(db, env, [{ role: 'system', content: SYSTEM }, { role: 'user', content: content as string }], { maxTokens: 6000, json: true, timeoutMs: 120_000 })
    const j = parseJsonAnswer<{ tokens?: Partial<ThemeTokens>; css?: string; header?: string; footer?: string; page?: string; post?: string; archive?: string; card?: string }>(answer)
    if (!j) throw new Error('the answer was not JSON')
    theme.tokens = cleanTokens({ ...j.tokens, fontsUrl: tokens.fontsUrl }, tokens)
    theme.css = safeCss(j.css).slice(0, 12_000)
    const need: Record<string, RegExp> = { header: /\{\{menu\.header\}\}/, footer: /\{\{(site\.name|menu\.footer|year)\}\}/, page: /\{\{content\}\}/, post: /\{\{content\}\}/, archive: /\{\{posts\}\}/, card: /\{\{url\}\}/ }
    for (const k of Object.keys(need) as (keyof typeof need)[]) {
      const v = (j as Record<string, unknown>)[k]
      if (typeof v !== 'string' || !need[k].test(v)) { theme.notes!.push(`AI ${k} template not usable; the built-in one is used.`); continue }
      ;(theme as unknown as Record<string, string>)[k] = await safeTemplate(v)
    }
    theme.ai = true
    theme.model = settings.model
    theme.notes!.push(`Layout made by AI (${settings.model}) from the old site's pages; check it in Preview before you apply it.`)
  } catch (e) {
    theme.notes!.push(`AI did not answer usefully (${(e as Error).message}); the theme is made from the old site's colours, fonts and menu.`)
  }
  return theme
}

/** A screenshot of the old home page (data URL) from Cloudflare Browser Rendering, when configured. */
export async function screenshot(env: { BROWSER_RENDERING_TOKEN?: string; CF_ACCOUNT_ID?: string }, url: string): Promise<string | null> {
  if (!env.BROWSER_RENDERING_TOKEN || !env.CF_ACCOUNT_ID) return null
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/browser-rendering/screenshot`, {
      method: 'POST', headers: { authorization: `Bearer ${env.BROWSER_RENDERING_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url, viewport: { width: 1280, height: 900 }, screenshotOptions: { type: 'jpeg', quality: 60 } })
    })
    if (!res.ok) return null
    const bytes = new Uint8Array(await res.arrayBuffer())
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return `data:image/jpeg;base64,${btoa(bin)}`
  } catch { return null }
}

/** The theme as files (for download): theme.json, style.css and one HTML file per template. */
export function themeFiles(t: Theme): { name: string; text: string }[] {
  return [
    { name: 'theme.json', text: JSON.stringify({ name: t.name, source: t.source, tokens: t.tokens, logo: t.logo, postsPath: t.postsPath }, null, 2) },
    { name: 'style.css', text: t.css },
    ...(['header', 'footer', 'page', 'post', 'archive', 'card', 'notFound'] as const).map(k => ({ name: `templates/${k}.html`, text: t[k] }))
  ]
}
