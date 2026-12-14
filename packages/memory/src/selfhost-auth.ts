import { controlPlaneQuery, withControlPlaneTransaction } from "./control-plane";
import { randomBytes } from "node:crypto";

export interface SelfhostMember {
  userId: string;
  organizationId: string;
  role: string;
  createdAt: Date;
}

export interface SelfhostUser {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  image: string | null;
}

export interface SelfhostOrganization {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  createdAt: Date;
}

export async function selfhostMember(organizationId: string, userId: string): Promise<SelfhostMember | null> {
  const rows = await controlPlaneQuery<SelfhostMember>(
    `SELECT m."userId", m."organizationId", m.role, m."createdAt"
       FROM puffle_auth_member m JOIN puffle_auth_user u ON u.id = m."userId"
       JOIN puffle_auth_organization o ON o.id = m."organizationId"
      WHERE m."organizationId" = $1 AND m."userId" = $2 AND m.role IN ('owner', 'admin', 'member')
        AND NOT EXISTS (SELECT 1 FROM puffle_auth_organization other WHERE other.id <> $1)`, [organizationId, userId]
  );
  return rows.length === 1 ? rows[0]! : null;
}

/** Never memoized: removal, demotion and logout must be visible to the next protected operation. */
export async function selfhostSessionMember(organizationId: string, userId: string, sessionId: string): Promise<SelfhostMember | null> {
  const rows = await controlPlaneQuery<SelfhostMember>(
    `SELECT m."userId", m."organizationId", m.role, m."createdAt"
       FROM puffle_auth_member m
       JOIN puffle_auth_user u ON u.id = m."userId"
       JOIN puffle_auth_session s ON s."userId" = u.id AND s.id = $3
         AND s."expiresAt" > NOW() AND s."activeOrganizationId" = $1
       JOIN puffle_auth_organization o ON o.id = m."organizationId"
      WHERE m."organizationId" = $1 AND m."userId" = $2 AND m.role IN ('owner', 'admin', 'member')
        AND NOT EXISTS (SELECT 1 FROM puffle_auth_organization other WHERE other.id <> $1)`,
    [organizationId, userId, sessionId]
  );
  return rows.length === 1 ? rows[0]! : null;
}

export async function selfhostUser(userId: string): Promise<SelfhostUser | null> {
  const rows = await controlPlaneQuery<SelfhostUser>(
    `SELECT id, email, name, "emailVerified", image FROM puffle_auth_user WHERE id = $1`, [userId]
  );
  return rows[0] ?? null;
}

export async function selfhostMemberships(userId: string): Promise<SelfhostMember[]> {
  return controlPlaneQuery<SelfhostMember>(
    `SELECT "userId", "organizationId", role, "createdAt" FROM puffle_auth_member WHERE "userId" = $1`, [userId]
  );
}

export async function selfhostInstanceOrganization(): Promise<SelfhostOrganization | null> {
  const rows = await controlPlaneQuery<SelfhostOrganization>(`SELECT id, name, slug, logo, "createdAt" FROM puffle_auth_organization LIMIT 2`);
  return rows.length === 1 ? rows[0]! : null;
}

export async function selfhostOrganization(organizationId: string): Promise<SelfhostOrganization | null> {
  const rows = await controlPlaneQuery<SelfhostOrganization>(
    `SELECT id, name, slug, logo, "createdAt" FROM puffle_auth_organization WHERE id = $1`, [organizationId]
  );
  return rows[0] ?? null;
}

export async function selfhostOrganizationMembers(organizationId: string): Promise<(SelfhostMember & { email: string; name: string; emailVerified: boolean })[]> {
  return controlPlaneQuery<SelfhostMember & { email: string; name: string; emailVerified: boolean }>(
    `SELECT m."userId", m."organizationId", m.role, m."createdAt", u.email, u.name, u."emailVerified"
       FROM puffle_auth_member m JOIN puffle_auth_user u ON u.id = m."userId"
      WHERE m."organizationId" = $1 ORDER BY m."createdAt"`, [organizationId]
  );
}

export interface SelfhostInvitation {
  id: string;
  email: string;
  role: string;
  createdAt: Date;
  expiresAt: Date;
}

