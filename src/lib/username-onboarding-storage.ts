/** Session flag: user skipped the post-login username modal (banner still available). */
export const USERNAME_MODAL_DISMISSED_KEY = "cp_username_modal_dismissed";

export function readUsernameModalDismissed(): boolean {
  if (typeof window === "undefined") return false;
  return sessionStorage.getItem(USERNAME_MODAL_DISMISSED_KEY) === "1";
}

export function setUsernameModalDismissed(): void {
  if (typeof window === "undefined") return;
  sessionStorage.setItem(USERNAME_MODAL_DISMISSED_KEY, "1");
}

export function clearUsernameModalDismissed(): void {
  if (typeof window === "undefined") return;
  sessionStorage.removeItem(USERNAME_MODAL_DISMISSED_KEY);
}
