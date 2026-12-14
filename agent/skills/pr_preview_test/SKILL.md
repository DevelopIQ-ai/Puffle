---
description: Test a connected GitHub pull request against its Preview deployment with browser evidence, and optionally repair it.
---

# pr preview test

Load this skill when someone asks to test, QA, or check a GitHub pull request or
its Preview, gives a PR link with acceptance criteria, or asks whether a Preview
works. It also applies to a PR Puffle just raised when the person asks for proof.

The whole procedure below is required. Skipping the commit resolution or the
final head recheck makes the receipt untrustworthy, so do not shorten it.

## step 1: resolve the pull request and its head commit

Accept only a GitHub pull request URL. Parse owner, repository, and PR number.
Find the PR and its current head SHA through `run`: search the connected catalog
(`run` with `query`, then the exact `connection` and `tool` it returns) for a
GitHub operation that reads pull requests, such as a PR list or PR get. If the
workspace has more than one GitHub connection, pick the one whose account can
see the named repository; never resolve a repository by name alone across two
installations. If no connection reaches the repository, report `access_denied`
and stop. Do not probe another tenant or account.

A PR Puffle raised in this conversation still gets this read: never trust a
remembered SHA.

`run` call shape: prefer the fixed-operation form with the exact arguments the
catalog contract declares. When a fixed operation rejects arguments its own
contract describes, the same call through `run` code mode can succeed, so try
that before giving up on the operation.

## step 2: find the preview for that exact commit

Use `run` to look for a deployment bound to the head SHA, in this order:

1. A GitHub deployment or commit status read, when the connected GitHub catalog
   exposes one. Only a successful deployment whose recorded SHA equals the live
   PR head counts.
2. A connected preview provider, such as the workspace Vercel connection:
   list its deployments filtered by commit SHA and take the READY one that
   matches the head. A provider deployment counts only when the provider
   metadata binds it to that SHA.
3. Nothing else. A PR comment, a chat message, or a page redirect is not
   deployment proof.

Report `building` while the matching deployment is still in progress, `failed`
when it errored (include the check or job link the connector returned, never an
unrelated URL), and `missing` when nothing binds to the head SHA. Report
`capability_missing` only when no connected catalog can bind a deployment to
the head SHA at all (GitHub deployment or status reads absent, and no usable
preview provider), and continue with a URL the person supplies. A supplied
URL is marked `commit_unverified`: it may be tested, but the receipt must never
claim an exact-head pass on it.

When a resolver call is blocked by policy or permissions, report it and move
to the next listed route; calling the same blocked operation again through a
different `run` mode is the same path, not a new one. A transient failure is
different: a rate limit, timeout, or 5xx can clear, so retry the call with a
short `sleep`, at most twice, before moving on. Rechecking a blocked call
once, on a later user turn, is reasonable because workspace permissions can
change.

While a deployment is building, wait with `sleep` in bounded rounds (for example
90 seconds at a time, about 20 minutes overall) and re-read the PR head before
declaring the preview ready; a head that moved during the wait makes the result
`stale` for the old SHA.

## step 3: test in the verified browser

Load `browser_harness` before any `browser` call and follow it, including its
identity order and its sign-in and handoff rules: a named test identity first,
then an existing signed-in session, then the assigned test account. When the
site needs the person's own action, pause browser work and ask them to finish
sign-in in the Computer pane, then observe the page again. Never ask for or use
a password from chat. When the page demands a one-time verification code, ask
the person to send it and enter it yourself with `fill_input()` or `js()`.
Never echo the code back or store it.

A preview platform wall (a Vercel or similar deployment-protection or SSO page)
is not an automatic stop. Follow its normal sign-in path when that only needs
the deployment's own provider login or an existing signed-in session, and when
it needs a manual step, pause browser work and ask the person to complete it in
the Computer pane, then observe the page again. Report `blocked` only when
access still cannot be completed after those paths.

## step 4: check each criterion against fresh evidence

For every acceptance criterion, take a fresh browser observation and record one
of `passed`, `failed`, `blocked`, or `inconclusive` with the expected condition,
the observed value, and the final URL. A screenshot alone never establishes a
pass: it is supporting evidence, not the check. Capture one screenshot at each
meaningful final state. For asynchronous work, wait for the final state inside a
bounded timeout (`sleep`, then re-observe); if the result cannot be observed,
mark the criterion `inconclusive` and never infer success from a queued or
in-flight state. When a browser action or screenshot ends with an unknown
outcome, take a new read-only observation; never replay a possibly mutating
action.

## step 5: repair only when the person asked for it

Fix is allowed only when the person explicitly authorized repair in this
conversation, and only on a PR whose head branch lives in the same repository
the connection can write. A fork PR cannot be repaired: report it `blocked`.
Make the fix through the normal coding and pull-request flow on the existing
branch. Never force push, merge, or switch branches.

After each repair push, read the PR head again and require a new SHA. Wait for
the preview bound to the new SHA: a deployment URL is pinned to the build that
created it, so the previous URL never serves the new commit. Run discovery
again for the new SHA or ask the person for the new deployment URL; do not
poll the old one. Then rerun the failed criteria plus a small
set of previously passing ones. Attempt at most two repair cycles per test run.
A green local check or a push acknowledgement is not a browser pass. When repair
cannot be verified, end `failed`, `blocked`, or `stale`.

## step 6: recheck the head and report

Immediately before writing the receipt, read the PR head one more time. If it
changed since the criteria ran, label the result `stale` and never present the
older evidence as a pass on the new head.

The receipt names the PR, the tested commit, the deployment used, each criterion
with its outcome and evidence (including whether a screenshot exists), the test
identity or role used, every blocker, and every repair attempt. Never put
credentials, cookies, or private browser state in it.

## hard blockers to name plainly

- `missing` preview, `failed` preview build, or `capability_missing` GitHub
  reads.
- A preview platform auth wall or app login that still cannot be completed
  after the normal sign-in and handoff paths.
- A fork PR when repair was requested.
- No usable session computer or browser.
