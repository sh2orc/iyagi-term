import type { InterventionNotice } from "../../generated/InterventionNotice";

/** 데몬의 목록은 최근 100개(RETAINED)만 담는다 — 그보다 넉넉히 기억하면 목록에 있는 받은 알림은 모두 안다. */
const REMEMBERED = 1000;

/**
 * 데몬은 개입 알림을 받은 순간 한 번만 통지한다(다시 보내지 않는다). 연결이 끊긴 사이의 알림은 다시 붙은 뒤
 * 목록(intervention.list)에서 찾아야 한다. 통지로 받은 적이 없고 이 화면이 뜬 뒤에 보고된 것만 고른다 —
 * 그 전의 알림은 시작할 때 이력으로 복원한다(restoreInterventionHistory).
 */
export class MissedNotices {
  private readonly seen = new Set<string>();
  private readonly since = Date.now();

  /** 통지로 받았다(다시 붙은 뒤 찾아 알린 것도 같은 길로 온다). */
  received(reportId: string): void {
    this.seen.add(reportId);
    if (this.seen.size > REMEMBERED) this.seen.delete(this.seen.values().next().value as string);
  }

  /** 다시 붙은 뒤: 목록을 읽어 놓친 알림을 오래된 것부터 `deliver`에 넘긴다(`deliver`가 received를 부른다). */
  async replay(list: () => Promise<InterventionNotice[]>, deliver: (notice: InterventionNotice) => void): Promise<void> {
    let listed: InterventionNotice[];
    // shortcut: 조회가 실패하면 다음 재연결까지 다시 읽지 않는다, 실패한 조회가 실제로 보이면 재시도를 붙인다.
    try { listed = await list(); } catch { return; }
    for (const notice of listed) {
      if (!this.seen.has(notice.report_id) && Date.parse(notice.reported_at) >= this.since) deliver(notice);
    }
  }
}
