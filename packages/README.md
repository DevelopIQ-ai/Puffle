# packages

Retained `@puffle/*` libraries used by the eve app at the repository root.

```
memory -> postgres
```

- `memory` (`@puffle/memory`): markdown memory in postgres plus a derived
  full-text index. The documents are the memory; the index is disposable. The
  eve app instantiates one store per org, keyed by `org_id`, mounts the org
  and caller packages for each turn, and injects their `index.md` files. It also owns the app's
  own postgres pool, so console chats, receipts, and inbound dedup share it.

`storage` (`@puffle/storage`), the older sqlite layer, was removed because
nothing the eve app deploys used it; it is recoverable from git history.

Rules:

- packages never import app code (`agent/`), only each other downward.
- public APIs keep docs and tests.

The pre-eve durable spine (`conversations`, `tasks`, `task-registry`,
`scheduler`, `automations`, `repair-ledger`, `auth`) was removed in the
pure-eve hardcut and is recoverable from git history; eve now owns sessions,
turns, retries, and scheduling.
