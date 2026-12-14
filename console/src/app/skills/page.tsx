import { redirect } from "next/navigation";
import { productReturnUrl, type ProductSearchParams } from "@/lib/product-entry-auth";

export default async function SkillsPage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  redirect(productReturnUrl("/settings/skills", await searchParams));
}
