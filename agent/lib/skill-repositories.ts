import { createHash } from "node:crypto";
import { parse } from "yaml";
import { publicDocumentRequest } from "./mcp-client.ts";

export interface SkillSource {
  kind: "github" | "markdown";
  url: string;
  repository?: string;
  commit?: string;
  path: string;
  sha256: string;
  setupCredentials?: string[];
  setupDocuments?: string[];
  setupDocumentsComplete?: boolean;
}
export interface DiscoveredSkill {
  name: string;
  description: string;
  markdown: string;
  source: SkillSource;
}
export class SkillRepositoryError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export function repositoryTarget(address: string) {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) {
    throw new SkillRepositoryError("invalid_source", "Use a public HTTPS repository or Markdown URL without credentials or query parameters.");
  }
  if (url.hostname !== "github.com") return null;
  const [owner, repo, view, ref, ...rest] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || !/^[A-Za-z0-9_.-]+$/u.test(owner) || !/^[A-Za-z0-9_.-]+$/u.test(repo)
    || (view !== undefined && view !== "tree" && view !== "blob") || (view && !ref)) {
    throw new SkillRepositoryError("invalid_source", "Use a GitHub repository, tree or Markdown file URL.");
  }
  const path = rest.map(decodeURIComponent).join("/");
  if (path.split("/").some(part => part === ".." || part === ".") || path.includes("\\")) {
    throw new SkillRepositoryError("invalid_source", "Repository paths cannot traverse directories.");
  }
  const segments = view ? [decodeURIComponent(ref), ...rest.map(decodeURIComponent)] : [];
  if (segments.length > 20 || segments.some(part => part.split("/").some(item => item === ".." || item === ".") || part.includes("\\"))) {
    throw new SkillRepositoryError("invalid_source", "Use a repository path with at most 20 segments and no directory traversal.");
  }
  return { repository: `${owner}/${repo.replace(/\.git$/u, "")}`, ref: ref ?? "HEAD", path, segments, file: view === "blob" };
}

export function parseSkillDocument(markdown: string, source: Omit<SkillSource, "sha256">): DiscoveredSkill {
  if (Buffer.byteLength(markdown) > 512 * 1024 || !markdown.trim()) {
    throw new SkillRepositoryError("skill_size_limit", "A skill document must contain at most 512 KiB.");
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown);
  const metadata = front ? parse(front[1], { maxAliasCount: 0 }) as Record<string, unknown> : {};
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new SkillRepositoryError("invalid_skill", "Skill frontmatter must be a mapping.");
  }
  const parent = source.path.split("/").at(-2) ?? "imported-skill";
  const filename = source.path.split("/").at(-1)!.replace(/\.md$/iu, "");
  const fallback = filename.toLowerCase() === "skill" ? parent : filename;
  const name = typeof metadata.name === "string" ? metadata.name
    : decodeURIComponent(fallback).toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "") || "imported-skill";
  const description = typeof metadata.description === "string" ? metadata.description
    : markdown.replace(front?.[0] ?? "", "").split(/\r?\n/u).find(line => line.trim() && !line.startsWith("#"))?.trim() ?? `Imported ${name} skill`;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name)) {
    throw new SkillRepositoryError("invalid_skill", "Skill names must be lowercase slugs and descriptions at most 300 characters.");
  }
  return { name, description: description.slice(0, 300), markdown, source: { ...source, sha256: digest(markdown) } };
}

type DocumentReader = typeof publicDocumentRequest;
async function githubJson(path: string, read: DocumentReader, allowMissing = false) {
  const response = await read(`https://api.github.com/repos/${path}`, 4 * 1024 * 1024);
  if (allowMissing && (response.status === 404 || response.status === 422
    && String(JSON.parse(response.body).message ?? "").startsWith("No commit found for SHA: "))) return null;
  if (response.status !== 200) throw new SkillRepositoryError("source_unavailable", "GitHub could not return this public source. Check the URL or retry after its rate limit resets.");
  return JSON.parse(response.body);
}

