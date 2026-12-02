// First administrator on a new site (Deploy to Cloudflare or any fresh deployment).
// BizzCMS has no public sign-up (src/auth.ts), so a new site has nobody who can sign in. /auth/setup creates the
// first administrator. It works only while the site has no users at all and only with the SETUP_CODE secret the
// owner chose when deploying. Once any user exists it answers 404 for good. Locally `npm run setup` does the same job.
import { bootstrapDocumentTypes, RbacService } from 'bizzcms-core'
import { applyBranding } from './branding'

export const SETUP_PATH = '/auth/setup'
const MIN_CODE = 12
const MIN_PASSWORD = 8
const MAX_TRIES = 10 // wrong codes per address per 15 minutes
const ITERATIONS = 100000 // the engine's PBKDF2 format; it re-hashes on the first sign-in

interface InstallEnv { DB: D1Database; CACHE_KV?: KVNamespace; SETUP_CODE?: string }

// Once a user exists it stays that way; until then every check asks the database.
let installed = false
async function hasUsers(db: D1Database): Promise<boolean> {
  if (installed) return true
  const row = await db.prepare('SELECT COUNT(*) AS n FROM auth_user').first<{ n: number }>()
  installed = Number(row?.n ?? 0) > 0
  return installed
}

/** /auth/setup, and the sign-in page sending a new site there. Null for every other request. */
export async function installRoute(request: Request, path: string, env: InstallEnv): Promise<Response | null> {
  const p = path.replace(/\/+$/, '')
  const isSetup = p === SETUP_PATH
  if (!isSetup && !(p === '/auth/login' && request.method === 'GET')) return null
  let users: boolean
  try {
    users = await hasUsers(env.DB)
  } catch {
    // No auth_user table: the database tables were never created.
    return isSetup ? page('The database is not ready', 'The database tables are missing.', `<p class="text-sm text-zinc-400">Run <code>npm run deploy</code> again (it creates them) or <code>npx wrangler d1 migrations apply DB --remote</code>, then reload this page.</p>`, 200) : null
  }
  if (!isSetup) return users ? null : redirect(SETUP_PATH)
  if (users) return new Response('Not found', { status: 404 })

  const code = (env.SETUP_CODE ?? '').trim()
  if (code.length < MIN_CODE) {
    return page('Add a setup code', 'This site has no administrator yet.', `<div class="space-y-4 text-sm text-zinc-400"><p>To create one, give the Worker a secret named <code class="text-white">SETUP_CODE</code> of at least ${MIN_CODE} characters:</p><p>Cloudflare dashboard › Workers &amp; Pages › this Worker › Settings › Variables and Secrets › Add, type <b class="text-white">Secret</b>.</p><p>Then reload this page.</p></div>`, 200)
  }
  if (request.method === 'GET') return form()
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  const ip = request.headers.get('cf-connecting-ip') ?? 'local'
  const triesKey = `setup-tries:${ip}`
  const tries = Number(await env.CACHE_KV?.get(triesKey).catch(() => null) ?? 0)
  if (tries >= MAX_TRIES) return form('Too many wrong setup codes. Wait 15 minutes and try again.', {}, 429)

  const f = await request.formData().catch(() => null)
  const field = (k: string) => String(f?.get(k) ?? '').trim()
  const values = { name: field('name'), email: field('email').toLowerCase() }
  if (!(await sameText(field('code'), code))) {
    await env.CACHE_KV?.put(triesKey, String(tries + 1), { expirationTtl: 900 }).catch(() => {})
    return form('The setup code is not right.', values, 403)
  }
  const password = String(f?.get('password') ?? '')
  if (!values.name) return form('Enter your name.', values)
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) return form('Enter a valid e-mail address.', values)
  if (password.length < MIN_PASSWORD) return form(`The password needs at least ${MIN_PASSWORD} characters.`, values)
  if (password !== String(f?.get('confirmPassword') ?? '')) return form('The passwords do not match.', values)

  const created = await createAdmin(env.DB, values.name, values.email, password)
  if (!created) return new Response('Not found', { status: 404 })
  installed = true
  return redirect('/auth/login')
}

