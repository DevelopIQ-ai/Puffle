"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "@/components/ui/copy-icon-button";
import { CheckIcon, CopyIcon } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast-indicator";
import { selfhostIdentity } from "@/lib/identity-flag";
import { CodexMark, ServerMark } from "./brand-icons";
import { PaneHeader } from "./pane-header";
import { ProviderMark } from "./provider-marks.generated";

interface Client {
  name: string;
  logo: ReactNode;
  /** What clicking the app copies: a prompt to paste into the agent, or the bare URL for chat apps. */
  value: string;
  /** Shown once copied. */
  copied: string;
}

const signIn = "Then start the sign-in so I can approve it in my browser.";

function clients(url: string): Client[] {
  const run = (command: string) => url && `Add Puffle's MCP server. Run:\n\n${command}\n\n${signIn}\n`;
  const prompt = (name: string, then = "") => `Prompt copied. Paste it into ${name}.${then && ` ${then}`}`;
  const link = (where: string) => `URL copied. Add it ${where}.`;

  return [
    {
      name: "Claude Code",
      logo: <Tile className="bg-[#D97757]" provider="claudecode" />,
      value: run(`claude mcp add --transport http puffle ${url}`),
      copied: prompt("Claude Code", "Then run /mcp to sign in."),
    },
    {
      name: "Codex",
      logo: <CodexMark />,
      value: run(`codex mcp add puffle --url ${url}`),
      copied: prompt("Codex"),
    },
    {
      name: "Cursor",
      logo: <ProviderMark provider="cursor" />,
      value:
        url &&
        `Add Puffle's MCP server to ~/.cursor/mcp.json:\n\n{\n  "mcpServers": {\n    "puffle": { "url": "${url}" }\n  }\n}\n\nKeep any servers already there. Then tell me to sign in from Cursor Settings > MCP.\n`,
      copied: prompt("Cursor's agent"),
    },
    {
      name: "Claude",
      logo: <ProviderMark className="text-[#D97757]" provider="claude" />,
      value: url,
      copied: link("in Claude under Settings > Connectors"),
    },
    {
      name: "ChatGPT",
      logo: <ProviderMark provider="openai" />,
      value: url,
      copied: link("as a custom MCP server in ChatGPT settings"),
    },
    {
      name: "Grok",
      logo: <Tile className="bg-black" provider="grok" />,
      value: url,
      copied: link("in Grok under Connectors"),
    },
    {
      name: "Hermes",
      logo: <Tile className="bg-black" provider="hermes" />,
      value:
        url &&
        `Add Puffle's MCP server to ~/.hermes/config.yaml:\n\nmcp_servers:\n  puffle:\n    url: "${url}"\n    auth: oauth\n\nThen run hermes mcp login puffle so I can approve it in my browser.\n`,
      copied: prompt("Hermes"),
    },
    {
      name: "OpenClaw",
      logo: <ProviderMark className="text-[#ff4d4d]" provider="openclaw" />,
      value: run(
        `openclaw mcp set puffle '{"url":"${url}","transport":"streamable-http","auth":"oauth"}' && openclaw mcp login puffle`,
      ),
      copied: prompt("OpenClaw"),
    },
    {
      name: "OpenCode",
      logo: <Tile className="bg-black" provider="opencode" />,
      value: run(`opencode mcp add puffle --global --url ${url}`),
      copied: prompt("OpenCode"),
    },
    {
      name: "Gemini CLI",
      logo: <Tile className="bg-[#1E1E2E]" provider="geminicli" />,
      value: run(`gemini mcp add --transport http puffle ${url}`),
      copied: prompt("Gemini CLI", "Then run /mcp auth puffle to sign in."),
    },
    {
      name: "GitHub Copilot",
      logo: <Tile className="bg-black" provider="copilot" />,
      value: run(`code --add-mcp '{"name":"puffle","type":"http","url":"${url}"}'`),
      copied: prompt("Copilot chat in VS Code"),
    },
    {
      name: "Other apps",
      logo: <ServerMark label="MCP" name="Other apps" />,
      value: url,
      copied: link("in your app's MCP settings"),
    },
  ];
}

const slugOf = (name: string) => name.toLowerCase().replace(/\s+/g, "-");

