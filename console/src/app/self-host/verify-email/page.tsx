import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SelfhostEmailVerification } from "@/components/selfhost/email-verification";
import { selfhostIdentity } from "@/lib/identity-flag";

export const metadata: Metadata = { referrer: "no-referrer" };

export default async function SelfhostVerifyEmailPage({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  if (!selfhostIdentity) notFound();
  const { error } = await searchParams;
  return <SelfhostEmailVerification failedProof={error !== undefined} />;
}
