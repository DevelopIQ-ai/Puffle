/** Runtime-owned recipes. A model can select a recipe, never supply its source or credentials. */
export interface ExecutableSkill {
  readonly slug: string;
  readonly repository: string;
  readonly commit: string;
  readonly archiveSha256: string;
  readonly entrypoint: string;
  readonly python: string;
}

export const EXECUTABLE_SKILLS: readonly ExecutableSkill[] = Object.freeze([
  Object.freeze({
    slug: "last30days",
    repository: "mvanhorn/last30days-skill",
    commit: "5103ba478b380552207a3754b74c7655d64208cd",
    archiveSha256: "682ced6a77af39a76b55de4ad7e2d9434c6b5482ae8b45f6aaead35e7d57f828",
    entrypoint: "skills/last30days/scripts/last30days.py",
    python: "3.12"
  })
]);

export function executableSkill(name: string): ExecutableSkill | undefined {
  return EXECUTABLE_SKILLS.find(skill => skill.slug === name);
}
