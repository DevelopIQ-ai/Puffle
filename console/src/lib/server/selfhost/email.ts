import nodemailer from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";

function configuration(env: NodeJS.ProcessEnv): { from: string; transport: SMTPTransport.Options } | null {
  try {
    const from = env.PUFFLE_AUTH_EMAIL_FROM?.trim();
    if (!env.PUFFLE_AUTH_SMTP_URL || !from || /[\r\n]/.test(from)) return null;
    const url = new URL(env.PUFFLE_AUTH_SMTP_URL);
    if (!["smtp:", "smtps:"].includes(url.protocol) || !url.hostname || url.search || url.hash ||
        (url.pathname && url.pathname !== "/")) return null;
    const secure = url.protocol === "smtps:";
    return { from, transport: {
      host: url.hostname, port: Number(url.port || (secure ? 465 : 587)), secure,
      requireTLS: !secure, tls: { rejectUnauthorized: true },
      ...(url.username ? { auth: { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } } : {}),
      logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true,
      connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000
    } };
  } catch { return null; }
}

export function selfhostEmailVerificationConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return configuration(env) !== null;
}

/** Deployment authentication mail only, never a tenant's outbound email account. */
export async function sendSelfhostVerificationEmail(input: { user: { email: string }; url: string }): Promise<void> {
  const config = configuration(process.env);
  if (config === null) throw new Error("Email verification is unavailable. Ask your administrator to configure authentication email.");
  try {
    await nodemailer.createTransport(config.transport).sendMail({
      from: config.from, to: { address: input.user.email, name: "" }, subject: "Verify your Puffle account email",
      text: `Open this link to verify your Puffle account email. It expires in 15 minutes.\n\n${input.url}\n\nIf you did not request this, ignore this email.`
    });
  } catch {
    throw new Error("Could not deliver the verification email. Ask your administrator to check authentication email.");
  }
}
