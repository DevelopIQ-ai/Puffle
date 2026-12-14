# Puffle brand marks

Every mark here is traced from `console/public/puffle-mark.png`, so the logo and
the favicon are the same silhouette: an outline body with two rounded slit eyes.

Four colourways plus `white` for dark backgrounds:

| colour | hex |
| --- | --- |
| red | `#C40000` |
| blue | `#0F52C7` |
| green | `#0E8F44` |
| black | `#141414` |
| white | `#FFFFFF` |

Forms, each as `puffle-<colour>-<form>.svg`:

*   no suffix: the outline mark, the primary form.
*   `solid`: filled body with the eyes knocked out, for anything under ~24px
    where the outline closes up.
*   `lockup`: the mark beside the `puffle` wordmark.
*   `blink`: 4s loop, blinks and glances left and right.
*   `bob`: 2.4s loop, floats with squash and stretch.
*   `melt`: 5.4s loop, collapses into a puddle and pulls itself back together.
    Nothing renders it yet, and at ~390 kb it keyframes the whole outline, so
    prefer the shorter loops in the ui.

`favicon/puffle-<colour>-<size>.png` is the solid form at 16, 32, 48 and 180.
The console's own favicon is unchanged.

The loops animate natively in the browser (SMIL, no JS), so they can be used
straight from an `<img>`. The ui does not: `src/components/puffle-mark.tsx`
inlines the outline and animates it in CSS instead, so the mark inherits the
surrounding text colour and honours `prefers-reduced-motion`.
