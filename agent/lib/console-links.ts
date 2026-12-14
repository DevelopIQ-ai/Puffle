import { consoleOrigin } from "./console-origin.ts";

export interface PluginLocation {
  plugin: string;
  section?: "accounts" | "permissions";
  account?: string;
}

export function pluginPath(location?: PluginLocation): string {
  if (!location) return "/plugins";
  const query = new URLSearchParams({ plugin: location.plugin });
  if (location.section) query.set("section", location.section);
  if (location.account) query.set("account", location.account);
  return `/plugins?${query}`;
}

export function pluginLocation(search: string): PluginLocation | null {
  const query = new URLSearchParams(search);
  const plugin = query.get("plugin");
  if (!plugin || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(plugin)) return null;
  const section = query.get("section");
  const account = query.get("account");
  return {
    plugin,
    ...(section === "accounts" || section === "permissions" ? { section } : {}),
    ...(account && /^(org|user)\.[A-Za-z0-9_.-]{1,124}$/u.test(account) ? { account } : {})
  };
}

export function consoleUrl(path: string): string {
  const origin = consoleOrigin();
  return origin === null ? path : new URL(path, origin).href;
}

export function pluginLinks(plugin: string, account?: string) {
  return {
    plugin: consoleUrl(pluginPath({ plugin })),
    accounts: consoleUrl(pluginPath({ plugin, section: "accounts", account })),
    permissions: consoleUrl(pluginPath({ plugin, section: "permissions", account }))
  };
}
