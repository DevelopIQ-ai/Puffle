import { parseAnswers } from "eve/client";
import { z } from "zod";

export const inputWaitAnswerSchema = z.array(z.object({
  requestId: z.string().min(1).max(256), optionId: z.string().min(1).max(256).optional(), text: z.string().max(20_000).optional()
}).strict()).min(1).max(50);

export function parseNativeInputWaitAnswers(input: unknown) {
  return parseAnswers(inputWaitAnswerSchema.parse(input)
    .map(({ requestId, ...answer }) => ({ ...answer, interactionId: requestId })));
}
