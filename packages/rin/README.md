# @niwa-labs/niwa-rin

Rin, an agent living inside niwa between the owner's main assistant and a
companion. Her centre is character and judgement: what matters to the owner,
when to stay quiet, when to insist, and what his corrections teach her.
Memory, commitments and delegation are her tools; this package also holds her
cockpit page.

## Composing her

Rin is the agent `agent:rin` of `@niwa-labs/niwa/agent`. `rin()` returns the
plugins a host installs after the agents module: a memory, commitments,
delegate answering for `agent:rin`, and Rin herself.

```ts
import { defaultComposition, telegram } from "@niwa-labs/niwa";
import { RIN_AGENT, addressingOf, rin } from "@niwa-labs/niwa-rin";

const surface = telegram({ token, owner, speaksFor: "owner", agent: RIN_AGENT });
const base = defaultComposition({
  home,
  harnesses,
  bind: (fallback) => surface.bind(fallback),
  // Rin is the agent `niwa agent attach` attaches to when it names none.
  agents: { default: RIN_AGENT, roles: { assistant: "claude" } },
});

export default [
  ...base,
  surface,
  ...rin({ bind: surface.bind(addressingOf(base)), role: "assistant", telegram: true, quietHours: { from: "23:00", to: "08:00" } }),
];
```

Rin needs addressing, timers, the workflow and agents modules, messages, and requests. `addressingOf(plugins)` supplies the binding from sessions and agents. Each day Rin consolidates her memory when the configured quiet period ends.

The Cockpit conversation works on a local host. To configure Telegram, set `telegram: true` in Rin and `agent: RIN_AGENT` in the Telegram plugin. Rin then requires `telegram.send` at host startup. Use `say` to configure another action for proactive messages. With neither configured, Rin can hold a message for the owner's next contact.

## Character

Her character has three layers that change by different rules:

| Layer | What | Who changes it |
|---|---|---|
| Core | Who she is, her values and voice, the ceiling on warmth, no flattery, how she mends things after a mistake | The owner only: `CORE` in this package, with a version a test pins to its words |
| Charter | How the owner wants her to act: what matters to him, when to stay quiet, when to insist | The owner confirms rules. In auto mode Rin can learn communication preferences from his feedback. |
| State | What is in progress, promised or unanswered | She keeps it, in her memory, commitments and attention |

The core is the constant section of her prompt, how she works the stable one.
Her sessions use only niwa's tools, through her hands (`HANDS`).

## Attention

Everything that happens reaches her inbox as a fact: a task's outcome, a
digest of a session attached to her, a promise falling due, and the occasions
of her attention — what someone tells her with `rin.notice`, an agent she
leads that cannot be reached, a workflow run she started that ended, an open
case reaching its deadline, or a scheduled reminder firing. For each
she decides with `rin.attend`: stay silent, keep a note, tell the owner at his
next contact, tell him now, or insist.

- An occasion is known by its key: while it holds, a repeat is counted on it
  and does not reach her again. When it stops holding (`ends: true`), what
  she held about it is dropped.
- Each occasion she is told comes with what she weighs: whether he works
  now in an attached session, his quiet hours, the safety ceiling, and her
  charter. `rin.context` reads the same.
- What she says now goes out through the action of `say`, called by the
  plugin. During his quiet hours it waits for their end; past the safety
  ceiling (twelve in any 24 hours by default, `ceiling`) or when it surely
  did not reach him (the action failed saying nothing was sent: `NotSent`), it
  waits for his next contact. A send that may have gone is not sent again: it
  is kept as unsure, counts as told, and she is told it may not have reached him.
- What waits for his next contact is in her briefing, and is brought up when
  he writes to her or attaches a session.
- What only waits was not told yet: a new decision about it takes the place of
  the one that waits, so one thing is one message. What was sent or brought
  up counts as told; saying it again is insisting, and insisting names a rule
  of her charter that the owner confirmed.
- She decides about a fact that is no occasion by its turn id, which
  `rin.inbox` lists.

## Open cases

Rin and the owner can record a matter to watch with `rin.case.track`. Give
it a `subject`, the reply or event `expected`, and a `due` time in Unix
milliseconds. Use the returned case ID with `rin.case.close` to settle it
quietly when the result arrives elsewhere. `rin.case.list` and the briefing
show open cases in deadline order.

For automatic closure, give `signal: { kind: "request-answered", request }`
with the Niwa request ID, or `signal: { kind: "agent-replied", agent, turn }`
with the agent and its turn ID. The matching journal record closes the case
even if the answer was already recorded. Answers that cancel a request leave
the case open. For other results, close the case explicitly when it is settled.

At the deadline an open case produces one occasion. Rin decides with
`rin.attend`, including whether to speak at all. Quiet hours, the safety
ceiling and ordinary notification deduplication apply. Closing a case
settles its timer and drops any reminder still waiting for delivery.
The journal preserves the deadline and closure across host restarts.

## Scheduled reminders