/** One tile per app; clicking it copies that app's setup prompt (or the URL for chat apps). */
export function McpPane() {
  const [origin, setOrigin] = useState("");
  useEffect(() => { setOrigin(window.location.origin); }, []);
  const url = origin ? `${origin}/mcp` : "";
  const list = clients(url);
  const [copied, setCopied] = useState<string | null>(null);
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);
  const { showToast } = useToast();
  const server: Client = { name: "MCP URL", logo: null, value: url, copied: "URL copied." };
  const done = [...list, server].find((item) => item.name === copied);

  const copy = (client: Client) => {
    void copyText(client.value).then((ok) => {
      if (!ok) {
        showToast(`Couldn't copy. Copy this instead: ${client.value}`, "error");
        return;
      }
      setCopied(client.name);
      clearTimeout(reset.current);
      reset.current = setTimeout(() => setCopied(null), 4000);
    });
  };

  return (
    <div className="content mcp-pane">
      <PaneHeader subtitle="Click your app to copy its setup. You sign in with Puffle, no API key." title="MCP" />
      {selfhostIdentity ? (
        <p className="text-body text-puffle-muted">MCP isn&apos;t available on self-hosted Puffle yet.</p>
      ) : (
        <div className="flex flex-col gap-3">
          <section aria-label="Apps" className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
            {list.map((client) => {
              const isCopied = client.name === copied;
              return (
                <button
                  aria-label={`Copy ${client.name} setup`}
                  className={`group flex h-[52px] min-w-0 items-center gap-2.5 rounded-[12px] border bg-[var(--surface)] px-3 text-left text-[13px] font-medium leading-[16px] sm:gap-3 sm:px-3.5 text-puffle transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--puffle-border-strong)] disabled:opacity-50 ${
                    isCopied
                      ? "border-[var(--puffle-border-strong)] bg-[var(--puffle-chip)]"
                      : "border-[var(--border)] hover:border-[var(--puffle-border-strong)] hover:bg-[var(--puffle-chip)]"
                  }`}
                  data-testid={`mcp-app-${slugOf(client.name)}`}
                  disabled={!client.value}
                  key={client.name}
                  onClick={() => copy(client)}
                  type="button"
                >
                  <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center [&>svg]:size-5">
                    {isCopied ? <CheckIcon aria-hidden className="text-puffle" /> : client.logo}
                  </span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{client.name}</span>
                  <span className="hidden shrink-0 items-center gap-1 text-[12px] font-normal text-puffle-muted sm:flex [&_svg]:size-3.5">
                    {isCopied ? (
                      "Copied"
                    ) : (
                      <span className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                        <CopyIcon aria-hidden />
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </section>
          <p aria-live="polite" className="min-h-[20px] text-[13px] leading-[20px] text-puffle" data-testid="mcp-copied">
            {done?.copied ?? ""}
          </p>
          <section aria-label="Server details" className="flex flex-col gap-2">
            <h2 className="text-[13px] font-medium text-puffle">Server details</h2>
            <dl className="divide-y divide-[var(--border)] rounded-[12px] border border-[var(--border)] bg-[var(--surface)] text-[13px] leading-[20px]">
              <Detail label="Name">puffle</Detail>
              <Detail label="URL">
                <button
                  aria-label="Copy MCP URL"
                  className={`${mono} group inline-flex min-w-0 items-center gap-2 text-left text-[12px] text-puffle [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--puffle-border-strong)] disabled:opacity-50`}
                  data-testid="mcp-url"
                  disabled={!url}
                  onClick={() => copy(server)}
                  type="button"
                >
                  <span className="min-w-0">{url || "Loading..."}</span>
                  <span className="shrink-0 text-puffle-muted group-hover:text-puffle [&_svg]:size-3.5">
                    {copied === server.name ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  </span>
                </button>
              </Detail>
              <Detail label="Transport">Streamable HTTP</Detail>
              <Detail label="Auth">OAuth, sign in with Puffle (no API key)</Detail>
            </dl>
          </section>
          <p className="text-caption text-puffle-muted">Apps act as you in this workspace. Sign out of Puffle to turn access off.</p>
        </div>
      )}
    </div>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
      <dt className="shrink-0 text-puffle-muted">{label}</dt>
      <dd className="flex min-w-0 justify-end text-right text-puffle">{children}</dd>
    </div>
  );
}

const mono = "font-[ui-monospace,SFMono-Regular,Menlo,Consolas,monospace]";

function Tile({ provider, className }: { provider: string; className: string }) {
  return (
    <span className={`flex size-5 items-center justify-center rounded-[5px] text-white [&>svg]:!size-[13px] ${className}`}>
      <ProviderMark provider={provider} />
    </span>
  );
}
