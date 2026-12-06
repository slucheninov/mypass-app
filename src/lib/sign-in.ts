// Social provider names are brands. Credential methods use the active locale.
import type { SignInProvider } from "./bindings";
import { t } from "./i18n/index.svelte";

export const SIGN_IN_PROVIDERS: readonly SignInProvider[] = ["google", "facebook", "apple", "microsoft", "github", "x", "passkey", "password"];

const PROVIDER_NAME: Record<Exclude<SignInProvider, "passkey" | "password">, string> = {
  google: "Google",
  facebook: "Facebook",
  apple: "Apple",
  microsoft: "Microsoft",
  github: "GitHub",
  x: "X",
};

export function signInMethodName(provider: SignInProvider): string {
  if (provider === "passkey") return t("Passkey");
  if (provider === "password") return t("Password");
  return PROVIDER_NAME[provider];
}

export function signInMethodLabel(provider: SignInProvider): string {
  if (provider === "passkey") return t("Sign in with a passkey");
  if (provider === "password") return t("Sign in with a password");
  return t("Sign in with %@", [PROVIDER_NAME[provider]]);
}
