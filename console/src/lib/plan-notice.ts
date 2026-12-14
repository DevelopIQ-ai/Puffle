/** A banner about the workspace plan, shown above the console. */
export interface FreePlanNotice {
  kind: "credit_exhausted" | "credit_low";
  message: string;
  action: { label: string; href: "/pricing" };
}
