# Use BizzCMS with Netlify, Vercel or Cloudflare Pages

Editors write in BizzCMS; your website is built from that content and served by Netlify, Vercel, Cloudflare Pages or any static host. When an editor publishes, BizzCMS tells the host to build the site again.

```
BizzCMS (your Cloudflare account)  ──API key──▶  build on Netlify / Vercel / Cloudflare Pages  ──▶  your website
          │                                                ▲
          └──────── Webhooks plugin: "content changed" ────┘
```

You need:
- A BizzCMS site on the internet: [Deploy on Cloudflare](deploy.md) (one button) or your own deployment. A BizzCMS on your own computer can't be reached by a host.
- An account on the host you choose (free plans are enough).

## 1. Create an API key

The BizzCMS API is closed by default ([API access](api-access.md)), so the website build reads it with a key.

1. In BizzCMS: **Admin › Plugins › API Keys › Create API key**. Name it after the website, for example "Website build".
2. Copy the key (it starts with `sk_`). It is shown only once.

Keep the key on the host only (an environment variable). Never put it in code that runs in visitors' browsers.

## 2. Create the website

The quickest start is the [BizzCMS Astro starter](https://github.com/BizzCMS/bizzcms-astro-starter): blog, posts, pages, images, SEO tags, light and dark mode, no JavaScript sent to visitors.

Also available:
- [BizzCMS Next.js starter](https://github.com/BizzCMS/bizzcms-nextjs-starter): the same site built with Next.js (static export, folder `out`).
- [bizzcms-astro-loader](https://github.com/BizzCMS/bizzcms-astro-loader): for your own Astro project, loads BizzCMS collections into Astro content collections.

| Host | How |
|---|---|
| **Netlify** | **Deploy to Netlify** button in the starter's README. It asks for `BIZZCMS_URL`, `BIZZCMS_API_KEY` and `SITE_NAME`, and creates a build hook named BizzCMS. |
| **Vercel** | **Deploy with Vercel** button in the starter's README. It asks for `BIZZCMS_URL` and `BIZZCMS_API_KEY`. |
| **Cloudflare Pages** | Fork or copy the starter on GitHub, then Workers & Pages › Create › Pages › Connect to Git. Framework preset **Astro**, build command `npm run build`, output folder `dist`. Add `BIZZCMS_URL` and `BIZZCMS_API_KEY` under Settings › Variables and Secrets. |
| **GitHub Pages** | Fork or copy the starter on GitHub. Settings › Pages › Source: **GitHub Actions**; Settings › Secrets and variables › Actions: secret `BIZZCMS_API_KEY`, variable `BIZZCMS_URL`. Then Actions › GitHub Pages › Run workflow. |

`BIZZCMS_URL` is your BizzCMS address without a slash at the end, for example `https://cms.example.com`.

Each button copies the starter into your own GitHub account; from then on it is your code to change. The starter's README explains running it on your computer and where to change the look.

## 3. Rebuild on every publish

1. On the host, create a build hook (a URL that starts a new build):
   - Netlify: Site configuration › Build & deploy › Build hooks (the Netlify button already made one named BizzCMS)
   - Vercel: Project › Settings › Git › Deploy Hooks
   - Cloudflare Pages: Settings › Builds › Deploy hooks
   - GitHub Pages: no build hook. Use `https://api.github.com/repos/<user>/<repo>/dispatches` and fill in **GitHub token** in the plugin (see [Webhooks › GitHub](webhooks.md#github-actions-and-github-pages)).
2. In BizzCMS: **Admin › Plugins › Webhooks**, install it, paste the build hook URL, **Save settings**, then **Send a test call**. A new build should start on the host.

From then on saving, publishing or deleting in BizzCMS rebuilds the site, usually within a minute. You can limit it to publish and delete under the plugin's events. Details: [Webhooks plugin](webhooks.md).

## Other hosts

The starters build plain files (`npm run build`, folder `dist` for Astro, `out` for Next.js, Node 22 or newer), so other static hosts work the same way: set `BIZZCMS_URL` and `BIZZCMS_API_KEY` as environment variables and connect the Git repository.

| Host | Rebuild on publish |
|---|---|
| **Render** (Static Site) | Settings › Deploy Hook. Paste that URL into the Webhooks plugin. |
| **AWS Amplify Hosting** | App settings › Build settings › Incoming webhooks › Create webhook. Paste that URL into the Webhooks plugin. |
| **Azure Static Web Apps** | Azure adds a GitHub Actions workflow to your repository. Add `repository_dispatch: types: [bizzcms]` under its `on:` and use the GitHub dispatches URL as for GitHub Pages. |
| **Firebase Hosting** | Deploy with Firebase's GitHub Action (`firebase init hosting:github`), add `repository_dispatch: types: [bizzcms]` to that workflow and use the GitHub dispatches URL. |
| **DigitalOcean App Platform** | No build hook URL; it builds on every push. To rebuild on publish, build in GitHub Actions as above. |

## Your own website code

Any framework that can fetch JSON at build time or on the server works (Astro, Next.js, Nuxt, SvelteKit, Eleventy, Hugo with a fetch step, …).

### Read content

```bash
curl -H "x-api-key: sk_…" \
  "https://cms.example.com/api/collections/posts/content?status=published&limit=100&offset=0"
```

- Collections on a standard site: `pages`, `posts`, `categories` (`GET /api/collections` lists them).
- `status=published` returns only published items. Without it the answer also contains drafts, so always send it for a public website.
- `limit` and `offset` page through the items; ask again with a higher `offset` until fewer than `limit` come back.
- One item by its slug: add `filter[slug][equals]=my-post` (URL-encoded: `filter%5Bslug%5D%5Bequals%5D=my-post`).
- The key can also go in `Authorization: Bearer sk_…`.

### What an item looks like

```json
{
  "id": "LFv23ZPzvzTwLTPpjNhVp",
  "title": "Hello from BizzCMS",
  "slug": "hello-from-bizzcms",
  "status": "published",
  "collectionId": "posts",
  "created_at": 1796217600000,
  "updated_at": 1796221200000,
  "data": {
    "content": "<p>Rich text as HTML …</p>",
    "excerpt": "Short summary",
    "featuredImage": "/files/uploads/31862b7751164acfbbb14.webp",
    "featuredImageAlt": "What the image shows",
    "authorName": "BizzCMS team",
    "seoTitle": "Title for search engines",
    "seoDescription": "Description for search engines"
  }
}
```

- `created_at` and `updated_at` are milliseconds since 1970.
- `data` holds every field of the editor; fields that were left empty may be missing.
- Images and files from the Media library are paths that start with `/files/`, in `featuredImage` and inside `content`. Put your BizzCMS address in front of them (`https://cms.example.com/files/…`). They are public and need no key.

### Good to know

- Fetch at build time (static sites) or on your server (server rendering). A key in browser code can be read by anyone.
- Calling the API from a browser on another domain also needs that domain in the Worker's `CORS_ORIGINS` variable (comma-separated). Builds and servers don't need it.
- A 401 answer means the key is missing, wrong or deleted; create a new one under Plugins › API Keys.

## Troubleshooting

| What you see | What to do |
|---|---|
| Build stops with "BizzCMS is not connected" (starter) | `BIZZCMS_URL` or `BIZZCMS_API_KEY` is not set on the host. Add both, then build again. |
| Build stops with "refused the API key (401)" | The key is wrong or was deleted. Create a new key and replace it on the host. |
| Publishing in BizzCMS doesn't change the site | Admin › Plugins › Webhooks › Last calls: is there a call, and did it succeed? Check that the build hook URL is the current one. |
| A draft appears on the site | Your own code: add `status=published` to every request. |
| Images missing | Your own code: put the BizzCMS address in front of `/files/…` paths. |
