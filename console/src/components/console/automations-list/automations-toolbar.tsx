"use client";

import { UsersIcon } from "@/components/ui/icons";
import { FilterSelect } from "@/components/ui/filter-select";
import { SearchBar } from "@/components/ui/search-bar";
import { cn } from "@/lib/utils";

/** Radix reserves "" for "nothing chosen", so everyone has a value of its own. */
const ALL_CREATORS = "all-creators";

export type StatusFilter = "all" | "enabled" | "disabled" | "needs_attention";

const STATUS_OPTIONS: readonly { value: StatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "enabled", label: "Enabled" },
  { value: "needs_attention", label: "Needs attention" },
  { value: "disabled", label: "Paused" },
];

/** Search on the left, the filters that narrow the list on the right. */
export function AutomationsToolbar({
  search,
  onSearchChange,
  creators,
  creator,
  onCreatorChange,
  creatorName,
  filter,
  onFilterChange,
  className,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  creators: string[];
  creator: string;
  onCreatorChange: (value: string) => void;
  creatorName: (id: string) => string;
  filter: StatusFilter;
  onFilterChange: (value: StatusFilter) => void;
  className?: string;
}) {
  return (
    <div className={cn("mb-4 flex flex-wrap items-center gap-3", className)}>
      <div className="min-w-64 max-w-sm flex-1">
        <SearchBar
          aria-label="Search agents"
          onChange={(event) => onSearchChange(event.target.value)}
          text="Search"
          type="search"
          value={search}
        />
      </div>
      <div className="ml-auto flex items-center gap-3">
        {/* The mark beside it already says these are people, so the option
            says what it does: everyone. It reads as the "All" of the status
            filter next to it. */}
        <FilterSelect
          icon={UsersIcon}
          label="Filter by creator"
          onValueChange={(next) => onCreatorChange(next === ALL_CREATORS ? "" : next)}
          options={[{ value: ALL_CREATORS, label: "All" }, ...creators.map((id) => ({ value: id, label: creatorName(id) }))]}
          value={creator || ALL_CREATORS}
        />
        <FilterSelect label="Filter by status" onValueChange={onFilterChange} options={STATUS_OPTIONS} value={filter} />
      </div>
    </div>
  );
}
