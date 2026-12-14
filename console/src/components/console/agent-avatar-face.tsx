import type { AgentExpression } from "../../lib/agent-avatar";

const INK = "#55203d";

type Mood = Exclude<AgentExpression, "sleepy">;

const PUPILS = {
  calm: [[728, 552, 46, 76], [944, 530, 46, 76]],
  happy: [[724, 554, 49, 83], [947, 532, 49, 83]],
  curious: [[750, 540, 42, 75], [972, 511, 44, 80]],
  focused: [[732, 561, 42, 63], [937, 539, 42, 63]],
  worried: [[736, 569, 43, 67], [937, 548, 43, 67]],
} as const satisfies Record<Mood, readonly (readonly [number, number, number, number])[]>;

function Pupils({ mood, className = "agent-avatar-gaze" }: { mood: Mood; className?: string }) {
  return (
    <g className={className}>
      {PUPILS[mood].map(([x, y, rx, ry]) => (
        <g className="agent-avatar-pupil" key={x}>
          <g className="agent-avatar-eye">
            <ellipse cx={x} cy={y} rx={rx} ry={ry} fill={INK} />
            <ellipse cx={x - 9} cy={y - 31} rx={Math.min(26, rx * .55)} ry={Math.min(29, ry * .4)} fill="white" stroke="none" />
          </g>
        </g>
      ))}
    </g>
  );
}

export function AgentAvatarFace({ mood, className }: { mood: AgentExpression; className: string }) {
  return (
    <g className={className} fill="none" stroke={INK} strokeLinecap="round" strokeLinejoin="round" data-face={mood}>
      {mood === "sleepy" ? <>
        <path className="agent-avatar-lids" d="M672 552 Q724 597 776 552 M895 531 Q947 576 999 531" strokeWidth={20} />
        <Pupils mood="calm" className="agent-avatar-gaze agent-avatar-peek" />
      </> : <Pupils mood={mood} />}
      {mood === "happy" && <path d="M578 1100 Q810 1244 1118 1070" strokeWidth={20} />}
      {mood === "calm" && <path d="M752 1128 Q850 1176 950 1120" strokeWidth={17} />}
      {mood === "focused" && <>
        <path d="M654 463 L788 499 M879 476 L1012 433" strokeWidth={21} />
        <path d="M740 1140 Q835 1123 944 1122" strokeWidth={18} />
      </>}
      {mood === "sleepy" && <path d="M793 1136 Q843 1163 891 1131" strokeWidth={15} />}
      {mood === "worried" && <>
        <path d="M650 461 Q718 459 775 419 M877 407 Q935 440 1004 432" strokeWidth={19} />
        <path d="M740 1169 Q851 1087 972 1155" strokeWidth={18} />
      </>}
      {mood === "curious" && <>
        <path d="M647 430 Q708 375 772 407" strokeWidth={17} />
        <path d="M730 1141 Q879 1166 1000 1086" strokeWidth={18} />
      </>}
    </g>
  );
}
