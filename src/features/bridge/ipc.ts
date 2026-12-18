/**
 * Tauri IPC seam: the one place that touches @tauri-apps/api.
 *
 * `IpcAdapter` abstracts `invoke` + `Channel` so `RealDaemonClient` and the
 * system probe can run against a fake harness in node unit tests, and so
 * `isTauri()` gates the real transport behind the mock in plain-browser dev.
 */

import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { AutomationCreateParams } from "../../generated/AutomationCreateParams";
import type { AutomationRuleResult } from "../../generated/AutomationRuleResult";
import { t } from "../../i18n";

/**
 * Opaque handle for an incoming-message channel. The tauri adapter returns
 * a `Channel` (serialized by reference when passed inside invoke args); test
 * fakes return their own objects.
 */
export type IpcChannelHandle = unknown;

export interface IpcAdapter {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Create a channel; messages arriving from Rust call `onMessage`. */
  channel<T>(onMessage: (message: T) => void): IpcChannelHandle;
}

/** Production adapter over the @tauri-apps/api globals. */
export const tauriIpcAdapter: IpcAdapter = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    const response = tauriInvoke<T>(command, args);
    if (command !== "bridge_rpc" ||
        (args?.method !== "automation.create" && args?.method !== "automation.create_protected") ||
        !(args.params as AutomationCreateParams | undefined)?.spec?.writer) return response;

    // 대상이 없는 정상 응답도 빈 배열을 보낸다. 누락된 응답으로 작성 중인 폼을 비우지 않는다.
    return response.then(result => {
      const targets = (result as AutomationRuleResult | null)?.rule?.targets;
      if (!Array.isArray(targets) || !targets.every(target =>
        typeof target?.session_id === "string" && target.session_id.trim() !== "" &&
        ["watching", "held", "paused", "done"].includes(target.phase) &&
        Number.isInteger(target.fires) && target.fires >= 0 && target.fires <= 0xffffffff
      )) throw new Error(t("automation.provider.invalid_response"));
      return result;
    });
  },
  channel<T>(onMessage: (message: T) => void): IpcChannelHandle {
    const channel = new Channel<T>();
    channel.onmessage = onMessage;
    return channel;
  },
};

/**
 * True only inside a Tauri webview (dev preview in a plain browser must fall
 * back to the in-memory mock client).
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
