import * as memory from "@puffle/memory";
import { NextResponse } from "next/server";
import {
  WhatsAppError,
  createWhatsAppLinkUrl,
  drainWhatsAppCleanups,
  unlinkWhatsApp,
  whatsAppConfigured,
  whatsAppStatus
} from "../../../../../agent/lib/whatsapp";
import { withConsoleOrg } from "@/lib/server/console";

/**
 * The caller's own WhatsApp link, for the Plugins page. Every answer is about
 * the verified member only: nobody else's link is ever read or shown here.
 */

function failure(cause: unknown): Response {
  if (cause instanceof WhatsAppError) return NextResponse.json({ ok: false, error: cause.code, message: cause.message }, { status: 502 });
  throw cause;
}

export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    if (!whatsAppConfigured()) return NextResponse.json({ ok: true, configured: false });
    try {
      const status = await whatsAppStatus(orgId, caller.userId);
      return NextResponse.json({
        ok: true, configured: true,
        whatsapp: status.linked
          ? { linked: true, healthy: status.healthy, number: status.number, attempt: status.attempt }
          : { linked: false, attempt: status.attempt }
      });
    } catch (cause) {
      if (!(cause instanceof WhatsAppError)) throw cause;
      // Unipile could not answer: say so, and keep the saved link visible so it can still be unlinked.
      const saved = await memory.whatsAppLinkFor(orgId, caller.userId);
      return NextResponse.json({
        ok: true, configured: true, unavailable: true,
        whatsapp: saved
          ? { linked: true, healthy: false, number: saved.displayName, attempt: "none" }
          : { linked: false, attempt: "none" }
      });
    }
  }, "/api/whatsapp");
}

/** A fresh link page for the caller, unless their WhatsApp is already linked and working. */
export async function POST() {
  return withConsoleOrg(async (orgId, caller) => {
    if (!whatsAppConfigured()) return NextResponse.json({ ok: false, error: "not_configured" }, { status: 503 });
    try {
      const status = await whatsAppStatus(orgId, caller.userId);
      if (status.linked && status.healthy) return NextResponse.json({ ok: true, status: "already_linked" });
      const link = await createWhatsAppLinkUrl(orgId, caller.userId);
      return NextResponse.json({ ok: true, status: "link", url: link.url, expiresAt: link.expiresAt });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/whatsapp");
}

/**
 * Unlinks the caller's WhatsApp and ends their open link pages, so a page
 * scanned late cannot link it again.
 */
export async function DELETE() {
  return withConsoleOrg(async (orgId, caller) => {
    let link = await memory.whatsAppLinkFor(orgId, caller.userId);
    if (!link) {
      // A first link page saves no link until its scan lands, so end the page itself.
      await memory.endWhatsAppLinkPages(orgId, caller.userId);
      link = await memory.whatsAppLinkFor(orgId, caller.userId);
    }
    if (link) await unlinkWhatsApp(orgId, caller.userId, link.accountId, { endLinkPages: true });
    await drainWhatsAppCleanups().catch(() => undefined);
    return NextResponse.json({ ok: true });
  }, "/api/whatsapp");
}
