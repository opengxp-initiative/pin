# Administration console at 10 to 10,000 people

Status: built 5 October 2026 (areas, people directory, overview and activity, plain language, groups and SCIM Groups); merged on `main`. This file is the shared contract for the work that makes the Administration
console work for large organisations. Each workstream owns the files listed for it and changes nothing else; anything
shared is changed by the coordinator.

## Why

A review of the first console (one page per topic, settings search) found that it works for about ten people and
breaks before a thousand: every list loads every person, roles are assigned one person at a time, there is one
all-powerful administrator role, no overview of what needs attention, search finds settings but not people, no bulk
changes and no view of administration changes.

## Authority model (done, coordinator)

- `packages/core`: `adminAreas = ['people', 'security', 'models', 'budgets', 'quality', 'integrations']`,
  `Actor.adminAreas`. User records carry `adminAreas` (optional, additive schema change).
- `apps/server/src/admin-areas.ts`: `holdsArea(actor, area)`, `requireAdministrator(actor, area?)`. A full
  administrator (`role: 'admin'`) holds every area. Without an area only a full administrator passes. Human session
  only; apps, devices and delegations never administer.
- `adminReader(c, req, area?)` and `adminWriter(c, req, shape, area?)` take the area. Routes are mapped:
  people (members, access, duty roles, teams' members are budgets), security (sign-in settings, identity providers,
  SCIM tokens, admin activity), models (policy, registry), budgets (budgets, teams, reconciliation), quality (use
  cases, test sets, IQ/OQ, audit review with the QA duty), integrations (API keys, MCP, email, webhooks). Since
  16 November 2026 reading Trail anchors and running Trail verification belong to the quality area, and the webhook
  list and deliveries to integrations. Workspaces and assigning areas stay with full administrators; the account an
  IQ/OQ qualification workspace is created with receives only the areas its creator holds (`docs/qualification/iq-oq.md`).
- `PUT /api/v1/admin/people/:userId/admin-areas` `{ areas, reason, password|proof }`: full administrators only; not to
  oneself, not to a full administrator, not to an app. Event `user.admin-areas-changed { userId, previous, areas,
  reason }`.
- An integrations administrator creates API keys only with scopes they hold. A people-area holder assigns duty roles to
  others, never to themselves.

Every server check stays on the server. A client's page list (`pagesFor` in `apps/web/src/console/catalog.ts`) is a
convenience, never authority.

## Console pages (catalog, coordinator)

`apps/web/src/console/catalog.ts` lists the pages, their group, area and duties. `pages.tsx` maps each page id to a
view. Page ids: `home`, `people`, `groups`, `sign-in`, `provisioning`, `model-access`, `tools`, `private-chat`,
`models`, `budgets`, `usecases`, `audit-review`, `activity`, `retention`, `privacy`, `api-keys`, `mcp`, `email`.
Views receive `{ api, state, openPage }`. The Members, Access and Duty roles pages are gone; their content moves into
People and API keys.

## Workstream A: people directory (owner files)

Owns `apps/server/src/people-directory.ts` (+ helpers it creates), `deploy/migrations/0020_*.sql`,
`apps/web/src/console/people/**`, `tests/people-directory.test.ts`, and may delete `MemberAdmin.tsx`, `RoleAdmin.tsx`,
`AccessAdmin.tsx` once People replaces them (API key revocation moves to workstream C's API keys page; coordinate by
leaving `AccessAdmin.tsx` until C confirms). Also owns the per-person rows of the Budgets page (`BudgetsTeams.tsx`,
`BudgetRows.tsx`).

- `GET /api/v1/admin/people?query=&role=&duty=&area=&team=&status=active|inactive|all&cursor=&limit=` (area
  `people`; also `budgets` for the budget view): `{ items: PersonRow[], next?: string, total: number }`. PersonRow:
  `{ id, name, role, roles, adminAreas, active, scimManaged, linked, groups?: string[] }`. Search by name or user id,
  case-insensitive; keyset paging ordered by lower(name), id; `limit` 1 to 100, default 50. Never decrypts content and
  never lists apps (`kind: 'api'`). SQL over `records` with an expression index (migration 0020).
- `GET /api/v1/admin/people/:userId`: the person, teams and primary team, budget cap and spend this period, paired
  devices, delegations, and the last 20 administration events about them.
- `POST /api/v1/admin/people/bulk` `{ action, userIds (1 to 200), ...params, reason, password|proof }` with one fresh
  confirmation. Actions: `deactivate`, `reactivate`, `set-duties` `{ roles }`, `add-to-team` / `remove-from-team`
  `{ teamId }`. Answers `{ results: [{ id, ok, error? }] }`; each person is changed with the existing single-person
  rules and events, plus one `admin.bulk-change` event naming the action, count and reason.
