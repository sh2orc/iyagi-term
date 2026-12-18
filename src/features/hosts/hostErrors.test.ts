import { expect, it } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { hostErrorText, isConnectionErrorText } from "./hostErrors";

it.each([
  ["iroh connect failed: timeout", "DAEMON_UNAVAILABLE", "hosts.errorUnreachable"],
  ["host connection timed out", "DAEMON_UNAVAILABLE", "hosts.errorUnreachable"],
  ["connection closed during rpc", "DAEMON_UNAVAILABLE", "hosts.errorUnreachable"],
  ["rpc timed out", "BUSY", "hosts.errorUnreachable"],
  ["authentication failed", "INVALID_ARGUMENT", "hosts.errorPairing"],
  ["pairing failed", "INVALID_ARGUMENT", "hosts.errorPairing"],
  ["pairing code required for an unpaired device", "INVALID_ARGUMENT", "hosts.errorPairing"],
  ["raw rpc error: {}", "PROTOCOL_MISMATCH", "hosts.errorVersion"],
] as const)("words %s for the person", (message, code, key) => {
  expect(hostErrorText(new RpcClientError(code, message))).toBe(t(key));
  // `hosts_add` and the other host commands reject with the plain object.
  expect(hostErrorText({ code, message, retryable: false })).toBe(t(key));
  expect(isConnectionErrorText(t(key))).toBe(true);
});

it("distinguishes a retryable code, a spent invitation and a device cooldown", () => {
  const failure = (remaining_attempts: unknown, temporarily_blocked = false) => ({
    code: "INVALID_ARGUMENT", message: "pairing failed", details: { remaining_attempts, temporarily_blocked },
  });
  for (const count of [1, 2, 3, 4]) {
    const message = hostErrorText(failure(count));
    expect(message).toBe(t("hosts.pairingRetry", { count }));
    expect(isConnectionErrorText(message)).toBe(true);
  }
  for (const count of [0, -1, 5, 1.5, "4"]) {
    expect(hostErrorText(failure(count))).toBe(t("hosts.errorPairing"));
  }
  expect(hostErrorText(failure(3, true))).toBe(t("hosts.pairingBlocked"));
  expect(isConnectionErrorText(t("hosts.pairingBlocked"))).toBe(true);
});

it("does not blame the network for a failure on the host itself", () => {
  // The host uses the same code when its disk is full.
  expect(hostErrorText({ code: "DAEMON_UNAVAILABLE", message: "could not save remote config", retryable: true })).toBe("could not save remote config");
  expect(hostErrorText(new Error("session attach timed out"))).toBe(t("hosts.errorUnreachable"));
  expect(hostErrorText(new RpcClientError("INVALID_ARGUMENT", "session not found"))).toBe(t("hosts.errorSessionGone"));
  expect(isConnectionErrorText(t("hosts.errorSessionGone"))).toBe(false);
  expect(hostErrorText("plain text")).toBe("plain text");
});
