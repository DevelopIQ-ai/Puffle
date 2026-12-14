# automation agents

each automation is a persistent agent: one durable eve session per automation that
wakes on every trigger, keeps its own history and memory, and records each
occurrence as a run in the durable ledger.

## invoking an agent by name

deliveries show a handle derived from the saved name, such as
`@customer-feedback-agent`. The full display name also works:
`@Customer Feedback Agent, show yesterday's report`.

Slack reports and file shares use the automation's name as the message sender
and a vibrant first-party avatar selected from a fixed palette by immutable
automation ID. Renaming the agent keeps its avatar. This needs
`chat:write.customize` on the existing Slack installation, not another app per
agent. The display identity does not create a native Slack mention target.

Human replies in a report thread can invoke the same agent without typing its
handle. Native Slack resolves these against delivered receipts, then rechecks
the current enabled definition and destination before queuing a run. File-share
roots use file IDs read from the verified bot's original message. An explicit
agent handle takes precedence; unrelated threads and ambiguous destinations do
not select an agent. Plain-text handles and replies require Slack's ordinary
message-event subscriptions and channel membership, not just `app_mention`.

the shared resolver in `../lib/automation-agent-mentions.ts` matches enabled
definitions within the verified organization and asks the registered destination
adapter to match the current conversation. Duplicate names, colliding handles,
and overlapping destinations are rejected. The admitted run keeps the owner's
authorization, instructions, memory, lease and execution receipts, resumes
`automation:<id>`, and snapshots only the invoking destination. Slack replies
return to the invoking thread. The saved destination plan stays unchanged.

native Slack's signed message boundary calls the resolver before ordinary
Puffle routing. Other verified inbound connectors can call
`POST /eve/v1/automations/mentions` with the existing gateway bearer credential
and `x-puffle-org` service authentication. They must verify their provider's
signature, current conversation and human sender before forwarding an event:

```json
{
  "conversation": {
    "type": "email",
    "version": 1,
    "config": { "target": "reports@example.com" }
  },
  "message": "@Customer Feedback Agent, show yesterday's report",
  "deliveryId": "provider-message-id",
  "speakerId": "verified-provider-sender"
}
```

the route accepts no organization or automation ID from the body. Gateway auth
must be enabled for this service path. Responses are `202` with a durable run ID,
`404` for no eligible match, or `409` for an ambiguous mention. Provider retries
reuse the run. Execution and delivery use the existing schedule dispatcher.
Email matching is adapter-owned; its inbound connector must forward
verified events to this route. A new provider implements `replyDestination` on
its delivery adapter and forwards its versioned conversation config without
changing the shared resolver.

## result destinations

every run keeps its result in the agent's history in Puffle. Requests such as
"send to Puffle", "keep it here", or equivalent wording select that history
without an external destination or another destination question. Slack and
email are the supported external delivery adapters.

## layout

- `session.ts`: the agent's identity: session address (`automation:<id>`),
  per-run auth principal, channel state, trigger-message composition, and turn
  activation (`activateAutomationDefinitionTurn` rehydrates state from the run
  row so each delivery lands on the right job).
- `run.ts`: how a turn starts: `startAutomationDefinitionRun` sends the trigger
  message into the agent's session, exposes it to the console, and opens the
  heartbeat. `automationRunChatSequence` keeps the console chat ordered by
  `(run createdAt, repair attempt)`.
- `lifecycle.ts`: how a turn ends: projects session and turn events
  (completion, failure, delivery results) onto ledger mutations.
  turn-scoped events are gated to the active run so a stale event cannot settle
  another job's turn.
- `ledger.ts`: every ledger call in one place: all `withActiveTenant`-wrapped
  mutations on the `automation_definition_*` tables.

## the contract

- the session keeps every run, but a scheduled or webhook run's model sees
  only its own turn (including earlier attempts of the same run) plus a
  record of eve's compaction summary, the final replies of the last few runs
  and people's recent requests, whether they were mentions or plain messages
  in the agent's conversation (`../lib/automation-history-window.ts`). Mentions and browser recovery see
  the whole history. Without this window every run re-sent all earlier runs
  until compaction.
- runs serialize per automation: `claimQueuedAutomationDefinitionRun` only
  claims a run when no sibling run of the same automation is `running`.
- the run row is the source of truth for what a turn owns; session state is a
  cache of the latest delivered run and is rebuilt from the row on each turn.
- ordinary tool errors stay in the current model turn. The model inspects the
  result, corrects the operation and continues independent authorized work.
- an uncertain write fences repeating that operation, not the agent. Keep its
  durable receipt, inspect the destination, and report unresolved work honestly.
  A different argument hash alone does not prove that another create is independent.
- failed attempts do not pause an enabled agent or change its schedule. User
  controls, permissions and funding still govern what it may execute.
- infrastructure recovery can resume a lost worker with bounded retries and
  retained receipts. Exhaustion ends that attempt without disabling the next run.
