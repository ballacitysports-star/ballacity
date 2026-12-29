/**
 * Setup's Sports step and the level.
 *
 * Posting when you're free needs a level in one sport. Setup never said so, and let a player continue without one;
 * the first they heard of it was a refusal when they tried to post. Setup now says what the level is for, and a
 * player who continues without one is told once, with a way to skip. Nothing is required: skipping still works, and
 * the "I'm available" sheet asks for the level when it is needed.
 */
import { ageCategoryFromBirthday } from "@/lib/age-policy";
import { levelNounForSport, type SportLevel } from "@/lib/sport-levels";

type SetupSport = { name: string; level?: SportLevel | null };

/** True when no sport in the list has a level. */
export function lacksLevel(sports: SetupSport[]): boolean {
  return !sports.some((s) => !!s.level?.tier);
}

/** Whether Continue should stop once on the Sports step to say what a level is for. Players only, and only once. */
export function shouldAskForLevel(input: {
  isPlayer: boolean;
  onSportsStep: boolean;
  sports: SetupSport[];
  asked: boolean;
}): boolean {
  return input.isPlayer && input.onSportsStep && !input.asked && lacksLevel(input.sports);
}

/**
 * What a level is for, said once above the sports. "Hosts use your level to invite you" is said to adults only:
 * a younger member's posts reach few hosts, so it would promise more than happens. Without a birthday nobody is
 * taken for an adult.
 */
export function levelIntro(birthday: string | null | undefined): string {
  const need = "You need a level in one sport to post when you're free.";
  return ageCategoryFromBirthday(birthday) === "adult"
    ? `Hosts use your level to invite you. ${need}`
    : need;
}

/** The nudge's sentence: the first sport by name, or both steps when no sport is picked yet. */
export function levelPromptText(sports: SetupSport[]): string {
  const first = sports.find((s) => s.name)?.name;
  return first
    ? `Add your ${levelNounForSport(first)} to post when you're free.`
    : "Pick a sport and your level to post when you're free.";
}
