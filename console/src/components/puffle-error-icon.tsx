"use client";

import type { SVGProps } from "react";
import { PuffleMark } from "@/components/puffle-mark";
import { cn } from "@/lib/utils";

export function PuffleErrorIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
  return (
    <svg
      width="69"
      height="69"
      viewBox="0 0 69 69"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn("puffle-error-icon", className)}
      aria-hidden="true"
      {...props}
    >
      <PuffleMark variant="filled" x={0} y={2} width={60} height={62} />
      <path className="puffle-error-wrench" d="M64.3421 28.9727C64.6927 26.9203 64.1801 24.9961 62.2877 23.7207L61.5231 28.1985L58.6916 29.3317L56.3958 27.326L57.1712 22.783C55.4786 23.4263 53.822 25.018 53.4625 27.1215C53.023 29.6946 54.4714 32.1549 56.7863 33.1303L56.8083 45.3663C55.1309 46.0562 53.8255 47.5518 53.4715 49.4655C53.0933 51.5128 53.9003 53.5033 55.406 54.736C55.406 54.736 57.6985 56.6332 60.5085 55.7438C62.4144 55.141 63.9522 53.5663 64.3399 51.4678C64.7889 49.0368 63.5679 46.685 61.4893 45.5883L61.4668 32.9432C62.9365 32.1712 64.0395 30.7442 64.3421 28.9727ZM61.8955 50.6183L60.4483 53.4274H57.5532L56.106 50.6183L57.5532 47.8092H60.4483L61.8955 50.6183Z" />
    </svg>
  );
}
