import { mayUseConnection } from "../../../../agent/lib/private-connections";

/** UI metadata only. The deletion endpoint still authorizes every request. */
export function canDisconnectConnection(
  connection: { owner: string; name: string; member: string | null },
  isolation: "executor" | undefined,
  caller: { userId: string; canManage: boolean }
): boolean {
  if (connection.owner === "org") {
    return caller.canManage && (isolation === "executor"
      ? connection.member === null
      : mayUseConnection("org", connection.name, caller.userId));
  }
  if (connection.owner !== "user") return false;
  return isolation === "executor"
    ? connection.member === caller.userId
    : mayUseConnection("user", connection.name, caller.userId);
}