Rin has access to Niwa's dynamic timer actions (`timer.create`, `timer.list`,
`timer.get`, `timer.update`, `timer.pause`, `timer.resume` and `timer.remove`)
to schedule standalone one-shot (`at`) or recurring (`every`, `daily`, `cron`)
reminders with payload `{ kind: "rin.reminder", text }`.

When a reminder timer created by Rin, the owner or the host fires, the plugin
verifies timer owner provenance and routes it as a reminder occasion for
`rin.attend`. The occasion key includes the firing's due timestamp so each
recurring firing wakes Rin while journal replays stay idempotent. Quiet hours
and the safety ceiling apply as with any other occasion.

## Corrections and the charter

A correction is `rin.corrected { about, what }`. The owner writes one with
`rin.correct`, Rin from his own words (with the id of the record that holds
them), and the plugin from what he does: changes, takes back or erases a
note of hers, cancels a promise or revokes a decision of hers, turns down or
leaves unanswered a question of hers, or waves away what she told him
(`rin.attention.dismiss`).

Two corrections about one topic (`ruleAfter`) prompt Rin to look for a
pattern. Set `charterMode` in the host's `rin()` configuration.

```ts
...rin({ bind: addressingOf(base), role: "assistant", charterMode: "auto" })
```

- `ask` is the default. Rin proposes a rule with `rin.charter.propose`.
  An owner-only answer approves it. A rule the owner writes directly
  takes effect at once.
- `auto` also lets Rin call `rin.charter.learn` for a communication
  preference. Choose a supported behavior such as `concise`, `no-humor`
  or `next-contact` for routine updates, and provide the topic and correction
  IDs. Use `basis: "explicit"` for a clear statement in the owner's own
  words and `basis: "pattern"` for at least two independent records of
  feedback (`ruleAfter` can raise the threshold). A message and the inbox
  turn that carries it count as one source.

`rin.charter` shows the preference with Rin as its author and links each
correction to its evidence in the journal. There is one active learned
preference per topic. Repeating the same preference returns the existing
rule. The owner can withdraw it with `rin.charter.retire` or from her
Cockpit charter. Retired preferences stay in the history and the same
source cannot reintroduce them. Active preferences survive restart. Switching
to `ask` stops new learning and an outstanding approval still waits for the
owner's answer in either mode.

Owner-confirmed rules take precedence over learned preferences. Insisting
requires an owner-confirmed rule. Approvals for promises on the owner's
behalf, grants and module installation follow their existing policies.

## Leading the work

She starts tasks reporting to `agent:rin` and their outcomes come back to her
as facts; she makes agents with `agent.create` and gives them work.

- Her own promises she makes herself. A promise on the owner's behalf, or one
  that sets him a deadline, exists only when he worded it or confirmed the
  deadline she proposed; every promise is a card he can cancel.
- Another agent gets from her memory the conclusion it needs and where it
  holds, never her notes. Notes about the owner leave only with his answer;
  facts about a project go to the agents of that project.

## Module installation

`selfEdit` controls installation of modules in the `rin/` group through `rin.self.install`.

- `off` is the default and disables proposals.
- `ask` requires a new owner decision for each installation. The request shows the module path, SHA-256 and Rin's reason.
- `free` lets Rin install the proposed module directly.

The journal keeps each proposal, claim and outcome. The owner can uninstall a current version from the Rin page. The selected SHA-256 identifies the version to remove.

## Cockpit

`@niwa-labs/niwa-rin/cockpit` is her page at `/rin`: the conversation with her (his
messages with where each stands, and what she wrote to him), writing to her, what she holds
and told, her charter, her promises, the top of her memory and the agents she
leads. The owner can see and close open cases on the page. A home tile shows
what waits for the owner.

## Optional personal initiative

Pass the following fixture configuration as the initiative option of rin().
The composition installs the plugin once, after Rin declares the case records.
The previous composition stays unchanged when the option is absent.

```ts
const initiative = {
  owner: "fixture-alice",
  caseReview: { subject: "Release follow-up", enabled: () => true },
};
```

Only an exact owner-created case subject and matching owner commitment to Rin
participate. The projection uses fixed labels and opaque IDs. The second case
proposes tracking future closures. The owner can inspect initiative.view and
confirm with initiative.decide({rule,allow:true}). An authorized subsequent
case gets one closure duty. Its receipt is the original rin.case.closed record
ID. Case timers and quiet hours stay with Rin. Initiative attention opens and
ends one occasion, using the normal decision and delivery path. Do not copy
a remote assignment into a second case.

For optional remote delegation use a stateless remote MCP endpoint
and the owner's token from trusted host configuration.

```ts
import { personalInitiative, remoteDutyHttp } from "@niwa-labs/niwa-rin";

const tools = { submit: "duty_submit", get: "duty_get" } as const;

const plugin = personalInitiative(bind, {
  owner,
  remote: {
    tools,
    call: remoteDutyHttp({ url: "https://remote.example.org/mcp", token: readOwnerToken, tools }),
    authorized: isExplicitAssignmentForThisOwnerAndEndpoint,
  },
});
```

