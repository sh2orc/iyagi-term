export function normalizeHostId(hostId: string | null | undefined): string {
  return hostId || "local";
}

export function scopedSessionKey(hostId: string | null | undefined, sessionId: string): string {
  const host = normalizeHostId(hostId);
  return host === "local" ? sessionId : `${host}:${sessionId}`;
}

export function scopedWorkloadKey(hostId: string | null | undefined, workloadId: string): string {
  return scopedSessionKey(hostId, workloadId);
}