/** Scratch runs need no SKILL.md. Pin a public root repo and its runtime manifest. */
export async function pinPublicRepository(address: string, read: DocumentReader = publicDocumentRequest) {
  const target = repositoryTarget(address);
  if (!target || target.segments.length) throw new SkillRepositoryError("invalid_source", "Use a public GitHub repository root URL for a one-off run.");
  const revision = await githubJson(`${target.repository}/commits/HEAD`, read);
  const commit = revision.sha as string;
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new SkillRepositoryError("invalid_revision", "GitHub returned an invalid revision.");
  const tree = await githubJson(`${target.repository}/git/trees/${commit}?recursive=1`, read);
  if (tree.truncated || !Array.isArray(tree.tree) || tree.tree.length > 20000) throw new SkillRepositoryError("repository_size_limit", "The repository exceeds the bounded discovery limit.");
  const files = tree.tree.filter((item: { type: string; mode: string }) => item.type === "blob" && ["100644", "100755"].includes(item.mode)) as { path: string; sha: string; size: number }[];
  const manifest = ["requirements.txt", "pyproject.toml", "package.json"].map(path => files.find(file => file.path === path)).find(Boolean);
  if (!manifest) throw new SkillRepositoryError("unsupported_runtime", "The repository needs a root requirements.txt, pyproject.toml or package.json. Install it as a skill for a custom recipe.");
  if (manifest.size > 128000) throw new SkillRepositoryError("setup_document_limit", "The runtime manifest exceeds its limit.");
  const blob = await githubJson(`${target.repository}/git/blobs/${manifest.sha}`, read);
  if (blob.encoding !== "base64") throw new SkillRepositoryError("source_unavailable", "The pinned runtime manifest is unavailable.");
  const bytes = Buffer.from(blob.content, "base64");
  if (bytes.length > 128000) throw new SkillRepositoryError("setup_document_limit", "The runtime manifest exceeds its limit.");
  const runtime = manifest.path === "package.json" ? "node" as const : "python" as const;
  const setup = runtime === "node" ? [["npm", "ci", "--ignore-scripts"]]
    : manifest.path === "requirements.txt" ? [["python", "-m", "pip", "install", "-r", "requirements.txt"]]
      : [["python", "-m", "pip", "install", "."]];
  if (runtime === "node" && !files.some(file => file.path === "package-lock.json" || file.path === "npm-shrinkwrap.json")) {
    setup[0] = ["npm", "install", "--ignore-scripts", "--package-lock=false"];
  }
  const source: SkillSource = { kind: "github", repository: target.repository, commit, path: manifest.path,
    sha256: createHash("sha256").update(bytes).digest("hex"), url: `https://github.com/${target.repository}/blob/${commit}/${manifest.path}` };
  return { source, runtime, setup };
}

export async function discoverRepositorySkills(address: string, read: DocumentReader = publicDocumentRequest) {
  const target = repositoryTarget(address);
  if (!target) {
    const url = new URL(address);
    if (!/\.md$/iu.test(url.pathname)) throw new SkillRepositoryError("invalid_source", "A standalone skill URL must point to a Markdown file.");
    const response = await read(address, 512 * 1024);
    if (response.status !== 200) throw new SkillRepositoryError("source_unavailable", "The public Markdown document is unavailable.");
    return { skills: [parseSkillDocument(response.body, { kind: "markdown", url: address, path: url.pathname.split("/").at(-1)! })], files: [] as string[] };
  }
  // GitHub refs can contain slashes. Resolve the longest existing ref prefix
  // before treating the remaining segments as a repository path.
  let revision;
  if (!target.segments.length) revision = await githubJson(`${target.repository}/commits/HEAD`, read);
  else if (/^[a-f0-9]{40}$/u.test(target.segments[0])) {
    revision = await githubJson(`${target.repository}/commits/${target.segments[0]}`, read);
    target.path = target.segments.slice(1).join("/");
  } else {
    for (let length = target.segments.length; length > 0; length -= 1) {
      revision = await githubJson(`${target.repository}/commits/${encodeURIComponent(target.segments.slice(0, length).join("/"))}`, read, true);
      if (revision) { target.path = target.segments.slice(length).join("/"); break; }
    }
    if (!revision) throw new SkillRepositoryError("source_unavailable", "GitHub could not resolve the branch or revision in this source URL.");
  }
  const commit = revision.sha as string;
  if (!/^[a-f0-9]{40}$/u.test(commit)) throw new SkillRepositoryError("invalid_revision", "GitHub returned an invalid revision.");
  const tree = await githubJson(`${target.repository}/git/trees/${commit}?recursive=1`, read);
  if (tree.truncated || !Array.isArray(tree.tree) || tree.tree.length > 20_000) {
    throw new SkillRepositoryError("repository_size_limit", "This repository is too large for bounded skill discovery. Use a smaller skill repository.");
  }
  const files: { path: string; sha: string; size: number }[] = tree.tree
    .filter((entry: { type: string; mode: string; path: string }) => entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755")
      && !entry.path.split("/").some(part => part === ".." || part === ".git" || part === "node_modules"));
  const selected = files.filter(entry => target.file ? entry.path === target.path
    : /(?:^|\/)SKILL\.md$/u.test(entry.path) && (!target.path || entry.path.startsWith(`${target.path}/`)));
  if (!selected.length) throw new SkillRepositoryError("no_skills", "No SKILL.md files were found. You can also supply a direct Markdown file URL.");
  if (selected.length > 50) throw new SkillRepositoryError("too_many_skills", "Select a repository subdirectory containing at most 50 skills.");
  const skills: DiscoveredSkill[] = [];
  for (const file of selected) {
    if (file.size > 512 * 1024) throw new SkillRepositoryError("skill_size_limit", "A discovered skill exceeds the document limit.");
    const blob = await githubJson(`${target.repository}/git/blobs/${file.sha}`, read);
    if (blob.encoding !== "base64") throw new SkillRepositoryError("invalid_skill", "GitHub returned an unsupported document encoding.");
    skills.push(parseSkillDocument(Buffer.from(blob.content, "base64").toString("utf8"), {
      kind: "github", repository: target.repository, commit, path: file.path,
      url: `https://github.com/${target.repository}/blob/${commit}/${file.path}`
    }));
  }
  return { skills, files: files.map(file => file.path).slice(0, 2000), filesTruncated: files.length > 2000 };
}

