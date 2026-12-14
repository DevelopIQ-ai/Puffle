"use client";

import { useEffect, useState } from "react";
import { FormSwitch } from "@/components/ui/form-control";
import { useToast } from "@/components/ui/toast-indicator";
import { ErrorText, MutedText } from "@/components/ui/typography";
import {
  getWorkspaceExperiments,
  setWorkspaceExperiment,
  type ExperimentName,
  type WorkspaceExperiments
} from "@/lib/console-api";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "./page-skeleton";
import { PaneHeader } from "./pane-header";

const CARD =
  "rounded-[12px] border border-neutral-200 dark:border-[var(--puffle-border-subtle)] bg-card overflow-hidden shadow-xs dark:shadow-none";

const FEATURES: readonly { id: ExperimentName; title: string; description: string }[] = [
  {
    id: "sites",
    title: "Sites",
    description: "Puffle can publish websites it builds to a private link on puffle.site, which the owner can share with members or the whole workspace."
  }
];

/** Features still being built. Off until an admin turns them on; everyone else sees which are on. */
export function ExperimentalPane() {
  const { showToast } = useToast();
  const [state, setState] = useState<WorkspaceExperiments | null>(null);
  const [busy, setBusy] = useState<ExperimentName | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedLoad, setFailedLoad] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    getWorkspaceExperiments().then((next) => { if (live) { setState(next); setFailedLoad(false); } },
      () => { if (live) { setError("Could not load experimental features."); setFailedLoad(true); } });
    return () => { live = false; };
  }, [attempt]);

  async function change(id: ExperimentName, enabled: boolean) {
    setBusy(id);
    setError(null);
    try {
      setState(await setWorkspaceExperiment(id, enabled));
      showToast(enabled ? "Turned on." : "Turned off.", "success");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save that change.");
    } finally {
      setBusy(null);
    }
  }

  if (state === null && error === null) {
    return <PageSkeleton blocks={PAGE_SKELETONS.experimental} label={PAGE_SKELETON_LABELS.experimental} />;
  }
  return (
    <div className="content experimental-pane">
      <PaneHeader subtitle="Try features that are still being built. They may change or go away." title="Experimental" />
      <div className={`${CARD} divide-y divide-neutral-200/70 dark:divide-[var(--puffle-border-subtle)]`}>
        {FEATURES.map((feature) => (
          <div className="flex items-center justify-between gap-6 p-5" key={feature.id}>
            <div>
              <h2 className="text-item-title text-puffle" id={`experiment-${feature.id}`}>{feature.title}</h2>
              <MutedText className="mt-1">{feature.description}</MutedText>
            </div>
            <FormSwitch
              aria-labelledby={`experiment-${feature.id}`}
              checked={state?.experiments[feature.id] ?? false}
              disabled={state === null || !state.canManage || busy !== null}
              onCheckedChange={(next) => void change(feature.id, next)}
            />
          </div>
        ))}
      </div>
      {state !== null && !state.canManage && <MutedText className="mt-3">Only admins can change these.</MutedText>}
      {error !== null && (
        <ErrorText className="mt-3" role="alert">
          {error}
          {failedLoad && (
            <>
              {" "}
              <button className="underline" onClick={() => { setError(null); setAttempt((n) => n + 1); }} type="button">Try again</button>
            </>
          )}
        </ErrorText>
      )}
    </div>
  );
}
