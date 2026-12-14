"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ClaudeSubscriptionItem, ModelAccountItem, ModelProviderKeyItem } from "@/components/console/connection-management";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "@/components/console/page-skeleton";
import { PaneHeader } from "@/components/console/pane-header";
import { ToastProvider } from "@/components/ui/toast-indicator";
import { getClaudeSubscriptionAccount, listModelProviderKeys } from "@/lib/console-api";
import { isClaudeSubscriptionAccount, isModelProviderKeyList } from "@/lib/model-account-shape";
import type { ClaudeSubscriptionAccount, ModelAccount, ModelProviderKey } from "@/lib/console-api";
import { peekQuery, queryCacheEpoch, writeQuery } from "@/lib/query-cache";

const KEY_PROVIDERS: readonly ModelProviderKey["provider"][] = ["openai", "anthropic", "openrouter"];

export interface ModelsPaneProps {
  account: ModelAccount | null;
  /** True until the first account read settles; the page stays a skeleton until then. */
  loading?: boolean;
  onAccountChanged: (account: ModelAccount) => void;
  onRefresh: (includeConnections?: boolean) => Promise<ModelAccount>;
  openAccount?: boolean;
  openClaude?: boolean;
  onOpenAccountHandled?: () => void;
  /** Opens a provider's API-key sheet, e.g. "model-key:openai" from the picker. */
  openKey?: string | null;
  onChooseModel?: (model: string) => void;
  onClaudeAccountChanged?: () => void;
  /** Hears a saved or removed API key, so the chat picker can stop offering "connect". */
  onProviderKeyChanged?: () => void;
}

export function ModelsPane({
  account,
  loading = false,
  onAccountChanged,
  onRefresh,
  openAccount = false,
  openClaude = false,
  onOpenAccountHandled,
  openKey = null,
  onChooseModel,
  onClaudeAccountChanged,
  onProviderKeyChanged
}: ModelsPaneProps) {
  const [open, setOpen] = useState(openAccount);
  const [claudeOpen, setClaudeOpen] = useState(openClaude);
  // Both rows start from the last answer this session saw, so revisiting the
  // page paints its rows at once instead of a skeleton; the reads below verify.
  const [keys, setKeys] = useState<ModelProviderKey[] | null>(() => {
    const cached = peekQuery(["model-keys"]);
    return isModelProviderKeyList(cached) ? cached : null;
  });
  const [claudeAccount, setClaudeAccount] = useState<ClaudeSubscriptionAccount | null | undefined>(() => {
    const cached = peekQuery(["claude-account"]);
    return cached !== undefined && isClaudeSubscriptionAccount(cached) ? cached : undefined;
  });
  const [openProvider, setOpenProvider] = useState<ModelProviderKey["provider"] | null>(null);
  // A key saved or removed here outranks the mount read, which may have left
  // before the change and answer after it.
  const editedProviders = useRef(new Set<ModelProviderKey["provider"]>());
  const [cacheEpoch] = useState(queryCacheEpoch);

  useEffect(() => {
    if (!openAccount) return;
    setOpen(true);
    onOpenAccountHandled?.();
  }, [onOpenAccountHandled, openAccount]);

  useEffect(() => {
    if (!openClaude) return;
    setClaudeOpen(true);
    onOpenAccountHandled?.();
  }, [onOpenAccountHandled, openClaude]);

  useEffect(() => {
    const provider = openKey?.startsWith("model-key:") ? openKey.slice("model-key:".length) : null;
    if (provider !== "openai" && provider !== "anthropic" && provider !== "openrouter") return;
    setOpenProvider(provider);
    onOpenAccountHandled?.();
  }, [onOpenAccountHandled, openKey]);

  useEffect(() => {
    let live = true;
    listModelProviderKeys()
      .then((listed) => {
        if (!live) return;
        if (!isModelProviderKeyList(listed)) { setKeys((current) => current ?? []); return; }
        setKeys((current) => listed.map((key) =>
          editedProviders.current.has(key.provider) ? current?.find((held) => held.provider === key.provider) ?? key : key));
      })
      .catch(() => { if (live) setKeys((current) => current ?? []); });
    // The Claude row reads its own account too; this read only holds the
    // skeleton until that row can show whether it is connected.
    getClaudeSubscriptionAccount()
      .then((next) => { if (live) setClaudeAccount(next); })
      .catch(() => { if (live) setClaudeAccount((current) => current ?? null); });
    return () => { live = false; };
  }, []);

  const close = useCallback(() => setOpen(false), []);
  const keyChanged = useCallback((next: ModelProviderKey) => {
    editedProviders.current.add(next.provider);
    setKeys((current) => {
      const existing = current ?? KEY_PROVIDERS.map((provider) => ({ provider, configured: false, status: "disconnected" as const, connectedAt: null, lastErrorCode: null }));
      const updated = existing.map((key) => key.provider === next.provider ? next : key);
      writeQuery(["model-keys"], updated, { persist: true, epoch: cacheEpoch });
      return updated;
    });
    onProviderKeyChanged?.();
  }, [cacheEpoch, onProviderKeyChanged]);
  const useProviderModel = useCallback(
    (provider: ModelProviderKey["provider"]) => {
      setOpenProvider(null);
      onChooseModel?.(`byok:${provider}`);
    },
    [onChooseModel]
  );

  // Hold the page's skeleton until every row can say what it really is, so a
  // refresh never shows a provider as "Checking" or flips "Add key" to "Manage".
  if (loading || keys === null || claudeAccount === undefined) {
    return <PageSkeleton blocks={PAGE_SKELETONS.models} label={PAGE_SKELETON_LABELS.models} />;
  }

  return (
    <ToastProvider>
      <div className="content">
        <PaneHeader
          title="Models"
          subtitle="Connect your own subscription or API key to run Puffle's tasks, or use the model included with Puffle."
        />
        <section aria-label="Model providers">
          <div className="connection-grid models-provider-list">
            <ModelAccountItem
              account={account}
              open={open}
              onOpen={() => setOpen(true)}
              onClose={close}
              onAccountChanged={onAccountChanged}
              onRefresh={onRefresh}
            />
            <ClaudeSubscriptionItem initialAccount={claudeAccount} open={claudeOpen} onOpen={() => setClaudeOpen(true)} onClose={() => setClaudeOpen(false)}
              onChanged={onClaudeAccountChanged}
              onUseModel={onChooseModel === undefined ? undefined : () => { setClaudeOpen(false); onChooseModel("claude:sonnet"); }} />
            {KEY_PROVIDERS.map((provider) => (
              <ModelProviderKeyItem
                key={provider}
                provider={provider}
                keyState={keys?.find((key) => key.provider === provider) ?? null}
                open={openProvider === provider}
                onOpen={() => setOpenProvider(provider)}
                onClose={() => setOpenProvider(null)}
                onChanged={keyChanged}
                onUseModel={onChooseModel === undefined ? undefined : useProviderModel}
              />
            ))}
          </div>
        </section>
      </div>
    </ToastProvider>
  );
}
