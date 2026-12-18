// Site import plugin (id wp-import): moves a site from WordPress, Drupal, Joomla, Ghost, Webflow, Umbraco, Squarespace or
// any website into BizzCMS (content, media, SEO, menus, redirects, languages) and converts its theme. Admin › Site import (src/plugins/wp-import/admin.ts). Docs: docs/wp-import.md.
import { definePlugin, PluginServiceClass as PluginService, getPluginMenu, setPluginMenu } from 'bizzcms-core'
import { MENUS_MENU_ITEM } from '../../menus'

export const WP_IMPORT_PLUGIN_ID = 'wp-import'

export const wpImportPlugin = definePlugin({
  id: WP_IMPORT_PLUGIN_ID,
  name: 'Site import',
  version: '1.0.0',
  description: 'Moves a site here from WordPress, Drupal, Joomla, Ghost, Webflow, Umbraco, Squarespace or any other website: posts, pages, categories, tags, authors, images and files, SEO titles and descriptions, menus, redirects for old addresses and translations. Imports in batches and can run again to bring over changes. Converts the old theme into a BizzCMS theme (with AI when set up).',
  author: { name: 'BizzCMS', url: 'https://bizzcms.com' },
  capabilities: [],
  menu: [{ label: 'Site import', path: '/admin/wp-import', icon: 'upload', order: 92 }]
})

/** Sidebar: Site import (while the plugin is active) and Menus (always). Call once after createSonicJSApp(). */
export function addWpImportMenu(): void {
  const menu = getPluginMenu()
  const add: (typeof menu)[number][] = []
  if (!menu.some(m => m.path === '/admin/wp-import')) add.push({ label: 'Site import', path: '/admin/wp-import', icon: 'upload', order: 92, pluginId: WP_IMPORT_PLUGIN_ID } as (typeof menu)[number])
  if (!menu.some(m => m.path === MENUS_MENU_ITEM.path)) add.push({ label: MENUS_MENU_ITEM.label, path: MENUS_MENU_ITEM.path, icon: 'list', order: MENUS_MENU_ITEM.order } as (typeof menu)[number])
  if (add.length) setPluginMenu([...menu, ...add])
}

let activeCache: { at: number; value: boolean } | null = null
export async function wpImportActive(db: D1Database): Promise<boolean> {
  if (activeCache && Date.now() - activeCache.at < 30_000) return activeCache.value
  let value = false
  try { value = ((await new PluginService(db).getPlugin(WP_IMPORT_PLUGIN_ID)) as { status?: string } | null)?.status === 'active' } catch { value = false }
  activeCache = { at: Date.now(), value }
  return value
}

/** "Install" on the Plugins page for this code-registered plugin. */
export async function wpImportInstallRoute(request: Request, path: string, db: D1Database, isAdmin: () => Promise<boolean>): Promise<Response | null> {
  if (request.method !== 'POST' || path !== '/admin/plugins/install') return null
  const body = await request.clone().json().catch(() => null) as { name?: string; id?: string } | null
  if (body?.name !== WP_IMPORT_PLUGIN_ID && body?.id !== WP_IMPORT_PLUGIN_ID) return null
  if (!(await isAdmin())) return Response.json({ error: 'Access denied' }, { status: 403 })
  const plugin = await new PluginService(db).ensurePlugin(WP_IMPORT_PLUGIN_ID, { displayName: 'Site import', version: '1.0.0', description: wpImportPlugin.description, author: 'BizzCMS' })
  activeCache = null
  return Response.json({ success: true, plugin })
}

export { wpImportAdminRoute } from './admin'
