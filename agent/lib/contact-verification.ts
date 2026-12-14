export interface ContactVerificationUser {
  readonly emailAddresses: readonly { readonly verification: { readonly status: string | null } | null }[];
  readonly phoneNumbers: readonly { readonly verification: { readonly status: string | null } | null }[];
}

export function userHasVerifiedContact(user: ContactVerificationUser): boolean {
  return [...user.emailAddresses, ...user.phoneNumbers].some(contact => contact.verification?.status === "verified");
}
