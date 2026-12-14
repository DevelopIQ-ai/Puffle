import NextLink from "next/link";
import type { ComponentProps } from "react";

/** Public documentation navigation fetches only after a visitor follows a link. */
export function PublicLink(props: ComponentProps<typeof NextLink>) {
  return <NextLink {...props} prefetch={false} />;
}
