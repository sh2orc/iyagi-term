import { t } from "../../i18n";

/**
 * How the bridge and the client word a connection that failed or ended. The
 * code cannot tell: a host that fails to save sends DAEMON_UNAVAILABLE too.
 */
const UNREACHABLE = /^(iroh|bridge|daemon|connection|data connection|missing control hello)\b|timed out$/;

function hostErrorMessage(cause: unknown): string {
  const message = (cause as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : String(cause);
}

export function isPairingError(cause: unknown): boolean {
  const text = hostErrorMessage(cause);
  return text === "authentication failed" || text === "pairing failed" || text.startsWith("pairing code required");
}

/**
 * A failed call to a host in the app's language; any other error is shown as sent.
 * `hosts_*` commands reject with the bridge's plain error object, not an Error.
 */
export function hostErrorText(cause: unknown): string {
  const { code } = (cause ?? {}) as { code?: unknown };
  const text = hostErrorMessage(cause);
  if (isPairingError(text)) return t("hosts.errorPairing");
  if (text === "session not found") return t("hosts.errorSessionGone");
  if (text.startsWith("direct_addr must be")) return t("hosts.invalidAddress");
  if (text.startsWith("host_id must be") || text === "invalid host identity") return t("hosts.invalidId");
  if (text === "remote listener is not open") return t("hosts.listenFailed");
  if (text === "host limit reached") return t("hosts.limit");
  if (text === "credential_store_error") return t("hosts.keyStore");
  if (code === "PROTOCOL_MISMATCH") return t("hosts.errorVersion");
  return UNREACHABLE.test(text) ? t("hosts.errorUnreachable") : text;
}

/** Is `text` one of the above that a successful connection settles? */
export function isConnectionErrorText(text: string | null): boolean {
  return text === t("hosts.errorUnreachable") || text === t("hosts.errorPairing") || text === t("hosts.errorVersion");
}
