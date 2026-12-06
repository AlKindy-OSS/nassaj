/**
 * M9/T-5: people join the `@` list only with the `chatMentions` capability,
 * outside shell mode, and for a draft that is not a slash command (`/steer`,
 * `/btw`, …): those sends notify nobody.
 */
export function peopleGroupEnabled(state: { capability: boolean; shellMode: boolean; draft: string }): boolean {
  return state.capability && !state.shellMode && !state.draft.startsWith('/');
}
