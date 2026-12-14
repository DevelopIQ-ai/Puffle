/* Model-emitted grounding tokens are provider plumbing, not answer text:
   they must never reach the person. Grounded-search replies mark citations
   with private-use delimiters (`\uE200cite\uE202turn0search0\uE201`) that
   render as empty boxes, and the same tokens also arrive glued together
   (`citeturn0search3`) where a transport already dropped those bytes. */
const PROVIDER_CITATION_SEQUENCE = /\s*\ue200cite(?:\ue202[^\ue200\ue201\ue202]*)*\ue201\s*/gu;
const PROVIDER_PRIVATE_USE = /[\uE000-\uF8FF]/gu;
const MODEL_CITATION_TOKEN = /\s*cite(?:turn\d+search\d+)+\s*/giu;

/** Drop provider citation plumbing from model text before a person sees it. */
export function stripModelCitationTokens(text: string): string {
  // Removing leftover private-use bytes collapses an incomplete marker into
  // the glued-token form, which the citation token pattern then removes.
  return text
    .replace(PROVIDER_CITATION_SEQUENCE, " ")
    .replace(PROVIDER_PRIVATE_USE, "")
    .replace(MODEL_CITATION_TOKEN, " ");
}
