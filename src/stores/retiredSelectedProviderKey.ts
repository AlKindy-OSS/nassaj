/** The member's old "last-used agent" key; nothing reads it since T-2236. */
const RETIRED_SELECTED_PROVIDER_KEY = 'selected-provider';

/** Wipes the retired key once on app boot; storage errors are ignored. */
export function removeRetiredSelectedProviderKey(): void {
  try {
    window.localStorage.removeItem(RETIRED_SELECTED_PROVIDER_KEY);
  } catch {
    // Storage unavailable (private mode): there is nothing stored to wipe.
  }
}
