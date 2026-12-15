export interface SkillInfo {
  readonly name: string
  readonly description: string
}

let cachedSkills: readonly SkillInfo[] | undefined

/** The skills query writes each answer here, so editor plugins outside React can read it. */
export function setSkillListCache(next: readonly SkillInfo[]): void {
  cachedSkills = next
}

/** Installed skills from the last skills query answer (the / menu, skill chips and MentionSource share it). */
export const skillList = (): readonly SkillInfo[] => cachedSkills ?? []

export const skillsLoaded = () => cachedSkills !== undefined
