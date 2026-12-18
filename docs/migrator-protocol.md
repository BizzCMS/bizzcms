# BizzCMS Migrator protocol

The read-only API that BizzCMS Migrator companions offer, so Site import (docs/wp-import.md) can read drafts, menus, redirects and translations that a system's public API does not give. The WordPress plugin serves it under `/wp-json/bizzcms-migrator/v1/`, the Drupal module under `/bizzcms-migrator/v1/`. The client is `src/plugins/wp-import/sources/migrator.ts` (Drupal and later systems) and `source.ts` (WordPress).

- **Auth:** header `x-bizzcms-key: <key>`. The key is made in the companion's settings and compared in constant time; a wrong or missing key gets 401. GET only, no cookies or sessions, `cache-control: no-store`.
- **Routes:**
  - `info` → WpInfo without `mode`/`url` (name, description, logo, icon, counts, seo, multilingual, `redirects: boolean`)
  - `terms?taxonomy=category|post_tag&page=&per_page=` → WpTerm[]
  - `items?type=post|page|attachment&page=&per_page=` → WpItem[] (attachment → WpMedia[])
  - `menus` → WpMenu[] (locations `primary`, `footer`)
  - `redirects` → WpRedirect[]
  - `theme` → colours, fonts, logo (best effort)
- **Paging:** `per_page` up to 100; answers carry `X-Total` and `X-Total-Pages` (WordPress sends `X-WP-Total` / `X-WP-TotalPages`, also read).
- **Shapes:** exactly `src/plugins/wp-import/types.ts`: number ids, ISO dates with `Z`, `path` relative to the site and starting with `/`, `status` publish | draft | pending | future | private.
