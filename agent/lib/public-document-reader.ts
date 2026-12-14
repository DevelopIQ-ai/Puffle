import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { authorizedComputerIdentity } from "./computer-tool-scope";
import { withBilledComputer } from "./direct-computer-billing";
import { ensureBrowserHarness } from "./browser-harness-provision";
import { executeBrowserHarnessScript } from "./browser-harness-execution";
import { PUBLIC_DOCUMENT_SCRIPT } from "./public-document-script";
import { describeDocumentWindow, type DocumentWindowRequest } from "./document-window";

export function publicDocumentUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || value.length > 2048
    || [...url.searchParams.keys()].some(key => /token|secret|password|credential|signature|api.?key|code/iu.test(key))) {
    throw new Error("Use a public HTTPS documentation URL without credentials.");
  }
  // Keep document anchors for client-rendered routes, but reject credential fragments.
  if (/token|secret|password|credential|signature|api.?key|code=/iu.test(url.hash)) {
    throw new Error("Use a public documentation URL without credentials.");
  }
  return url.href;
}

const renderedDocument = z.object({
  ok: z.literal(true), url: z.string().max(2048), title: z.string().max(200),
  content: z.string().max(18000), status: z.number().min(200).max(399), truncated: z.boolean(),
  links: z.array(z.object({ text: z.string().max(120), url: z.string().max(2048) })).max(40),
  window: z.object({
    totalLength: z.number().int().min(0), find: z.string().max(80).nullable(), nextOffset: z.number().int().min(0).nullable(),
    passages: z.array(z.object({ start: z.number().int().min(0), text: z.string().max(14000) })).max(5)
  }).optional()
});

export async function readRenderedDocument(url: string, ctx: ToolContext, timeout = 30, window?: DocumentWindowRequest) {
  ctx.abortSignal.throwIfAborted();
  const requested = publicDocumentUrl(url);
  const scoped = await authorizedComputerIdentity(ctx);
  return withBilledComputer(scoped.identity, async computer => {
    await ensureBrowserHarness(computer);
    const result = await executeBrowserHarnessScript(computer, {
      callId: `${ctx.callId}:public-document`, abortSignal: ctx.abortSignal,
      script: `${PUBLIC_DOCUMENT_SCRIPT}\nprint(json.dumps(render_public_document(${JSON.stringify(requested)}, ${Math.min(timeout, 45)}${
        window === undefined ? "" : `, window=json.loads(${JSON.stringify(JSON.stringify({ find: window.find ?? null, offset: window.offset ?? 0 }))})`
      }), ensure_ascii=False))`
    });
    if (!result.ok || result.stdoutTruncated) throw new Error("Public documentation rendering did not complete.");
    const page = renderedDocument.safeParse(JSON.parse(result.stdout));
    if (!page.success) throw new Error("Public documentation rendering did not return a readable page.");
    const finalUrl = publicDocumentUrl(page.data.url);
    if (window !== undefined) {
      if (page.data.window === undefined) throw new Error("Public documentation rendering did not return the requested section.");
      return {
        url: requested, finalUrl, content: describeDocumentWindow(page.data.window), title: page.data.title, contentType: "text/plain",
        truncated: page.data.window.nextOffset !== null, rendered: true as const, ...documentWindowFields(page.data.window)
      };
    }
    const links = page.data.links.flatMap(link => {
      try { return [`[${link.text.replace(/[[\]\r\n]/gu, " ")}](${publicDocumentUrl(link.url)})`]; }
      catch { return []; }
    });
    return {
      url: requested, finalUrl, content: page.data.content + (links.length ? `\n\nPage links:\n${links.join("\n")}` : ""),
      title: page.data.title, contentType: "text/plain", truncated: page.data.truncated, rendered: true as const
    };
  });
}

/** Structured passages next to the model-facing text. Route evidence is
 * matched inside one passage, so markers and joins can never be quoted. */
export function documentWindowFields(window: { totalLength: number; nextOffset: number | null; passages: readonly { start: number; text: string }[] }) {
  return { passages: window.passages.map(({ start, text }) => ({ start, text })), totalLength: window.totalLength, nextOffset: window.nextOffset };
}
