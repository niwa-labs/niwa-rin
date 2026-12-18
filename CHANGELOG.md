# Changelog

## 0.7.1 — 2026-12-18

- Add a zero-dependency live-event bridge for optional `watch`, `triage`,
  and `swarm` records (`ProactiveDeliveryMode`, `ProactiveDeliveryPolicy`),
  defaulting optional event and Continuity delivery to `"next-contact"` so
  updates wait held until the owner's next contact with no unsolicited turns
  or quiet-hours sends.
- Surface active and interrupted Continuity workstreams in `rin.now`
  (`workstream` personal items), `rin.briefing`, and the Rin Now screen,
  reconcile stale workstream interruptions on restart and verified
  `continuity.view.changed` reads, filter nested child/subagent identifiers
  from anomalies and workstream views, and move Continuity timeouts onto the
  injected host clock.
- Add full-stack Rin and Continuity working-day, holdout-day, and opt-in
  hybrid timeline suites verifying real child subagent lineage, watch/triage
  anomalies, swarm outcomes and decisions, quiet hours, and idempotent hard
  restarts, and stabilize the Cockpit composition fixture with an unconfined
  test sandbox.
- Update dependencies to `@niwa-labs/niwa` `^0.10.8` and `@niwa-labs/niwa-*`
  `^0.7.2`.

## 0.7.0 — 2026-12-17

- Track authorized `dev/start` development runs in personal initiative,
  add `fullPersonalInitiative` and owner-confirmed personal app generation
  consent (`rin.initiative.request`), and update Rin's character prompt.
- Replace the hardcoded external delegation adapter with the generic
  host-configured remote MCP duty interface (`remoteDutyHttp`,
  `callRemoteDuty`, `RemoteDutyTools`, and `PersonalInitiative.remote`).
- Update dependencies to `@niwa-labs/niwa` `^0.10.6` and `@niwa-labs/niwa-*`
  `^0.7.0`.

## 0.6.1 — 2026-12-16

- Update workspace lockfile to `@niwa-labs/niwa` `0.10.2` and verify
  `@niwa-labs/niwa-rin` against the latest core release.

## 0.6.0 — 2026-12-16

- Rename the package to `@niwa-labs/niwa-rin`, migrate imports to
  `@niwa-labs/niwa/*` and `@niwa-labs/niwa-*` plugins with peer dependencies on
  `@niwa-labs/niwa` and `drizzle-orm`, and add GitHub Actions OIDC release
  verification and publishing.
- Add personal initiative integration and authenticated external duty transport
  on top of `@niwa-labs/niwa-initiative`.

## 0.5.0 — 2026-12-14

- Migrate `@niwa-labs/rin` off legacy `src/cockpit/` to surface slices
  (`rin.attention`, `rin.inbox`, `rin.cases`, `rin.proposals`, `rin.quiet`) and
  trusted `@niwa-labs/ui` studio screens, retaining the standalone `Rin Now`
  app example.
- Add an optional zero-dependency Continuity adapter (`rin.now`/`rin.overview`,
  briefing context, and safe signal bridging).
- Grant Rin read-only access to local session listings and history (no session
  control mutations) and set feminine grammatical gender in gendered languages.
- Sync workspace boundary checks and overrides with recent Niwa and plugin
  packages.

## 0.4.0 — 2026-12-12

- Expose Niwa's dynamic timer actions (`timer.create`, `timer.list`,
  `timer.get`, `timer.update`, `timer.pause`, `timer.resume`, `timer.remove`)
  to Rin for standalone one-shot and recurring reminders, verify timer owner
  provenance when routing `timer.fired` reminders as occasions, include the
  due timestamp in the occasion key so recurring firings wake Rin while
  replays stay idempotent, and label reminder occasions in the Rin Cockpit
  page.
- Sync the shared import-boundary graph with `@niwa-labs/apps` alongside
  Niwa `0.7.0` and Niwa Plugins `0.4.0`.

## 0.3.0 — 2026-12-10

- Compact Rin read actions with bounded pagination and internal action flags,
  request full detail in the Rin Cockpit view, and keep the history pager
  visible.
- Declare the `niwa-rin` companion skill on the Rin plugin for host-matched
  skill discovery.
- Sync the shared import-boundary graph with `@niwa-labs/harness-agy`.

## 0.2.0 — 2026-12-09

- Migrate Rin's state, queries, and handlers onto indexed Drizzle SQLite
  tables with atomic handler writes, reactive durable-cursor flows, atomic
  self-edit claims, and tighter internal handler guards, removing legacy
  journal folds.
- Share canonical action contracts with the Rin Cockpit UI and sync workspace
  overrides and boundaries with `@niwa-labs/kv` and new harness packages.

## 0.1.0 — 2026-11-22

- Initial release of `@niwa-labs/rin`: personal agent character core,
  owner-confirmed and auto-learned charter rules, quiet-hours and
  safety-ceiling attention routing, open case tracking with deadline
  occasions and automatic closure signals, memory/commitments/delegation
  composition, hash-pinned `rin/` module installation, and the Cockpit `/rin`
  surface.
