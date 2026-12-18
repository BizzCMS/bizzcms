# WordPress Import

Moves a WordPress site into BizzCMS and converts its theme. Admin › Plugins › **WordPress Import** (install it once), then Admin › **WordPress Import**.

## What comes over

| WordPress | BizzCMS |
|---|---|
| Posts | Posts (section Blog or News), with categories, tags, excerpt, author name, featured image, publish and change dates |
| Pages | Pages, with their parent folder in the address (`/services/web-design/`) |
| Categories, tags | Categories (existing ones with the same slug are reused); tags on each post |
| Images, PDF | Media library (folder `wp-import`, R2), each with **source** (original address), **credit** (author or EXIF credit) and **licence** (copyright field, else "From the previous website") |
| Yoast / Rank Math | SEO title, description, focus keyphrase, noindex, canonical (only when it points elsewhere), social image |
| Menus | Admin › **Menus** (header / footer location from the theme location) |
| Redirects | SEO › Redirects: the old site's redirect plugin (Redirection, Rank Math, Yoast Premium), every address that changes, and attachment pages → the file |
| Polylang / WPML | Language versions linked with "Translation of" (Languages plugin) |

Statuses: published stays published; drafts, pending, scheduled and private come in as **drafts** (noted in the report). Trash and revisions are skipped. Audio, video and other file types stay on the old site (the report lists them; links keep the old full address).

## Three ways to read the old site

1. **BizzCMS Migrator plugin (best).** Install the free WordPress plugin `bizzcms-migrator` (repo `bizzcms-wp-migrator`), Tools › Move to BizzCMS › Create a key, paste site address + key. Reads everything: drafts, menus with locations, redirects, rendered content, SEO from Yoast/Rank Math, translations, theme palette. The key is stored only as a hash on the WordPress site; remove it (or deactivate the plugin) when done.
2. **REST API.** Site address only: published posts, pages, media, categories, tags, Yoast SEO. With a WordPress user name + **application password** (Users › Profile) also drafts and menus.
3. **Export file.** Tools › Export › All content on WordPress, choose the `.xml` here. The file is read in the browser and sent in batches. Images are downloaded from the old site, so keep it online until the import is done.

Nothing typed in the wizard (key, password) is stored in BizzCMS: the page sends it with each batch.

## The wizard

1. **Connect** – site address and key / application password, or the export file.
2. **Check** – counts, how the site is read, SEO plugin, languages, an earlier import of the same site. Options: keep the old addresses, images and files, drafts, menus, redirects, Blog or News, update changed items (re-run).
3. **Import** – one small batch per request (100 terms, 8 files, 10 posts or pages), progress per part, pause / continue / stop. Large sites never run in one request.
4. **Report** – new, updated, already here, kept your edit, skipped, files, redirects, errors; warnings and notes paged with "Load more". Past imports are under **Past imports**.

### Addresses

- **Keep the old addresses** (default): pages and posts keep their WordPress path in `data.path` (`/2024/05/my-post/`). The converted theme (below) answers on those addresses, so links and search rankings stay. Without the theme a site's own page code must serve `data.path`.
- Off: posts move to `/blog/<slug>/`, categories to `/blog/category/<slug>/`, tags to `/blog/tag/<slug>/`, pages to `/<slug>/`, and every old address gets a 301 redirect.
- `legacyPath` keeps the old path on every post and page either way. Internal links in the content are rewritten to the new addresses in the last step.

### Running again (sync)

Each item is remembered (`bizz_wp_map`: site, kind, WordPress id → document, paths, change time). A new run adds what is new; with "Update items changed in WordPress" it also updates items whose change time differs. An item **edited in BizzCMS after the import is never overwritten** (reported as "Kept your edit"). Deleted in BizzCMS → imported again.

## Theme convert

Admin › WordPress Import › **Theme** › Convert the theme. Reads the old home page, a post and a page with their stylesheets and finds colours (CSS variables resolved, WordPress's default block colours ignored), fonts and Google Fonts link, logo, header menu, header and footer background, plus the theme palette from the Migrator plugin.

- **Without AI**: a theme from those colours, fonts, logo and menu on the built-in layout.
- **With AI** (tab **AI**): the facts plus trimmed header, footer and article HTML go to the model, which answers with design tokens, CSS and templates. Everything is cleaned before it is stored (no scripts, frames, forms, event handlers, `javascript:` links, `@import` or markup in CSS); a template the model gets wrong falls back to the built-in one, with a note.
- With a Cloudflare Browser Rendering token (`BROWSER_RENDERING_TOKEN` + `CF_ACCOUNT_ID` secrets) a screenshot of the old home page is sent to models that read images.

The new theme is a **draft**: **Preview** opens the site with it for administrators only (`/?bizz-theme=preview`, yellow bar, not cached). **Apply** makes it live; **Stop using it** goes back to the built-in pages. **Download files** gives `theme.json`, `style.css` and one HTML file per template (zip).

The live theme draws every public page (`src/theme-site.ts`): home (a page with path `/` or the latest posts), pages and posts by path, `/blog/<slug>/`, category, tag and author lists, `/page/N/` pagination, a themed 404, plus robots.txt, sitemaps, RSS feed and llms.txt from the SEO plugin. Old addresses that moved are answered by SEO › Redirects first. Site name and tagline come from SEO › General, else from the old site.

Templates use placeholders: `{{site.name}} {{site.logo}} {{menu.header}} {{menu.footer}} {{year}}`, page/post `{{title}} {{content}} {{featured}} {{date}} {{author}} {{categories}} {{tags}}`, lists `{{title}} {{description}} {{posts}} {{pagination}}`, cards `{{url}} {{title}} {{excerpt}} {{date}} {{image}}`, and `{{#if name}}…{{/if}}`.

## AI provider (any vendor)

Tab **AI**: Off, any **OpenAI-compatible API** (OpenAI, Anthropic, OpenRouter, Mistral, Groq, a local model such as Ollama at `http://localhost:11434/v1`), or **Cloudflare Workers AI** (`[ai] binding = "AI"` in wrangler.toml). The API key is never stored in the database: set the Worker secret `AI_API_KEY` (`npx wrangler secret put AI_API_KEY`). A local address needs no key. **Test** sends one tiny request. Code: `src/ai.ts` (`aiChat`, `aiSettings`), usable by other features.

## Code

- `src/plugins/wp-import/` – `source.ts` (reading: Migrator plugin, REST, safe fetch), `importer.ts` (jobs, batches, map, documents, media, menus, redirects, links), `content.ts` (HTML clean-up, export-file content → HTML), `theme.ts` (theme convert), `admin.ts` (wizard, API, export-file reader in the browser), `index.ts` (plugin, install, menu).
- `src/menus.ts` – menus store and Admin › Menus; `siteMenu(db, 'header')`, `menuHtml(items)` for sites.
- `src/site-theme.ts`, `src/theme-site.ts` – stored theme and the themed public pages.
- Tables: `bizz_wp_jobs`, `bizz_wp_map`, `bizz_wp_log`; settings keys `menus`, `theme.active`, `theme.draft`, `ai.settings` in `bizz_settings`.
- Safety: only http(s) addresses, no IP addresses or internal host names (except when BizzCMS itself runs on localhost), credentials never follow a redirect to another host, answers size-limited, admins only.

## Tested

Locally against a WordPress test site (theme unit test data, Yoast SEO, the Migrator plugin): 59 posts, 23 pages, 37 files, 68 categories, 114 tags, 6 menus through the plugin, the REST API and an export file; re-runs update only changed items and keep items edited in BizzCMS.
