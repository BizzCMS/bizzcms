# Deploy on Cloudflare

BizzCMS runs on Cloudflare Workers with D1 (database), R2 (media) and KV (cache). Everything stays in your own Cloudflare account. The free plan is enough to start.

## With the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/BizzCMS/bizzcms)

1. Click the button and sign in to Cloudflare. Connect GitHub (or GitLab): Cloudflare copies BizzCMS into a new repository in your account and deploys from it.
2. Cloudflare creates the D1 database, the R2 bucket and the KV namespace for you. Keep the suggested names or choose your own.
3. Fill in the three secrets:

   | Secret | What to enter |
   |---|---|
   | `BETTER_AUTH_SECRET` | A long random text, for example the output of `openssl rand -hex 32` |
   | `JWT_SECRET` | Another long random text, different from the first |
   | `SETUP_CODE` | A code you choose, at least 12 characters. You need it once, in step 5 |

4. Deploy. The deploy command creates the database tables, then publishes the Worker. Your site is at `https://bizzcms.<your-subdomain>.workers.dev` (shown when the deploy finishes).
5. Open `/auth/setup` on your site (or click **Open CMS** on the home page), enter the setup code and create the first administrator. The page works only while the site has no users; after that it is gone.
6. Sign in at `/admin`.

If your Cloudflare account has never used R2, open **R2 Object Storage** in the dashboard and turn it on first (the free tier is enough); otherwise the bucket can't be created.

## By hand

```bash
git clone https://github.com/BizzCMS/bizzcms.git
cd bizzcms
npm ci
npx wrangler login
npx wrangler d1 create bizzcms
npx wrangler r2 bucket create bizzcms-media
npx wrangler kv namespace create CACHE_KV
```

Put the database ID and the KV namespace ID that these commands print into `wrangler.toml` (`database_id` and `id`). Then add the secrets and deploy:

```bash
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put JWT_SECRET
npx wrangler secret put SETUP_CODE
npm run deploy
```

`npm run deploy` creates or updates the database tables, then publishes the Worker. Continue with step 5 above.

## After the first deploy

- **Your own domain**: Workers & Pages › your Worker › Settings › Domains & Routes › Add › Custom domain.
- **Updates**: pull the new version into your repository. With the button's repository, every push to its main branch deploys again; by hand, run `npm run deploy`.
- **Website on Netlify, Vercel or Cloudflare Pages**: the [Astro starter](https://github.com/BizzCMS/bizzcms-astro-starter) reads your content through the API, and the [Webhooks plugin](webhooks.md) rebuilds it when you publish.
- **No administrator and no setup code?** `/auth/setup` explains what to add: a `SETUP_CODE` secret under Workers & Pages › your Worker › Settings › Variables and Secrets.
- Ten wrong setup codes from one address block the page for 15 minutes.
