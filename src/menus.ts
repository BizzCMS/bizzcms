// Menus: named link lists for a site's header and footer, editable under Admin › Menus.
// Stored in bizz_settings ('menus') as JSON; one menu per location at most (header, footer, or none).
// Sites and themes read them with:
//   await siteMenu(db, 'header')        → MenuItem[] (tree: children)
//   menuHtml(items, { currentPath })    → <ul class="bz-menu">…</ul>
// The WordPress Import plugin fills them from the old site's menus.
import { schemaOnce } from './schema-once'

export interface MenuItem { id: string; label: string; url: string; target?: string; children?: MenuItem[] }
export interface Menu { slug: string; name: string; location: 'header' | 'footer' | ''; items: MenuItem[] }

const KEY = 'menus'
let cache: { at: number; menus: Menu[] } | null = null

async function table(db: D1Database) {
  await schemaOnce('bizz_settings', () => db.prepare('CREATE TABLE IF NOT EXISTS bizz_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)').run())
}

export async function allMenus(db: D1Database): Promise<Menu[]> {
  if (cache && Date.now() - cache.at < 30_000) return cache.menus
  await table(db)
  const row = await db.prepare('SELECT value FROM bizz_settings WHERE key = ?').bind(KEY).first<{ value: string }>().catch(() => null)
  let menus: Menu[] = []
  try { menus = row ? JSON.parse(row.value) : [] } catch { menus = [] }
  cache = { at: Date.now(), menus }
  return menus
}

export async function saveMenus(db: D1Database, menus: Menu[]): Promise<void> {
  await table(db)
  // One menu per location: a later menu for the same location wins.
  const seen = new Set<string>()
  for (let i = menus.length - 1; i >= 0; i--) { const l = menus[i].location; if (l && seen.has(l)) menus[i].location = ''; if (l) seen.add(l) }
  await db.prepare('INSERT INTO bizz_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(KEY, JSON.stringify(menus.map(clean)), Date.now()).run()
  cache = null
}

function clean(m: Menu): Menu {
  const item = (i: MenuItem, depth: number): MenuItem => ({ id: String(i.id || crypto.randomUUID().slice(0, 8)), label: String(i.label ?? '').slice(0, 120), url: safeUrl(i.url), ...(i.target === '_blank' ? { target: '_blank' } : {}), ...(depth < 3 && i.children?.length ? { children: i.children.map(c => item(c, depth + 1)) } : {}) })
  return { slug: String(m.slug || 'menu').toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 60), name: String(m.name || 'Menu').slice(0, 80), location: m.location === 'header' || m.location === 'footer' ? m.location : '', items: (m.items ?? []).map(i => item(i, 1)) }
}

