"use client"

import * as React from "react"
import { ChatIcon, LockIcon } from "@/components/ui/icons"
import { ActionButton } from "@/components/ui/action-button"
import { Modal, modalFooterClassName } from "@/components/ui/modal"
import { Notice } from "@/components/ui/notice"
import { WhatsAppMark } from "../brand-icons"
import { AccountList, AccountRow } from "../connection-management"
import { disconnectWhatsApp, getWhatsApp, startWhatsAppLink, type WhatsAppSummary } from "@/lib/console-api"

/** How often the dialog checks whether a scan landed, while it waits for one. */
const SCAN_POLL_MS = 3_000

const WHATSAPP_ABILITIES = [
  { Icon: ChatIcon, text: "Ask Puffle about your chats, in your own Puffle chat" },
  { Icon: ChatIcon, text: "Puffle sends a message only after you approve it, and never replies on its own" },
  { Icon: LockIcon, text: "Only you can use your WhatsApp. Shared chats and Slack never see it" },
]

/** What a plugin row says about the caller's WhatsApp. */
export function whatsAppDetail(summary: WhatsAppSummary): string {
  if (!summary.configured) return "Not set up on this server yet."
  if (summary.unavailable) return "Could not reach WhatsApp just now. Open to try again."
  const link = summary.whatsapp
  if (!link.linked) {
    if (link.attempt === "waiting_for_scan") return "Waiting for you to scan the QR code."
    if (link.attempt === "failed" || link.attempt === "expired") return "The last link page did not finish. Link it again."
    return "Link your own WhatsApp by scanning a QR code."
  }
  if (!link.healthy) return "Your phone dropped this link. Link it again."
  return link.number ? `Linked as ${link.number}.` : "Linked."
}

