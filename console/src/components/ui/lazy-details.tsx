"use client";

import { useState, type ComponentProps, type ReactNode } from "react";

/**
 * A `<details>` whose body is built the first time it is opened, so a closed
 * one costs only its summary. The body starts building as the summary is
 * pressed, so it is there in the frame the details open.
 */
export function LazyDetails({ summary, children, onToggle, ...props }: Omit<ComponentProps<"details">, "children"> & {
  summary: ReactNode;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(props.open === true);
  const build = () => setOpened(true);
  return (
    <details
      {...props}
      onToggle={(event) => {
        if (event.currentTarget.open) build();
        onToggle?.(event);
      }}
    >
      <summary
        onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") build(); }}
        onPointerDown={build}
      >
        {summary}
      </summary>
      {opened ? children : null}
    </details>
  );
}
