# Webhooks plugin

BizzCMS calls your URLs when content changes, so a website hosted somewhere else can rebuild or refresh itself. Typical use: a static site on Netlify, Vercel or Cloudflare Pages that reads its content from BizzCMS and needs a new build after every publish.

## Set it up

1. **Admin › Plugins**, find **Webhooks** and click **Install**. It appears in the sidebar under Plugins.
2. Paste up to three URLs, for example:
   - Netlify: Site configuration › Build & deploy › Build hooks › Add build hook (`https://api.netlify.com/build_hooks/…`)
   - Vercel: Project › Settings › Git › Deploy Hooks (`https://api.vercel.com/v1/integrations/deploy/…`)
   - Cloudflare Pages: Settings › Builds › Deploy hooks (`https://api.cloudflare.com/client/v4/pages/webhooks/deploy_hooks/…`)
   - or your own server.
3. Choose the events (all on by default):
   - **On save**: content created, saved (drafts too), duplicated or changed by a bulk action.
   - **On publish and unpublish**: an item saved as Published, published or moved back to Draft.
   - **On delete**.
4. Optional: a **secret**, so your server can check that a call really comes from your BizzCMS (see below). Build hooks from Netlify, Vercel and Cloudflare don't need one.
5. **Save settings**, then **Send a test call**. The result appears under **Last calls**.

URLs must start with `https://`. A build hook URL works like a password (anyone who has it can start a build), so the Last calls list shows only the host and the last characters.

## What a call looks like

A `POST` with a JSON body:

```json
{
  "event": "publish",
  "events": ["save", "publish"],
  "collection": "posts",
  "id": "ptzybPCLyTz-0YIGREtKp",
  "source": "admin",
  "site": "https://www.example.com",
  "at": "2026-12-02T10:00:00.000Z"
}
```

- `event`: the most important change in this call: `test`, `delete`, `unpublish`, `publish` or `save`.
- `events`: every change in the call. Changes from one save (for example "saved" and "published") are sent together as one call.
- `collection` and `id`: the item, when known (bulk actions change several items, so both are `null` there).
- `source`: `admin` (the editor), `api` (REST API) or `mcp` (AI assistants with MCP write access). MCP calls name the collection but not the item.

Headers: `content-type: application/json`, `user-agent: BizzCMS-Webhooks/1.0`, `x-bizzcms-event: <event>` and, with a secret, `x-bizzcms-signature: sha256=<hex>`.

## Checking the signature

The signature is the HMAC-SHA256 of the raw request body with your secret, written as hex. In Node.js:

```js
import crypto from 'node:crypto'

const expected = 'sha256=' + crypto.createHmac('sha256', process.env.BIZZCMS_WEBHOOK_SECRET).update(rawBody).digest('hex')
const given = Buffer.from(request.headers['x-bizzcms-signature'] ?? '')
const valid = given.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), given)
```

## Good to know

- Calls go out after the editor gets the answer, so saving is never slower.
- Each call waits at most 10 seconds and is not retried. A failed call shows as **Failed** under Last calls; the next change sends a new call.
- Every save sends a call. If editors save often, your host may start several builds; Netlify, Vercel and Cloudflare queue them or replace an older build with the newest one.
- Settings (Settings, Plugins, SEO, MCP access and so on) and media uploads don't send calls; only content changes do.
- After **Deactivate**, calls can still go out for up to 30 seconds.
- The last 200 calls are kept, the last 20 are shown.
