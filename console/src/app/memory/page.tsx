import { redirect } from "next/navigation";

/**
 * Memory is a Settings section now, at /settings/memory. The old address is
 * kept as a redirect so existing links and bookmarks still land on it.
 */
export default function MemoryPage() {
  redirect("/settings/memory");
}
