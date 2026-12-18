<p align="center">
  <img src="public/brand/bizzcms.svg" alt="BizzCMS" width="96">
</p>

<h1 align="center">BizzCMS</h1>

<p align="center">
  <strong>A modern CMS. Without the complexity.</strong><br>
  Free, open-source headless CMS for business websites, running on Cloudflare's global network.
</p>

<p align="center">
  <a href="https://bizzcms.com"><strong>bizzcms.com</strong></a> ·
  <a href="https://github.com/BizzCMS/bizzcms/releases">Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/features.md">Features</a> ·
  <a href="https://github.com/BizzCMS/bizzcms/wiki">Wiki</a> ·
  MIT licence
</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/BizzCMS/bizzcms"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p align="center">
  <a href="https://bizzcms.com"><img src="docs/images/site-home.png" alt="bizzcms.com, built and run on BizzCMS" width="900"></a>
</p>

---

## Why BizzCMS

Most business websites need the same things: pages, a blog, images, a few people who can edit, and a site that is fast, safe and cheap to run. BizzCMS gives you exactly that, without servers to patch or a plugin jungle to maintain.

- **Serverless by default.** Runs on Cloudflare Workers with D1 (database) and R2 (media). No server, no PHP, no database to babysit.
- **Fast everywhere.** Pages are served from Cloudflare's edge, close to your visitors.
- **Private by default.** The REST API is closed until you open it; apps and AI assistants connect with API keys.
- **Clean, calm admin.** Light and dark mode, one consistent design, built for editors, not developers.
- **Open source.** MIT licensed, no licence fees, your content stays in your own Cloudflare account.