export async function selfhostPendingInvitations(organizationId: string): Promise<SelfhostInvitation[]> {
  return controlPlaneQuery<SelfhostInvitation>(
    `SELECT id, email, role, "createdAt", "expiresAt" FROM puffle_auth_invitation
      WHERE "organizationId" = $1 AND status = 'pending' AND "expiresAt" > NOW()
      ORDER BY "createdAt"`, [organizationId]
  );
}

/** Every write rechecks the administrator and their session inside the statement. */
export async function selfhostInviteMember(organizationId: string, administratorId: string, sessionId: string,
  email: string, role: "admin" | "member"): Promise<boolean> {
  const normalizedEmail = email.trim().toLowerCase();
  const id = randomBytes(24).toString("base64url");
  return withControlPlaneTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `selfhost-invite:${JSON.stringify([organizationId, normalizedEmail])}`
    ]);
    const result = await client.query<{ id: string }>(
    `INSERT INTO puffle_auth_invitation
      (id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId")
      SELECT $1, $2, $3, $4, 'pending', NOW() + INTERVAL '7 days', NOW(), $5
      WHERE EXISTS (SELECT 1 FROM puffle_auth_member m JOIN puffle_auth_session s
        ON s."userId" = m."userId" AND s.id = $6 AND s."expiresAt" > NOW()
          AND s."activeOrganizationId" = m."organizationId"
        WHERE m."organizationId" = $2 AND m."userId" = $5 AND m.role IN ('owner', 'admin'))
        AND NOT EXISTS (SELECT 1 FROM puffle_auth_member m JOIN puffle_auth_user u ON u.id = m."userId"
          WHERE m."organizationId" = $2 AND lower(u.email) = $3)
        AND NOT EXISTS (SELECT 1 FROM puffle_auth_invitation i WHERE i."organizationId" = $2
          AND lower(i.email) = $3 AND i.status = 'pending' AND i."expiresAt" > NOW())
      RETURNING id`, [id, organizationId, normalizedEmail, role, administratorId, sessionId]
    );
    return result.rows.length === 1;
  });
}

export async function selfhostRevokeInvitation(organizationId: string, administratorId: string, sessionId: string,
  invitationId: string): Promise<boolean> {
  const rows = await controlPlaneQuery<{ id: string }>(
    `UPDATE puffle_auth_invitation SET status = 'canceled'
      WHERE id = $1 AND "organizationId" = $2 AND status = 'pending'
        AND EXISTS (SELECT 1 FROM puffle_auth_member m JOIN puffle_auth_session s
          ON s."userId" = m."userId" AND s.id = $4 AND s."expiresAt" > NOW()
            AND s."activeOrganizationId" = m."organizationId"
          WHERE m."organizationId" = $2 AND m."userId" = $3 AND m.role IN ('owner', 'admin'))
      RETURNING id`, [invitationId, organizationId, administratorId, sessionId]
  );
  return rows.length === 1;
}

export async function selfhostRemoveMember(organizationId: string, administratorId: string, sessionId: string,
  userId: string): Promise<boolean> {
  const rows = await controlPlaneQuery<{ userId: string }>(
    `WITH removed AS (
      DELETE FROM puffle_auth_member WHERE "organizationId" = $1 AND "userId" = $2 AND role <> 'owner'
        AND EXISTS (SELECT 1 FROM puffle_auth_member m JOIN puffle_auth_session s
          ON s."userId" = m."userId" AND s.id = $4 AND s."expiresAt" > NOW()
            AND s."activeOrganizationId" = m."organizationId"
          WHERE m."organizationId" = $1 AND m."userId" = $3 AND m.role IN ('owner', 'admin'))
      RETURNING "userId"
    ), revoked_sessions AS (
      DELETE FROM puffle_auth_session WHERE "userId" IN (SELECT "userId" FROM removed) RETURNING id
    ), revoked_invitations AS (
      UPDATE puffle_auth_invitation SET status = 'canceled'
        WHERE "inviterId" IN (SELECT "userId" FROM removed) AND status = 'pending' RETURNING id
    ) SELECT "userId" FROM removed`, [organizationId, userId, administratorId, sessionId]
  );
  return rows.length === 1;
}
