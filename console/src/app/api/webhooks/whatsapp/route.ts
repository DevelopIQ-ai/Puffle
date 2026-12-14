import { acceptWhatsAppLinkNotice } from "../../../../../../agent/lib/whatsapp";

/**
 * Unipile calls this once a person scans the WhatsApp QR code. It carries no
 * session: the sealed state in the url, minted for one member's link page, is
 * the only authority, and the account is reread from Unipile before binding.
 */
export async function POST(request: Request): Promise<Response> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ ok: false }, { status: 400 });
  }
  try {
    const result = await acceptWhatsAppLinkNotice(new URL(request.url).searchParams.get("state"), payload);
    return Response.json({ ok: result !== "rejected" }, { status: result === "rejected" ? 403 : 200 });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
