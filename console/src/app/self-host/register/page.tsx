import { notFound } from "next/navigation";
import { SelfhostRegister } from "@/components/selfhost/auth-forms";
import { selfhostIdentity } from "@/lib/identity-flag";

export default async function SelfhostRegisterPage({ searchParams }: {
  searchParams: Promise<{ invitation?: string | string[] }>
}) {
  if (!selfhostIdentity) notFound();
  const { invitation } = await searchParams;
  return <SelfhostRegister invitation={typeof invitation === "string" ? invitation : ""} />;
}
