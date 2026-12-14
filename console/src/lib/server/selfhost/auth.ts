import { hkdfSync, timingSafeEqual } from "node:crypto";
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import type { BetterAuthOptions, BetterAuthPlugin, GenericEndpointContext } from "@better-auth/core";
import { APIError, createAuthEndpoint, isAPIError } from "better-auth/api";
import { betterAuth } from "better-auth";
import { setSessionCookie } from "better-auth/cookies";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { PostgresDialect } from "kysely";
import { Pool } from "pg";
import { z } from "zod";
import { controlPlaneConnectionString, ensureDeploymentSecrets, ensureSelfhostAuthSchema } from "@puffle/memory";
import { authProvider } from "../../../../../agent/lib/auth-provider";
import { selfhostAuthUrlOptions } from "./url";
import { selfhostEmailVerificationConfigured, sendSelfhostVerificationEmail } from "./email";

/**
 * The self-host install's own accounts: better-auth over the deployment
 * database, ported from `vendor/executor/apps/hosted/self-host` without its
 * Effect plumbing. Exactly one organization exists per install: the first
 * account creates it through setup, everyone else joins by invitation, and
 * every session's active organization is forced to it.
 */

const credentials = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.email(),
  password: z.string().min(8).max(128)
});

interface OrganizationRow {
  id: string;
}

interface InvitationRow {
  id: string;
  email: string;
  organizationId: string;
  role: string;
  status: string;
  expiresAt: Date;
}

/** Adapter failures are the database being down; auth failures are APIErrors already. */
function unavailable(cause: unknown): APIError {
  return isAPIError(cause)
    ? cause
    : new APIError("SERVICE_UNAVAILABLE", { message: "Authentication is unavailable. Try again." });
}

async function guarded<A>(run: () => Promise<A>): Promise<A> {
  try {
    return await run();
  } catch (cause) {
    throw unavailable(cause);
  }
}

function uniqueViolation(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const error = cause as { code?: unknown; cause?: unknown };
  return error.code === "23505" || (error.cause !== cause && uniqueViolation(error.cause));
}

function requireOwnerSetupToken(request: Request | undefined): void {
  const configured = process.env.PUFFLE_SETUP_TOKEN ?? "";
  const submitted = request?.headers.get("x-puffle-setup-token") ?? "";
  const expected = Buffer.from(configured);
  const actual = Buffer.from(submitted);
  if (configured.length < 32 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new APIError("FORBIDDEN", { message: "An administrator's setup token is required." });
  }
}

async function adapterFor(ctx: GenericEndpointContext) {
  return guarded(() => getCurrentAdapter(ctx.context.adapter));
}

/**
 * The one organization this install is allowed to have. Setup guarantees a
 * self-host deployment never holds a second; anything else means the database
 * is not this install's.
 */
async function instanceOrganization(ctx: GenericEndpointContext): Promise<OrganizationRow> {
  const adapter = await adapterFor(ctx);
  const organizations = await guarded(() => adapter.findMany({ model: "organization", limit: 2 }));
  if (organizations.length !== 1) {
    throw new APIError("FORBIDDEN", {
      message: "The instance must have exactly one organization. Contact its administrator."
    });
  }
  return organizations[0] as OrganizationRow;
}

/**
 * Only the setup and invitation endpoints may create an account, and only a
 * member may hold a session. The second hook also forces every session's
 * active organization, so a member never has to pick one.
 */
const databaseHooks: NonNullable<BetterAuthOptions["databaseHooks"]> = {
  user: {
    create: {
      before: async (_user, ctx) => {
        if (ctx?.path === "/self-host/setup" || ctx?.path === "/self-host/register") return;
        throw new APIError("FORBIDDEN", {
          message: "Create the first account through setup, or use an invitation."
        });
      }
    }
  },
  session: {
    create: {
      before: async (session, ctx) => {
        if (!ctx) throw new APIError("FORBIDDEN", { message: "A sign-in request is required." });
        const adapter = await adapterFor(ctx);
        const org = await instanceOrganization(ctx);
        const member = await guarded(() =>
          adapter.findOne({
            model: "member",
            where: [
              { field: "userId", value: session.userId },
              { field: "organizationId", value: org.id }
            ]
          })
        );
        if (member === null) {
          throw new APIError("FORBIDDEN", { message: "Your account is not a member of this instance." });
        }
        return { data: { ...session, activeOrganizationId: org.id } };
      }
    }
  }
};

