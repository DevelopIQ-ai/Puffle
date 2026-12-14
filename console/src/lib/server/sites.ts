export { siteGrantUrl } from "../../../../agent/lib/sites";

export function siteNotice(status: number, message: string): Response {
  const escaped = message.replace(/[&<>"']/g, (character) => `&#${String(character.charCodeAt(0))};`);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Puffle site</title>` +
    `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.5rem;color:#333"><p>${escaped}</p><p><a href="/">Back to Puffle</a></p></body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }
  );
}