/** The caller's own WhatsApp: link it with a QR code, see it, or unlink it. */
export function WhatsAppDialog({ summary, onChanged, onClose }: {
  summary: WhatsAppSummary
  onChanged: (summary: WhatsAppSummary) => void
  onClose: () => void
}) {
  const [busy, setBusy] = React.useState<"link" | "disconnect" | "refresh" | null>(null)
  const [confirming, setConfirming] = React.useState(false)
  const [linkUrl, setLinkUrl] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const link = summary.configured ? summary.whatsapp : null
  const unavailable = summary.configured && summary.unavailable === true
  const working = link?.linked === true && link.healthy
  const attempt = link?.attempt ?? "none"
  // A page opened from chat, or before this dialog was closed, is still waited on.
  const waiting = !working && !unavailable && attempt === "waiting_for_scan"
  const scanEnded = !working && !unavailable && !waiting && (attempt === "failed" || attempt === "expired")

  React.useEffect(() => {
    let active = true
    getWhatsApp().then((next) => { if (active) onChanged(next) }).catch(() => undefined)
    return () => { active = false }
  }, [onChanged])

  React.useEffect(() => {
    if (!waiting) return
    let active = true
    const timer = window.setInterval(() => {
      getWhatsApp().then((next) => { if (active) onChanged(next) }).catch(() => undefined)
    }, SCAN_POLL_MS)
    return () => { active = false; window.clearInterval(timer) }
  }, [waiting, onChanged])

  const startLink = async () => {
    if (busy) return
    setBusy("link")
    setError(null)
    // Opened before the request, so the browser treats it as the click's own tab.
    const page = window.open("", "_blank")
    try {
      const url = await startWhatsAppLink()
      if (url === null) {
        page?.close()
        onChanged(await getWhatsApp())
        return
      }
      if (page) {
        page.opener = null
        page.location.href = url
      }
      setLinkUrl(url)
      // The new page replaces any failed or expired one, and stays open even if this refresh fails.
      if (summary.configured) onChanged({ ...summary, whatsapp: { ...summary.whatsapp, attempt: "waiting_for_scan" } })
      getWhatsApp().then(onChanged).catch(() => undefined)
    } catch (cause) {
      page?.close()
      setError(cause instanceof Error ? cause.message : "Could not make a link page. Try again.")
    } finally {
      setBusy(null)
    }
  }

  const refresh = async () => {
    if (busy) return
    setBusy("refresh")
    setError(null)
    try {
      onChanged(await getWhatsApp())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not check WhatsApp. Try again.")
    } finally {
      setBusy(null)
    }
  }

  const disconnect = async () => {
    if (busy) return
    setBusy("disconnect")
    setError(null)
    try {
      await disconnectWhatsApp()
      setLinkUrl(null)
      setConfirming(false)
      onChanged(await getWhatsApp())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not unlink WhatsApp. Try again.")
    } finally {
      setBusy(null)
    }
  }

  if (confirming) {
    return (
      <Modal title="Unlink WhatsApp?" mark={<WhatsAppMark />} maxWidth="md" onClose={() => setConfirming(false)} error={error} onDismissError={() => setError(null)}
        destructiveAction={{ label: busy === "disconnect" ? "Unlinking" : "Unlink", onClick: () => void disconnect(), disabled: busy !== null }}
        secondaryAction={{ label: "Cancel", onClick: () => setConfirming(false) }}>
        <p className="text-body text-puffle">Puffle will stop reading and sending in your WhatsApp until you link it again. To remove the device from your phone too, open WhatsApp, then Settings, Linked devices.</p>
      </Modal>
    )
  }

  return (
    <Modal title="WhatsApp" mark={<WhatsAppMark />} maxWidth="md" smoothHeight bodyClassName="!pb-0" onClose={onClose}
      error={error} onDismissError={() => setError(null)}
      footer={
        <footer className={modalFooterClassName}>
          <ActionButton onClick={onClose}>Close</ActionButton>
          {unavailable ? (
            <ActionButton variant="primary" disabled={busy !== null} onClick={() => void refresh()}>
              {busy === "refresh" ? "Checking" : "Try again"}
            </ActionButton>
          ) : link && !working && (
            <ActionButton variant="primary" disabled={busy !== null} onClick={() => void startLink()}>
              {busy === "link" ? "Opening" : link.linked ? "Link again" : waiting || scanEnded ? "New QR code" : "Link WhatsApp"}
            </ActionButton>
          )}
        </footer>
      }>
      <div className="flex flex-col gap-5 py-1">
        {!summary.configured ? (
          <Notice tone="error">WhatsApp is not set up on this server yet. Ask your server administrator to add the Unipile settings.</Notice>
        ) : (
          <>
            {unavailable && <Notice tone="error">Puffle could not reach WhatsApp just now. Try again in a moment. You can still unlink.</Notice>}
            {scanEnded && (
              <Notice tone="error">
                {attempt === "expired" ? "That link page expired before it was scanned." : "That scan did not link."} Get a new QR code to try again.
              </Notice>
            )}
            {link?.linked && (
              <AccountList label="Your WhatsApp">
                <AccountRow label={link.number ?? "WhatsApp"} details={[link.healthy ? "Connected" : null]} warning={link.healthy || unavailable ? null : "Needs linking again"}>
                  <ActionButton className="hover:text-destructive dark:hover:text-destructive" disabled={busy !== null}
                    onClick={() => setConfirming(true)} size="xs" variant="text">
                    Unlink
                  </ActionButton>
                </AccountRow>
              </AccountList>
            )}
            {waiting ? (
              <div role="status" className="flex flex-col gap-2 text-body text-puffle">
                <p>{linkUrl ? "A link page opened in a new tab." : "A link page is waiting for your scan."} On your phone, open WhatsApp, then Settings, Linked devices, Link a device, and scan the QR code. On your phone only? Tap "Pairing code" on that page.</p>
                <p className="text-puffle-muted">
                  This updates by itself once it links.{" "}
                  {linkUrl && <a className="underline" href={linkUrl} target="_blank" rel="noopener noreferrer">Open the link page again</a>}
                </p>
              </div>
            ) : !link?.linked && !scanEnded && !unavailable && (
              <ul className="flex flex-col gap-3">
                {WHATSAPP_ABILITIES.map(({ Icon, text }) => (
                  <li key={text} className="flex items-start gap-3">
                    <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-puffle-muted" />
                    <span className="text-body text-puffle">{text}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
