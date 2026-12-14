"use client";

import { useId, type SVGProps } from "react";

import { cn } from "@/lib/utils";
import { useReducedMotion } from "@/lib/use-reduced-motion";

export type PuffleMarkProps = Omit<SVGProps<SVGSVGElement>, "children"> & {
  /**
   * `bob` is for work in flight; `greet` welcomes a new chat. Either one
   * brings the mark to life: its sheen runs across the lights, and its eyes
   * blink and glance from side to side.
   */
  animate?: "none" | "bob" | "greet";
  /** `filled` is a plain silhouette in the text colour, for illustrations built around it. */
  variant?: "artwork" | "filled";
};

/** The mascot's outline, in the artwork's 500 by 500 space. */
const BODY = "M247.715 500.005C240.418 500.005 229.433 498.083 218.491 488.943C208.251 480.391 203.032 466.641 190.564 460.776C173.371 452.682 160.585 470.875 143.319 470.88H143.308C131.012 470.88 119.611 465.667 111.194 456.188C101.548 445.328 101.303 430.401 93.6106 418.682C82.4751 401.714 62.9439 410.068 47.3293 401.359C40.0376 397.297 34.1887 391.156 30.4126 383.604C26.6939 376.172 25.1314 367.776 25.7668 358.641C26.2095 352.214 27.7928 345.302 30.4595 338.115C35.0585 325.724 43.1574 311.75 54.5324 296.583C57.7251 292.328 60.7251 288.365 63.621 284.531C69.1054 277.276 62.0064 258.656 55.8606 254.38C49.7616 250.135 44.8189 245.135 41.1835 239.51C36.2303 231.854 33.7564 223.146 34.0324 214.328C34.3137 205.182 37.5324 196.349 43.3293 188.781C49.4387 180.812 59.0429 174.464 61.8137 164.385C65.0012 152.797 60.397 136.5 54.621 126.484C49.1366 116.979 45.4335 108.875 43.3033 101.703C41.7564 96.5052 40.9751 91.6771 40.9126 86.9375C40.8137 79.3646 42.6574 72.0781 46.2512 65.8646C53.2616 53.7188 66.2147 46.474 80.897 46.474C89.5272 46.474 98.6053 48.8229 109.465 53.875C121.178 59.3229 139.282 72.2708 153.027 67.5625C170.413 61.6042 169.527 35.2812 177.157 21.4062C179.6 16.9583 182.564 13.1198 185.965 9.98958C192.965 3.54687 201.933 0 211.204 0C221.048 0 230.465 3.95833 237.725 11.1458C241.376 14.7552 244.454 19.1146 247.131 24.474C253.163 36.5365 256.704 49.6719 259.657 62.7812C261.871 72.6094 261.116 82.9271 271.579 87.7552C281.788 92.4635 295.835 88.4375 305.569 83.9948C333.767 71.1354 353.048 65.401 368.079 65.401C374.611 65.401 380.699 66.4844 386.173 68.625C394.845 72.0104 401.887 77.9271 406.538 85.7344C410.376 92.1771 414.314 102.948 411.277 117.661C409.876 124.448 407.085 131.651 402.741 139.672C395.819 152.448 387.006 164.068 377.47 175C371.637 181.688 358.465 188.901 359.335 199.323C360.204 209.74 373.298 214.604 380.98 219.276C393.366 226.818 405.09 235.406 417.579 242.828C430.465 250.479 440.329 257.505 447.741 264.297C453.147 269.25 457.282 274.125 460.376 279.188C467.689 291.156 467.793 302.016 466.59 309.016C464.069 323.708 453.803 335.443 438.418 341.208C430.626 344.13 418.694 342.62 411.907 346.745C411.902 346.745 411.897 346.75 411.887 346.755C399.933 354.036 405.553 371.719 408.345 382.323C412.085 396.516 416.835 409 408.814 422.823C401.835 434.849 389.111 442.036 374.777 442.036H374.767C364.032 442.036 353.975 438.016 344.626 433.026C334.835 427.792 321.611 407.828 308.423 414.74C295.074 421.74 298.543 453.333 292.6 466.38C288.668 475.021 284.048 481.823 278.48 487.177C269.887 495.453 258.965 500.005 247.715 500.01H247.704L247.715 500.005Z";
const LEFT_EYE = { open: "M218.117 175C218.117 175 218.117 175 218.117 175C225.913 175 232.233 180.56 232.233 187.42C232.233 203.731 232.233 220.042 232.233 236.353C232.233 243.213 225.913 248.773 218.117 248.773C218.117 248.773 218.117 248.773 218.117 248.773C218.117 248.773 218.117 248.773 218.117 248.773C210.32 248.773 204 243.213 204 236.353C204 220.042 204 203.731 204 187.42C204 180.56 210.32 175 218.117 175C218.117 175 218.117 175 218.117 175", shut: "M218.117 223C222.283 223 226.45 223 230.617 223C232.273 223 233.617 224.343 233.617 226C233.617 226 233.617 226 233.617 226C233.617 227.657 232.273 229 230.617 229C226.45 229 222.283 229 218.117 229C213.95 229 209.783 229 205.617 229C203.96 229 202.617 227.657 202.617 226C202.617 226 202.617 226 202.617 226C202.617 224.343 203.96 223 205.617 223C209.783 223 213.95 223 218.117 223" };
const RIGHT_EYE = { open: "M285.351 175C285.351 175 285.351 175 285.351 175C293.148 175 299.468 180.56 299.468 187.42C299.468 203.731 299.468 220.042 299.468 236.353C299.468 243.213 293.148 248.773 285.351 248.773C285.351 248.773 285.351 248.773 285.351 248.773C285.351 248.773 285.351 248.773 285.351 248.773C277.554 248.773 271.235 243.213 271.235 236.353C271.235 220.042 271.235 203.731 271.235 187.42C271.235 180.56 277.554 175 285.351 175C285.351 175 285.351 175 285.351 175", shut: "M285.351 223C289.518 223 293.684 223 297.851 223C299.508 223 300.851 224.343 300.851 226C300.851 226 300.851 226 300.851 226C300.851 227.657 299.508 229 297.851 229C293.684 229 289.518 229 285.351 229C281.184 229 277.018 229 272.851 229C271.194 229 269.851 227.657 269.851 226C269.851 226 269.851 226 269.851 226C269.851 224.343 271.194 223 272.851 223C277.018 223 281.184 223 285.351 223" };

