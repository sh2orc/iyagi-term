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

it("does not blame the network for a failure on the host itself", () => {
  // The host uses the same code when its disk is full.
  expect(hostErrorText({ code: "DAEMON_UNAVAILABLE", message: "could not save remote config", retryable: true })).toBe("could not save remote config");
  expect(hostErrorText(new Error("session attach timed out"))).toBe(t("hosts.errorUnreachable"));
  expect(hostErrorText(new RpcClientError("INVALID_ARGUMENT", "session not found"))).toBe(t("hosts.errorSessionGone"));
  expect(isConnectionErrorText(t("hosts.errorSessionGone"))).toBe(false);
  expect(hostErrorText("plain text")).toBe("plain text");
});
