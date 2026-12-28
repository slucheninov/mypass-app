// The words of the Security view, shared by the dashboard, the list and its filter.
import type { SecurityFlag } from "./bindings";
import { t } from "./i18n/index.svelte";
import type { SecurityFilter } from "./stores/navigation.svelte";
import type { IconName } from "./ui/icons";

/** Every problem kind, in the order the dashboard shows them. */
export const SECURITY_PROBLEMS: readonly SecurityFilter[] = ["reused", "weak", "emptyPassword", "insecureUrl", "duplicates"];

/** What is wrong with one login. */
export function flagLabel(flag: SecurityFlag): string {
  switch (flag) {
    case "reused":
      return t("Reused password");
    case "weak":
      return t("Weak password");
    case "emptyPassword":
      return t("No password");
    case "insecureUrl":
      return t("Insecure website");
  }
}

export interface ProblemText {
  /** The name of the kind, for a tile and for the active filter. */
  label: string;
  /** One plain sentence: why it matters or what to do. */
  sentence: string;
  icon: IconName;
}

export function problemText(problem: SecurityFilter): ProblemText {
  switch (problem) {
    case "reused":
      return {
        label: t("Reused passwords"),
        sentence: t("If one website leaks the password, the others are open too."),
        icon: "refresh",
      };
    case "weak":
      return {
        label: t("Weak passwords"),
        sentence: t("Easy to guess. Let MyPass generate stronger ones."),
        icon: "warning",
      };
    case "emptyPassword":
      return {
        label: t("No password"),
        sentence: t("Saved without a password or a sign-in method."),
        icon: "login",
      };
    case "insecureUrl":
      return {
        label: t("Insecure websites"),
        sentence: t("The address starts with http, so others on the network can read what you send."),
        icon: "link",
      };
    case "duplicates":
      return {
        label: t("Possible duplicates"),
        sentence: t("Several logins for the same account. Compare and merge them."),
        icon: "duplicate",
      };
  }
}
