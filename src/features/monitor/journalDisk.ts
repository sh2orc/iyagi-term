import type { DiskSample } from "../../generated/DiskSample";
import { formatGiB } from "./format";

/**
 * 디스크 여유 하한 — 데몬 `retention.rs`의 `DISK_HEADROOM_FLOOR_BYTES`와 같은 값이다(값이
 * 바뀌면 함께 고친다). 이 아래로 떨어지면 데몬이 비상 정리를 시작하고, 곧 저널 쓰기와 새
 * 터미널 시작이 실패한다. 사용률 80% 강조(.strip-segment-high)는 큰 디스크에서는 수십 GiB가
 * 남아도 늘 켜져 있어 이 신호를 대신할 수 없다 — 그래서 절대 여유로 따로 알린다.
 */
export const DISK_HEADROOM_FLOOR_BYTES = 2 * 1024 ** 3;

export function formatDiskFree(bytes: number | null): string {
  const text = formatGiB(bytes);
  // 반올림으로 부족 경고가 사라지는 하한에 도달한 것처럼 보이지 않게 한다.
  return bytes !== null && bytes < DISK_HEADROOM_FLOOR_BYTES && text === formatGiB(DISK_HEADROOM_FLOOR_BYTES)
    ? `<${text}` : text;
}

export function journalDisk(disks: readonly DiskSample[], mount: string | null): DiskSample | undefined {
  const match = mount ? disks.find((disk) => disk.mount === mount) : undefined;
  return match ?? disks[0];
}
