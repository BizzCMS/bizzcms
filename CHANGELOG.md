# Changelog

All notable changes to BizzCMS. Versions follow [semantic versioning](https://semver.org): each release bumps the patch number (0.2.1, 0.2.2, …)

## [Unreleased]

### Added
- **Site import: more systems** (the WordPress Import plugin is now **Site import**; id, address and data unchanged). Step 1 asks what the old site runs on: WordPress, **Drupal** (core JSON:API, or the new BizzCMS Migrator Drupal module for drafts, menus, redirects and translations), **Joomla** 4/5 (Web Services API + API token), **Ghost** (Content API key), **Webflow** (Data API v2 token), **Umbraco** 13+ (Content Delivery API), **Squarespace** (export file, or the live pages) and **any other website** (sitemap or links from the home page, main content of each page). Each system is one reader in `src/plugins/wp-import/sources/` behind the new `ImportSource` interface, so batches, media, SEO, redirects, re-runs and the report are shared. Keys and tokens are never stored. Docs: docs/wp-import.md, docs/migrator-protocol.md.
- **Webhooks plugin** (`src/plugins/webhooks.ts`, Admin › Plugins › Webhooks): calls up to three URLs, for example a Netlify, Vercel or Cloudflare Pages build hook, when content is saved, published, unpublished or deleted in the editor (also Content list bulk actions), through the REST API or through MCP (MCP write answers now carry the tool name in `x-bizz-content-changed`). Events per URL set: on save, on publish and unpublish, on delete. JSON body with event, collection, id, source (admin, api, mcp) and site; optional secret signs each call (`x-bizzcms-signature: sha256=…`). Changes from one save go out as one call, after the editor's answer, 10-second limit, no retries. **Send a test call** button and **Last calls** list (last 20 shown, 200 kept in `bizz_webhook_log`, URLs shortened). See [docs/webhooks.md](docs/webhooks.md).
- **Deploy to Cloudflare button** (README, [docs/deploy.md](docs/deploy.md)): copies BizzCMS into the deployer's GitHub account, creates the D1 database, R2 bucket and KV namespace, asks for `BETTER_AUTH_SECRET`, `JWT_SECRET` and `SETUP_CODE` (listed in `.dev.vars.example`, described in package.json) and deploys. New `npm run deploy` applies the D1 migrations by binding name, then deploys.
- **First administrator on a new site** (`src/install.ts`): `/auth/setup` creates the first administrator with the `SETUP_CODE` secret. It works only while the site has no users (one conditional insert, so two submits can't make two admins) and answers 404 afterwards. The sign-in page sends a site with no users there. No code set: the page says how to add one. Ten wrong codes per address lock it for 15 minutes. Public sign-up stays closed.
- **Webhooks: GitHub Actions** (for example a site on GitHub Pages): a URL `https://api.github.com/repos/<owner>/<repo>/dispatches` gets GitHub's `repository_dispatch` format (`event_type: "bizzcms"`, the usual JSON as `client_payload`) with the new **GitHub token** setting as the Bearer token. Without a token the call is listed as failed with a hint. See [docs/webhooks.md](docs/webhooks.md#github-actions-and-github-pages).
- **`server.json`** for the official MCP Registry: BizzCMS's MCP server as a remote server whose address is the user's own site (`https://{site_host}/mcp`, Bearer API key). Checked against the registry's 2025-12-11 schema; not published yet.
- **n8n workflow** `integrations/n8n/bizzcms-published-post.json` ([docs/n8n.md](docs/n8n.md)): receives Webhooks calls, checks the signature, keeps published posts, reads the post through `GET /api/content/<id>` and hands title, slug, excerpt, image and status to the next step.
- **WordPress Import plugin** (`src/plugins/wp-import/`): Admin › WordPress Import moves a WordPress site here – posts, pages, categories, tags, authors, featured images, images and PDFs into the media library with source, credit and licence, Yoast / Rank Math SEO, menus, redirects (old site's redirect plugin, changed addresses, attachment pages) and Polylang / WPML translations. Three sources: the new BizzCMS Migrator WordPress plugin (connection key), the REST API (optionally with an application password) or an export file read in the browser. Wizard: connect → check counts → import in batches with progress, pause and stop → report. Re-runs add new items and update changed ones, never overwriting items edited here. Docs: docs/wp-import.md.
- **Theme convert and site themes** (`src/site-theme.ts`, `src/theme-site.ts`): makes a theme from the old site's colours, fonts, logo, menu, header and footer, with the layout from AI when set up; admin-only preview, apply, stop, download as files. A live theme draws the public pages on the old addresses, with robots.txt, sitemaps and the feed.
- **AI provider settings** (`src/ai.ts`): Off, any OpenAI-compatible API (key only as the `AI_API_KEY` secret; local models need none) or Workers AI.
- **Menus** (`src/menus.ts`): Admin › Menus for header and footer links (popup editing, sub-links); `siteMenu()` and `menuHtml()` for sites.

### Changed
- **Webhooks: new items carry their id.** An item created in the editor (for example written and published in one save) used to be sent with `id: null`; the plugin now takes the new id from the editor's redirect to `/admin/content/<id>/edit`.
- **`wrangler.toml` is deploy-ready**: Worker `bizzcms`, database `bizzcms`, bucket `bizzcms-media`, `workers_dev = true`, `ENVIRONMENT = "production"`. Local development is unchanged: placeholder IDs, local media in `bizzcms-local-media` (`preview_bucket_name`), and `npm run setup` adds `ENVIRONMENT="development"` and `CORS_ORIGINS` to `.dev.vars`. Existing local installs: run `npm run setup` once.

### Docs
- New [docs/frontends.md](docs/frontends.md): use BizzCMS with Netlify, Vercel or Cloudflare Pages: API key, the Astro starter and its deploy buttons, build hooks with the Webhooks plugin, reading the API from your own code (published only, paging, one item by slug, item fields, `/files/` paths, CORS) and troubleshooting.
- [docs/frontends.md](docs/frontends.md): GitHub Pages row and a new **Other hosts** section (Render, AWS Amplify, Azure Static Web Apps, Firebase Hosting, DigitalOcean App Platform: how each rebuilds on publish), links to the new Next.js starter and Astro loader.

## [0.2.15] - 2026-11-25

### Added
- **Throwaway e-mail domains refused at sign-up** (site accounts): `BLOCKED_EMAIL_DOMAINS` (default `macsnipe.com`, subdomains too) and `blockedEmailDomain(email)` in `src/site-accounts.ts`; the register page answers with the new `emailNotAllowed` text. A site replaces the list with `configureAccounts({ blockedEmailDomains })`. Moved up from Planer Vjenčanja.
- **Directory `activated` hook**: `setDirectory({ activated: (db, userEmail) => … })` runs when an invitation link gives an account its company profile, before `notify` (Planer marks the account a supplier account there).

### Changed (engine 3.0.0-beta.28-bizzcms.12)
- **Google sign-in keeps its session cookie**: Better Auth's answers keep all their Set-Cookie headers and `/auth/callback/*` sets no csrf_token, so the first Google sign-in no longer lands back on the sign-in page.

## [0.2.14] - 2026-11-25

### Added
- **Google News signals** (SEO plugin): `/news-sitemap.xml` lists the posts published in the last 48 hours (Google News sitemap format, same noindex, canonical and section rules as the posts sitemap) and is named in robots.txt; `socialTags` adds `Googlebot-News: noindex` to every page that is not a post, so home, lists and pages stay in Search but out of Google News. The RSS feed already carries the featured image (media:content).

## [0.2.13] - 2026-11-08

### Docs
- README and docs/features.md brought up to date: Analytics, Languages and Directory plugins, schema map for AI agents, article social tags, image source records, site accounts (e-mail confirmation, Turnstile), abuse guard and the speed work. New page docs/analytics.md; the documentation list links every docs page.

### Added
- **Turnstile on site accounts**: sign-up, sign-in and forgotten-password pages of site accounts show Cloudflare Turnstile and check its token on the server while the Turnstile plugin (Admin › Plugins) is active with a site key and secret key. Off = unchanged. The widget's hostnames in Cloudflare must include the site's domain.

### Changed (engine 3.0.0-beta.28-bizzcms.11)
- **Faster admin**: fewer lookups on every admin request (permissions loaded once, active plugins cached, migrations status at most once per session, dashboard polling every 30 s while the tab is visible).

### Added
- **Directory plugin search index** (`src/plugins/directory/cards.ts`, tables `site_directory_*`, see docs/directory.md): lists, category/city/region pages, filters, facet counts, text search and suggestions read a narrow, pre-folded copy of the published companies instead of parsing every company's JSON in six statements per page. The copy is built by the first request, refreshed (changed companies only, found by triggers on `documents`, so also after SQL edits) as soon as the companies change, rebuilt when the plans, categories or amenities in `setDirectory` change, and any error falls back to the original queries. Results are identical; `scripts/verify-directory-cards.mjs` checks that against a copy of a site's database.
- `handleDirectory(request, env, ctx?)`: an optional execution context; with it the index refreshes after the response.
- **`setCacheBypass(fn)`** (`src/edge-cache.ts`): a site can choose which public pages a session cookie keeps out of the edge cache. `fn(path, request)` returns true for the pages that are personal; only those skip the cache for people with a session cookie, every other public page is served from the cache for everybody. `/admin`, `/auth` and `/api` always skip it, and a page built for a signed-in person is never stored. Without it nothing changes: any session cookie skips the cache on every page.
- **`src/session.ts`** (`sessionUser`, `sessionInfo`, `isSignedIn`, `isAdminSession`): the internal sign-in check is asked once per request, however many routes need it. Never shared between requests.
- `primeSidebarCounts`, `clearSidebarCounts` and `withImageHints` take an optional last `ctx` argument: their KV writes then finish after the response.

### Changed
- **Directory: one database round trip per page** (was up to three, with a full scan of all companies in each statement): the city's name and region come in the same batch as the list and the counts. The city list behind search suggestions and "city in the search text" comes from the index; suggestions are kept for a minute in the edge cache. Companies with equal sort values now always appear in the order they were published (before, their order could change between pages).
- **Fewer database and KV round trips per request**: the cache settings and the content version are read together on every public page (also on a cache hit); Admin › SEO and Settings › API / Cache / Error log fetch the page frame while the sign-in check and the queries run, not after them; the repeated internal `/auth/me` calls in the admin routes (SEO, Cache, Error log, API, Images, Spam guard, MCP, Analytics) share one answer per request.
- New lookup indexes, created once per deploy: old-address lookups (`json_extract(data, '$.legacyId')` and its `CAST(... AS INTEGER)` form, used by the Directory plugin), Blog | News sections (`idx_site_section`) and Analytics (`bizz_stats(key, day)`).
- **Analytics page loads faster**: the page frame, the sign-in check and the numbers are fetched at the same time instead of one after another (three internal passes in a row made it the slowest admin page).

## [0.2.12] - 2026-10-25

### Added
- **Analytics plugin** (`src/plugins/analytics.ts`, optional, Admin › Plugins › Analytics): the site's own visitor statistics without cookies or personal data (daily anonymous visitor hash, salt deleted after 2 days; bots left out). Admin › Analytics: visitors, page views, change vs the previous period, daily chart, pages, referrers, countries, devices and UTM campaigns. Can run alongside Google Analytics. Sites wire `analyticsHit` (POST `/_bz/hit`), `withAnalytics` and `analyticsAdminRoute`.
- **Directory plugin: `contactsGate`**: phone and e-mail only for some visitors (e.g. signed-in couples). Profile pages and their structured data never contain them; a locked box asks the site's address (`path?s=<slug>`, JSON, 401/403) when the visitor is signed in. With the gate the website and social links are protected the same way (address stays public); the box has one sign-in button, and none when the profile has the inquiry button (that already sends signed-out visitors to sign-in).

## [0.2.11] - 2026-10-23

### Changed
- Cookie bar: its title is a styled paragraph (`.bz-title`, role heading) instead of an `<h2>`, so it never adds a heading to the page outline (search engines render the bar for every first-time visit).
- Directory plugin: company card images use the company name as alt text.

## [0.2.10] - 2026-10-23

### Added
- **Article social tags**: posts get `article:published_time`, `article:modified_time`, `article:section` (main category) and up to six `article:tag` from `seoHead()`/`socialTags()` (`SeoHead.article`), so LinkedIn, Facebook and others show the date and topic.

### Changed
- Structured data: `articleSection` lists the main category first and at most two (a long list of loosely related categories blurs the topic).

## [0.2.9] - 2026-10-23

### Security
- **Engine 3.0.0-beta.28-bizzcms.1** (from BizzCMS/bizzcms-core): seed-admin only in development/test, production refuses to run without `JWT_SECRET`, OAuth never links an account by e-mail alone, escaped admin user and form pages, sandboxed SVG/HTML uploads with `nosniff`, admin-only `/api/system/info|stats|env`, admin permission check fails closed, admin scripts pinned with integrity hashes.
- **Better Auth 1.6.33** (latest 1.6), pinned with `overrides` (`better-auth`, `@better-auth/core`, `@better-auth/drizzle-adapter`, `@better-auth/telemetry`). Sites copy the same overrides.

### Added
- **Schema map for AI agents** (SEO › Indexing, on by default): `/schemamap.xml` lists one structured-data feed per content type (`/schema/<part>.ndjson`, newline-delimited JSON: organisation and website once, then every published, indexable post as `Article` and page or collection item as `WebPage`). Same layout as NLWeb schema maps, so AI agents can read a whole site in one request. Follows the sitemap rules, is listed in robots.txt (`Schemamap:`), kept at the edge until content changes, and shown in SEO › AI Discovery. `seoSitemap()` answers the new paths; sites with their own sitemap call `seoSchemaMap(url, db)`.
- **Image source records** (engine 3.0.0-beta.28-bizzcms.10): every image in the media library can store its source link, author and licence (Admin > Media > file details; stored only, never shown on public pages). `upload_media` takes `source` (link to the original page), `credit` and `license`; the old free-text `source` is no longer copied into the caption (`Izvor: ...`), so nothing about the source can reach a page.
- **E-mail confirmation for site accounts**: `configureAccounts({ confirmSince })` makes every account opened from that moment (by any route) confirm its e-mail before it can be used: the sign-up sends a link (hashed, valid 7 days) instead of signing in, sign-in is refused and a session from elsewhere is ignored until confirmed, "send the link again" never reveals whether an account exists. Older accounts, Google sign-ups and invitation activations are not affected. New texts `confirm*`, paths `confirm`/`confirmed`, e-mail `confirmEmail`; the `registered` hook and the welcome e-mail follow the confirmation.
- **Table setup once per deploy** (`src/schema-once.ts`): the shared files' `CREATE TABLE IF NOT EXISTS` and plugin-record steps run once per isolate, and once per deploy with `configureSchemaOnce({ kv, deployId })` plus `[version_metadata]` in wrangler.toml (docs/caching.md). Engine 3.0.0-beta.28-bizzcms.9 does the same for its bootstrap.
- **Directory plugin: featuring**: `featuredUntil` on a profile puts it first in the default and Recommended order, suggestions and featured lists, with a "Featured" label (`text.featured`); `Plan.featureMonths`.
- **Directory plugin: imported owners**: activation lets an account without a password (imported from an old site) set one and signs it in; `ownerPending` on the profile is cleared. `signInSession()` in site-accounts.
- **Directory plugin: `params.defaultSort`**: the order used when the address has no sort (e.g. newest first); that order needs no parameter and Recommended gets its own value (`params.sortRecommended`).
- **Directory plugin: `notify` hook**: `setDirectory({ notify })` is called after a date request, a profile claim or a new company profile is saved (`DirectoryEvent`), e.g. to send e-mail; errors never fail the save.
- **Directory plugin: region (county) pages**: optional `routes.region` (e.g. `/companies/region/{slug}/`) gives each region a clean, indexable page in the sitemap; a region chosen in the filter redirects there; `regionUrl()`.
- **Directory plugin: clean filter addresses**: empty parameters are dropped (301), a directory search with a category or city goes to that category/city page with the other filters (?region=…&guests=…), and GET forms no longer send empty fields.
- **Directory plugin: `taxonomy.priceFilter`** (default true): false hides the price filter in the directory sidebar; price levels stay on profiles and in the portal.
- **Directory plugin: unique profile titles**: `Name - (sub)category, city` when the company has no own SEO title (an imported SEO title equal to the name counts as none), so same-named companies never share a <title>.
- **MCP publish date**: `create_<collection>` and `publish_<collection>` take an optional `publishedAt` (ISO 8601 date or date-time, or unix seconds; not in the future), so imported or historical articles go live with their own date and sort correctly (docs/mcp.md › Publish dates).
- **MCP `upload_media`**: adds an image from an https link or base64 to the media library in the site's own folder and returns the `/files/...` path for `featuredImage`; alt text, caption, tags and a source/licence note are stored. Safe fetch: https only, no IP addresses or internal host names, redirects checked, JPEG/PNG/WebP/GIF/AVIF only, 10 MB at most; the link (which may carry a key) is never stored or echoed. Listed only for callers with write access (docs/mcp.md › Media upload).
- **MCP categories**: `list_/get_/create_/update_/publish_/delete_categories`, with read and write following the per-collection MCP access settings.
- **MCP unique slugs**: `create_<collection>` refuses a slug that an existing item of that collection already uses.
- All MCP additions live in `src/mcp-extras.ts`; sites route `POST /mcp` through `mcpWithExtras(request, db, upstream, { mediaFolder })`.

### Fixed
- MCP writes did not renew the edge cache: pages caught up after a few minutes, but sitemaps and feeds stayed old until the next save in the admin. A successful MCP create, update, publish or delete now renews it like an admin save.
- docs/mcp.md listed tool names that do not exist (`create_page`, `create_post`); the tools are `create_<collection>`, `update_…`, `publish_…`, `delete_…`.

### Changed
- MCP: "MCP Settings" is a black button right after the Settings / Information / Activity Log tabs on the MCP plugin page (was a banner above the page). The "Collection write access" card sits in the MCP dashboard's column in the same card style, and the example configs name the server `bizzcms`.

## [0.2.8] - 2026-10-10

### Added
- **Directory plugin in the admin menu**: `directoryPlugin()` adds Directory (companies), booking requests and listing claims to the plugin menu.
- **Directory plugin: share buttons** on company profiles through the new `share` setting (e.g. the Social Share plugin in the page language); wrapper `.dir-share`.
- **Languages plugin** (`src/plugins/languages.ts`, docs/languages.md): a site in several languages, each on its own addresses (`/`, `/en/`, `/de/…`). Translations are pages with a **Translation of** field. Every public page gets `<html lang>`, `hreflang` + `x-default`, `og:locale` and a language switcher in `[data-bizz-languages]`.
- **SEO › General › Site language**: RSS `<language>` and feed texts in the site language (English, Croatian, German), `inLanguage` on WebSite and WebPage; `seoHead` takes an optional page `language`.
- Cookie bar: a link with `data-cookie-policy` on the page (e.g. the footer link in the page language) is used as the policy link. Cookie bar texts in German. Share buttons in English, Croatian and German (`shareBar(…, lang)`). `setSponsoredLabels()` for the "Sponsored" labels.

### Fixed
- Sign-in: one message at a time in one style. A failed sign-in showed upstream's old red box under the page alert; it now looks like the alert (icon, colours) and replaces it. The "Create one here" link is gone (registration is closed).
- RSS feeds always said `<language>en</language>` and "The post … appeared first on …", also on Croatian sites.

### Changed
- **Cookie bar in the Cookiebot style** (Google Analytics plugin): full-width bar with Necessary / Preferences / Statistics / Marketing switches, details, and Allow all · Allow selection · Use necessary cookies only; English and Croatian built in (page language). **Google Consent Mode advanced**: gtag.js is on every page, cookies and identifiers only after Statistics is allowed (the current page is counted then, once). New settings: Banner title, Button colour, Button text colour.

### Fixed
- Page titles no longer end in the host name ("… | localhost") when SEO › General › Site name is empty: the company name is used, else no suffix.

### Fixed
- **Google Analytics (consent)**: Accept after Reject on the same page now grants analytics again (it was ignored once gtag.js had loaded). The snippet guards against running twice, so GA4 is configured once per page and sends one page_view. Any other `gtag.js` tag on a public page (a template or pasted HTML) is removed while the plugin is active, so the plugin is the only GA4 integration and nothing loads before consent.

### Fixed
- `/sitemap_index.xml`, `/sitemap-index.xml`, `/wp-sitemap.xml`, `/sitemap1.xml` and `/sitemap.xml.gz` (names from WordPress/Yoast that crawlers and checkers try) 301 to `/sitemap.xml` instead of 404.

### Added
- Directory plugin: **Keywords** field per company (search matches it) and **Online check** fields (result, date, notes) for staff.
- **Directory plugin** (`src/plugins/directory/`, docs/directory.md): a company directory with filters, category and city pages, company profiles with a gallery, date requests for Premium companies, and a company portal (sign up, add, edit and claim a profile, photos, requests). Addresses, query words, categories, regions, wording and layout are set per site with `setDirectory()`; English by default. Visitor accounts for public areas (sign in, register, photo galleries) are shared in `src/site-accounts.ts`.

### Fixed
- **Saving a published post no longer changes its dates.** The engine wrote each save as a new version with created_at = now and then set published_at = now, so edited posts jumped to the top of the blog, the RSS feed and the Content list, and got a new datePublished. The new version now keeps created_at and published_at; only the first publish sets the date (`src/publish-date.ts`).

### Changed
- **Content lists sort by Created** (newest first) instead of last update, so saving an item no longer moves it to the top. New **Created** column next to Updated; both headers sort the whole list (`?sort=created|updated&dir=desc|asc`). Created is the earlier of created and published date, so imported posts show their original date (`src/content-dates.ts`).

### Fixed
- **Lookup indexes** (`src/db-indexes.ts`, created once per isolate from `safeHandle`): published lists, slug and page-path lookups, `updated_at`, error log and not-found log. The engine's indexes start with `tenant_id`, which the sites' queries don't use, so busy sites could read whole tables and hit D1's CPU limit.

### Added
- Article schema: `keywords` from the post's **visible tags** (`tags`), never the focus keyphrase. AI Discovery page check warns when an article has no category or no tags.
- SEO › **AI Discovery** tab: site checks (indexing, AI search / assistants / training policy, organisation, logo and profiles, default image and description, IndexNow, llms.txt) and a page check that reads the sitemap and opens each page like an AI crawler (no cookies, no JavaScript, served from the edge cache): reachable, indexable, canonical, title, description, share image, one h1, valid JSON-LD with article fields, enough text in the HTML.
- SEO › Indexing › **AI crawlers**: three choices, AI search (on), AI assistants (on), AI training (off by default), written into robots.txt as a marked block plus a `Content-Signal` line. The bot list (`src/plugins/ai-crawlers.ts`, versioned) follows each operator's own docs: OpenAI, Anthropic, Google-Extended, Perplexity, Apple, Meta, Amazon, Common Crawl, ByteDance.
- SEO structured data: posts can be **BlogPosting** or **NewsArticle** (`articleType`) and list their categories (`articleSection` via `sections`). Leave `author` out when the organisation wrote the post: the schema then names the organisation instead of a made-up person.
- Settings › Cache: **Keep sitemaps and feeds until content changes** (on by default). Sitemaps, feeds, robots.txt and llms.txt stay at the edge until the next admin save instead of 60 minutes; clients still revalidate with the ETag.
- SEO › Check: **Calculate missing scores** / **Recalculate all**. Imported or old items get their SEO and readability scores (the dots in the Content list) without opening each one: the browser runs the same analysis as the editor in batches of 40, updates go by id and keep `updated_at` (no IndexNow, no cache flush). The analysis now lives in one shared script (`SEO_ANALYSE_CORE`).

### Fixed
- IndexNow after a save read the whole documents table (no index on `updated_at`); it now creates `idx_documents_updated_at` once and reads only the last minute's changes.

## [0.2.7] - 2026-10-08

### Added
- **Uploads made web-sized** (`src/image-upload.ts`): JPEG/PNG/WebP wider than the maximum are scaled down and saved as WebP in the browser before upload (every admin upload). **Settings › Images**: on/off, maximum width (2000), quality (82). See docs/images.md.
- **Image hints** (`src/image-hints.ts`): Media library images on public pages get their real width and height (read once from the file in R2, kept in KV), lazy images `decoding="async"`, and the first image that is not lazy `fetchpriority="high"`. Less layout shift, faster top image. Sites wrap their page handler with `withImageHints(request, response, env.MEDIA_BUCKET, env.CACHE_KV)`.
- **Registration closed**: `/auth/register` goes to sign-in and the register endpoints answer 404; administrators create accounts (Users).
- SEO › General: **X (Twitter) username**; every page then carries `twitter:site` and `twitter:creator`.
- **IndexNow** in the SEO plugin (SEO › Indexing, on by default): after every admin save the public addresses of the changed items go to IndexNow (Bing, Yandex, Seznam, Naver…); key file at `/<key>.txt` (generated, or paste your own); "Send all addresses to IndexNow now" from the sitemap; last 30 results listed. Never from local addresses or a hidden site. Sites wire `seoIndexNowKey` and `seoIndexNowChanged` (docs/seo.md).

## [0.2.6] - 2026-10-08

### Fixed
- The View on site eye (and the editor's View on Website) also works for extra collections such as a portfolio, using the site's `routes.collections` rule.

### Added
- **Edge cache** for public pages (`src/edge-cache.ts`): pages, lists, sitemaps and feeds are kept on Cloudflare (pages 5 minutes, sitemaps/feeds 60 minutes by default) and replaced at once on every admin save through a content version in KV. ETag and Last-Modified with 304 answers for browsers and crawlers; `x-bizz-cache: HIT/MISS`. Never for the admin, sign-in, API, files or signed-in people. **Settings › Cache**: on/off, both durations, "Clear the cache now". See docs/caching.md.

### Changed
- Sitemap choices: posts are split per section (**Blog posts**, **News posts**, each with its own sitemap, e.g. /sitemap-news.xml); "Other pages" is now "Pages built into the site, not in Content". /sitemap-posts.xml keeps working (all posts).

### Added
- Sidebar: sites can pin collections as their own entries with a count (`setSidebarCollections([{ name: 'portfolio', label: 'Portfolio' }])`), next to Blog and News.

### Changed
- Sidebar counts are kept in KV (`CACHE_KV`) and cleared when content is created, saved or deleted, so the sidebar never waits on a count.

### Added
- **RSS feed** (SEO plugin): `/feed/` (all posts) and `/<section>/feed/` (blog, news), RSS 2.0 like WordPress: featured image first (`webfeedsFeaturedVisual`) plus `media:content`, author, categories and tags, full text in `content:encoded`, "appeared first on" line; pages link to it. SEO › Indexing: on/off, number of posts, full text or summary. Sites call `seoFeed(url, db)`.
- SEO › Indexing › **Include in sitemap**: tick which parts go into /sitemap.xml (pages, posts, categories, tags, other pages, and extra collections a site adds with `routes.collections`, e.g. portfolio). Each settings tab now saves only its own fields.

### Security
- **No technical errors shown to visitors.** Any error, or a 5xx from the CMS engine (some of which included the raw database error), becomes a friendly page (or `{"error":"Something went wrong","reference":"…"}` for the API) with a short reference code. The details go to the console and to **Settings › Error log** (30 days, administrators only, search by reference). `src/errors.ts`; sites can give the page their own design with `setErrorPage()`.

### Added
- **Social Share plugin** (Admin › Plugins › Social Share): a share bar for posts with copy link, LinkedIn, X, Facebook, WhatsApp, Pinterest, e-mail and the phone's share menu. Plain links with built-in icons: no third-party scripts or tracking. Pick the buttons and the label in the settings. Sites place it with `await shareBar(db, url, title, image?)` (empty while the plugin is off) and theme it with CSS on `.bz-share` / `.bz-share-btn` (`--bz-share-c` = brand colour). `src/plugins/social-share.ts`.
- SEO › Redirects: a **Not found** list (last 90 days) of addresses that ended on "page not found", with hits, last visit and where visitors came from; **Redirect…** pre-fills a redirect, **Dismiss** removes it, and adding a redirect clears it. Sites call `seoNotFound()` where they return their 404 page.

### Fixed
- **SEO: no "keywords" in the Article structured data.** Search engines ignore it, and it showed anyone the keyphrases a post targets. Focus and related keyphrases stay in the editor's SEO analysis only. `src/plugins/seo.ts`.
- SEO page and the editor's SEO card use the admin's standard tab bar (as on Settings) instead of their own underline tabs.
- **Sidebar jumped on every click.** Blog and News were added by a script at the end of the page, after the sidebar was drawn. The server now puts them into the page (counts cached for a minute), so the sidebar is complete on the first paint.

## [0.2.5] - 2026-10-08

### Changed
- The CMS engine is now the `bizzcms-core` package (in `vendor/`, built from the upstream release; same code and version). All imports use `bizzcms-core`, and the admin's code examples show it too.

## [0.2.4] - 2026-10-08

### Added
- **Images, tables, embeds and code in the visual editor.** Images show as images, with an **Image** button in the toolbar (Media library) and double-click to edit the description. Tables, figures, YouTube and other embeds, code blocks and dividers are kept exactly as they are (shown read-only, edited in HTML). Loose text no longer breaks loading. `src/lexical-blocks.ts`.
- **HTML editor**: every rich text field has a **Visual | HTML | Preview** switch. HTML edits the saved HTML directly; Visual is refused for HTML it would damage (images, tables, embeds, code blocks).

### Fixed
- **Dashboard showed 0 media files and "0 B".** Upstream still counts its old `media` table, which uploads no longer fill (they are `media_asset` documents). The Media Files card and Storage Usage now count the media documents. `src/dashboard-media.ts` (sites: add it to sync-core and wrap the upstream response with `withMediaUsage`).
- **Sidebar jumped when switching between Blog and News.** The entries were only added after the counts loaded, so the menu shifted on every page. They now draw at once from the last known counts (kept in the browser) and the numbers refresh afterwards. `src/sections.ts`.
- **Editor could blank imported posts.** Upstream's visual (Lexical) editor has no images, tables, embeds or code blocks: such HTML was dropped or the box stayed empty, and saving wrote that back. Content with those elements now opens in an HTML editor with a preview (nothing lost); if the visual editor loses text on load it switches too; emptying a box with text asks for confirmation, and the server refuses a save that would blank a post or page unless confirmed. `src/content-guard.ts`.

### Added
- Content list: an **eye (View on site)** before the edit button opens the published page in a new tab; the editor's View on Website uses the same address. Sites give their URL rules once with `setPublicRoutes(SITEMAP_ROUTES)`. Drafts have no eye.
- Sidebar: **Blog** and **News** entries under Workspace (after Content) with post counts, highlighted on their list; News only when the site has news posts.
- Posts list divided by section: **All posts | Blog | News** tabs with counts above the list; filters, paging and "New Content" keep the section (a new post from News starts as News). `src/sections.ts`.
- **SEO plugin** (Admin › SEO), modelled on Yoast SEO: SEO panel on pages, posts and categories with Google and share previews, focus keyphrase, SEO and readability analysis, **Auto-fill SEO** button, scores in the Content list; General settings (site name, title formats, organisation), Indexing (robots.txt, llms.txt, hide site), **Redirects** with CSV import, and a Check list. Sites get `seoHead`, sitemaps per type, robots.txt and structured data (Article, BreadcrumbList, WebSite, Organization). See docs/seo.md.
- **Categories** collection (name, slug, section blog/news, description, SEO title and description).
- Posts: **Section** (blog or news), **Categories** and **Tags** as searchable multiselects in the editor (categories filtered to the post's section, tags suggested from existing ones or added new), **Author name / URL slug / website**, **Legacy ID** and **Legacy URL** for imported posts. See docs/posts.md.

### Changed
- Node.js 24 LTS is now the minimum (`engines` `>=24`, `.nvmrc`); verified with 24.21.0.

## [0.2.3] - 2026-10-08

### Added
- Posts › **Sponsored** (checkbox), **Sponsored by** and **Sponsored by link**. Sponsored posts stay in the blog list with a "Sponsored" label and "Sponsored by …" on the post; links to other sites in their body get `rel="sponsored noopener"` automatically; "latest posts" teasers leave them out (`NOT_SPONSORED`). Helpers in `src/sponsored.ts`, see docs/posts.md.
- `sync:core` now also copies the Posts collection and its helpers to the sites.
- Posts › **Featured image** (picked from the Media library) and **Featured image description** (alt text). Sites show it on blog lists, the post page and as the social share image; posts without one keep the site's default image. Helper: `src/featured-image.ts`.
- Plugin **Google Analytics** (Admin › Plugins): Measurement ID, consent banner on/off, banner text and policy link in a Settings tab. Public HTML pages get a cookie banner; Google Analytics loads only after Accept (Consent Mode v2, nothing sent before), the choice is remembered, Reject keeps it off. Never on admin, sign-in or API pages, never on localhost (`?bizz-ga-preview` shows it locally). Any element with `data-cookie-settings` reopens the banner. Install works around an upstream slug clash for code-registered plugins.

### Security
- Blocked upstream's unauthenticated `POST /auth/seed-admin`, which creates or resets an admin account with a publicly known password. It now returns 404 on every BizzCMS site.

### Fixed
- Admin, sign-in and API pages could hang for about 20 seconds on the live site. The framework keeps start-up state as one shared promise per Worker isolate; when the request that started it was cancelled (tab closed, link clicked twice), that promise never settled and every later request on the isolate waited for it. Framework calls now always run to completion (`src/upstream.ts`, `ctx.waitUntil`).

### Changed
- Content editor: "Preview Content" became "View on Website" and opens the published page in a new tab (pages by path, posts at /blog/<slug>) instead of upstream's bare preview page.
- bizzcms.com is live: README, package.json (homepage, repository, issues), the API description's contact link and the GitHub repository website now point to https://bizzcms.com.
- Wordmark in Inter Tight regular in the admin and on sign-in pages, like the website; the version badge uses the theme colours in light and dark.
- Admin footer and README: "Made with ♥ by Ingenium" (links to ingenium.software).
- Dark mode: the page body and the shell behind the sidebar use the dark teal canvas instead of near-black.
- Sign-in pages: the logo links to the website's home page on every page (login, register, reset password, invitation, two-step); two-step verification now shows the logo.
- Dashboard: the requests chart uses the theme (dark teal #086568 on light, lime on dark, follows the switch); storage numbers no longer lime on white; side cards line up with the chart; a plain empty state replaces the "System ·" placeholder; dark cards use the dark teal surfaces on every admin page.

## [0.2.2] - 2026-10-08

### Added
- Settings › API: the REST API is closed by default. Anonymous requests to `/api` get 401 (health checks excepted); signed-in users and API keys (Plugins › API Keys) work as before. An administrator can open it for anonymous reading. See docs/api-access.md.

### Changed
- Documentation updated.
- The BizzCMS mark gets a thin dark-teal border inside the C; the centre stays transparent.
- Wordmark: "CMS" in green (dark teal #086568 on light, lime on dark) in the admin, sign-in pages, site header/footer and the logo files.
- One button standard across the admin, taken from the Migrations page: 40px high, 10px corners, 12px medium text, 16px icons. Teal primary, outlined secondary, red danger (Truncate All Data, Deactivate).
- Roles & permissions: the "Compare roles" checkboxes became toggle pills with a check mark.
- API Reference: method badges are soft tinted pills; stat numbers no longer use lime on white.
- `/api/system/info` reports BizzCMS and its version.

## [0.2.1] - 2026-10-08

### Added
- New BizzCMS mark in the theme colours: teal blades, a lime ring and a transparent "C" cut-out; dark-background, mono and app-icon versions (source set in `//ingenium/Biz/Themes/Themes/nextjs/logo/bizzcms-teal`). Apple touch icon.
- Registration asks to repeat the password; checked in the browser and on the server.
- Global palette layer in `admin.css`: upstream accent colours (cyan, blue, indigo, purple, pink) map to the BizzCMS teal family on every admin and sign-in page, while red, green and amber keep their meaning.
- Blog styles: featured first post, card grid with artwork panels, article typography (quotes, code, images, tables) and an end panel.

### Changed
- All sign-in pages (login, register, reset password, invitation, two-step) use the workspace look in light and dark; register shows the BizzCMS logo and "Create your account".
- Collections, Roles & permissions and Database tools follow the content library and Migrations layouts; the core landing page feature row became cards.
- Blog posts may contain images (web or site addresses only) and tables.

### Fixed
- A blog post containing any HTML attribute (for example pasted content) crashed the post page (500).
- Upstream text shown double-escaped ("Roles &amp; Verbs", "&mdash;").
- Collection row action buttons had different sizes; the active tab label could be teal on teal; stats-tile numbers were invisible; table rows stayed tinted after hover classes were matched too broadly.


### Added
- Blog at /blog with post pages, safe article HTML and a refreshed core landing page (`public/brand/landing.css`).
- Admin workspace bar (breadcrumb and "View website"), redesigned content library, settings tabs, media rail and migrations cards.

### Changed
- Admin palette is teal and lime to match the BizzCMS website; the BizzCMS mark stays blue.
- The OpenAPI spec at /api is "BizzCMS API" with BizzCMS contact and licence, pretty-printed; the admin Docs menu calls it "OpenAPI spec (JSON)" and Developer Docs points to GitHub.
- Plugins screen: a line icon per plugin in BizzCMS tiles instead of emoji, readable names for the two raw ids (Magic Link Login, Email Delivery Sync), tidier descriptions, and rounder cards.

## [0.2.0] - 2026-10-08

### Added
- BizzCMS admin theme (`public/brand/admin.css`): BizzCMS blue for primary buttons and the active menu item, a soft background with a floating content sheet, navy headings, cleaner tables, and no divider lines in the sidebar.
- One consistent line-icon set in the sidebar (Lucide icons).
- Light and dark mode. Light is the default, and a "Dark mode / Light mode" switch sits in the sidebar (a round button on the sign-in pages). The choice is remembered.
- New BizzCMS mark as SVG (admin logo, favicon, landing page).

### Changed
- The starter blog post is "Welcome to BizzCMS" and stays that way after framework upgrades.
- The admin shows BizzCMS everywhere: plugin names, authors and descriptions, and the new-collection screen.
- The version badge always shows the BizzCMS version; some pages showed the framework version.
- The GitHub home is now github.com/BizzCMS/bizzcms.

### Fixed
- Upstream dark-only screens are readable in light mode: sign-in pages, plugin screens, new-collection screen, migrations, stats bars and the version badge (contrast scan of all 39 admin pages).

## [0.1.0] - 2026-09-16

### Added
- First local version: Pages and Posts collections, the BizzCMS name and logo in the admin, read-only MCP, local setup without a cloud account.