- Web: People page with search, filters, paged table, row selection and bulk bar; a person detail view (base role,
  duty roles, administration areas for full admins via the area endpoint, teams, budget, devices and delegations with
  revoke, recent changes); adding a person from another workspace stays possible.

## Workstream B: overview, activity and console shell (owner files)

Owns `apps/server/src/admin-overview.ts`, `apps/server/src/admin-activity.ts` (+ helpers),
`apps/web/src/console/home/**`, `apps/web/src/console/activity/**`, `AdminConsole.tsx`, `ConsoleSearch.tsx`,
`console.css`, `tests/admin-overview.test.ts`, `tests/admin-activity.test.ts`.

- `GET /api/v1/admin/overview` (any administrator or duty holder; filtered to the caller's pages):
  `{ counts: {...}, attention: [{ id, severity: 'action'|'info', title, detail, page }], status: { [pageId]: string } }`.
  Attention items: audit review overdue, budget at 80 % or used up, uncertain budget reservations, uncertain email
  deliveries, use cases or model revisions awaiting a decision, API keys expiring within 7 days, email not set up.
  `status` is a short label per page for the sidebar (for example `On`, `Off`, `3 waiting`, `Not set up`).
- `GET /api/v1/admin/activity?cursor=&limit=&type=&actor=&from=&to=` (area `security`): administration events from the
  Trail, newest first, keyset by seq, from an allowlist of event types. Each item `{ seq, at, actorId, actorName,
  type, summary, target?, reason? }`. The summary is built server-side from allowlisted fields only; never chat or
  document content.
- Web: Home page (attention list with links to pages, counts); Admin activity page (filters, paging); sidebar status
  labels; account menu in the top bar (name, sign out on the web, back to Pin); top-bar search also finds people
  through workstream A's `GET /admin/people?query=&limit=5` when the caller holds `people`; group names visible on
  narrow screens.

## Workstream C: plain language and page layout (owner files)

Owns the copy fields (`summary`, `keywords`) in `catalog.ts`, `apps/web/src/console/policy/**`,
`apps/web/src/console/labels.ts`, `WorkspacePolicy.tsx` (may be replaced), `ApiKeys.tsx`, `PrivateChatPolicy.tsx`,
the privacy panels (`privacy/**`), `GovernanceAdmin.tsx`, `UsecaseRegister.tsx` and the other existing panels'
wording and empty states. Never changes server authority.

- Plain labels with the technical name second (tool ids, API scopes, statuses, provenance kinds, delivery states).
- A "when you need this" line on pages where it is not obvious (Provisioning, MCP, Email, Tools, API keys).
- Empty states that say what to do next. Disabled save buttons say what is missing.
- Split Workspace policy into Model access, Tools & destinations and Private chat. The server keeps one versioned
  policy: each page loads the latest version and saves it whole with only its own fields changed; a version clash
  (409) asks to reload.
- API keys: list keys with expiry and revoke on the same page as creating them.
- Privacy: compact table for detectors; nothing outside the layout lanes.
- Use cases: register with status filter and search; the proposal form opens from a button.

## Workstream D: groups and role mapping (owner files)

Owns `apps/server/src/groups.ts` (+ helpers), the group record schema in `packages/core/lib/records/`,
`deploy/migrations/0021_*.sql`, SCIM Groups in `scim-*.ts` (new code, existing user provisioning unchanged),
`apps/web/src/console/groups/**`, `tests/groups.test.ts`, `tests/scim-groups.test.ts`.

- Group record `{ id, name, source: 'scim'|'manual', externalId?, members: string[], grants: { roles?: Duty[],
  adminAreas?: AdminArea[] } }`.
- SCIM `/scim/v2/Groups` (create, read, list, replace, patch members, delete) with the existing SCIM token.
- Effective authority = the user's own `roles`/`adminAreas` plus every grant of the groups they belong to, resolved by
  the server when it builds the actor (one indexed query; migration 0021). Directory views show direct and group
  grants separately.
- Rules: a group never grants the full administrator role; granting areas through a group, or changing members of a
  group that grants areas, needs a full administrator; duties follow the existing separation rules (no privacy or
  legal duty for full administrators). Events `group.created`, `group.changed`, `group.members-changed`,
  `group.deleted`.
- Web: Groups page with list, members (paged), grants editor.

Deferred, with trigger: settings that differ per group (policy overrides), until a customer needs different model or
tool rules for parts of one workspace; separate workspaces cover that today.
