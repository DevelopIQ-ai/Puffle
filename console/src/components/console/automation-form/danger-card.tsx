"use client";

import type { ReactNode } from "react";
import { FieldLabel, MutedText } from "@/components/ui/typography";

/** A bordered card holding one action that cannot be undone. */
export function DangerCard({
  title,
  description,
  action,
}: {
  title: ReactNode;
  description: ReactNode;
  action: ReactNode;
}) {
  return (
    <section className="flex items-center justify-between gap-3 rounded-[10px] border border-[#EAEAEA] bg-card p-3.5 dark:border-border">
      <div>
        <FieldLabel>{title}</FieldLabel>
        <MutedText className="mt-0.5">{description}</MutedText>
      </div>
      {action}
    </section>
  );
}
