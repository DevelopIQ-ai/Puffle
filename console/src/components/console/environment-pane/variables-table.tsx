"use client";

import { EllipsisIcon, PencilIcon, TrashIcon } from "@/components/ui/icons";
import { DataTable } from "@/components/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import type { EnvVariableView } from "@/lib/console-api";
import { OwnerAvatar } from "../owner-avatar";
import { TruncatedText } from "../automations-list";

export interface VariablePerson {
  name: string;
  imageUrl: string | null;
}

/** The day a variable last changed, short enough for a column. */
export function variableDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** One scope's variables, a row each. Values are never part of a row. */
export function VariablesTable({
  variables,
  canEdit,
  person,
  onOpen,
  onEdit,
  onDelete
}: {
  variables: readonly EnvVariableView[];
  /** Whether this list's rows carry Edit and Delete. */
  canEdit: boolean;
  person: (userId: string) => VariablePerson;
  onOpen: (variable: EnvVariableView) => void;
  onEdit: (variable: EnvVariableView) => void;
  onDelete: (variable: EnvVariableView) => void;
}) {
  return (
    <DataTable
      bleed
      minWidth="min-w-[640px]"
      columns={[
        {
          key: "name",
          header: "Name",
          // No width of its own: the name takes what the other columns leave.
          render: (item) => (
            <TruncatedText className="block font-mono text-[#3F3F3F] dark:text-foreground" text={item.name} />
          )
        },
        {
          key: "host",
          header: "Allowed host",
          width: "w-[28%]",
          render: (item) =>
            item.allowedHost === ""
              ? <span className="text-puffle-muted">{item.onComputer ? "None" : "Not usable by Puffle"}</span>
              : <TruncatedText className="block font-mono" text={item.allowedHost} />
        },
        {
          key: "computer",
          header: "Computer",
          width: "w-[96px]",
          render: (item) => item.onComputer ? <span>Available</span> : <span className="text-puffle-muted">Off</span>
        },
        {
          key: "updatedBy",
          header: "Updated by",
          width: "w-[20%]",
          render: (item) => {
            const who = person(item.updatedBy);
            return (
              <span className="flex min-w-0 items-center gap-2">
                <OwnerAvatar
                  ariaLabel={who.name}
                  className="size-5 shrink-0 text-[8px] font-medium"
                  imageUrl={who.imageUrl}
                  name={who.name}
                  title={who.name}
                />
                <TruncatedText className="flex-1" text={who.name} />
              </span>
            );
          }
        },
        {
          key: "updatedAt",
          header: "Updated",
          width: "w-[120px]",
          render: (item) => <span className="tabular-nums">{variableDate(item.updatedAt)}</span>
        },
        {
          key: "actions",
          header: <span className="sr-only">Actions</span>,
          width: "w-[56px]",
          align: "right",
          render: (item) =>
            canEdit ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    aria-label={`Actions for ${item.name}`}
                    className="ml-auto flex size-7 items-center justify-center rounded-md text-neutral-400 transition-colors hover:bg-muted hover:text-neutral-700 dark:hover:text-neutral-200"
                    // The row opens the variable; the menu is its own control.
                    onClick={(event) => event.stopPropagation()}
                    type="button"
                  >
                    <EllipsisIcon className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-40" onClick={(event) => event.stopPropagation()}>
                  <DropdownMenuItem className="cursor-pointer" onClick={() => onEdit(item)}>
                    <PencilIcon className="mr-1.5 size-3.5" />
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuItem className="cursor-pointer text-red-600 dark:text-red-400" onClick={() => onDelete(item)}>
                    <TrashIcon className="mr-1.5 size-3.5" />
                    Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null
        }
      ]}
      onRowClick={onOpen}
      rowKey={(item) => item.id}
      rows={variables}
    />
  );
}
