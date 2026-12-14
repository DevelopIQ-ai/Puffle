<p align="center">
  <img src="assets/banner.png" alt="Puffle Agent" width="100%">
</p>

# puffle

<p align="center">
  <a href="https://puffle.ai">puffle.ai</a> | <a href="#quick-start">quick start</a> | <a href="LICENSE">license</a>
</p>

Puffle is a multiplayer autonomous agent for your company. Your team works with Puffle in a shared workspace in the browser. It remembers what it learns, and it works on a computer of its own.

This repository is the self-host edition of Puffle: one workspace, local accounts and persistent files, run with Docker Compose. It is released under the Functional Source License, version 1.1, with an Apache 2.0 future license (FSL-1.1-ALv2, see `LICENSE`). You may use, modify, self-host and redistribute it for any purpose except offering a competing commercial product or service; two years after each version is published, that version is also available under Apache 2.0. Vendored code under `vendor/` keeps its upstream license.

The license covers the code only. "Puffle" and the mascot are Puffle's trademarks and are not licensed for use in another deployment's name or branding.

## quick start

You need Docker with Compose and an OpenAI API key.

```sh
cp .env.example .env
# Set a different random value for each, and put them in .env:
openssl rand -hex 32      # PUFFLE_SETUP_TOKEN
openssl rand -base64 32   # PUFFLE_AUTH_SECRET
# Set OPENAI_API_KEY in .env.
docker compose up -d
open http://localhost:2000
```

Open `/self-host/setup` and create the first account with the setup token. That account owns the workspace and can invite the rest of the team.

`docker compose up -d` pulls the published image for amd64 or arm64 and runs it in the background; `docker compose logs -f eve` follows its output. With the default `latest` tag, `docker compose up` may download a newer image and upgrade the app. To upgrade only when you choose, set `PUFFLE_VERSION` in `.env` to a release. To upgrade, change it, then run `docker compose pull && docker compose up -d`. To run local changes instead, `docker compose up --build` builds this checkout.

## what runs

- **the console and the agent** run in one container, with Postgres 17 beside it. The container creates its databases on first start.
- **the computer.** Each chat gets a lightweight shell in the container that runs one command at a time.
- **the embedded executor** runs code and connects plugins. Its runner is included and started for you. Set both `PUFFLE_EXECUTOR_RUNNER_URL` and `PUFFLE_EXECUTOR_RUNNER_TOKEN` only to use an external runner instead.
- **the model.** Chat uses OpenAI directly under `OPENAI_API_KEY`. Without it, chats fail with `model_unavailable`. A member can also link their own Codex account or provider key.
- **no billing.** There are no plans, credits or checkout, and no billing keys to set.

## your data

Accounts, chats, connector configuration and deployment keys live in the Postgres volume. Uploaded files and runner storage live in the `puffle-files` volume, mounted at `/var/lib/puffle`, and each chat's computer files live in the `puffle-computers` volume. `docker compose down` then `up` keeps all three volumes; `docker compose down -v` permanently deletes them. Back up all three volumes, and keep `PUFFLE_AUTH_SECRET` and any `PUFFLE_CONFIG_KEY` you set stable across restarts.

## settings

All settings go in `.env`; `.env.example` lists them.

- **remote access.** The console listens on loopback by default. Configure HTTPS and `PUFFLE_PUBLIC_URL` before exposing it; `PUFFLE_BIND_ADDRESS=0.0.0.0` changes the binding.
- **support links.** `NEXT_PUBLIC_PUFFLE_SUPPORT_EMAIL` sends the console's help links to your own inbox. Restart with `docker compose up -d` to apply it.
- **account email.** `PUFFLE_AUTH_SMTP_URL` and `PUFFLE_AUTH_EMAIL_FROM` let members prove their email address. Login works without them, but matching an account to Slack needs a verified email.
- **slack.** Register your own Slack app with redirect URL `<your host>/api/slack/callback` and events URL `<your host>/eve/v1/slack`, then set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_SIGNING_SECRET`.

Secrets are read from the environment at runtime. Never commit `.env`.

## security

See `SECURITY.md` to report a vulnerability.
