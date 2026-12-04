/**
 * Password managers offer to save whatever is typed in a password field, and
 * fill a saved site password into one. Neither makes sense for a provider key
 * or a gateway token. These ask each manager we know of to leave a field alone:
 * 1Password, LastPass, Bitwarden, and Dashlane.
 */
export const NO_AUTOFILL = {
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
} as const;

/** Text fields that sit beside a credential and must not be read as a username. */
export const PLAIN_FIELD = { autoComplete: "off", ...NO_AUTOFILL } as const;

/**
 * Every field that takes a provider key or a gateway token: a real password
 * field. The browser's own password manager has no opt-out of its own; it does
 * not treat a field marked `one-time-code` as a password, so it neither fills a
 * saved password in nor offers to save the key (`new-password` would invite both).
 */
export const SECRET_FIELD = { type: "password", autoComplete: "one-time-code", spellCheck: false, ...NO_AUTOFILL } as const;
