"use client";

import { useEffect, useState } from "react";
import { Hint } from "@/components/ui/hint";

const AVATAR_COLORS = ["#1a73e8", "#0f9d58", "#9334e6", "#d93025", "#e37400", "#007b83"] as const;

function ownerInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]}${parts.at(-1)![0]}`.toUpperCase();
}

function ownerColor(name: string): string {
  const hash = [...name].reduce((value, character) => ((value * 31) + character.charCodeAt(0)) >>> 0, 0);
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

/**
 * A person as a circle: their profile picture when their account has one, and
 * their initials on a colour drawn from their name when it does not, or when
 * the picture fails to load. A broken image is never one of the outcomes.
 */
export function OwnerAvatar({
  name,
  imageUrl = null,
  className = "market-user-badge owner",
  title,
  tone = "color",
  ariaLabel = `Owned by ${name}`
}: {
  name: string;
  imageUrl?: string | null;
  className?: string;
  title?: string;
  /** "muted" drops the per-person colour, for a column of many of them. */
  tone?: "color" | "muted";
  ariaLabel?: string;
}) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [imageUrl]);
  const picture = imageUrl !== null && imageUrl.length > 0 && !broken;
  const muted = tone === "muted";
  return (
    <Hint label={title}>
      <span
        aria-label={ariaLabel}
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full leading-none select-none ${
          muted
            ? "bg-tray text-[#7A7979] dark:text-muted-foreground [&_img]:grayscale"
            : "text-white"
        } ${className}`}
        role="img"
        style={picture || muted ? undefined : { backgroundColor: ownerColor(name) }}
      >
        {picture ? (
          <img
            alt=""
            className="owner-avatar-image"
            onError={() => setBroken(true)}
            referrerPolicy="no-referrer"
            src={imageUrl}
          />
        ) : (
          <span className="leading-none select-none flex items-center justify-center translate-y-[0.5px]">
            {ownerInitials(name)}
          </span>
        )}
      </span>
    </Hint>
  );
}
