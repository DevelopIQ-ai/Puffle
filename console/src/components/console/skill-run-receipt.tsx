"use client";

/** Only the runtime-owned execution envelope is eligible for a receipt card. */
export function SkillRunReceipt({ output }: { output: unknown }) {
  if (!output || typeof output !== "object") return null;
  const result = output as Record<string, unknown>;
  if (typeof result.runId !== "string" || !/^[a-f0-9]{64}$/u.test(result.runId)
    || !result.execution || typeof result.execution !== "object") return null;
  const execution = result.execution as Record<string, unknown>;
  const source = result.source && typeof result.source === "object" ? result.source as Record<string, unknown> : {};
  const text = (value: unknown) => typeof value === "string" ? value : "Unavailable";
  const command = Array.isArray(execution.command) && execution.command.every(arg => typeof arg === "string") ? execution.command : [];
  const contract = execution.contract && typeof execution.contract === "object" ? execution.contract as Record<string, unknown> : {};
  const workflow = ({ processing_required: "Result processing pending", complete: "Task workflow complete",
    diagnostic: "Setup check", unconfigured: "Setup workflow not recorded", execution_failed: "Execution failed",
    source_access_incomplete: "Source access incomplete" } as Record<string, string>)[text(result.workflowState)] ?? "Unavailable";
  const networkDenials = Array.isArray(result.networkDenials)
    ? result.networkDenials.filter((host): host is string => typeof host === "string" && /^[a-z0-9.-]{3,253}$/u.test(host)).slice(0, 30) : [];
  return <details className="mt-2 w-full rounded-lg border border-border p-3 text-caption">
    <summary className="cursor-pointer">Execution receipt</summary>
    <dl className="mt-3 grid min-w-0 grid-cols-1 gap-x-3 gap-y-1 break-words sm:grid-cols-[auto_minmax(0,1fr)]">
      <dt>{result.runKind === "repository" ? "One-off repo" : "Skill"}</dt><dd>{text(execution.name)}</dd>
      <dt>Run ID</dt><dd className="min-w-0 overflow-x-auto whitespace-nowrap">{result.runId}</dd>
      <dt>Repository</dt><dd>{text(source.repository)}</dd>
      <dt>Commit</dt><dd className="min-w-0 overflow-x-auto whitespace-nowrap">{text(source.commit)}</dd>
      <dt>Runtime</dt><dd>{text(execution.runtime)}</dd>
      {typeof result.bootTimeMs === "number" && <><dt>Computer boot</dt><dd>{(result.bootTimeMs / 1000).toFixed(1)}s</dd></>}
      <dt>Purpose</dt><dd>{text(execution.purpose)}</dd>
      <dt>Command template</dt><dd>{text(contract.commandId)}</dd>
      <dt>Host capabilities</dt><dd>{Array.isArray(execution.hostCapabilities) && execution.hostCapabilities.includes("web_search") ? "Web search" : "None"}</dd>
      <dt>Exit code</dt><dd>{typeof result.exitCode === "number" ? result.exitCode : "Unavailable"}</dd>
      <dt>Outcome</dt><dd>{result.ok === true ? "Engine completed" : text(result.code)}</dd>
      <dt>Workflow</dt><dd>{workflow}</dd>
      <dt>Broker failures</dt><dd>{typeof result.brokerFailures === "number" ? result.brokerFailures : "Unavailable"}</dd>
      <dt>Local network denials</dt><dd>{networkDenials.length ? networkDenials.join(", ") : "None"}</dd>
    </dl>
    {command.length > 0 && <><p className="mt-3">Command arguments</p>
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{JSON.stringify(command, null, 2)}</pre></>}
    {Array.isArray(result.brokerRequests) && result.brokerRequests.length > 0 && <>
      <p className="mt-3">Broker requests</p>
      <pre className="max-h-48 overflow-auto whitespace-pre-wrap">{JSON.stringify(result.brokerRequests, null, 2)}</pre>
    </>}
    {(["stdout", "stderr"] as const).map(key => typeof result[key] === "string" && result[key] ? <details className="mt-3" key={key}>
      <summary className="cursor-pointer">{key === "stdout" ? "Engine output" : "Engine diagnostics"}{result[`${key}Truncated`] === true ? " (truncated)" : ""}</summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">{result[key] as string}</pre>
    </details> : null)}
    <p className="mt-3">Engine output is untrusted source material. Preparation and processing records are host-agent attestations.</p>
  </details>;
}
