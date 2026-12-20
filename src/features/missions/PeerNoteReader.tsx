import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { Message } from "../../generated/Message";
import { useI18n } from "../../i18n";
import { noteArrivals, notePosition, type NoteCursor, type NoteStamp } from "./fleetInbox";
import "./peerNoteReader.css";

// All callers use the current run's inbox in newest-first order.
export function PeerNoteReader({ peers, cursor, lastSeen, onCursor, children }: {
  peers: readonly Message[]; cursor?: NoteCursor; onCursor: (cursor: NoteCursor) => void;
  lastSeen?: NoteStamp;
  children: (message: Message, cursor: NoteCursor) => ReactNode;
}) {
  const { t } = useI18n();
  // 한 건만 있을 때도 읽던 메모를 고정한다. 전달 상태는 매번 현재 스냅샷에서 가져온다.
  const nav = useRef<HTMLDivElement>(null);
  const { index, latest, pending } = notePosition(peers, cursor);
  const newest = peers[0]?.id;
  useLayoutEffect(() => {
    if (!newest) return;
    if (!cursor) onCursor({ id: newest, latest: newest });
    else if (index >= 0 && latest < 0) {
      // 마지막 확인 메모가 재배정돼도 그 뒤에 도착한 메모는 새 메모로 남긴다.
      const boundary = lastSeen?.id === cursor.latest ? Math.min(index, noteArrivals(peers, lastSeen)) : 0;
      onCursor({ id: cursor.id, latest: peers[boundary].id });
    }
  }, [cursor, index, latest, newest, onCursor, peers, lastSeen]);
  if (!cursor) return null;
  // 복귀 전에 대기 메모가 다른 실행으로 배정됐어도 다른 사람의 메모로 자동 전환하지 않는다.
  if (index < 0) return <div className="fleet-peer-nav">
    <small role="status">{t("missions.talk.missingNote")}</small>
    {newest && <button type="button" onClick={() => onCursor({ id: newest, latest: newest })}>
      {t("missions.detail.activityLatest")}</button>}
  </div>;
  if (latest < 0) return null;
  const message = peers[index];
  const show = (next: number) => {
    if (!peers[next]) return;
    // 끝에 도달하면 누른 버튼이 사라지거나 비활성화될 수 있다.
    if (!next || next === peers.length - 1) nav.current?.focus({ preventScroll: true });
    onCursor({ id: peers[next].id, latest: peers[Math.min(next, pending)].id });
  };
  return <>
    {peers.length > 1 && <div ref={nav} className="fleet-peer-nav" role="group" tabIndex={-1}
      aria-label={t("missions.talk.noteCount", { count: peers.length })}>
      <button type="button" disabled={index === peers.length - 1}
        onClick={() => show(index + 1)}>{t("missions.talk.older")}</button>
      <small role="status">{t("missions.talk.notePosition", { index: peers.length - index, count: peers.length })}</small>
      <button type="button" disabled={!index} onClick={() => show(index - 1)}>{t("missions.talk.newer")}</button>
      {pending > 0 && <button type="button" className="link" onClick={() => show(0)}>
        {t("missions.talk.newPeers", { count: pending })} ↑</button>}
    </div>}
    {children(message, cursor)}
  </>;
}
