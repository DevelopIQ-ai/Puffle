# security policy

## reporting a vulnerability

Email security@puffle.ai with a description, the affected code or endpoint,
and steps to reproduce. Do not open a public issue for anything that could
expose customer data. We reply within three business days and keep you
informed until the issue is fixed.

## scope

This repository and the self-host image built from it. Provider accounts a
deployment brings itself (postgres, openai, slack, smtp) are out of scope;
report those to the provider.

## what we treat as a vulnerability

- any path where one organization can read or write another organization's
  data, or where `org_id` comes from a model argument or unverified header
- secrets reaching the model, the sandbox, memory, receipts, checkpoints or
  logs
- authentication or session bypass in the console or the `/eve/v1/*` runtime
- prompt injection that escalates tool permissions past what the workspace
  granted
