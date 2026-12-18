// Site theme stored in the database (no code deploy): design tokens, CSS and HTML templates with placeholders.
// Made by the WordPress Import theme convert (AI or rule-based); kept in bizz_settings:
//   'theme.active'  the theme visitors see (when set, src/theme-site.ts renders the public pages)
//   'theme.draft'   the theme being prepared; administrators preview it with ?bizz-theme=preview
//
// Templates use {{placeholders}}; values are escaped except the ones marked raw (HTML made by BizzCMS):
//   everywhere  {{site.name}} {{site.tagline}} {{site.logo}}(raw) {{site.url}} {{menu.header}}(raw) {{menu.footer}}(raw) {{year}}
//   page, post  {{title}} {{content}}(raw) {{featured}}(raw) {{date}} {{author}} {{categories}}(raw) {{tags}}(raw)
//   archive     {{title}} {{description}} {{posts}}(raw) {{pagination}}(raw)
//   card        {{url}} {{title}} {{excerpt}} {{date}} {{image}}(raw)
//   {{#if name}}…{{/if}} shows the part only when the value is not empty.
import { schemaOnce } from './schema-once'

export interface ThemeTokens {
  bg: string; text: string; muted: string; primary: string; accent: string; border: string
  headerBg: string; headerText: string; footerBg: string; footerText: string
  fontBody: string; fontHeading: string; fontsUrl?: string; radius: string; width: string
}
export interface Theme {
  name: string; source?: string; createdAt: number; ai: boolean; model?: string
  tokens: ThemeTokens; logo?: string; css: string
  header: string; footer: string; page: string; post: string; archive: string; card: string; notFound: string
  /** Path of the posts list (old "posts page"), e.g. /blog/. */
  postsPath?: string
  /** The old site's name and tagline: used while SEO › General has none. */
  siteName?: string
  tagline?: string
  /** The old site's header links: used while no menu is set for the header (Admin › Menus). */
  menu?: { id: string; label: string; url: string }[]
  notes?: string[]
}

export const RAW_KEYS = new Set(['site.logo', 'menu.header', 'menu.footer', 'content', 'featured', 'categories', 'tags', 'posts', 'pagination', 'image'])

async function table(db: D1Database) {
  await schemaOnce('bizz_settings', () => db.prepare('CREATE TABLE IF NOT EXISTS bizz_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)').run())
}
let cache: { at: number; value: Theme | null } | null = null

export async function loadTheme(db: D1Database, which: 'active' | 'draft'): Promise<Theme | null> {
  if (which === 'active' && cache && Date.now() - cache.at < 30_000) return cache.value
  await table(db)
  const row = await db.prepare('SELECT value FROM bizz_settings WHERE key = ?').bind(`theme.${which}`).first<{ value: string }>().catch(() => null)
  let value: Theme | null = null
  try { value = row ? JSON.parse(row.value) : null } catch { value = null }
  if (which === 'active') cache = { at: Date.now(), value }
  return value
}

export async function saveTheme(db: D1Database, which: 'active' | 'draft', theme: Theme | null): Promise<void> {
  await table(db)
  if (theme) await db.prepare('INSERT INTO bizz_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').bind(`theme.${which}`, JSON.stringify(theme), Date.now()).run()
  else await db.prepare('DELETE FROM bizz_settings WHERE key = ?').bind(`theme.${which}`).run()
  cache = null
}

// ---------- safety: everything a theme holds is cleaned before it is stored ----------

