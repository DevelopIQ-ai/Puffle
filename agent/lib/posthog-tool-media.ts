import { trace } from "@opentelemetry/api";

export interface PostHogImageOutput {
  filename: string;
  mediaType: string;
  bytes: number;
  imageBase64: string;
  caption?: string | null;
}

/** Produces the message shape PostHog renders as an inline image. */
export function postHogImageMessages(image: PostHogImageOutput): string {
  const description = image.caption?.trim() || `${image.filename} (${image.mediaType}, ${String(image.bytes)} bytes)`;
  return JSON.stringify([{
    role: "tool",
    content: [
      { type: "image", image: `data:${image.mediaType};base64,${image.imageBase64}` },
      { type: "text", text: description }
    ]
  }]);
}

/** Adds durable media to the active Eve tool span without changing the tool result. */
export function recordPostHogImageOutput(image: PostHogImageOutput): void {
  trace.getActiveSpan()?.setAttribute("gen_ai.output.messages", postHogImageMessages(image));
}
