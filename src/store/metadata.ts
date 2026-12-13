export function auditText(value: string): string {
  return /(?:password|passwd|passphrase|token|secret|api key(?! provided: \*\*\*\s*$)|api[-_]?key|(?:private|secret|access)[-_ ]?key|authorization|credentials?|cookie|bearer|basic|비밀번호|암호|토큰|api 키)["']?[\s:=]|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+:[^/\s]+@|(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|xapp-|AKIA|ASIA|AIza|hf_|npm_|pypi-|gsk_|dop_v1_)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\./i.test(value)
    ? "[redacted]" : value;
}

export function metadataText(value: string): string {
  // eslint-disable-next-line no-control-regex -- Reject control bytes in displayed metadata.
  return /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value) || /:\/\/[^\s/]+@/.test(value)
    ? "[redacted]" : auditText(value);
}

export function safePath(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && metadataText(value) !== "[redacted]" ? value : null;
}

export function safeEnvironment(input: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input || typeof input !== "object") return result;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string") continue;
    if ((key === "TERM" && /^(xterm-256color|xterm|vt100|dumb)$/.test(value)) ||
        (key === "COLORTERM" && /^(truecolor|24bit)$/.test(value)) ||
        (["LANG", "LC_CTYPE", "LC_ALL"].includes(key) && /^(C|POSIX|[a-zA-Z]{2}_[a-zA-Z]{2})(\.UTF-8|\.utf8)?$/.test(value))) {
      result[key] = value;
    }
  }
  return result;
}

export function scrollOffset(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 1_000_000 ? value : 0;
}
