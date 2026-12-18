// Picks the reader for the old site's system. Every reader answers in the same shapes (../types), so the importer,
// the report and the theme convert work the same for all of them. Adding a system = one file here + one line below.
import { WpSource, type ImportSource } from '../source'
import type { SourceKind, WpCreds, WpInfo } from '../types'
import { MigratorSource } from './migrator'
import { DrupalSource } from './drupal'
import { GhostSource } from './ghost'
import { WebflowSource } from './webflow'
import { WebsiteSource } from './website'
import { UmbracoSource } from './umbraco'
import { JoomlaSource } from './joomla'

export const SOURCE_LABELS: Record<SourceKind, string> = {
  wordpress: 'WordPress', squarespace: 'Squarespace', drupal: 'Drupal', joomla: 'Joomla', ghost: 'Ghost', webflow: 'Webflow', umbraco: 'Umbraco', website: 'Any website'
}

/** The reader for these credentials. `info` is what the connect step found (kept on the import), for sources that need it. */
export function makeSource(creds: WpCreds, allowLocal: boolean, info?: WpInfo | null): ImportSource {
  switch (creds.cms ?? 'wordpress') {
    case 'drupal':
      return creds.key
        ? new MigratorSource(creds, allowLocal, 'drupal', 'bizzcms-migrator/v1', 'Create one in Drupal under Configuration › Web services › Move to BizzCMS.')
        : new DrupalSource(creds, allowLocal, info)
    case 'ghost': return new GhostSource(creds, allowLocal, info)
    case 'joomla': return new JoomlaSource(creds, allowLocal, info)
    case 'umbraco': return new UmbracoSource(creds, allowLocal, info)
    case 'webflow': return new WebflowSource(creds, allowLocal, info)
    // Squarespace sites are best read from their export file (WordPress format, in the browser); a live address is read page by page.
    case 'squarespace': case 'website': return new WebsiteSource(creds, allowLocal, info)
    default: return new WpSource(creds, allowLocal)
  }
}
