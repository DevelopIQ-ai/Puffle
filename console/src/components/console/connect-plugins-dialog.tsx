"use client";

import { Modal } from "@/components/ui/modal";
import { ActionButton } from "@/components/ui/action-button";
import { BodyText } from "@/components/ui/typography";
import { ConnectorTile } from "./connector-brand";

export interface MissingPlugin {
  slug: string;
  name: string;
}

/**
 * What an automation needs before it can run: the plugins it uses that this
 * workspace has not connected, each with the way to connect that one.
 */
export function ConnectPluginsDialog({
  automationName,
  plugins,
  onConnect,
  onClose,
}: {
  /** The automation being added, named so the list reads as its requirements. */
  automationName: string;
  plugins: readonly MissingPlugin[];
  /** Opens that plugin's page. Without it the dialog only explains. */
  onConnect?: (slug: string) => void;
  onClose: () => void;
}) {
  if (plugins.length === 0) return null;
  return (
    <Modal
      className="gap-3 p-6 sm:max-w-md [&>[data-slot=dialog-header]]:gap-3"
      description={`${automationName} needs ${plugins.length === 1 ? "it" : "them"} to run.`}
      layout="stack"
      onClose={onClose}
      title="Connect these plugins first"
    >
        <ul className="mt-1 flex flex-col gap-2">
          {plugins.map((plugin) => (
            <li
              className="flex items-center gap-3 rounded-[10px] border border-[#E9E9E9] px-3 py-2.5 dark:border-border"
              key={plugin.slug}
            >
              <ConnectorTile integration={plugin.slug} name={plugin.name} />
              <BodyText className="min-w-0 flex-1 truncate">{plugin.name}</BodyText>
              {onConnect && (
                <ActionButton
                  aria-label={`Connect ${plugin.name}`}
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onClose();
                    onConnect(plugin.slug);
                  }}
                >
                  Connect
                </ActionButton>
              )}
            </li>
          ))}
        </ul>
    </Modal>
  );
}
