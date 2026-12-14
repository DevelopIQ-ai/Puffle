import { notFound } from "next/navigation";
import { SelfhostSetup } from "@/components/selfhost/auth-forms";
import { selfhostIdentity } from "@/lib/identity-flag";

export default function SelfhostSetupPage() {
  if (!selfhostIdentity) notFound();
  return <SelfhostSetup />;
}