/** Credential names are public setup metadata. Never retain example values. */
export function setupCredentialNames(documents: string[]): string[] {
  const names: string[] = [];
  for (const text of documents) {
    // Quoted names in config code, Markdown credential labels, and .env
    // assignments identify inputs. Bare internal constants are not inputs.
    for (const pattern of [/['"`*]([A-Z][A-Z0-9_]{0,63})['"`*]/gu,
      /^\s*([A-Z][A-Z0-9_]{0,63})\s*=/gmu]) {
      for (const match of text.matchAll(pattern)) {
        if (/(?:API_KEY|_TOKEN|_PASSWORD|_SECRET|_SECRET_KEY|_PRIVATE_KEY|_ACCESS_KEY|_PAT|_CONNECTION_STRING)$/u.test(match[1])
          || /(?:^|_)DATABASE_URL$/u.test(match[1])) names.push(match[1]);
      }
    }
  }
  return [...new Set(names.filter(name => name !== "API_KEY" && name !== "API_TOKEN"))].sort();
}

/** Read bounded setup references at the same immutable revision as the skill. */
export async function discoverSkillSetup(source: SkillSource, markdown: string, read: DocumentReader = publicDocumentRequest) {
  if (source.kind !== "github") return { credentials: setupCredentialNames([markdown]), documents: [source.path], complete: true };
  const tree = await githubJson(`${source.repository}/git/trees/${source.commit}?recursive=1`, read);
  if (tree.truncated || !Array.isArray(tree.tree) || tree.tree.length > 20000) throw new SkillRepositoryError("repository_size_limit", "Setup references could not be inspected within the repository limit.");
  const directory = source.path.replace(/[^/]+$/u, "");
  const selected = tree.tree.filter((entry: { type: string; mode: string; path: string; size: number }) =>
    entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755") && entry.size <= 128000
    && (entry.path.startsWith(directory) || !entry.path.includes("/"))
    && /(?:^|\/)(?:README|CONFIGURATION|SETUP|INSTALL|INSTALLATION|ENVIRONMENT)\.md$|(?:^|\/)(?:config|env)\.py$|(?:^|\/)\.env\.(?:example|sample)$/iu.test(entry.path))
    .sort((a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path));
  // Installation may retain a bounded partial inventory. Subsequent configure
  // calls inspect the next batch at this same commit before readiness is allowed.
  const inspected = source.setupDocumentsComplete === false ? source.setupDocuments ?? [] : [];
  const remaining = selected.filter((entry: { path: string }) => !inspected.includes(entry.path));
  const batch = remaining.slice(0, 12);
  const documents = [markdown];
  for (const entry of batch) {
    const blob = await githubJson(`${source.repository}/git/blobs/${entry.sha}`, read);
    if (blob.encoding !== "base64") throw new SkillRepositoryError("source_unavailable", "A pinned setup reference could not be read.");
    const text = Buffer.from(blob.content, "base64").toString("utf8");
    if (Buffer.byteLength(text) > 128000) throw new SkillRepositoryError("setup_document_limit", "A setup reference exceeds its limit.");
    documents.push(text);
  }
  return { credentials: [...new Set([...(source.setupDocumentsComplete === false ? source.setupCredentials ?? [] : []), ...setupCredentialNames(documents)])].sort(),
    documents: [...new Set([source.path, ...inspected, ...batch.map((entry: { path: string }) => entry.path)])], complete: remaining.length <= batch.length };
}

export function missingSetupCredentials(configuration: { requirements: { environment?: string[] }[] }, credentials: string[]) {
  const declared = new Set(configuration.requirements.flatMap(item => item.environment ?? []));
  return credentials.filter(name => !declared.has(name));
}