/** One six-second loop of the eyes: open (o) or shut (s) at each key time. */
const BLINK_PATTERN = "oosoosoososoo";
const BLINK = {
  dur: "6s",
  repeatCount: "indefinite",
  calcMode: "spline",
  keyTimes: "0;0.2833;0.2967;0.32;0.5867;0.6;0.6233;0.85;0.8617;0.8783;0.8917;0.9117;1",
  keySplines: "0.45 0 0.55 1;0.6 0 0.9 0.5;0.2 0.9 0.3 1;0.45 0 0.55 1;0.6 0 0.9 0.5;0.2 0.9 0.3 1;0.45 0 0.55 1;0.6 0 0.9 0.5;0.2 0.9 0.3 1;0.6 0 0.9 0.5;0.2 0.9 0.3 1;0.45 0 0.55 1",
} as const;
const blink = (open: string, shut: string) => [...BLINK_PATTERN].map((state) => (state === "o" ? open : shut)).join(";");
const GLANCE = {
  keyTimes: "0;0.4;0.4367;0.5833;0.62;0.7667;0.8033;1",
  keySplines: "0.45 0 0.55 1;0.2 0.9 0.3 1;0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1;0.2 0.9 0.3 1;0.45 0 0.55 1",
  values: "0 0;0 0;10 0;10 0;-10 0;-10 0;0 0;0 0",
};

/**
 * The Puffle mascot: a dark body of tiny lights with a silver sheen across it,
 * a fine outline and two eyes. Its outline stays one screen pixel wide, so the
 * mark keeps its shape at icon sizes.
 */
