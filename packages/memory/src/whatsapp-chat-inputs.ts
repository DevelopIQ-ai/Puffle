import { query } from "./db";

export interface WhatsAppChatInput {
  requestId: string;
  options: Array<{ id: string; label: string }>;
  freeform: boolean;
  /** The WhatsApp messages that asked it, so a reaction answers only the question it is on. */
  messageIds?: string[];
}

/** The questions Puffle is waiting on in one WhatsApp chat, kept in the workspace's own database. */
export async function saveWhatsAppChatInputs(orgId: string, accountId: string, chatId: string, requests: readonly WhatsAppChatInput[]): Promise<void> {
  if (requests.length === 0) {
    await query(`DELETE FROM whatsapp_chat_inputs WHERE org_id = $1 AND account_id = $2 AND chat_id = $3`, [orgId, accountId, chatId]);
    return;
  }
  await query(
    `INSERT INTO whatsapp_chat_inputs (org_id, account_id, chat_id, requests) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (org_id, account_id, chat_id) DO UPDATE SET requests = EXCLUDED.requests, updated_at = now()`,
    [orgId, accountId, chatId, JSON.stringify(requests)]
  );
}

export async function whatsAppChatInputs(orgId: string, accountId: string, chatId: string): Promise<WhatsAppChatInput[]> {
  const rows = await query<{ requests: WhatsAppChatInput[] }>(
    `SELECT requests FROM whatsapp_chat_inputs WHERE org_id = $1 AND account_id = $2 AND chat_id = $3`,
    [orgId, accountId, chatId]
  );
  return Array.isArray(rows[0]?.requests) ? rows[0].requests : [];
}

/** Forgets every question waiting in an unlinked account's chats. */
export async function clearWhatsAppAccountInputs(orgId: string, accountId: string): Promise<void> {
  await query(`DELETE FROM whatsapp_chat_inputs WHERE org_id = $1 AND account_id = $2`, [orgId, accountId]);
}
