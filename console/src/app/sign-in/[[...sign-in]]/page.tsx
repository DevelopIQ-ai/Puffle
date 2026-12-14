import { SelfhostSignIn } from "@/components/selfhost/auth-forms";
import { safeReturnBackUrl } from "@/lib/selfhost-return-url";

export default async function SignInPage({ searchParams }: {
  searchParams: Promise<{ returnBackUrl?: string | string[] }>
}) {
  const { returnBackUrl } = await searchParams;
  return <SelfhostSignIn returnBackUrl={safeReturnBackUrl(typeof returnBackUrl === "string" ? returnBackUrl : undefined)} />;
}
