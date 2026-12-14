import {
  completeMemberOnboardingStep as completeStoredMemberOnboardingStep,
  isMemberOnboardingStep as isStoredMemberOnboardingStep,
  memberOnboardingProgress as storedMemberOnboardingProgress,
  type MemberOnboardingProgress,
  type MemberOnboardingStep
} from "@puffle/memory";

import type { ConsoleCaller } from "./console";

export function isMemberOnboardingStep(value: unknown): value is MemberOnboardingStep {
  return isStoredMemberOnboardingStep(value);
}

export async function memberOnboardingProgress(
  caller: ConsoleCaller
): Promise<MemberOnboardingProgress> {
  return storedMemberOnboardingProgress(caller.orgId, caller.userId);
}

export async function completeMemberOnboardingStep(
  caller: ConsoleCaller,
  step: MemberOnboardingStep
): Promise<MemberOnboardingProgress> {
  return completeStoredMemberOnboardingStep(caller.orgId, caller.userId, step);
}
