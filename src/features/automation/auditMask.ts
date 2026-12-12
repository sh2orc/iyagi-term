import type { AutomationChangedPayload as Entry } from "../../generated/AutomationChangedPayload";

// Older daemons can still provide unmasked list entries. Scrub before rendering,
// including fields used by tooltips and filter options.
export function auditText(value: string): string {
  return /(?:password|passwd|passphrase|token|secret|api key(?! provided: \*\*\*\s*$)|api[-_]?key|(?:private|secret|access)[-_ ]?key|authorization|credentials?|cookie|bearer|basic|비밀번호|암호|토큰|api 키)["']?[\s:=]|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+:[^/\s]+@|(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|xapp-|AKIA|ASIA|AIza|hf_|npm_|pypi-|gsk_|dop_v1_)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\./i.test(value)
    ? "[redacted]" : value;
}

export function maskEntry(entry: Entry): Entry {
  const mask = (value?: string | null) => value && (entry.reason_code === "secret-prompt" ? "[redacted]" : auditText(value));
  const name = mask(entry.name), text = mask(entry.text), detail = mask(entry.detail);
  return name === entry.name && text === entry.text && detail === entry.detail ? entry : { ...entry, name, text, detail };
}
