import type { SlackApiResponse } from "eve/channels/slack";

type Request = (operation: string, body: unknown) => Promise<SlackApiResponse>;
const PAGE_CHARS = 40_000;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Native channel context only: never open a canvas from another channel. */
export async function readSlackChannelCanvas(request: Request, channelId: string, canvasId?: string, offset = 0, canvasName?: string) {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
  if (!/^C[A-Z0-9]+$/.test(channelId) || (canvasId !== undefined && !/^F[A-Z0-9]{1,31}$/.test(canvasId))
    || (canvasName !== undefined && (canvasName.length === 0 || canvasName.length > 200))
    || (canvasId !== undefined && canvasName !== undefined)
    || !Number.isSafeInteger(offset) || offset < 0) return unavailable("invalid_canvas_request");
  const failure = (response: SlackApiResponse) => unavailable(
    ["missing_scope", "canvas_not_found", "file_not_found", "not_in_channel", "channel_not_found", "access_denied", "ratelimited"].includes(String(response.error))
      ? String(response.error) : "canvas_read_failed"
  );
  try {
    const info = await request("conversations.info", { channel: channelId });
    if (info.ok !== true) return failure(info);
    const channel = info.channel;
    if (!record(channel) || channel.id !== channelId || channel.is_channel !== true
      || channel.is_private !== false || channel.is_member !== true) return unavailable("canvas_not_in_current_public_channel");
    const properties = record(channel.properties) ? channel.properties : null;
    const channelCanvas = properties && record(properties.canvas) ? properties.canvas : null;
    const tabs = Array.isArray(properties?.tabs) ? properties.tabs.filter(record)
      .filter(tab => (tab.type === "canvas" || tab.type === "channel_canvas") && tab.is_disabled !== true)
      .flatMap(tab => {
        const data = record(tab.data) ? tab.data : null;
        return typeof data?.file_id === "string" && /^F[A-Z0-9]{1,31}$/.test(data.file_id)
          ? [{ fileId: data.file_id, label: typeof tab.label === "string" ? tab.label : "" }] : [];
      }) : [];
    const matches = canvasName === undefined ? [] : tabs.filter(tab => tab.label.toLocaleLowerCase("en") === canvasName.toLocaleLowerCase("en"));
    if (matches.length > 1) return unavailable("ambiguous_canvas_name");
    const selected = canvasId ?? matches[0]?.fileId ?? (canvasName === undefined ? channelCanvas?.file_id : undefined);
    if (typeof selected !== "string" || !/^F[A-Z0-9]{1,31}$/.test(selected)) return unavailable("canvas_link_required");
    // A named canvas tab can differ from the channel's default canvas. Require
    // Slack's file metadata to prove it is shared in this verified channel.
    const metadata = await request("files.info", { file: selected });
    if (metadata.ok !== true) return failure(metadata);
    const file = metadata.file;
    if (!record(file) || file.id !== selected || (file.filetype !== "canvas" && file.mimetype !== "application/vnd.slack-docs")) {
      return unavailable("not_a_canvas");
    }
    if (selected !== channelCanvas?.file_id && !tabs.some(tab => tab.fileId === selected)
      && (!Array.isArray(file.channels) || !file.channels.includes(channelId))) {
      return unavailable("canvas_not_in_current_public_channel");
    }
    const response = await request("canvases.getContent", { canvas_id: selected, content_type: "markdown" });
    if (response.ok !== true) return failure(response);
    if (typeof response.content !== "string") return unavailable("invalid_canvas_response");
    if (offset > response.content.length) return unavailable("invalid_canvas_offset");
    const content = response.content.slice(offset, offset + PAGE_CHARS);
    const end = offset + content.length;
    return { status: "available" as const, canvasId: selected,
      title: typeof file.title === "string" ? file.title.slice(0, 200) : null,
      content, offset, totalChars: response.content.length,
      nextOffset: end < response.content.length ? end : null,
      truncated: offset > 0 || end < response.content.length };
  } catch {
    // Slack exceptions can contain credentials. Never return them to the model.
    return unavailable("canvas_read_failed");
  }
}
