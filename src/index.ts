import { envKeepPublishDate } from './publish-date'
import { mcpWithExtras } from './mcp-extras'
import { envForContentSort, contentDatesRoute } from './content-dates'
import { imageUploadRoute } from './image-upload'
import { createSonicJSApp, registerCollections, mcpPlugin } from 'bizzcms-core'
import type { SonicJSConfig } from 'bizzcms-core'
import pages from './collections/pages'
import posts from './collections/posts'
import categories from './collections/categories'
import metadata from '../package.json'
import { applyBranding } from './branding'
import { ensureBizzWelcome } from './welcome'
import { finishUpstream } from './upstream'
import { brandApiSpec } from './api'
import { landingPage } from './landing'
import { blogResponse } from './blog'
import { checkRegisterPasswords, blockedRoute } from './auth'
import { guardApi, apiSettingsPage, withApiTab } from './api-access'
import { applyMcpAccess, mcpAccessRoute, addMcpMenu, type McpCollection, type McpOptions } from './plugins/mcp-access'
import { mcpGuard } from './plugins/mcp-guard'
import { googleAnalyticsPlugin, withGoogleAnalytics, gaAdminRoute } from './plugins/google-analytics'
import { socialSharePlugin, shareAdminRoute } from './plugins/social-share'
import { taxonomyRoute } from './taxonomy'
import { edgeCached, cacheSettingsPage, withCacheTab } from './edge-cache'
import { safeHandle, errorLogPage, withErrorsTab } from './errors'
import { envForSection, withSectionTabs, primeSidebarCounts, clearSidebarCounts } from './sections'
import { withMediaUsage } from './dashboard-media'
import { contentGuardRoute } from './content-guard'
import { seoPlugin, seoAdminRoute } from './plugins/seo'
import { webhooksPlugin, webhooksAdminRoute, bindWebhooks, noteAdminWrite, probeAdminWrite, noteMcpWrite } from './plugins/webhooks'
import { isAdminSession, isSignedIn } from './session'
import { wpImportPlugin, addWpImportMenu, wpImportInstallRoute, wpImportAdminRoute } from './plugins/wp-import'
import { menusAdminRoute } from './menus'
import { themedSite } from './theme-site'
import { installRoute } from './install'

registerCollections([pages, posts, categories])

const MCP_COLLECTIONS: McpCollection[] = [
  { name: 'pages', label: 'Pages' },
  { name: 'posts', label: 'Posts' },
  { name: 'categories', label: 'Categories' },
]
// write defaults to false; applyMcpAccess() updates these from DB before each /mcp request
const mcpOptions: McpOptions = {
  expose: ['pages', 'posts', 'categories'],
  types: {
    pages: { read: true, write: false },
    posts: { read: true, write: false },
    categories: { read: true, write: false },
  },
  listLimit: 25,
}
const readOnlyMcp = mcpPlugin(mcpOptions)
// Upstream's built-in v3 plugin is runtime-supported, but its beta declarations
// still expect legacy Plugin routes/lifecycle signatures in SonicJSConfig.
type RegisteredPlugin = NonNullable<NonNullable<SonicJSConfig['plugins']>['register']>[number]

// Keep the upstream editor intact for the first local evaluation.
const cms = createSonicJSApp({
  name: 'BizzCMS',
  version: metadata.version,
  plugins: { register: [readOnlyMcp as unknown as RegisteredPlugin, googleAnalyticsPlugin as unknown as RegisteredPlugin, socialSharePlugin as unknown as RegisteredPlugin, seoPlugin as unknown as RegisteredPlugin, webhooksPlugin as unknown as RegisteredPlugin, wpImportPlugin as unknown as RegisteredPlugin] },
  email: { providerName: 'console', from: 'BizzCMS <noreply@bizzcms.local>' }
})
// Admin › MCP Server in the sidebar (the engine leaves its MCP plugin out of the menu).
addMcpMenu()
// Admin › WordPress Import and Admin › Menus in the sidebar.
addWpImportMenu()

export default {
  // Errors never reach a visitor as technical text; they go to Admin › Settings › Error log (src/errors.ts).
  async fetch(request: Request, env: Parameters<typeof cms.fetch>[1], ctx: ExecutionContext) {
    const db = (env as unknown as { DB: D1Database }).DB
    // Public pages come from the edge cache when they can (src/edge-cache.ts).
    return safeHandle(request, db, ctx, () => edgeCached(request, db, (env as unknown as { CACHE_KV?: KVNamespace }).CACHE_KV, ctx, () => handleRequest(request, env, ctx)))
  }
}