/**
 * The shared body of setup and invitation redemption: inside one transaction,
 * either create the instance's organization and its owner, or redeem a
 * pending invitation, then seat the member and start their session.
 */
async function register(
  ctx: GenericEndpointContext,
  input: z.infer<typeof credentials>,
  admission: { readonly organizationName: string } | { readonly invitation: string }
) {
  const result = await guarded(() =>
    runWithTransaction(ctx.context.adapter, async () => {
      const adapter = await adapterFor(ctx);
      const email = input.email.toLowerCase();
      let organizationId: string;
      let role: string;
      if ("organizationName" in admission) {
        const users = await adapter.count({ model: "user" });
        const organizations = await adapter.count({ model: "organization" });
        if (users !== 0 || organizations !== 0) {
          throw new APIError("FORBIDDEN", {
            message: "Setup is already complete. Sign in or ask an administrator for an invitation."
          });
        }
        const org = (await adapter.create({
          model: "organization",
          data: { name: admission.organizationName, slug: "puffle", createdAt: new Date() }
        })) as OrganizationRow;
        organizationId = org.id;
        role = "owner";
      } else {
        const org = await instanceOrganization(ctx);
        const invitation = (await adapter.findOne({
          model: "invitation",
          where: [{ field: "id", value: admission.invitation }]
        })) as InvitationRow | null;
        if (
          invitation === null ||
          invitation.status !== "pending" ||
          new Date(invitation.expiresAt).getTime() <= Date.now() ||
          invitation.email.toLowerCase() !== email ||
          invitation.organizationId !== org.id
        ) {
          throw new APIError("FORBIDDEN", {
            message: "This invitation is invalid, expired, or for a different email."
          });
        }
        organizationId = org.id;
        if (!["admin", "member"].includes(invitation.role)) {
          throw new APIError("FORBIDDEN", { message: "This invitation has an unsupported role." });
        }
        role = invitation.role;
        // Claim the invitation in one guarded write: a revoke landing between
        // the read above and this update makes it match nothing, and a link
        // that no longer claims anyone must not still admit a member.
        const claimed = await adapter.update({
          model: "invitation",
          where: [
            { field: "id", value: invitation.id },
            { field: "status", value: "pending" },
            { field: "expiresAt", value: new Date(), operator: "gt" }
          ],
          update: { status: "accepted" }
        });
        if (claimed === null) {
          throw new APIError("FORBIDDEN", {
            message: "This invitation is invalid, expired, or for a different email."
          });
        }
      }
      const existing = await ctx.context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
      let user: { id: string };
      if (existing !== null) {
        // A new invitation can readmit a removed member, but cannot replace their password.
        const account = existing.accounts.find((entry: { providerId: string }) => entry.providerId === "credential");
        const passwordHash = account === undefined ? undefined : (account as { password?: string }).password;
        const verified = passwordHash !== undefined
          && await ctx.context.password.verify({ hash: passwordHash, password: input.password });
        if (!verified) {
          throw new APIError("FORBIDDEN", { message: "Use your existing password to accept this invitation." });
        }
        user = existing.user;
      } else {
        const hash = await ctx.context.password.hash(input.password);
        const created = await ctx.context.internalAdapter.createUser(
          { name: input.name, email, emailVerified: false },
          { method: "email-password" }
        );
        await ctx.context.internalAdapter.linkAccount({
          userId: created.id,
          accountId: created.id,
          providerId: "credential",
          password: hash
        });
        user = created;
      }
      await adapter.create({
        model: "member",
        data: { organizationId, userId: user.id, role, createdAt: new Date() }
      });
      const session = await ctx.context.internalAdapter.createSession(user.id);
      if (!session) throw new APIError("INTERNAL_SERVER_ERROR");
      return { user, session };
    }).catch((cause: unknown) => {
      if ("organizationName" in admission && uniqueViolation(cause)) {
        throw new APIError("FORBIDDEN", {
          message: "Setup is already complete. Sign in or ask an administrator for an invitation."
        });
      }
      throw cause;
    })
  );
  await setSessionCookie(ctx, result as Parameters<typeof setSessionCookie>[1]);
  return ctx.json({ status: true });
}