/** Only site paths, http(s), mailto: and tel: links. */
export function safeUrl(u: unknown): string {
  const s = String(u ?? '').trim()
  if (/^(\/(?!\/)|#|https?:\/\/|mailto:|tel:)/i.test(s)) return s.slice(0, 500)
  return '#'
}

/** Items of the menu at a location ('header', 'footer'), or of a menu by slug. */
export async function siteMenu(db: D1Database, locationOrSlug: string): Promise<MenuItem[]> {
  const menus = await allMenus(db)
  return (menus.find(m => m.location === locationOrSlug) ?? menus.find(m => m.slug === locationOrSlug))?.items ?? []
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))

/** A menu as nested lists. The current page's link gets aria-current="page". */
export function menuHtml(items: MenuItem[], opts: { currentPath?: string; className?: string } = {}): string {
  const list = (xs: MenuItem[], cls: string): string => `<ul class="${cls}">${xs.map(i => {
    const current = opts.currentPath && i.url.replace(/\/$/, '') === opts.currentPath.replace(/\/$/, '')
    return `<li${i.children?.length ? ' class="bz-has-sub"' : ''}><a href="${esc(i.url)}"${i.target === '_blank' ? ' target="_blank" rel="noopener"' : ''}${current ? ' aria-current="page"' : ''}>${esc(i.label)}</a>${i.children?.length ? list(i.children, 'bz-submenu') : ''}</li>`
  }).join('')}</ul>`
  return items.length ? list(items, opts.className ?? 'bz-menu') : ''
}

// ---------- Admin › Menus ----------

type Fetcher = (r: Request) => Promise<Response>
const ICON = '<svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" d="M4 6h16M4 12h16M4 18h10"/></svg>'
export const MENUS_MENU_ITEM = { label: 'Menus', path: '/admin/menus', icon: ICON, order: 15 }

/** GET /admin/menus (page), POST /admin/menus (save JSON). Admins only. */
export async function menusAdminRoute(request: Request, path: string, db: D1Database, fetcher: Fetcher, isAdmin: () => Promise<boolean>): Promise<Response | null> {
  if (path !== '/admin/menus') return null
  if (!(await isAdmin())) return request.method === 'GET' ? Response.redirect(new URL('/auth/login?redirect=/admin/menus', request.url).toString(), 302) : Response.json({ error: 'Access denied' }, { status: 403 })
  if (request.method === 'POST') {
    const body = await request.json().catch(() => null) as { menus?: Menu[] } | null
    if (!body || !Array.isArray(body.menus)) return Response.json({ error: 'Bad request' }, { status: 400 })
    await saveMenus(db, body.menus.slice(0, 20))
    return Response.json({ ok: true, menus: await allMenus(db) }, { headers: { 'x-bizz-content-changed': '1' } })
  }
  if (request.method !== 'GET') return null
  const frame = await fetcher(new Request(new URL('/admin/dashboard', request.url), { headers: request.headers }))
  if (!frame.ok || !frame.headers.get('content-type')?.includes('text/html')) return frame
  const menus = await allMenus(db)
  const body = `<div class="bizz-menus">
<div class="mb-6"><h1 class="text-2xl/8 font-semibold text-zinc-950 dark:text-white">Menus</h1>
<p class="mt-1 text-sm/6 text-zinc-500 dark:text-zinc-400">Links in your site's header and footer. Use the arrows to change the order, then "Save menus".</p></div>
<div id="bz-menus-app"></div>
<dialog id="bz-menu-dlg" class="bz-dlg"><form method="dialog" class="bz-dlg-body"><h2 id="bz-dlg-title">Link</h2>
<label>Label<input name="label" required maxlength="120"></label>
<label>Address<input name="url" required maxlength="500" placeholder="/about-us/ or https://…"></label>
<label class="bz-check"><input type="checkbox" name="blank"> Open in a new tab</label>
<div class="bz-dlg-actions"><button value="cancel" class="bz-btn-light" formnovalidate>Cancel</button><button value="ok" class="bz-btn">Save</button></div></form></dialog>
</div>
<style>.bizz-menus .bz-card{border:1px solid rgb(0 0 0/.1);border-radius:12px;padding:16px;margin-bottom:16px;background:#fff}.dark .bizz-menus .bz-card{background:#18181b;border-color:rgb(255 255 255/.1)}
.bizz-menus .bz-row{display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid rgb(0 0 0/.06)}.bizz-menus .bz-row span{flex:1}.bizz-menus .bz-row small{color:#71717a}
.bizz-menus button.bz-mini{font-size:12px;padding:2px 8px;border:1px solid rgb(0 0 0/.15);border-radius:6px}.bizz-menus .bz-btn,.bz-dlg .bz-btn{background:#09090b;color:#fff;border-radius:8px;padding:8px 14px;font-weight:600;font-size:14px}.bz-btn-light{border:1px solid rgb(0 0 0/.15);border-radius:8px;padding:8px 14px;font-size:14px}
.bz-dlg{border-radius:12px;padding:0;max-width:460px;width:92vw;margin:auto;position:fixed;inset:0;height:fit-content}.bz-dlg::backdrop{background:rgb(0 0 0/.4)}.bz-dlg-body{padding:20px;display:grid;gap:12px}.bz-dlg label{display:grid;gap:4px;font-size:14px}.bz-dlg input:not([type=checkbox]){border:1px solid rgb(0 0 0/.2);border-radius:8px;padding:8px}.bz-dlg .bz-check{display:flex;gap:8px;align-items:center}.bz-dlg-actions{display:flex;gap:8px;justify-content:flex-end}
.bizz-menus input.bz-in,.bizz-menus select{border:1px solid rgb(0 0 0/.2);border-radius:8px;padding:6px 8px;font-size:14px}</style>
<script>(function(){var menus=${JSON.stringify(menus).replace(/</g, '\\u003c')};var app=document.getElementById('bz-menus-app'),dlg=document.getElementById('bz-menu-dlg');
function e(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return'&#'+c.charCodeAt(0)+';'})}
function rows(list,depth){return list.map(function(it,i){return '<div class="bz-row" style="padding-left:'+(depth*24)+'px"><span>'+e(it.label)+' <small>'+e(it.url)+'</small></span><button class="bz-mini" data-a="up">↑</button><button class="bz-mini" data-a="down">↓</button><button class="bz-mini" data-a="edit">Edit</button><button class="bz-mini" data-a="sub">+ Sub-link</button><button class="bz-mini" data-a="del">Remove</button></div>'.replace(/data-a="(\\w+)"/g,'data-a="$1" data-path="'+(it.__p)+'"')+(it.children?rows(it.children,depth+1):'')}).join('')}
function mark(list,p){list.forEach(function(it,i){it.__p=p+i;if(it.children)mark(it.children,p+i+'.')})}
function find(path){var parts=String(path).split('.').map(Number),m=menus[parts.shift()],list=m.items,parent=list;for(var k=0;k<parts.length-1;k++){parent=list[parts[k]].children;list=parent}return {list:list,i:parts[parts.length-1]}}
function draw(){app.innerHTML=menus.map(function(m,mi){mark(m.items,mi+'.');return '<div class="bz-card"><div style="display:flex;gap:8px;align-items:center;margin-bottom:8px"><input class="bz-in" data-m="'+mi+'" data-f="name" value="'+e(m.name)+'" aria-label="Menu name"><select data-m="'+mi+'" data-f="location" aria-label="Location"><option value="">Not shown</option><option value="header"'+(m.location==='header'?' selected':'')+'>Header</option><option value="footer"'+(m.location==='footer'?' selected':'')+'>Footer</option></select><span style="flex:1"></span><button class="bz-mini" data-add="'+mi+'">+ Link</button><button class="bz-mini" data-delmenu="'+mi+'">Delete menu</button></div>'+(m.items.length?rows(m.items,0):'<p style="color:#71717a;font-size:14px">No links yet.</p>')+'</div>'}).join('')+'<div style="display:flex;gap:8px"><button class="bz-btn-light" id="bz-new">+ New menu</button><button class="bz-btn" id="bz-save">Save menus</button><span id="bz-msg" role="status" style="align-self:center;font-size:14px"></span></div>'}
function ask(title,it,done){dlg.querySelector('#bz-dlg-title').textContent=title;var f=dlg.querySelector('form');f.label.value=it.label||'';f.url.value=it.url||'';f.blank.checked=it.target==='_blank';dlg.onclose=function(){if(dlg.returnValue==='ok')done({label:f.label.value.trim(),url:f.url.value.trim(),target:f.blank.checked?'_blank':''})};dlg.showModal()}
app.addEventListener('change',function(ev){var t=ev.target;if(t.dataset.m!=null){menus[t.dataset.m][t.dataset.f]=t.value}});
app.addEventListener('click',function(ev){var b=ev.target.closest('button');if(!b)return;
if(b.id==='bz-new'){menus.push({slug:'menu-'+Date.now().toString(36),name:'New menu',location:'',items:[]});return draw()}
if(b.id==='bz-save'){var msg=document.getElementById('bz-msg');msg.textContent='Saving…';fetch('/admin/menus',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({menus:menus})}).then(function(r){return r.json()}).then(function(j){if(j.ok){menus=j.menus;draw();document.getElementById('bz-msg').textContent='Saved.'}else msg.textContent=j.error||'Not saved.'}).catch(function(){msg.textContent='Not saved.'});return}
if(b.dataset.add!=null){return ask('New link',{},function(v){menus[b.dataset.add].items.push(v);draw()})}
if(b.dataset.delmenu!=null){if(confirm('Delete this menu?')){menus.splice(Number(b.dataset.delmenu),1);draw()}return}
var a=b.dataset.a;if(!a)return;var r=find(b.dataset.path),it=r.list[r.i];
if(a==='up'&&r.i>0){r.list.splice(r.i-1,0,r.list.splice(r.i,1)[0])}
else if(a==='down'&&r.i<r.list.length-1){r.list.splice(r.i+1,0,r.list.splice(r.i,1)[0])}
else if(a==='del'){if(!confirm('Remove "'+it.label+'"?'))return;r.list.splice(r.i,1)}
else if(a==='edit'){return ask('Edit link',it,function(v){it.label=v.label;it.url=v.url;it.target=v.target;draw()})}
else if(a==='sub'){return ask('New sub-link',{},function(v){(it.children=it.children||[]).push(v);draw()})}
draw()});draw()})()</script>`
  return new HTMLRewriter()
    .on('main > div.grow', { element: el => { el.setInnerContent(body, { html: true }) } })
    .on('title', { element: el => { el.setInnerContent('Menus - BizzCMS') } })
    .transform(new Response(frame.body, frame))
}
