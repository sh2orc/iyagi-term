/**
 * 디스크 여유 공간 급감 안내 — 하한(2 GiB)에 닿기 전에 토스트·알림 센터로 먼저 알린다.
 *
 * 판정은 diskDrain.ts가 하고, 여기는 표시줄과 같은 디스크(저널 디스크)의 표본을 그대로 먹인다.
 * 알림은 급감이 끝나면(빌드가 끝나거나 공간이 돌아오면) 저절로 걷는다 — 지금 상태의 경고이지
 * 기록이 아니어서. 하한 아래의 경고는 여전히 데몬의 `disk_low`가 맡는다.
 * 문구는 monitor 섹션의 `monitor.diskDrain.*` 키다. Workbench 효과에서 시작한다.
 */
import { t } from "../../i18n";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { maybeDesktopNotify, useNotificationStore } from "../notifications/notificationStore";
import { createDiskDrainTracker } from "./diskDrain";
import { formatGiB, metricNumber } from "./format";
import { DISK_HEADROOM_FLOOR_BYTES, journalDisk } from "./journalDisk";

const MINUTE = 60_000;

/** 저널 디스크의 여유를 지켜보다가 급감을 알린다. 멈추면 걸어둔 알림도 걷는다. */
export function startDiskDrainWatch(): () => void {
  const tracker = createDiskDrainTracker();
  let mount: string | null = null;
  let noticeId: string | null = null;
  let noticeToast: string | null = null;
  const clear = () => {
    if (noticeId === null) return;
    useNotificationStore.getState().remove(noticeId);
    noticeId = null;
    const state = useWorkbenchStore.getState();
    if (noticeToast !== null && state.toast === noticeToast) state.setToast(null);
    noticeToast = null;
  };
  const unsubscribe = useWorkbenchStore.subscribe((state, previous) => {
    const host = state.host;
    if (!host || host === previous.host) return;
    // 표본에 디스크가 없을 수도 있다(옛 데몬·시험의 부분 표본) — 없으면 건너뛴다.
    const disk = journalDisk(host.disks ?? [], state.journalDiskMount);
    const free = disk ? metricNumber(disk.free_bytes) : null;
    if (!disk || free === null) return;
    // 저널이 다른 디스크로 옮겨가면 그동안의 기준은 다른 디스크의 값이다.
    if (disk.mount !== mount) {
      mount = disk.mount;
      if (tracker.reset()) clear();
    }
    const event = tracker.push(host.monotonic_ms, free);
    if (event?.kind === "ended") clear();
    if (event?.kind !== "started") return;
    const { dropped, span, untilFloorMs } = event.drain;
    const when = untilFloorMs < MINUTE ? t("monitor.diskDrain.soon") : t("monitor.diskDrain.inMinutes", { n: Math.round(untilFloorMs / MINUTE) });
    const sizes = { free: formatGiB(free), floor: formatGiB(DISK_HEADROOM_FLOOR_BYTES) };
    const title = t("monitor.diskDrain.title");
    const detail = t("monitor.diskDrain.detail", { minutes: Math.max(1, Math.round(span / MINUTE)), dropped: formatGiB(dropped), ...sizes, when });
    const id = `disk-drain:${host.monotonic_ms}`;
    const added = useNotificationStore.getState().push({
      id,
      kind: "intervention",
      interventionKind: "notification",
      notificationType: "disk_drain",
      title,
      detail,
      at: new Date().toISOString(),
      sessionId: null,
      acknowledged: false,
    });
    if (!added) return;
    noticeId = id;
    // 토스트 한 줄에 남은 여유와 시간을 함께 실어 벨을 열지 않고도 얼마나 급한지 보이게 한다.
    noticeToast = t("monitor.diskDrain.toast", { title, ...sizes, when });
    flashToast(noticeToast);
    maybeDesktopNotify(title, detail, id);
  });
  return () => {
    unsubscribe();
    clear();
  };
}
