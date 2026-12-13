import { useId, useLayoutEffect, useRef } from "react";
import { useI18n } from "../../i18n";
import patterns from "../../../crates/iyagi-termd/src/automation/draft-risk.json";

type Risk = keyof typeof patterns;
const rules = (Object.keys(patterns) as Risk[]).map(key => ({ key, pattern: new RegExp(patterns[key]) }));

// Match draft.rs on the final single-line edit, independently of earlier copy or preview decisions.
export function draftRisks(text: string) {
  const line = text.replace(/['"\\]/g, "").replace(/[A-Z]/g, c => c.toLowerCase());
  return rules.filter(rule => rule.pattern.test(line)).map(rule => rule.key);
}

const labels = {
  ko: {
    title: "위험한 명령 확인", cancel: "취소하고 편집", confirm: "위험을 확인하고 입력",
    note: "Enter는 보내지 않지만 터미널에서 입력 즉시 동작할 수 있습니다.",
    delete: "파일이나 폴더를 삭제하면 복구하기 어려울 수 있습니다.",
    disk: "디스크 데이터나 파일 시스템을 덮어쓸 수 있습니다.",
    permissions: "여러 파일의 소유자나 접근 권한을 변경할 수 있습니다.",
    download: "내려받은 코드를 검토 없이 실행할 수 있습니다.",
    history: "커밋하지 않은 변경이나 추적되지 않은 파일을 잃을 수 있습니다.",
    overwrite: "기존 파일 내용을 덮어쓰거나 수정할 수 있습니다.",
    publish: "원격 저장소나 배포 환경을 변경할 수 있습니다.",
    database: "데이터베이스의 테이블이나 데이터를 삭제할 수 있습니다.",
    terminate: "실행 중인 작업이 종료되어 저장하지 않은 내용이 사라질 수 있습니다.",
  },
  en: {
    title: "Confirm risky command", cancel: "Cancel and edit", confirm: "Accept risk and insert",
    note: "Enter will not be sent, but the terminal may act on input immediately.",
    delete: "Deleted files or directories may be difficult to recover.",
    disk: "This may overwrite disk data or a file system.",
    permissions: "This may change ownership or permissions on many files.",
    download: "Downloaded code may run without review.",
    history: "Uncommitted changes or untracked files may be lost.",
    overwrite: "This may overwrite or modify existing files.",
    publish: "This may change a remote repository or deployment.",
    database: "This may delete database tables or records.",
    terminate: "Stopping running processes may lose unsaved work.",
  },
};

export type DraftConfirmation = { text: string; risks: Risk[] };

export function DraftRiskDialog({ label, confirmation, onCancel, onConfirm }: {
  label: string;
  confirmation: DraftConfirmation;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const copy = labels[useI18n().language];
  const ref = useRef<HTMLDialogElement>(null);
  const command = useRef<HTMLPreElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    cancel.current?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog ref={ref} role="alertdialog" aria-modal="true" className="automation-draft-review"
      aria-labelledby={id} aria-describedby={id + "-risks " + id + "-command"}
      onCancel={e => { e.preventDefault(); onCancel(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.target === (e.shiftKey ? command.current : confirm.current)) {
          e.preventDefault();
          (e.shiftKey ? confirm : command).current?.focus();
        }
      }}>
      <h2 id={id}>{copy.title} · {label}</h2>
      <pre ref={command} tabIndex={0} id={id + "-command"}>{confirmation.text}</pre>
      <div id={id + "-risks"}>
        <ul>{confirmation.risks.map(key => <li key={key}>{copy[key]}</li>)}</ul>
        <p>{copy.note}</p>
      </div>
      <footer>
        <button ref={cancel} type="button" aria-keyshortcuts="Escape" onClick={onCancel}>{copy.cancel}</button>
        <button ref={confirm} type="button" onClick={onConfirm}>{copy.confirm}</button>
      </footer>
    </dialog>
  );
}
