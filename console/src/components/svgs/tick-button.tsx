import * as React from "react"

export interface TickButtonProps extends React.SVGProps<SVGSVGElement> {
  size?: number | string
}

export const TickButton = React.forwardRef<SVGSVGElement, TickButtonProps>(
  ({ size, width = 33, height = 33, className, ...props }, ref) => {
    const filterId = React.useId()

    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 33 33"
        width={size ?? width}
        height={size ?? height}
        fill="none"
        className={className}
        {...props}
      >
        <circle
          cx={16.326}
          cy={16.323}
          r={11.412}
          stroke="currentColor"
          strokeOpacity={0.25}
        />
        <circle
          cx={16.328}
          cy={16.323}
          r={13}
          stroke="currentColor"
          strokeOpacity={0.15}
        />
        <g filter={`url(#${filterId})`}>
          <circle cx={16.323} cy={16.323} r={10.323} fill="var(--puffle-surface, #fff)" />
          <circle
            cx={16.323}
            cy={16.323}
            r={9.824}
            stroke="currentColor"
            strokeOpacity={0.2}
          />
        </g>
        <path
          fill="currentColor"
          fillRule="evenodd"
          d="m14.214 18.68 8.247-8.233 1.706 1.708-9.953 9.936-5.73-5.72 1.706-1.709 4.024 4.018Z"
          clipRule="evenodd"
        />
        <defs>
          <filter
            id={filterId}
            width={32.648}
            height={32.647}
            x={0}
            y={0}
            colorInterpolationFilters="sRGB"
            filterUnits="userSpaceOnUse"
          >
            <feFlood floodOpacity={0} result="BackgroundImageFix" />
            <feColorMatrix
              in="SourceAlpha"
              result="hardAlpha"
              values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0"
            />
            <feOffset />
            <feGaussianBlur stdDeviation={3} />
            <feComposite in2="hardAlpha" operator="out" />
            <feColorMatrix values="0 0 0 0 0.055 0 0 0 0 0.58 0 0 0 0 0.235 0 0 0 0.35 0" />
            <feBlend
              in2="BackgroundImageFix"
              result="effect1_dropShadow_3091_519"
            />
            <feBlend
              in="SourceGraphic"
              in2="effect1_dropShadow_3091_519"
              result="shape"
            />
          </filter>
        </defs>
      </svg>
    )
  }
)

TickButton.displayName = "TickButton"

export default TickButton
