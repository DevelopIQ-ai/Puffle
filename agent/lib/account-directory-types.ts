/** What Puffle reads from a hosted account directory. */

export interface AccountEmail {
  readonly id: string;
  readonly emailAddress: string;
  readonly verification: { readonly status: string | null } | null;
}

export interface AccountUser {
  readonly id: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly username: string | null;
  readonly primaryEmailAddressId: string | null;
  readonly emailAddresses: readonly AccountEmail[];
  readonly phoneNumbers: readonly { readonly verification: { readonly status: string | null } | null }[];
}

export interface AccountMembershipPage {
  data: Array<{ organization: { id: string }; role: string; permissions: string[] }>;
}

export interface OrganizationMembershipPage {
  data: Array<{
    role: string;
    permissions?: string[];
    publicUserData?: { userId: string; firstName: string | null; lastName: string | null; identifier: string } | null;
  }>;
}

export interface OrganizationAdmin {
  organizations: {
    createOrganizationInvitation(input: { organizationId: string; emailAddress: string; role: "org:admin" | "org:member"; inviterUserId: string }): Promise<{ id: string }>;
    revokeOrganizationInvitation(input: { organizationId: string; invitationId: string; requestingUserId: string }): Promise<unknown>;
    deleteOrganizationMembership(input: { organizationId: string; userId: string }): Promise<unknown>;
    getOrganizationInvitationList(input: { organizationId: string; status: ["pending"]; offset: number; limit: number }): Promise<{ data: Array<{ id: string; emailAddress: string; role: string; createdAt: number }> }>;
    getOrganizationMembershipList(input: { organizationId: string; offset: number; limit: number }): Promise<OrganizationMembershipPage>;
  };
}
