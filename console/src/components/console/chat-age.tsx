import { shortRelativeTime } from "@/lib/relative-time";
import { Hint } from "@/components/ui/hint";

/** When the chat last moved, at the row's right edge: "4m", "6h", "3d". */
export function ChatAge({ at, now }: { at: string; now: number }) {
  const age = shortRelativeTime(at, now);
  if (age === null) return null;
  return (
    <Hint label={new Date(at).toLocaleString()}>
      <time className="agent-age" dateTime={at}>
        {age}
      </time>
    </Hint>
  );
}
