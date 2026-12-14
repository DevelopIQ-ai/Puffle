export function selfhostAuthUrlOptions(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.PUFFLE_PUBLIC_URL?.trim() ?? "";
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error("Self-host authentication requires an explicit PUFFLE_PUBLIC_URL origin.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      (configured !== url.origin && configured !== `${url.origin}/`) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PUFFLE_PUBLIC_URL must be an HTTPS origin without credentials, path, query or fragment (HTTP is allowed on loopback only).");
  }
  return {
    baseURL: url.origin,
    trustedOrigins: [url.origin],
    advanced: { useSecureCookies: url.protocol === "https:" }
  };
}