const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-z]{3,20})$/i
export function safeColor(v: unknown, fallback: string): string { const s = String(v ?? '').trim(); return COLOR.test(s) && !/expression|url/i.test(s) ? s : fallback }
export function safeFont(v: unknown, fallback: string): string { const s = String(v ?? '').replace(/[^\w\s,'"-]/g, '').trim().slice(0, 200); return s || fallback }
export function safeLength(v: unknown, fallback: string): string { const s = String(v ?? '').trim(); return /^\d{1,4}(\.\d+)?(px|rem|em|%|vw)$/.test(s) ? s : fallback }
export function safeFontsUrl(v: unknown): string | undefined {
  const s = String(v ?? '').trim()
  return /^https:\/\/(fonts\.googleapis\.com\/css2?|fonts\.bunny\.net\/css)\?[^"'<>\s]+$/.test(s) ? s.slice(0, 600) : undefined
}

/** CSS: no imports (fonts come from tokens.fontsUrl), no scripts, no expressions, no closing style tag. */
export function safeCss(css: unknown): string {
  return String(css ?? '').replace(/<\/?style[^>]*>/gi, '').replace(/@import[^;]*;?/gi, '').replace(/expression\s*\(/gi, '').replace(/javascript:/gi, '')
    .replace(/behavior\s*:/gi, '').replace(/url\(\s*(['"]?)\s*(?!\/|https:)[^)]*\)/gi, 'none')
    // No markup inside a style element: "<" never belongs in the theme's CSS.
    .replace(/<[^>]*>?/g, '').replace(/</g, '').slice(0, 60_000)
}

/** Template HTML: no scripts, frames, forms, event handlers or javascript: links. Placeholders pass through. */
export async function safeTemplate(html: unknown, max = 30_000): Promise<string> {
  const src = String(html ?? '').slice(0, max)
  const out = new HTMLRewriter()
    .on('script, iframe, object, embed, frame, frameset, base, meta, link, style, form, input, textarea, select, button[type="submit"]', { element(el) { el.remove() } })
    .on('*', { element(el) {
      for (const [name, value] of [...el.attributes]) {
        if (/^on/i.test(name) || /^\s*(javascript|data|vbscript):/i.test(value) || (name === 'style' && /expression|javascript|url\(/i.test(value)) || name === 'srcdoc') el.removeAttribute(name)
      }
    } })
    .transform(new Response(`<template-root>${src}</template-root>`, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
  return (await out.text()).replace(/^<template-root>|<\/template-root>$/g, '')
}

// ---------- the built-in layout (rule-based theme and fallback for any part the AI gets wrong) ----------

export const BASE = {
  header: `<header class="bz-header"><div class="bz-wrap bz-header-in"><a class="bz-brand" href="/">{{site.logo}}</a><button class="bz-nav-toggle" type="button" aria-label="Menu">☰</button><nav class="bz-nav" aria-label="Main">{{menu.header}}</nav></div></header>`,
  footer: `<footer class="bz-footer"><div class="bz-wrap"><nav aria-label="Footer">{{menu.footer}}</nav><p>© {{year}} {{site.name}}</p></div></footer>`,
  page: `<main class="bz-main bz-wrap"><article class="bz-article">{{#if featured}}<figure class="bz-featured">{{featured}}</figure>{{/if}}<h1 class="bz-title">{{title}}</h1><div class="bz-content">{{content}}</div></article></main>`,
  post: `<main class="bz-main bz-wrap"><article class="bz-article"><h1 class="bz-title">{{title}}</h1><p class="bz-meta">{{date}}{{#if author}} · {{author}}{{/if}}</p>{{#if featured}}<figure class="bz-featured">{{featured}}</figure>{{/if}}<div class="bz-content">{{content}}</div><footer class="bz-post-terms">{{categories}} {{tags}}</footer></article></main>`,
  archive: `<main class="bz-main bz-wrap"><h1 class="bz-title">{{title}}</h1>{{#if description}}<p class="bz-lead">{{description}}</p>{{/if}}<div class="bz-cards">{{posts}}</div>{{pagination}}</main>`,
  card: `<article class="bz-card">{{#if image}}<a href="{{url}}" class="bz-card-img">{{image}}</a>{{/if}}<div class="bz-card-body"><h2><a href="{{url}}">{{title}}</a></h2><p class="bz-meta">{{date}}</p><p>{{excerpt}}</p></div></article>`,
  notFound: `<main class="bz-main bz-wrap"><h1 class="bz-title">Page not found</h1><p>The page you are looking for is not here. <a href="/">Go to the home page</a>.</p></main>`
}

export function baseCss(t: ThemeTokens): string {
  return `:root{--bz-bg:${t.bg};--bz-text:${t.text};--bz-muted:${t.muted};--bz-primary:${t.primary};--bz-accent:${t.accent};--bz-border:${t.border};--bz-header-bg:${t.headerBg};--bz-header-text:${t.headerText};--bz-footer-bg:${t.footerBg};--bz-footer-text:${t.footerText};--bz-font:${t.fontBody};--bz-font-h:${t.fontHeading};--bz-radius:${t.radius};--bz-width:${t.width}}
*,*::before,*::after{box-sizing:border-box}body{margin:0;background:var(--bz-bg);color:var(--bz-text);font-family:var(--bz-font);font-size:17px;line-height:1.65}
img,video{max-width:100%;height:auto}a{color:var(--bz-primary)}h1,h2,h3,h4,h5,h6{font-family:var(--bz-font-h);line-height:1.25;margin:1.4em 0 .5em}
.bz-wrap{max-width:var(--bz-width);margin:0 auto;padding:0 20px}
.bz-header{background:var(--bz-header-bg);color:var(--bz-header-text);border-bottom:1px solid var(--bz-border)}.bz-header-in{display:flex;align-items:center;justify-content:space-between;gap:24px;min-height:72px;flex-wrap:wrap}
.bz-brand{display:flex;align-items:center;gap:10px;color:inherit;text-decoration:none;font-weight:700;font-size:20px}.bz-brand img{max-height:56px;width:auto}
.bz-nav .bz-menu{display:flex;flex-wrap:wrap;gap:4px 22px;list-style:none;margin:0;padding:0}.bz-nav a{color:inherit;text-decoration:none;font-weight:500}.bz-nav a:hover,.bz-nav a[aria-current]{color:var(--bz-primary)}
.bz-menu li{position:relative}.bz-submenu{display:none;position:absolute;top:100%;left:0;min-width:200px;list-style:none;margin:0;padding:8px 0;background:var(--bz-header-bg);border:1px solid var(--bz-border);border-radius:var(--bz-radius);z-index:20}.bz-submenu a{display:block;padding:6px 14px}.bz-menu li:hover>.bz-submenu,.bz-menu li:focus-within>.bz-submenu{display:block}
.bz-nav-toggle{display:none;background:none;border:1px solid var(--bz-border);border-radius:var(--bz-radius);color:inherit;font-size:20px;padding:4px 10px}
@media(max-width:820px){.bz-nav-toggle{display:block}.bz-nav{display:none;width:100%}.bz-nav.is-open{display:block}.bz-nav .bz-menu{flex-direction:column;padding-bottom:16px}.bz-submenu{position:static;display:block;border:0;padding-left:14px}}
.bz-main{padding-top:40px;padding-bottom:64px}.bz-article{max-width:760px;margin:0 auto}.bz-title{margin-top:0;font-size:clamp(30px,4vw,44px)}.bz-meta{color:var(--bz-muted);font-size:14px}.bz-lead{color:var(--bz-muted);font-size:19px}
.bz-featured{margin:0 0 28px}.bz-featured img{border-radius:var(--bz-radius);width:100%}.bz-content figure{margin:28px 0}.bz-content figcaption{color:var(--bz-muted);font-size:14px;text-align:center}.bz-content blockquote{border-left:4px solid var(--bz-primary);margin:24px 0;padding:4px 20px;color:var(--bz-muted)}
.bz-content table{border-collapse:collapse;width:100%}.bz-content td,.bz-content th{border:1px solid var(--bz-border);padding:8px}.bz-content iframe{max-width:100%}
.bz-post-terms{margin-top:40px;display:flex;flex-wrap:wrap;gap:8px}.bz-term{display:inline-block;border:1px solid var(--bz-border);border-radius:999px;padding:2px 12px;font-size:14px;text-decoration:none}
.bz-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:28px}.bz-card{border:1px solid var(--bz-border);border-radius:var(--bz-radius);overflow:hidden;background:var(--bz-bg)}.bz-card-img img{display:block;width:100%;aspect-ratio:16/9;object-fit:cover}.bz-card-body{padding:16px 20px}.bz-card h2{font-size:20px;margin:0 0 6px}.bz-card h2 a{color:var(--bz-text);text-decoration:none}
.bz-pages{display:flex;gap:12px;justify-content:center;margin-top:40px}.bz-pages a{border:1px solid var(--bz-border);border-radius:var(--bz-radius);padding:6px 14px;text-decoration:none}
.bz-footer{background:var(--bz-footer-bg);color:var(--bz-footer-text);padding:32px 0;margin-top:40px}.bz-footer a{color:inherit}.bz-footer .bz-menu{display:flex;flex-wrap:wrap;gap:8px 20px;list-style:none;padding:0;margin:0 0 12px}`
}

export const DEFAULT_TOKENS: ThemeTokens = { bg: '#ffffff', text: '#1f2937', muted: '#6b7280', primary: '#2563eb', accent: '#f59e0b', border: '#e5e7eb', headerBg: '#ffffff', headerText: '#111827', footerBg: '#111827', footerText: '#f3f4f6', fontBody: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', fontHeading: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', radius: '8px', width: '1140px' }

export function cleanTokens(t: Partial<ThemeTokens> | undefined, base: ThemeTokens = DEFAULT_TOKENS): ThemeTokens {
  const x = t ?? {}
  return {
    bg: safeColor(x.bg, base.bg), text: safeColor(x.text, base.text), muted: safeColor(x.muted, base.muted), primary: safeColor(x.primary, base.primary), accent: safeColor(x.accent, base.accent),
    border: safeColor(x.border, base.border), headerBg: safeColor(x.headerBg, base.headerBg), headerText: safeColor(x.headerText, base.headerText), footerBg: safeColor(x.footerBg, base.footerBg), footerText: safeColor(x.footerText, base.footerText),
    fontBody: safeFont(x.fontBody, base.fontBody), fontHeading: safeFont(x.fontHeading, base.fontHeading), fontsUrl: safeFontsUrl(x.fontsUrl) ?? base.fontsUrl, radius: safeLength(x.radius, base.radius), width: safeLength(x.width, base.width)
  }
}

/** Fills {{placeholders}} and {{#if}} blocks. */
export function fill(tpl: string, values: Record<string, string | number | undefined | null>): string {
  const val = (k: string) => { const v = values[k]; return v == null ? '' : String(v) }
  let out = tpl
  // Nested ifs: innermost first, a few rounds.
  for (let i = 0; i < 4 && out.includes('{{#if'); i++) out = out.replace(/\{\{#if\s+([\w.]+)\s*\}\}((?:(?!\{\{#if)[\s\S])*?)\{\{\/if\}\}/g, (_, k: string, inner: string) => (val(k).trim() ? inner : ''))
  const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
  return out.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => (RAW_KEYS.has(k) ? val(k) : esc(val(k))))
}
