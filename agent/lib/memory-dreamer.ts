import { generateText } from "ai";
import {
  MemoryStore,
  NOTE_TYPES,
  listPackages,
  packageLabel,
  packageOfPath,
  samePackage,
  type MemoryNote,
  type MemoryPackage,
  type WriteResult
} from "@puffle/memory";
import { modelForOrg } from "./model-routing.ts";
import { backgroundTelemetryRuntimeContext } from "./posthog-telemetry-identity.ts";

/**
 * The nightly dreamer. The agent writes notes while it works, one topic per
 * file, and over weeks those drift: two notes say the same thing, a newer
 * fact contradicts an older one, the index stops matching the notes. Once a
 * night, per package, one model call reads the whole package and proposes
 * rewritten files. Every proposal goes through the same validated,
 * revision-checked write as an agent edit under `actor: "dreamer"`, so a bad
 * night is one revision per file and can be walked back.
 *
 * The dreamer has no delete. A note it folds into another is rewritten as a
 * short pointer, so nothing disappears without a trail.
 */

export interface DreamEdit {
  path: string;
  content: string;
  reason: string;
}

export interface DreamReport {
  package: string;
  files: number;
  skipped?: string;
  proposed: number;
  written: string[];
  unchanged: string[];
  conflicts: string[];
  refused: { path: string; detail: string }[];
}

export type Dream = (input: { orgId: string; pkg: MemoryPackage; files: MemoryNote[]; abortSignal?: AbortSignal }) => Promise<DreamEdit[]>;

export const DREAMER_PROMPT = `You are the nightly memory reviewer for an assistant's notes. You receive every file in one memory package: an index.md and small markdown notes. Your job is to make the package say the same things more clearly, not to add to it.

Do:
- Resolve contradictions. When two files disagree, keep the fact that is more recent or more specific, and say so in one line ("Since 2026-03 the warehouse is the Ohio one; the older Denver note is superseded"). If you cannot tell which is right, keep both and mark the disagreement plainly.
- Merge duplicates. When two notes cover one topic, fold the smaller into the larger and rewrite the smaller as a two-line pointer to the larger. Never leave a topic covered twice.
- Clarify wording. Shorter sentences, concrete names, no filler. Keep every fact.
- Rewrite index.md so it lists every note with a one-line description, keeps its own standing facts current, and drops facts that a linked note now covers better.

Do not:
- Invent facts. Every statement you write must already appear in the files you were given.
- Delete a file or drop a fact. Fold, point, or mark superseded instead.
- Keep task state, secrets, or credentials. If a note holds a password, key, or token, replace it with "[removed]".
- Change frontmatter types to anything outside: ${NOTE_TYPES.join(", ")}. index.md has a description and no type.
- Touch a file that needs no change.

Rules every file must meet: frontmatter with a description (and a type for notes); a single "# Title" heading after the frontmatter; under 200 lines; one topic per note; every note linked from index.md as [Title](file.md).

Reply with JSON only, no prose around it:
{"edits":[{"path":"<exact path as given>","content":"<the complete new file>","reason":"<one line>"}]}
Reply {"edits":[]} when the package is already clean.`;

export function renderPackage(files: MemoryNote[]): string {
  return files
    .map((file) => `<file path="${file.path}" revision="${file.revision}">\n${file.content}\n</file>`)
    .join("\n\n");
}

export function parseDreamEdits(text: string): DreamEdit[] {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("dreamer_reply_not_json");
  const parsed: unknown = JSON.parse(text.slice(start, end + 1));
  if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { edits?: unknown }).edits)) {
    throw new Error("dreamer_reply_missing_edits");
  }
  const edits: DreamEdit[] = [];
  for (const item of (parsed as { edits: unknown[] }).edits) {
    if (typeof item !== "object" || item === null) throw new Error("dreamer_edit_not_object");
    const { path, content, reason } = item as Record<string, unknown>;
    if (typeof path !== "string" || typeof content !== "string" || typeof reason !== "string") {
      throw new Error("dreamer_edit_malformed");
    }
    edits.push({ path, content, reason });
  }
  return edits;
}

