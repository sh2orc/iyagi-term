import type { DiskSample } from "../../generated/DiskSample";

export function journalDisk(disks: readonly DiskSample[], mount: string | null): DiskSample | undefined {
  const match = mount ? disks.find((disk) => disk.mount === mount) : undefined;
  return match ?? disks[0];
}
