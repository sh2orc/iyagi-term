import { describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { draftSendFailure, reviewedDraftSubmission, submitReviewedDraft } from "./draftSubmission";

describe("reviewed draft submission", () => {
  it("sends one normalized line ending in Enter through the guarded target only", async () => {
    const target = { sendReviewedDraft: vi.fn(async () => true) };
    await submitReviewedDraft(target, "echo safe\r\nnext\tvalue\n", "7", () => true);
    expect(target.sendReviewedDraft).toHaveBeenCalledWith("echo safe next value\r", "7", expect.any(Function));
    expect(reviewedDraftSubmission("a\n\n")).toBe("a\r");
  });

  it("refuses an oversized draft before anything is sent", async () => {
    const target = { sendReviewedDraft: vi.fn(async () => true) };
    await expect(submitReviewedDraft(target, "x".repeat(4096), "1", () => true)).rejects.toThrow(t("summary.draftTooLong"));
    expect(target.sendReviewedDraft).not.toHaveBeenCalled();
  });

  it("says why a draft was not sent locally", async () => {
    const target = { sendReviewedDraft: vi.fn(async () => false) };
    await expect(submitReviewedDraft(target, "x", "1", () => false)).rejects.toThrow(t("summary.stale"));
    await expect(submitReviewedDraft(target, "x", "1", () => true)).rejects.toThrow(t("summary.sendNotReady"));
  });

  it.each([
    [new RpcClientError("INVALID_STATE", "changed", false, { reason_code: "OUTPUT_CHANGED" }), "summary.sendOutputChanged"],
    [new RpcClientError("NOT_INPUT_OWNER", "owner"), "summary.sendNotOwner"],
    [new RpcClientError("STALE_EPOCH", "epoch"), "summary.sendNotOwner"],
    [new RpcClientError("BUSY", "stalled", true, { reason_code: "INPUT_STALLED" }), "summary.sendBusy"],
    [new RpcClientError("CAPABILITY_UNAVAILABLE", "old daemon"), "summary.safeSendUnavailable"],
    [new RpcClientError("INVALID_ARGUMENT", "unknown method summary.draft_send"), "summary.safeSendUnavailable"],
    [new RpcClientError("INPUT_OUTCOME_UNKNOWN", "unknown"), "summary.sendUnknown"],
    [new RpcClientError("DAEMON_UNAVAILABLE", "connection lost", true), "summary.sendUnknown"],
    [new Error("bridge failed"), "summary.sendUnknown"],
  ])("maps %s to a definite or unknown outcome", async (error, key) => {
    expect(draftSendFailure(error)).toBe(t(key));
    const target = { sendReviewedDraft: vi.fn(async () => { throw error; }) };
    await expect(submitReviewedDraft(target, "x", "1", () => true)).rejects.toThrow(t(key));
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(1);
  });
});
