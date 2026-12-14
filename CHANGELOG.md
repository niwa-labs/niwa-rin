# Changelog

## Unreleased

- Migrate `@niwa-labs/rin` off legacy `src/cockpit/` and
  `@niwa-labs/cockpit-sdk` to server-side `SURFACE_SOURCE` and `GLANCE_SLICE`
  exports (`rin.attention`, `rin.inbox`, `rin.cases`, `rin.proposals` with
  canonical `request:<id>` deduplication, and `rin.quiet`) and trusted
  `@niwa-labs/ui` studio screens (`rin.now`, `rin.attention`, `rin.inbox`
  with bottom-composer owner conversation and undecided inbox turns,
  `rin.cases` with inline case tracking, and `rin.charter` with Rules,
  Corrections, Self-Edits, and About tabs).
- Add a standalone `Rin Now` Niwa App example under
  `packages/rin/examples/rin-now/` (with visual cards, timeline, inline
  session messaging, and response-fingerprint stale-banner suppression) and
  carry safe text guards and internal `point`/`session` link filtering into
  the trusted `rin.now` studio screen.
- Add an optional, zero-dependency Continuity consumer adapter
  (`RinOptions.continuity`) exposing owner-only `rin.now` and its alias
  `rin.overview` (returning merged personal attention, cases, and
  commitments alongside the Continuity board, or `personal-only` on timeout
  or unavailability), coalesced `rin.now.changed` invalidation, bounded
  Continuity context in `rin.briefing`, safe note-only default signal
  bridging with promise deduplication and pre-send verification, and nine
  read-only `continuity.*` action grants (`overview`,
  `workstream.{list,get}`, `changes.list`, `evidence.get`,
  `capsule.{list,get}`, `trigger.list`, `signal.list`).
- Grant Rin read-only access to local session listings and history
  (`session.list`, `session.get`, `session.running`, `history.list`,
  `history.search`, `history.read`, alongside existing `session.read` and
  `session.search`, keeping session-control mutations excluded) and add an
  operational instruction in `workText()` to use feminine grammatical gender
  (she/her) in gendered languages.
- Sync `scripts/check-boundaries.ts` and workspace overrides with
  `@niwa-labs/cass`, `@niwa-labs/continuity`, `@niwa-labs/swarm`,
  `@niwa-labs/client/lite`, `@niwa-labs/surface`, `@niwa-labs/ui`,
  `@niwa-labs/adapters`, and `@niwa-labs/tui`, removing
  `@niwa-labs/cockpit-sdk`.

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
