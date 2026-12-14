/** Generated Executor account keys are not provider identities. */
export function generatedAccountLabel(label: unknown, name: string): boolean {
  if (typeof label !== "string") return false;
  const value = label.trim();
  return value === name && /^(?:member[a-f0-9]{24}(?:a\d+)?|account[a-f0-9]{20,32}|user_[a-z0-9_-]{8,})$/iu.test(value);
}

export function providerAccountLabel(connection: { name: string; label?: string | null }): string | null {
  const label = connection.label?.trim();
  return label && !generatedAccountLabel(label, connection.name) ? label : null;
}

export function googleAccountService(slug: string): boolean {
  return ["gmail", "gmail-api", "gmail-composio", "google-drive", "google-drive-api", "google-drive-composio",
    "google-calendar", "google-calendar-api", "google-calendar-composio"].includes(slug);
}