async function createAdmin(db: D1Database, name: string, email: string, password: string): Promise<boolean> {
  const id = crypto.randomUUID()
  const now = Date.now()
  const [first, ...rest] = name.split(/\s+/)
  // One transaction; the user row is written only if the site still has no users, so two submits can't make two admins.
  const [user] = await db.batch([
    db.prepare(`INSERT INTO auth_user (id, email, first_name, last_name, role, is_active, created_at, updated_at, name)
      SELECT ?, ?, ?, ?, 'admin', 1, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM auth_user)`)
      .bind(id, email, first, rest.join(' '), now, now, name),
    db.prepare(`INSERT INTO auth_account (id, user_id, account_id, provider_id, password, created_at, updated_at)
      SELECT ?, ?, ?, 'credential', ?, ?, ? WHERE EXISTS (SELECT 1 FROM auth_user WHERE id = ?)`)
      .bind(crypto.randomUUID(), id, id, await hashPassword(password), now, now, id)
  ])
  if (!user.meta.changes) return false
  // What the engine needs before the first sign-in: content types and the roles, with this person as admin.
  await bootstrapDocumentTypes(db)
  const rbac = new RbacService(db)
  await rbac.ensureSystemRbacSeed()
  await rbac.addUserRoleByName(id, 'admin')
  return true
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS }, key, 256)
  return `pbkdf2:${ITERATIONS}:${hex(salt)}:${hex(new Uint8Array(bits))}`
}

const hex = (b: Uint8Array) => [...b].map(x => x.toString(16).padStart(2, '0')).join('')

// Compares digests, so the time taken says nothing about how much of the code was right.
async function sameText(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  const [x, y] = await Promise.all([digest(a), digest(b)])
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

const redirect = (location: string) => new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } })

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

const INPUT = 'w-full rounded-lg bg-zinc-800 px-3 py-2 text-sm text-white shadow-sm ring-1 ring-inset ring-white/10 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-white transition-shadow'

function form(error = '', values: { name?: string; email?: string } = {}, status = 200): Response {
  const input = (id: string, label: string, type: string, extra = '') =>
    `<div><label for="${id}" class="block text-sm font-medium text-white mb-2">${label}</label><input id="${id}" name="${id}" type="${type}" required ${extra} class="${INPUT}"></div>`
  return page('Create the administrator', 'This site has no users yet. Use the setup code chosen when the site was deployed. This page closes once the account exists.', `
${error ? `<div class="mb-6 bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded" role="alert">${esc(error)}</div>` : ''}
<form method="post" action="${SETUP_PATH}" class="space-y-6">
${input('code', 'Setup code', 'password', 'autocomplete="off"')}
${input('name', 'Your name', 'text', `autocomplete="name" value="${esc(values.name ?? '')}"`)}
${input('email', 'Email Address', 'email', `autocomplete="email" value="${esc(values.email ?? '')}"`)}
${input('password', 'Password', 'password', `autocomplete="new-password" minlength="${MIN_PASSWORD}"`)}
${input('confirmPassword', 'Repeat password', 'password', `autocomplete="new-password" minlength="${MIN_PASSWORD}"`)}
<button type="submit" class="w-full rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-zinc-100 focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-zinc-900 transition-colors">Create administrator</button>
</form>`, status)
}

// Same layout as the sign-in page, with the same BizzCMS branding (src/branding.ts) on top.
function page(title: string, intro: string, body: string, status: number): Response {
  const html = `<!doctype html><html lang="en" class="h-full"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="robots" content="noindex"><title>${esc(title)} - BizzCMS</title><link rel="icon" type="image/svg+xml" href="/brand/bizzcms.svg">
<script src="https://cdn.tailwindcss.com"></script><script>tailwind.config={darkMode:'class'}</script><style>body{font-family:'Inter',system-ui,-apple-system,sans-serif}</style></head>
<body class="h-full bg-zinc-950" data-bizz-surface="auth"><div class="flex min-h-full flex-col justify-center py-12 sm:px-6 lg:px-8">
<div class="sm:mx-auto sm:w-full sm:max-w-md text-center"><div class="mx-auto w-64 mb-8"><a href="/" aria-label="Home" style="display:inline-flex;align-items:center;gap:10px;white-space:nowrap;text-decoration:none"><img src="/brand/bizzcms.svg" alt="" width="36" height="40" style="object-fit:contain"><span class="bizz-wordmark" style="font-size:24px">Bizz<b>CMS</b></span></a></div>
<h2 class="mt-6 text-xl font-medium text-white">${esc(title)}</h2><p class="mt-2 px-4 text-sm text-zinc-400">${intro}</p></div>
<div class="mt-8 sm:mx-auto sm:w-full sm:max-w-md"><div class="bg-zinc-900 shadow-sm ring-1 ring-white/10 rounded-xl px-6 py-8 sm:px-10">${body}</div></div></div></body></html>`
  return applyBranding(new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } }), SETUP_PATH)
}
