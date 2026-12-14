import { consoleAuthSession } from "./auth-session";

export async function requireConsoleUser(returnBackUrl: string | (() => Promise<string>)): Promise<string> {
  const { userId, redirectToSignIn } = await consoleAuthSession();
  if (userId === null) {
    return redirectToSignIn({ returnBackUrl: typeof returnBackUrl === "string" ? returnBackUrl : await returnBackUrl() });
  }
  return userId;
}
