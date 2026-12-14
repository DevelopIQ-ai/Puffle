"use client";

import { useCallback, useEffect, useState } from "react";
import { listAnswerRatings, rateAnswer, type AnswerRating } from "./console-api";

export interface AnswerRatingsState {
  /** The rating on each answer of this chat, by message id. */
  ratings: Record<string, AnswerRating>;
  /** Rates an answer, or takes the rating back when the same thumb is clicked again. */
  rate: (messageId: string, rating: AnswerRating) => void;
}

/**
 * The thumbs on this chat's answers. A rating is the reader's own judgement
 * rather than anything eve recorded, so it is kept in the org's database and
 * read back when the chat is reopened: a thumb that disappears on reload is a
 * button that only pretended to do something.
 *
 * The click is applied locally first and rolled back if the write fails, since
 * a thumb should light up under the cursor rather than after a round trip.
 */
export function useAnswerRatings(sessionId: string | undefined): AnswerRatingsState {
  const [ratings, setRatings] = useState<Record<string, AnswerRating>>({});

  useEffect(() => {
    if (sessionId === undefined) return;
    let live = true;
    // A chat with no ratings, or one this browser may not read, leaves the
    // answers unrated rather than putting an error over the transcript: nothing
    // the reader asked for has failed yet.
    void listAnswerRatings(sessionId)
      .then((loaded) => {
        if (live) setRatings(loaded);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [sessionId]);

  const rate = useCallback(
    (messageId: string, rating: AnswerRating) => {
      if (sessionId === undefined) return;
      const previous = ratings[messageId];
      const next = previous === rating ? null : rating;
      setRatings((current) => {
        const updated = { ...current };
        if (next === null) delete updated[messageId];
        else updated[messageId] = next;
        return updated;
      });
      void rateAnswer(sessionId, messageId, next).catch(() => {
        setRatings((current) => {
          const reverted = { ...current };
          if (previous === undefined) delete reverted[messageId];
          else reverted[messageId] = previous;
          return reverted;
        });
      });
    },
    [ratings, sessionId]
  );

  return { ratings, rate };
}