**In production:** [bizzcms.com](https://bizzcms.com) itself runs on BizzCMS (Cloudflare Workers, D1 and R2) since October 2026.

## A look inside

<table>
  <tr>
    <td width="50%"><img src="docs/images/admin-dashboard.png" alt="Dashboard"><br><sub><b>Dashboard.</b> Collections, content, media and users at a glance, with live request stats.</sub></td>
    <td width="50%"><img src="docs/images/admin-dashboard-dark.png" alt="Dashboard in dark mode"><br><sub><b>Dark mode.</b> One click in the sidebar, remembered per browser.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/admin-content.png" alt="Content list"><br><sub><b>Your content.</b> Pages and posts with filters, search, status and bulk actions.</sub></td>
    <td><img src="docs/images/admin-post-editor.png" alt="Post editor"><br><sub><b>Post editor.</b> Rich text, featured image, sponsored posts and <i>View on Website</i>.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/admin-plugins.png" alt="Plugins"><br><sub><b>Plugins.</b> Switch features on and off, for example Google Analytics with a cookie banner.</sub></td>
    <td><img src="docs/images/admin-mcp.png" alt="MCP server"><br><sub><b>MCP server.</b> AI assistants read your content with an API key; writing is off until you switch it on per collection.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/images/admin-api-settings.png" alt="API access settings"><br><sub><b>API access.</b> Closed (recommended) or open, one switch under Settings.</sub></td>
    <td><img src="docs/images/site-blog.png" alt="The bizzcms.com blog"><br><sub><b>Your website.</b> The bizzcms.com blog, rendered from BizzCMS posts.</sub></td>
  </tr>
</table>

## Features

The highlights are below; the full list is in [docs/features.md](docs/features.md).

**Content**
- Pages with SEO title, description and share image; posts with summary and rich text (Lexical editor).
- **Featured images** for posts, picked from the media library, with alt text. Used on blog lists, articles and social share cards.
- **Sponsored posts:** one checkbox adds a "Sponsored" label and "Sponsored by …", marks links to other sites `rel="sponsored"` automatically (as Google requires) and keeps the post out of "latest posts" teasers. See [docs/posts.md](docs/posts.md).
- Media library on R2. Drafts and publishing, with **auto-save every 30 seconds** while you edit.
- Field types for every need: text, rich text, number, date, yes/no, select, media and URL slug.
- **View on Website** from the editor opens the live page, not a technical preview.

**People and security**
- Roles (admin, editor, author) with permissions, invitations and two-step login.
- REST API **closed by default**, with API keys for apps ([docs/api-access.md](docs/api-access.md)).
- Known risky upstream routes are blocked (for example the unauthenticated seed-admin route).
- Visitor accounts with e-mail confirmation and **Cloudflare Turnstile** on sign-up and sign-in; an **abuse guard** refuses script or markup in public forms ([docs/abuse-guard.md](docs/abuse-guard.md)).

**For developers**
- **Content model as code.** Collections are TypeScript files; the admin forms and the REST API follow from them.
- Modern, small stack: Hono on Cloudflare Workers, D1 (SQLite) for data, R2 for files, KV for caching, server-rendered admin with HTMX.
- Local development with hot reload and full Cloudflare emulation, no account needed.
- A shared admin layer: every BizzCMS site gets the same admin look, fixes and features with one `npm run sync:core`.

**SEO, like Yoast**
- SEO panel on every page and post: focus keyphrase, Google and share previews, green/orange/red checks for SEO and readability, and an **Auto-fill SEO** button.
- Title formats, sitemaps you choose part by part, robots.txt, llms.txt, an **RSS feed**, structured data for Google, a **redirect manager** and a **not-found log**, all built in. See [docs/seo.md](docs/seo.md).
- **Schema map for AI agents** (`/schemamap.xml`): the whole site as structured data in one request, plus article tags so social networks show the date and topic.
- Uploads are scaled down and saved as WebP in the browser ([docs/images.md](docs/images.md)); every image can keep its source, author and licence on record.

**Fast and safe by default**
- Public pages are served from Cloudflare's **edge cache** and replaced the moment you save; the minutes are yours to set. See [docs/caching.md](docs/caching.md).
- Visitors never see technical errors; you get an **error log** with the details.

**Integrations**
- OpenAPI description of the REST API.
- **MCP server** for AI assistants ([docs/mcp.md](docs/mcp.md)): list and read pages, posts and categories; with write access switched on per collection (MCP › Collection write access) they can also create, update, publish and delete items, set the original publish date, and upload images to the media library (`upload_media`). Read-only by default.
- **Analytics plugin**: your own visitor statistics without cookies or personal data, so no consent banner is needed ([docs/analytics.md](docs/analytics.md)).
- **Google Analytics plugin** with a consent banner: nothing loads until the visitor accepts (Consent Mode v2).
- **Languages plugin**: one site in several languages, each on its own addresses ([docs/languages.md](docs/languages.md)).
- **Site import plugin**: moves a site here from WordPress, Drupal, Joomla, Ghost, Webflow, Umbraco, Squarespace or any website (content, media, SEO, menus, redirects, languages) in batches and converts its theme, with AI from any provider ([docs/wp-import.md](docs/wp-import.md)).
- **Directory plugin**: a company directory with search, filters, region and city pages and a company portal ([docs/directory.md](docs/directory.md)).
- **Webhooks plugin**: calls your URLs when content is saved, published or deleted, so a site on Netlify, Vercel or Cloudflare Pages rebuilds itself ([docs/webhooks.md](docs/webhooks.md)).

## Works with Lucy

[Lucy](https://justlucy.ai) is the AI assistant from the team behind BizzCMS. She works with all major AI models and connects to other tools through MCP, so she can read your BizzCMS pages and posts and use them in her answers and tasks:

1. In the BizzCMS admin, open **MCP** and click **Mint API Key**.
2. In Lucy, go to **Connectors › Add custom**.
3. Enter a name, the remote MCP URL `https://your-site.com/mcp` and the API key (just `sk_…`, Lucy adds the Bearer prefix).
4. Choose a model that supports tools and ask Lucy about your content.

Lucy can only read until you allow writing for a collection under **MCP › Collection write access**; then she can also create and update content and upload images. The same endpoint works with other MCP clients such as Claude Code, Cursor and Claude.ai connectors; the admin MCP page has ready-to-copy configs.

## Run locally

Node.js 24 LTS or newer (`.nvmrc` included; tested with 24.21.0 on Windows):

```bash
git clone https://github.com/BizzCMS/bizzcms.git
cd bizzcms
npm ci
npm run setup
npm run dev
```

Open http://127.0.0.1:8787/admin. Setup creates `admin@bizzcms.local` with a random password saved in the gitignored `private/local-admin.txt`. Setup is safe to repeat and never resets your account or content. Later, `npm run dev` is all you need.

No Cloudflare account is needed locally: D1, R2 and KV are emulated under `.wrangler/`, and e-mail is printed to the console instead of sent. See [local development](docs/local-development.md).

## Hosting

BizzCMS runs serverless on Cloudflare: Workers for the app and website, D1 for the database, R2 for media and KV for caching. Your content stays in your own Cloudflare account.

**Deploy to Cloudflare** (button at the top) copies BizzCMS into your GitHub account, creates the database, media bucket and cache, and deploys it. Then open `/auth/setup` on the new site and create the first administrator with the setup code you chose. Step by step, and the manual way: [Deploy on Cloudflare](docs/deploy.md).

## Documentation

- **[Wiki](https://github.com/BizzCMS/bizzcms/wiki)**: step-by-step guides (getting started, deploying, editing, SEO, …)
- [All features](docs/features.md)
- [Posts, categories, tags, sponsored posts](docs/posts.md)
- [SEO](docs/seo.md)
- [Caching and speed](docs/caching.md)
- [API access (closed by default)](docs/api-access.md)
- [MCP for AI assistants](docs/mcp.md)
- [Images](docs/images.md)
- [Analytics plugin](docs/analytics.md)
- [Languages plugin](docs/languages.md)
- [Directory plugin](docs/directory.md)
- [Webhooks plugin](docs/webhooks.md)
- [Abuse guard](docs/abuse-guard.md)
- [Deploy on Cloudflare](docs/deploy.md)
- [Website on Netlify, Vercel or Cloudflare Pages](docs/frontends.md)
- [Automations with n8n](docs/n8n.md)
- [Local development](docs/local-development.md)
- [Changelog](CHANGELOG.md) and [contributing](CONTRIBUTING.md)

## Licence and attribution

BizzCMS is available under the [MIT licence](LICENSE).

Open-source components used by BizzCMS and their licences: [third-party notices](THIRD_PARTY_NOTICES.md).

<p align="center">Made with ♥ by <a href="https://ingenium.software/">Ingenium</a></p>
