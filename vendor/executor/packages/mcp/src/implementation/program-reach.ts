/** Conservative discovery selection, backported from Executor v2's on-demand catalog. */
import { parse } from "acorn";

type Node = { type: string; [key: string]: unknown };
const node = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value;
const literal = (value: unknown): string | undefined =>
  node(value) && value.type === "Literal" && typeof value.value === "string"
    ? value.value
    : undefined;

/** Dynamic access keeps the full catalog. This selects discovery, never authorization. */
export function programApps(code: string): ReadonlySet<string> | "all" {
  const apps = new Set<string>();
  let all = false;
  const visit = (current: Node, parent?: Node) => {
    if (current.type === "Identifier" && current.name === "tools") {
      if (parent?.type !== "MemberExpression" || parent.object !== current) {
        all = true;
        return;
      }
      const app =
        parent.computed === true
          ? literal(parent.property)
          : node(parent.property) && parent.property.type === "Identifier"
            ? String(parent.property.name)
            : undefined;
      if (app === undefined) {
        all = true;
        return;
      }
      if (app === "search") {
        // A literal scoped search can inspect only its app. Other searches need every app.
        return;
      }
      // CodeMode supports both nested paths and tools["app.operation"] aliases.
      apps.add(app.split(".")[0]!);
    }
    if (
      current.type === "MemberExpression" &&
      node(current.object) &&
      current.object.type === "Identifier" &&
      current.object.name === "tools" &&
      (current.computed === true
        ? literal(current.property)
        : node(current.property)
          ? current.property.name
          : undefined) === "search"
    ) {
      const args =
        parent?.type === "CallExpression" && parent.callee === current
          ? parent.arguments
          : undefined;
      const input = Array.isArray(args) && args.length === 1 ? args[0] : undefined;
      const properties =
        node(input) && input.type === "ObjectExpression" ? input.properties : undefined;
      const scopes =
        Array.isArray(properties) &&
        properties.every((p) => node(p) && p.type === "Property" && p.computed !== true)
          ? properties.filter(
              (p) =>
                node(p) &&
                (node(p.key) && p.key.type === "Identifier" ? p.key.name : literal(p.key)) ===
                  "namespace",
            )
          : [];
      const namespace = scopes.length === 1 ? scopes[0] : undefined;
      const scope = node(namespace) ? literal(namespace.value) : undefined;
      if (scope === undefined || scope === "" || scope === "tools" || scope === "tools.")
        all = true;
      else apps.add((scope.startsWith("tools.") ? scope.slice(6) : scope).split(".")[0]!);
    }
    // CodeMode also exposes a global search, whose catalog includes every app.
    if (
      current.type === "Identifier" &&
      current.name === "search" &&
      !(
        parent?.type === "MemberExpression" &&
        parent.property === current &&
        parent.computed !== true
      )
    )
      all = true;
    for (const value of Object.values(current)) {
      if (node(value)) visit(value, current);
      else if (Array.isArray(value))
        for (const child of value) if (node(child)) visit(child, current);
    }
  };
  try {
    visit(
      parse(code, {
        ecmaVersion: "latest",
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
      }) as unknown as Node,
    );
    return all ? "all" : apps;
  } catch {
    return "all";
  }
}
