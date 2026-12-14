import { createHash } from "node:crypto";
import { goalKickoffMessage } from "./goal-kickoff-message";

export { goalKickoffMessage } from "./goal-kickoff-message";

export function goalKickoffMessageDigest(objective: string, successCriteria: string): string {
  return createHash("sha256").update(goalKickoffMessage(objective, successCriteria)).digest("hex");
}
