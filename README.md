# Rin

Rin is an agent that runs inside the [Niwa host](https://github.com/niwa-labs/niwa).
She keeps track of commitments, open cases, scheduled reminders and open
decisions, weighs when to bring something to the owner's attention, and adapts
to corrections through an owner-approved charter. She can take work from the
owner, follow up on tasks and runs she started, and schedule one-shot or
recurring reminders through Niwa's dynamic timers. Her Cockpit page at `/rin`
brings together the conversation, attention, open cases, promises, memory and
charter.

Rin composes three packages from
[Niwa Plugins](https://github.com/niwa-labs/niwa-plugins). Memory keeps
notes and their sources, commitments tracks promises and deadlines, and
delegate lets the owner entrust a bounded decision to Rin. Niwa provides
the underlying agent identity, messages, requests, dynamic timers and
workflows. The plugin declares the `niwa-rin` agent skill so running
`niwa skill install` installs matching guidance automatically when Rin is
enabled.

Version 0.6.1 is the current release. The [changelog](CHANGELOG.md) lists every
version from the first.

## Install from npm

```sh
bun add @niwa-labs/niwa @niwa-labs/niwa-rin
```

In your `host.ts`, import `addressingOf` and `rin` from `@niwa-labs/niwa-rin`.
Bind a signed-in harness that supports Niwa-only tools and map the `assistant`
role to its installation ID. For example, register `piKind.bind({ id: "pi-local" })`
in the host's harness registry and add `agents: { roles: { assistant: "pi-local" } }`
to `defaultComposition`. The Codex adapter does not support this tool mode.

Collect the standard composition into `base` and export the combined
composition.

```ts
import { addressingOf, rin } from "@niwa-labs/niwa-rin";

export default [
  ...base,
  ...rin({ bind: addressingOf(base), role: "assistant" }),
];
```

Restart the host, open Cockpit and choose Rin. To make Rin the default for
`niwa agent attach`, also import `RIN_AGENT` and set `default: RIN_AGENT`
alongside `roles` in the standard composition's `agents` options.
The [package guide](packages/rin/README.md) explains how to set quiet hours,
configure optional Telegram delivery, use open cases and scheduled reminders,
and manage Rin's charter and module installation.

## Develop from source

Install Bun and run these commands. To develop against sibling `../niwa` and
`../plugins` checkouts before publishing, run `bun run dev:link` (and
`bun run dev:unlink` before committing).

```sh
git clone https://github.com/niwa-labs/niwa-rin.git rin
cd rin
bun install
bun run typecheck
bun test
bun run check:boundaries
```

## Releases

Tagging `v<version>` on `main` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which validates boundaries, types, tests, secret scanning, clean-room installation, publishes `@niwa-labs/niwa-rin` via GitHub Actions OIDC trusted publishing, and creates the GitHub Release from `CHANGELOG.md`.

## License

[MIT](LICENSE)
