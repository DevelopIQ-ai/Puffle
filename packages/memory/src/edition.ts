// Self-host has no hosted-only tables or defaults. Replaces edition.ts in the self-host copy.
import { COMPUTE_ACTIVITY_SCHEMA } from "./compute-activity-schema";

/** Self-host has no billing periods, so computer activity gets its own table. */
export const EDITION_TENANT_SCHEMA = COMPUTE_ACTIVITY_SCHEMA;

export const EDITION_CONTROL_PLANE_SCHEMA = "";

export const FIRST_WORKSPACE_METADATA: Readonly<Record<string, string>> = {};
