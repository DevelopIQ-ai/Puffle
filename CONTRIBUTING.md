# contributing

Thanks for looking at puffle. Small, focused pull requests are welcome. Be kind:
`CODE_OF_CONDUCT.md` applies everywhere this project talks.

## before you start

`README.md` covers how to run puffle and how it is put together. The rules
that are easy to break: every piece of state is scoped to a workspace,
environment variables use the `PUFFLE_` prefix, and secrets never reach the
model, the computer or memory.

## setup

Node 24. To run the app from a checkout, follow the quick start in
`README.md`. To build and typecheck your changes:

```sh
npm ci                       # at the repo root
npm ci --prefix console
npm run build:memory         # typecheck reads @puffle/memory from its build
npm run typecheck
CONTROL_PLANE_POSTGRES_URL=postgres://build:build@localhost/build npm run build
```

The build only checks that `CONTROL_PLANE_POSTGRES_URL` is set and never
connects, so any postgres url works there, the same as in the image build.

`docker compose up --build` builds and runs your local changes the same way the
published image does.

## pull requests

- Branch from `main`; every change lands through a pull request.
- The title follows conventional commits (`feat:`, `fix:`, `docs:` ...).
- Say what changed and why, and include a screenshot or transcript for
  anything a user can see.
- No em dashes in files, and lowercase prose in markdown headings.

## reporting problems

Bugs and feature requests go in GitHub issues. Security problems go to the
address in `SECURITY.md`, never a public issue.