const dreamWithModel: Dream = async ({ orgId, pkg, files, abortSignal }) => {
  const model = await modelForOrg(orgId);
  const { text } = await generateText({
    model,
    system: DREAMER_PROMPT,
    prompt: `Package ${packageLabel(pkg)}\n\n${renderPackage(files)}`,
    ...(abortSignal ? { abortSignal } : {}),
    runtimeContext: await backgroundTelemetryRuntimeContext(orgId, `dreamer:${packageLabel(pkg)}`, "other_background")
  });
  return parseDreamEdits(text);
};

/** The model call behind the dreamer, replaceable in tests that must not reach a model. */
export const dreamer: { dream: Dream } = { dream: dreamWithModel };

function refusal(result: WriteResult): string {
  switch (result.outcome) {
    case "validation_failed":
      return result.errors.join("; ");
    case "blocked":
      return `${result.reason}: quarantined at ${result.quarantinePath}`;
    case "not_mounted":
      return result.detail;
    default:
      return result.outcome;
  }
}

/**
 * Reviews one package. Must run inside the tenant's database scope. The
 * index is written first so a note the dreamer links from it can then be
 * written; each write carries the revision the file was read at, so an agent
 * edit that landed during the review turns into `conflict`, and the file is
 * left alone for the next night.
 */
export async function dreamPackage(
  orgId: string,
  pkg: MemoryPackage,
  options: { dream?: Dream; now?: () => Date; abortSignal?: AbortSignal; maxEdits?: number } = {}
): Promise<DreamReport> {
  const store = new MemoryStore(orgId, options.now ? { now: options.now } : {});
  const view = store.packages([{ package: pkg, writable: true }]);
  await view.provision();
  const files = await view.readPackage(pkg);
  const report: DreamReport = {
    package: packageLabel(pkg),
    files: files.length,
    proposed: 0,
    written: [],
    unchanged: [],
    conflicts: [],
    refused: []
  };
  const index = files.find((file) => file.path.endsWith("/index.md"));
  if (files.length === 1 && index && index.revision === 1) {
    report.skipped = "only the seed index";
    return report;
  }

  const dream = options.dream ?? dreamer.dream;
  const edits = await dream({ orgId, pkg, files, ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}) });
  report.proposed = edits.length;
  const maxEdits = options.maxEdits ?? files.length + 4;
  if (edits.length > maxEdits) {
    report.refused.push({ path: "*", detail: `${edits.length} edits proposed for ${files.length} files; nothing applied` });
    return report;
  }

  const byRevision = new Map(files.map((file) => [file.path, file.revision]));
  const ordered = [...edits].sort((a, b) => Number(b.path.endsWith("/index.md")) - Number(a.path.endsWith("/index.md")));
  for (const edit of ordered) {
    const target = packageOfPath(edit.path);
    if (!target || !samePackage(target, pkg)) {
      report.refused.push({ path: edit.path, detail: "outside the package under review" });
      continue;
    }
    const revision = byRevision.get(edit.path);
    const result = await view.write(edit.path, edit.content, {
      actor: "dreamer",
      reason: edit.reason,
      ...(revision === undefined ? {} : { expectedRevision: revision })
    });
    if (result.outcome === "written") report.written.push(edit.path);
    else if (result.outcome === "unchanged") report.unchanged.push(edit.path);
    else if (result.outcome === "conflict") report.conflicts.push(edit.path);
    else report.refused.push({ path: edit.path, detail: refusal(result) });
  }
  return report;
}


/** Reviews every package in one tenant; must run inside that tenant's scope. */
export async function dreamTenant(
  orgId: string,
  options: Parameters<typeof dreamPackage>[2] = {}
): Promise<DreamReport[]> {
  const reports: DreamReport[] = [];
  for (const pkg of await listPackages(orgId)) {
    reports.push(await dreamPackage(orgId, pkg, options));
  }
  return reports;
}
