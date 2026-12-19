# Site import

Moves a site into BizzCMS and converts its theme. Admin › Plugins › **Site import** (install it once; id `wp-import`, earlier name "WordPress Import"), then Admin › **Site import**. Step 1 asks what the old site runs on.

## Systems

| The old site runs on | How it is read | What you enter | What comes over |
|---|---|---|---|
| WordPress | BizzCMS Migrator plugin, REST API, or export file (see below) | address + key, or user + application password, or the `.xml` file | everything in the table below |
| Drupal 9, 10, 11 | Core **JSON:API** (`/jsonapi`). With the **BizzCMS Migrator** Drupal module (repo `bizzcms-drupal-migrator`) and its key: also drafts, menus, redirects, translations and Metatag SEO | address (+ module key) | content type `page` → pages, other types → posts; vocabulary `tags` → tags, others → categories; files; Metatag SEO; path aliases |
| Joomla 4, 5 | Core Web Services API (`/api/index.php/v1`) | address + Super User **Joomla API Token** | articles (articles with a "Single Article" menu item → pages, others → posts), categories, tags, menus, redirects (com_redirect), meta description, robots |
| Ghost 5+ | Content API | address + **Content API key** (Settings › Integrations › custom integration) | published posts, pages, tags, navigation menus, SEO fields, feature images |
| Webflow | Data API v2 (`api.webflow.com`) | address + **site API token** (read: sites, pages, CMS, assets) | blog collection items → posts (`/<collection>/<slug>/`), category/tag collections, static pages (content read from the published page), assets |
| Umbraco 13+ | Content Delivery API (`/umbraco/delivery/api/v2`) | address (+ Delivery API key if public access is off) | blog-like content types → posts, the rest → pages; rich text and Block List / Block Grid text; media library; tags; languages |
| Squarespace | Its **export file** (Settings › Import & export › Export, WordPress format) through the export-file reader; a live address is read page by page | `.xml` file, or address | posts, pages, images |
| Any other website (Wix, Blogger, Weebly, sites on other .NET or PHP systems, hand-made HTML) | The public pages as a visitor sees them: `sitemap.xml` (from robots.txt), or the links from the home page | address | pages and posts (blog/news/dated addresses → posts) with title, text, description, canonical, social image, dates, header menu |

Every reader answers in the same shapes (`types.ts`), so batches, media, SEO, redirects, re-runs and the report work the same for all of them. Keys and tokens are never stored: the wizard sends them with each batch.

Limits: Joomla's API gives article text with the intro and the rest already joined (no excerpt), and its addresses are rebuilt from menus and categories, so with "Keep the old addresses" check the redirects after the import. The any-website reader reads at most 2,000 addresses, 4 pages per batch, and stays under the 50 outgoing requests a Worker may make per request on the free plan (crawl: 45 pages; links found but not read are still listed).

## What comes over (WordPress)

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

## Three ways to read a WordPress site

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

- `src/plugins/wp-import/` – `source.ts` (the `ImportSource` interface every reader implements, `BaseSource`, the WordPress reader: Migrator plugin, REST, safe fetch), `sources/` (one file per system: `drupal.ts`, `joomla.ts`, `ghost.ts`, `webflow.ts`, `umbraco.ts`, `website.ts`; `migrator.ts` for BizzCMS Migrator modules on other systems, see [migrator-protocol.md](migrator-protocol.md); `extract.ts` reads the main content of a rendered page; `index.ts` picks the reader), `importer.ts` (jobs, batches, map, documents, media, menus, redirects, links), `content.ts` (HTML clean-up, export-file content → HTML), `theme.ts` (theme convert), `admin.ts` (wizard, API, export-file reader in the browser), `index.ts` (plugin, install, menu).
- `src/menus.ts` – menus store and Admin › Menus; `siteMenu(db, 'header')`, `menuHtml(items)` for sites.
- `src/site-theme.ts`, `src/theme-site.ts` – stored theme and the themed public pages.
- Tables: `bizz_wp_jobs`, `bizz_wp_map`, `bizz_wp_log`; settings keys `menus`, `theme.active`, `theme.draft`, `ai.settings` in `bizz_settings`.
- Safety: only http(s) addresses, no IP addresses or internal host names (except when BizzCMS itself runs on localhost), credentials never follow a redirect to another host, answers size-limited, admins only.

## Tested

Other systems (2026-12-19, local): **Ghost** – the public Ghost demo site through the wizard API: 15 posts, 4 pages, 8 tags, 2 menus, 15 images, 0 errors; a re-run reports all 19 items as already here. **Any website** – bizzcms.com: 4 posts and 4 pages from its sitemap, 17 files, 7 redirects, 0 errors. **Drupal 11** (local test site, SQLite, Metatag + Redirect modules): through JSON:API 6 posts, 3 pages, 3 tags, 7 files, 0 errors; through the BizzCMS Migrator module also the draft, the main menu and the redirect; settings page and key rotation checked. **Joomla, Webflow, Umbraco** – built from each system's documentation and source, typechecked, not yet run against a real site (Joomla needs a token, Webflow a token, Umbraco 13+ with the Delivery API on).

Downloads of the companions: bizzcms.com/migrator (WordPress plugin, Drupal module).

WordPress:

Locally against a WordPress test site (theme unit test data, Yoast SEO, the Migrator plugin): 59 posts, 23 pages, 37 files, 68 categories, 114 tags, 6 menus through the plugin, the REST API and an export file; re-runs update only changed items and keep items edited in BizzCMS.
