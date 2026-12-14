"use client";

import { useState, type Ref } from "react";
import {
  BookIcon,
  ChatIcon,
  ClipboardCheckIcon,
  ContrastIcon,
  EllipsisIcon,
  GaugeIcon,
  GiftIcon,
  HelpIcon,
  MailIcon,
  MonitorIcon,
  MoonIcon,
  SettingsIcon,
  SignOutIcon,
  SunIcon
} from "@/components/ui/icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  useAfterMenuClose
} from "@/components/ui/dropdown-menu";
import { useTheme, type ThemePreference } from "@/lib/theme";
import { OwnerAvatar } from "./owner-avatar";

export interface AccountMenuProps {
  name: string;
  /** The account's own picture, when clerk has one for it. */
  imageUrl?: string | null;
  onOpenSettings: () => void;
  /** Opens the subscription usage tab. Left out, the menu has no usage item. */
  onOpenUsage?: () => void;
  /** Opens the Puffle setup page. Left out, the menu has no setup item. */
  onOpenSetup?: () => void;
  /** Opens the feedback dialog. Left out, Support has no feedback item. */
  onSendFeedback?: () => void;
  onOpenReferral?: () => void;
  onVerifyEmail?: () => void;
  triggerRef?: Ref<HTMLButtonElement>;
  onSignOut: () => void;
  signOutEnabled: boolean;
}

const THEMES: readonly { value: ThemePreference; label: string; Icon: typeof SunIcon }[] = [
  { value: "light", label: "Light", Icon: SunIcon },
  { value: "dark", label: "Dark", Icon: MoonIcon },
  { value: "system", label: "System", Icon: MonitorIcon }
];

/**
 * Whose console this is, as the sidebar's last row, and everything you do with
 * an account behind it: settings, usage, appearance and support, then sign out.
 */
export function AccountMenu({
  name,
  imageUrl = null,
  onOpenSettings,
  onOpenUsage,
  onOpenSetup,
  onSendFeedback,
  onOpenReferral,
  onVerifyEmail,
  triggerRef,
  onSignOut,
  signOutEnabled
}: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const { preference, setPreference } = useTheme();
  // Opening Settings hides the sidebar this menu hangs from. Run the choice
  // once the menu has finished closing, or its closing frames lose their
  // anchor and flash in the top-left corner of the page.
  const { later: afterClose, onCloseAutoFocus } = useAfterMenuClose();

  return (
    <div className="sidebar-profile">
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button ref={triggerRef} aria-label={`Account menu for ${name}`} className={`sidebar-profile-button${open ? " active" : ""}`} type="button">
            {/* The avatar is the person's picture, or their initials, so the footer
                reads as a person's row rather than a line of text: one line, codex style. */}
            <OwnerAvatar ariaLabel={name} className="sidebar-avatar" imageUrl={imageUrl} name={name} />
            <span className="sidebar-profile-name">{name}</span>
            <EllipsisIcon className="sidebar-profile-more" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          // As wide as the profile row it opens from.
          className="w-(--radix-dropdown-menu-trigger-width) min-w-56"
          onCloseAutoFocus={onCloseAutoFocus}
          side="top"
          sideOffset={8}
        >
          <DropdownMenuItem onSelect={afterClose(onOpenSettings)}>
            <SettingsIcon />
            <span>Settings</span>
          </DropdownMenuItem>
          {onOpenUsage !== undefined && (
            <DropdownMenuItem onSelect={afterClose(onOpenUsage)}>
              <GaugeIcon aria-hidden="true" />
              <span>Usage</span>
            </DropdownMenuItem>
          )}
          {onOpenSetup !== undefined && (
            <DropdownMenuItem onSelect={afterClose(onOpenSetup)}>
              <ClipboardCheckIcon aria-hidden="true" />
              <span>Setup</span>
            </DropdownMenuItem>
          )}
          {onVerifyEmail && <DropdownMenuItem onSelect={afterClose(onVerifyEmail)}>
            <MailIcon aria-hidden="true" />
            <span>Account email</span>
          </DropdownMenuItem>}
          {onOpenReferral && (
            <DropdownMenuItem onSelect={afterClose(onOpenReferral)}>
              <GiftIcon aria-hidden="true" />
              <span>Refer a friend for $10</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ContrastIcon aria-hidden="true" />
              <span>Appearance</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuRadioGroup value={preference}>
                {THEMES.map(({ value, label, Icon }) => (
                  <DropdownMenuRadioItem
                   
                    key={value}
                    value={value}
                    onSelect={() => setPreference(value)}
                  >
                    <Icon />
                    <span>{label}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <HelpIcon aria-hidden="true" />
              <span>Support</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem asChild>
                <a href="https://puffle.ai/docs" rel="noopener noreferrer" target="_blank">
                  <BookIcon />
                  <span>Documentation</span>
                </a>
              </DropdownMenuItem>
              {onSendFeedback !== undefined && (
                <DropdownMenuItem onSelect={afterClose(onSendFeedback)}>
                  <ChatIcon aria-hidden="true" />
                  <span>Send feedback</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={!signOutEnabled} variant={signOutEnabled ? "destructive" : "default"} onSelect={onSignOut}>
            <SignOutIcon />
            <span>{signOutEnabled ? "Log out" : "Local access"}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
