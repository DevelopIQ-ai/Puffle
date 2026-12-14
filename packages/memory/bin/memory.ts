#!/usr/bin/env node
import fs from "node:fs";
import { closeMemoryDb } from "../src/db";
import { closeControlPlaneDb, controlPlaneConfigured, getTenant, withTenant } from "../src/control-plane";
import { MemoryStore } from "../src/tools";
import { packageOfPath, type MemoryPackage, type MountedPackage } from "../src/packages";

const USAGE = `usage: memory [--org ORG_ID] [--package PKG ...] <command> [args]

  tree                            every note in the mounted packages
  read <path>                     one note with its revision
  write <path> [--rev N] --reason TEXT
                                  replace a note from stdin; --rev is required when it exists
  revisions <path>                revision history of one note
  search <query> [--limit N]      case-insensitive substring over the mounted packages
  context                         the block injected at the start of a turn
  index                           reindex changed documents (transcripts and notes)
  doctor                          index health and unresolved links

--package names a package to mount: org, users/<clerkUserId>, automations/<id>.
Default is org. The org defaults to MEMORY_ORG_ID, then
org-zero only for local development. In control-plane mode, pass --org or
MEMORY_ORG_ID unless PUFFLE_ALLOW_ORG_ZERO_FALLBACK=1 is set. Memory needs a
postgres connection in MEMORY_POSTGRES_URL, POSTGRES_URL, or DATABASE_URL.
`;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(64);
}

function parsePackage(name: string): MemoryPackage {
  if (name === "connections" || name === "connections/") return { kind: "connections" };
  const pkg = packageOfPath(name.endsWith("/") ? name : `${name}/`);
  if (!pkg) fail(`not a package: ${name}`);
  return pkg;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let orgId = process.env.MEMORY_ORG_ID;
  const mounted: MountedPackage[] = [];
  while (argv[0] === "--org" || argv[0] === "--package") {
    const flag = argv.shift();
    const value = argv.shift() ?? fail(`${flag} needs a value`);
    if (flag === "--org") orgId = value;
    else mounted.push({ package: parsePackage(value), writable: true });
  }
  if (mounted.length === 0) mounted.push({ package: { kind: "org" }, writable: true });
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    process.exit(command ? 0 : 64);
  }
  orgId ??= defaultOrgId();
  try {
    await withCliStore(orgId, async (store) => {
      const packages = store.packages(mounted);
      switch (command) {
        case "tree": {
          emit({ ok: true, packages: await packages.tree() });
          return;
        }
        case "read": {
          const target = args[0] ?? fail("read needs a path");
          const note = await packages.read(target);
          if (!note) fail(`not found or not mounted: ${target}`);
          emit({ ok: true, ...note });
          return;
        }
        case "write": {
          const target = args[0] ?? fail("write needs a path");
          const options = parseFlags(args.slice(1));
          const reason = options.reason ?? fail("write needs --reason");
          const result = await packages.write(target, fs.readFileSync(0, "utf8"), {
            reason,
            actor: "operator",
            ...(options.rev === undefined ? {} : { expectedRevision: Number(options.rev) })
          });
          emit({ ok: result.outcome === "written" || result.outcome === "unchanged", ...result });
          return;
        }
        case "revisions": {
          const target = args[0] ?? fail("revisions needs a path");
          emit({ ok: true, path: target, revisions: await packages.revisions(target) });
          return;
        }
        case "search": {
          const options = parseFlags(args.filter((arg, i) => arg.startsWith("--") || (args[i - 1] ?? "").startsWith("--")));
          const query = args.filter((arg, i) => !arg.startsWith("--") && !(args[i - 1] ?? "").startsWith("--")).join(" ").trim();
          if (!query) fail("search needs a query");
          await store.index();
          const started = process.hrtime.bigint();
          const result = await packages.search(query, options.limit === undefined ? {} : { limit: Number(options.limit) });
          const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
          emit({ ok: true, durationMs: Math.round(durationMs * 100) / 100, ...result });
          return;
        }
        case "context": {
          process.stdout.write(await packages.contextBlock());
          return;
        }
        case "index": {
          const result = await store.index();
          emit({ ok: true, ...result });
          return;
        }
        case "doctor": {
          const result = await store.index();
          emit({ ok: true, org: store.orgId, documents: result.documents });
          return;
        }
        default:
          fail(USAGE.trim());
      }
    });
  } finally {
    await closeMemoryDb();
    await closeControlPlaneDb();
  }
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) continue;
    flags[arg.slice(2)] = args[++i] ?? fail(`${arg} needs a value`);
  }
  return flags;
}

async function withCliStore<T>(orgId: string, work: (store: MemoryStore) => Promise<T>): Promise<T> {
  if (!controlPlaneConfigured() || process.env.PUFFLE_ALLOW_UNSCOPED_MEMORY_DB === "1") {
    return work(new MemoryStore(orgId));
  }
  const tenant = await getTenant(orgId);
  if (!tenant) fail(`tenant is not active or does not exist: ${orgId}`);
  return withTenant(tenant, () => work(new MemoryStore(orgId)));
}

function defaultOrgId(): string {
  if (process.env.CONTROL_PLANE_POSTGRES_URL && process.env.PUFFLE_ALLOW_ORG_ZERO_FALLBACK !== "1") {
    fail("control-plane mode requires --org or MEMORY_ORG_ID; set PUFFLE_ALLOW_ORG_ZERO_FALLBACK=1 only for local development");
  }
  return "org-zero";
}

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

main().catch(async (error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  await closeMemoryDb().catch(() => {});
  process.exit(1);
});