async function handleRequest(request: Request, env: Parameters<typeof cms.fetch>[1], ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname
    // A site theme made by WordPress Import (src/theme.ts) draws the public pages while it is active; administrators
    // preview a new one with ?bizz-theme=preview (src/theme-site.ts).
    if ((request.method === 'GET' || request.method === 'HEAD') && !/^\/(admin|auth|api)(\/|$)/.test(path)) {
      const themeDb = (env as unknown as { DB: D1Database }).DB
      const themed = await themedSite(request, themeDb, { isAdmin: () => isAdminSession(request, r => finishUpstream(ctx, cms.fetch(r, envKeepPublishDate(env), ctx))) }, ctx)
      if (themed) return themed
    }
    if ((path === '/blog' || path.startsWith('/blog/')) && request.method === 'GET') {
      return blogResponse((env as unknown as { DB: D1Database }).DB, metadata.version, path, new URL(request.url).hostname)
    }
    if ((path === '/' || path === '/about') && request.method === 'GET') {
      return new Response(landingPage(metadata.version, path === '/about'), {
        headers: { 'content-type': 'text/html; charset=utf-8' }
      })
    }
    // A new site has no users: /auth/setup creates the first administrator with the SETUP_CODE secret (src/install.ts).
    const install = await installRoute(request, path, env as unknown as Parameters<typeof installRoute>[2])
    if (install) return install
    const blocked = blockedRoute(path)
    if (blocked) return blocked
    // Registration needs a matching "Repeat password" (checked before upstream creates the account).
    const passwordMismatch = await checkRegisterPasswords(request, path)
    if (passwordMismatch) return passwordMismatch
    const db = (env as unknown as { DB: D1Database }).DB
    const upstream = (r: Request) => finishUpstream(ctx, cms.fetch(r, envKeepPublishDate(env), ctx))
    // Webhooks plugin: the engine's content events (API, MCP) need the database and site address (src/plugins/webhooks.ts).
    bindWebhooks(db, request)
    // MCP write access: apply DB-backed per-collection settings before /mcp calls and the admin dashboard.
    if ((path === '/mcp' && request.method === 'POST') || path === '/admin/mcp') await applyMcpAccess(mcpOptions, db, MCP_COLLECTIONS)
    // MCP admin: POST /admin/mcp/access (save) and GET /admin/mcp (inject write-access section).
    const mcpAccess = await mcpAccessRoute(request, path, db, upstream, MCP_COLLECTIONS)
    if (mcpAccess) return mcpAccess.headers.get('content-type')?.includes('text/html') ? applyBranding(mcpAccess, path) : mcpAccess
    // MCP calls: publish dates, unique slugs, upload_media, cache renewal after writes (src/mcp-extras.ts).
    // Nothing is ever deleted through MCP: delete_* calls are refused and the tools are hidden (src/plugins/mcp-guard.ts).
    if (path === '/mcp' && request.method === 'POST') {
      const mcpResponse = await mcpGuard(request, req => mcpWithExtras(req, db, upstream))
      // Webhooks plugin: MCP writes save without the engine's content events; their tool name is on the answer.
      noteMcpWrite(db, request, mcpResponse, ctx)
      return mcpResponse
    }
    // Blog / News counts for the sidebar, drawn by the server (src/sections.ts).
    if (path.startsWith('/admin')) await primeSidebarCounts(db, (env as unknown as { CACHE_KV?: KVNamespace }).CACHE_KV, ctx)
    // Google Analytics plugin: install + after-save redirect (see src/plugins/google-analytics.ts).
    const gaRoute = await gaAdminRoute(request, path, db, () => isAdminSession(request, upstream))
    if (gaRoute) return gaRoute
    // Social Share plugin: install + after-save redirect (src/plugins/social-share.ts).
    const shareRoute = await shareAdminRoute(request, path, db, () => isAdminSession(request, upstream))
    if (shareRoute) return shareRoute
    // WordPress Import plugin: install, the wizard, theme convert (src/plugins/wp-import/). Menus editor (src/menus.ts).
    const wpInstall = await wpImportInstallRoute(request, path, db, () => isAdminSession(request, upstream))
    if (wpInstall) return wpInstall
    const wpRoute = await wpImportAdminRoute(request, path, db, upstream, () => isAdminSession(request, upstream), env as never)
    if (wpRoute) return wpRoute.headers.get('content-type')?.includes('text/html') ? applyBranding(wpRoute, path) : wpRoute
    const menusRoute = await menusAdminRoute(request, path, db, upstream, () => isAdminSession(request, upstream))
    if (menusRoute) return menusRoute.headers.get('content-type')?.includes('text/html') ? applyBranding(menusRoute, path) : menusRoute
    // Webhooks plugin: install, after-save redirect, "Send a test call" (src/plugins/webhooks.ts).
    const hooksRoute = await webhooksAdminRoute(request, path, db, () => isAdminSession(request, upstream))
    if (hooksRoute) return hooksRoute
    // Post editor: categories and tags for the multiselects (src/taxonomy.ts).
    const taxonomy = await taxonomyRoute(request, path, db, () => isSignedIn(request, upstream))
    if (taxonomy) return taxonomy
    // Content list: Created column dates (src/content-dates.ts).
    const dates = await contentDatesRoute(request, path, db, () => isSignedIn(request, upstream))
    if (dates) return dates
    // SEO plugin: Admin › SEO, editor data, plugin install (src/plugins/seo.ts).
    const seoRoute = await seoAdminRoute(request, path, db, upstream)
    if (seoRoute) return applyBranding(seoRoute, path)
    // Settings › API: our page inside upstream's settings layout.
    if (path === '/admin/settings/api') {
      return applyBranding(withCacheTab(withErrorsTab(withApiTab(await apiSettingsPage(request, db, upstream), path), path), path), path)
    }
    // Settings › Error log (src/errors.ts).
    // Settings › Cache (src/edge-cache.ts).
    const cachePage = await cacheSettingsPage(request, path, db, (env as unknown as { CACHE_KV?: KVNamespace }).CACHE_KV, upstream)
    if (cachePage) return applyBranding(withCacheTab(withErrorsTab(withApiTab(cachePage, path), path), path), path)
    // Settings › Images and the upload script (src/image-upload.ts).
    const imagesPage = await imageUploadRoute(request, path, db, upstream)
    if (imagesPage) return imagesPage.headers.get('content-type')?.includes('text/html') ? applyBranding(withCacheTab(withErrorsTab(withApiTab(imagesPage, path), path), path), path) : imagesPage
    const errorLog = await errorLogPage(request, path, db, upstream)
    if (errorLog) return applyBranding(withCacheTab(withErrorsTab(withApiTab(errorLog, path), path), path), path)
    // The REST API is closed unless the owner opens it (Settings › API).
    const denied = await guardApi(request, path, db, upstream)
    if (denied) return denied
    // Never let a save blank a post or page that has text (src/content-guard.ts).
    const guarded = await contentGuardRoute(request, path, db)
    if (guarded) return guarded
    // Webhooks plugin: the editor's status and the item's published state, read before the save (src/plugins/webhooks.ts).
    const webhookProbe = await probeAdminWrite(db, request, path)
    // Posts list by section (Blog | News): src/sections.ts.
    // Dashboard Media Files count and size from the media documents (src/dashboard-media.ts).
    const response = await withMediaUsage(await withSectionTabs(await finishUpstream(ctx, cms.fetch(request, envKeepPublishDate(envForContentSort(envForSection(env, request, path), request, path)), ctx)), request, path, db), path, db)
    // Content created, saved or deleted: the sidebar counts are counted again on the next page.
    if (request.method !== 'GET' && path.startsWith('/admin/content')) await clearSidebarCounts((env as unknown as { CACHE_KV?: KVNamespace }).CACHE_KV, ctx)
    // Webhooks plugin: admin saves, publishes and deletes call the site's webhook URLs after this answer.
    noteAdminWrite(db, request, response, ctx, webhookProbe)
    // After upstream's startup seeding has run: replace its SonicJS welcome post.
    await ensureBizzWelcome((env as unknown as { DB: D1Database }).DB).catch(e => console.error('welcome post', e))
    return applyBranding(withCacheTab(withErrorsTab(withApiTab(await brandApiSpec(await withGoogleAnalytics(response, request, db), path), path), path), path), path)
}
