interface ProfileUser {
  fullName: string | null;
  unsafeMetadata: Record<string, unknown>;
}

interface OnboardingProfile {
  name: string;
  company: string;
  detailsComplete: boolean;
}

export function profileMetadata(name: string, company: string) {
  return {
    profile: { name, company }
  };
}

export function profileFromUser(user: ProfileUser): OnboardingProfile {
  const saved = isRecord(user.unsafeMetadata.profile) ? user.unsafeMetadata.profile : {};
  const savedName = typeof saved.name === "string" ? saved.name.trim() : "";
  const company = typeof saved.company === "string" ? saved.company.trim() : "";
  const name = savedName || user.fullName?.trim() || "You";
  const detailsComplete = savedName.length > 0 && company.length > 0;

  return {
    name,
    company,
    detailsComplete
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