export function PuffleMark({ animate = "none", variant = "artwork", className, ...props }: PuffleMarkProps) {
  const id = useId();
  const ids = {
    body: `${id}-body`,
    on: `${id}-led-on`,
    off: `${id}-led-off`,
    leds: `${id}-leds`,
    bandA: `${id}-band-a`,
    bandB: `${id}-band-b`,
    eye: `${id}-eye`,
  };
  const alive = animate !== "none";
  // SVG animations ignore the reduced-motion CSS rule, so the eyes check the setting themselves.
  const reducedMotion = useReducedMotion();
  const blinking = alive && !reducedMotion;
  const filled = variant === "filled";
  return (
    <svg
      viewBox="-4 -4 508 508"
      className={cn("puffle-mark", animate === "bob" && "puffle-mark-working", animate === "greet" && "puffle-mark-greeting", className)}
      aria-hidden="true"
      {...props}
    >
      <defs>
        <clipPath id={ids.body}><path d={BODY} /></clipPath>
        <pattern id={ids.on} width={6} height={6} patternUnits="userSpaceOnUse"><circle cx={3} cy={3} r={2.15} fill="#fff" /></pattern>
        <pattern id={ids.off} width={6} height={6} patternUnits="userSpaceOnUse"><circle cx={3} cy={3} r={2.15} fill="#0b0c0e" /></pattern>
        <mask id={ids.leds} maskUnits="userSpaceOnUse" x={0} y={0} width={500} height={500}><rect width={500} height={500} fill={`url(#${ids.on})`} /></mask>
        <linearGradient id={ids.bandA} x1={0} y1={0} x2={420} y2={0} gradientUnits="userSpaceOnUse" spreadMethod="repeat">
          <stop offset={0} stopColor="#1a1d22" stopOpacity={0} />
          <stop offset={0.16} stopColor="#3b4452" stopOpacity={0.35} />
          <stop offset={0.3} stopColor="#7a8698" stopOpacity={0.8} />
          <stop offset={0.4} stopColor="#e7eaee" />
          <stop offset={0.46} stopColor="#fbf8f2" />
          <stop offset={0.54} stopColor="#9aa6b6" stopOpacity={0.85} />
          <stop offset={0.68} stopColor="#3b4452" stopOpacity={0.3} />
          <stop offset={0.82} stopColor="#1a1d22" stopOpacity={0} />
          <stop offset={1} stopColor="#1a1d22" stopOpacity={0} />
        </linearGradient>
        <linearGradient id={ids.bandB} x1={0} y1={0} x2={900} y2={0} gradientUnits="userSpaceOnUse" spreadMethod="repeat">
          <stop offset={0} stopColor="#5d6878" stopOpacity={0} />
          <stop offset={0.12} stopColor="#5d6878" stopOpacity={0.55} />
          <stop offset={0.2} stopColor="#c9d0d9" stopOpacity={0.75} />
          <stop offset={0.3} stopColor="#5d6878" stopOpacity={0.35} />
          <stop offset={0.45} stopColor="#5d6878" stopOpacity={0} />
          <stop offset={1} stopColor="#5d6878" stopOpacity={0} />
        </linearGradient>
        <linearGradient id={ids.eye} x1={0} y1={175} x2={0} y2={249} gradientUnits="userSpaceOnUse">
          <stop stopColor="#7d8189" />
          <stop offset={1} stopColor="#eceef1" />
          {blinking && <animate attributeName="y1" values={blink("175", "214")} {...BLINK} />}
          {blinking && <animate attributeName="y2" values={blink("249", "238")} {...BLINK} />}
        </linearGradient>
      </defs>
      <g className="puffle-mark-body">
        {filled ? (
          <path className="puffle-mark-fill" d={BODY} />
        ) : (
          <g clipPath={`url(#${ids.body})`}>
            <rect width={500} height={500} fill="#000000" />
            <rect width={500} height={500} fill={`url(#${ids.off})`} />
            <g mask={`url(#${ids.leds})`}>
              <rect width={500} height={500} fill="#20242a" opacity={0.1} />
              <g className="puffle-mark-sheen">
                <g transform="rotate(-18 250 250)" opacity={0.28}>
                  <g className={alive ? "puffle-mark-wave-b" : undefined}><rect x={-1200} y={-700} width={3200} height={1900} fill={`url(#${ids.bandB})`} /></g>
                </g>
                <g transform="rotate(-32 250 250)" opacity={0.45}>
                  <g className={alive ? "puffle-mark-wave-a" : undefined}><rect x={-1400} y={-700} width={2900} height={1900} fill={`url(#${ids.bandA})`} /></g>
                </g>
              </g>
            </g>
          </g>
        )}
        <g className="puffle-mark-eyes" fill={filled ? undefined : `url(#${ids.eye})`}>
          {blinking && <animateTransform attributeName="transform" type="translate" dur="6s" repeatCount="indefinite" calcMode="spline" {...GLANCE} />}
          <path d={LEFT_EYE.open}>{blinking && <animate attributeName="d" values={blink(LEFT_EYE.open, LEFT_EYE.shut)} {...BLINK} />}</path>
          <path d={RIGHT_EYE.open}>{blinking && <animate attributeName="d" values={blink(RIGHT_EYE.open, RIGHT_EYE.shut)} {...BLINK} />}</path>
        </g>
        {!filled && <path className="puffle-mark-outline" d={BODY} fill="none" stroke="#9a9fa7" strokeWidth={1} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      </g>
    </svg>
  );
}