/** Public capability discovery contains no users, emails, or credentials. */
const registrationPlugin: BetterAuthPlugin = {
  id: "puffle-selfhost-registration",
  endpoints: {
    selfHostConfiguration: createAuthEndpoint("/self-host/config", { method: "GET" }, async (ctx) => {
      const adapter = await adapterFor(ctx);
      const users = await guarded(() => adapter.count({ model: "user" }));
      const organizations = await guarded(() => adapter.count({ model: "organization" }));
      return ctx.json({ setup: users === 0 && organizations === 0, emailVerification: selfhostEmailVerificationConfigured() });
    }),
    setupSelfHost: createAuthEndpoint(
      "/self-host/setup",
      {
        method: "POST",
        body: credentials.extend({ organizationName: z.string().trim().min(1).max(100) })
      },
      async (ctx) => {
        requireOwnerSetupToken(ctx.request);
        return register(ctx, ctx.body, { organizationName: ctx.body.organizationName });
      }
    ),
    registerSelfHost: createAuthEndpoint(
      "/self-host/register",
      { method: "POST", body: credentials.extend({ invitation: z.string().min(1) }) },
      async (ctx) => register(ctx, ctx.body, { invitation: ctx.body.invitation })
    )
  }
};

export function selfhostCookieSecret(): string {
  const secret = Buffer.from(process.env.PUFFLE_AUTH_SECRET ?? "", "base64");
  if (secret.length !== 32 || secret.toString("base64") !== process.env.PUFFLE_AUTH_SECRET ||
      secret.equals(Buffer.from(process.env.PUFFLE_CONFIG_KEY ?? "", "base64"))) {
    throw new Error("Self-host authentication requires a separate 32-byte PUFFLE_AUTH_SECRET.");
  }
  return Buffer.from(hkdfSync("sha256", secret, "", "puffle:console-cookie:v1", 32)).toString("base64url");
}

function buildSelfhostAuth() {
  return betterAuth({
    appName: "puffle",
    secret: selfhostCookieSecret(),
    ...selfhostAuthUrlOptions(),
    // transaction: true, as the vendored self-host implementation does: register
    // claims an invitation and seats a member in one unit, so a failure mid-way
    // (a wrong existing password, a dead pool) must roll back rather than leave
    // a consumed invitation or an ownerless organization.
    database: {
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: controlPlaneConnectionString() }) }),
      type: "postgres",
      transaction: true
    },
    emailAndPassword: { enabled: true, disableSignUp: true },
    emailVerification: { sendVerificationEmail: sendSelfhostVerificationEmail, expiresIn: 900, autoSignInAfterVerification: false },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      customRules: { "/sign-in/email": { window: 60, max: 5 }, "/send-verification-email": { window: 60, max: 3 } }
    },
    user: { modelName: "puffle_auth_user" },
    session: { modelName: "puffle_auth_session", cookieCache: { enabled: false } },
    account: { modelName: "puffle_auth_account" },
    verification: { modelName: "puffle_auth_verification" },
    databaseHooks,
    plugins: [
      organization({
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        schema: {
          organization: { modelName: "puffle_auth_organization" },
          member: { modelName: "puffle_auth_member" },
          invitation: { modelName: "puffle_auth_invitation" }
        }
      }),
      registrationPlugin
    ]
  });
}

type SelfhostAuth = ReturnType<typeof buildSelfhostAuth>;

let auth: SelfhostAuth | null = null;
let migrated: Promise<void> | null = null;

export function selfhostAuth(): SelfhostAuth {
  if (authProvider() !== "selfhost") {
    throw new Error("self-host auth requires PUFFLE_AUTH_PROVIDER=selfhost");
  }
  auth ??= buildSelfhostAuth();
  return auth;
}

/** Puffle owns the DDL and version record; the pinned library only checks compatibility. */
export function migrateSelfhostAuth(): Promise<void> {
  // The sealing key is generated into the control plane on first boot, so an
  // install that never set PUFFLE_CONFIG_KEY has to let the deployment secrets
  // load before the auth object is built. Every route funnels through here.
  migrated ??= ensureDeploymentSecrets()
    .then(() => ensureSelfhostAuthSchema())
    .then(async () => {
      const plan = await getMigrations(selfhostAuth().options);
      if (plan.toBeCreated.length || plan.toBeAdded.length || plan.toBeAddedIndexes.length || plan.unsafeChanges.length || plan.schemaProblems.length) {
        throw new Error("Self-host authentication schema is absent or incompatible. Apply the matching Puffle version.");
      }
    })
    .catch((cause) => {
      // A transient failure (postgres down, secrets unreadable) must not pin
      // auth to that rejection: the next request retries the migration.
      migrated = null;
      throw cause;
    });
  return migrated;
}