Supply a token reader returning the raw token per call, explicit remote tool
names for `submit` and `get`, and a policy checking the exact assignment and
destination before every submit or poll. Keep all of them outside model inputs.
The adapter sends one JSON-RPC POST, rejects redirects, bounds responses to
64 KiB and limits HTTP to 15 seconds. Only loopback IPs can use plain HTTP.
Hosts with a user-bound MCP client can supply their own
`remote.call(tool, args, signal)` instead.

`initiative.delegate` sends only `key`, `subject`, `expected` and optional
`dueAt`. The remote host executes the work. `initiative.refresh` and timer
polls read the same key. The adapter verifies the returned terms and requires
proof of completion. Unknown results remain visible for reconciliation,
including after a restart. Neither a repeated delegate nor a timeout sends
another submit. Revoking the assignment stops further transport calls. No live
client is configured here.

Run `bun test packages/rin/test/initiative.test.ts packages/rin/test/remote-mcp.test.ts`
to exercise the isolated host and fixture transport.

An optional initiative.observer accepts the shared Observer contract. Use
sessionObserver from @niwa-labs/niwa-initiative with a restricted Niwa client
and isolated native structured-output harness as described in its README.
Rin further restricts every source to the configured owner and checks the
caseReview switch again. The built-in mapper passes opaque identifiers
and fixed descriptions only. To support broader reasoning supply explicit
additional sources with bounded evidence selected by the owner. Never feed
a whole inbox or transcript. Omit the observer to make no model calls.

### Personal development and generated Apps

`fullPersonalInitiative` enables duty tracking, attention, observation and
reflection together. Pass its return value to `rin({ bind, role, initiative })`.
The helper needs a real structured-output harness and a host-owned client
restricted to isolated sessions. Install the development plugin separately.
The host provides its own identity checks and service clients in this example.

```ts
import { actionName } from "@niwa-labs/niwa/core";
import { fullPersonalInitiative } from "@niwa-labs/niwa-rin";

const initiative = fullPersonalInitiative({
  owner: localOwnerId,
  development: {
    authorize: (principal) => principal.kind === "owner",
    verify: ({ run, receipt, record }) => proofStore.matches(run, receipt, record),
  },
  session: {
    harness: observerHarness,
    cwd: isolatedDirectory,
    call: (name, input) => sessionClient.call(actionName(name), input),
  },
  generation: {
    authorize: (scope, request) =>
      scope.user === localOwnerId && approvedAssignments.matches(request),
    apps: (_, name, input) => appsService.call(actionName(name), input),
    approve: (_, input) => ownerService.call(actionName("app.approve"), input),
  },
});
```

The development policy receives the authenticated launch principal and run
ID. To follow another assistant, authorize its exact session identity here.
Rin checks the host-issued `dev.accepted` admission, the exact launch
operation, the registered `dev/start` built-in, version, contract and requesting
principal in the journal. Launching the same built-in directly or copying its
label and arguments cannot enroll an unrelated run.
These checks apply again on read and before a model scan. The model sees
only fixed descriptions and run IDs. No task body, directory, direct message
or transcript enters this feed. A custom source needs an explicit
`observation.authorize` policy.

Each authorized run has one `dev:<run>` duty. The original process executes
the work. A structured done result with an executor receipt closes the duty
quietly and preserves the finishing journal record ID. The optional
`development.verify` hook checks that reference against an additional proof
store. Failure, blockage or missing proof opens one normal Rin occasion.
Cancellation closes quietly. No case or task is copied. Manual submit and
check actions cannot overwrite the tracked result. Use `initiative.view` or
`initiative.get` to inspect it.

Generation is optional. The shared generator receives the authorized brief
and field descriptions in a separate tool-free session. Its built-in sources
are scoped deliveries and findings. Keep the Apps service and owner approval
client outside that session. Omit `generation.approve` to reserve permission
changes for the owner's Apps client.

For a private report, Rin can read `initiative.report({ key, digest })`
while the report is a draft and reply directly to its owner. No publication
is needed. An approved active release uses `initiative.dataset({ id, digest })`.
Both reads recheck the host's data access policy.

After inspecting `initiative.preview`, Rin calls `rin.initiative.request` with
the exact action and input. For example, the input for a draft release is
`{ action: "initiative.review", input: { key, digest, allow: true } }`.
The owner answers the resulting owner-only request. Rin can then call that
action with those same arguments. Permission approval uses
`initiative.approve` with a version and decision. A rollback uses
`initiative.restore` with the current version. Each requires its own owner
decision. A changed version, opposite decision or unrelated request cannot
reuse consent. A host should grant Rin no direct Apps write or approval
actions.

The development and consent tests use temporary homes and a fake model.
A composition that includes Apps can run the cross-package acceptance check
by passing a fresh `apps()` plugin to `acceptPersonalGeneration` in
`test/accept-generation.ts`. It publishes two private fixture versions in a
temporary home, checks approval and revocation, then verifies rollback.
