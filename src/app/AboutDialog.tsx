import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { cyclePanelTab } from "./dialogFocus";
import { nativeAboutMetadata } from "./nativeAbout";
import "./aboutDialog.css";

export function AboutDialog({ version, onClose }: { version: string; onClose: () => void }): JSX.Element {
  const { t, language } = useI18n();
  const metadata = nativeAboutMetadata(language, version);
  const versionText = `${metadata.name} v${version}`;
  const [copy, setCopy] = useState<{ state: "idle" | "copying" | "copied" | "manual" }>({ state: "idle" });
  const copyButton = useRef<HTMLButtonElement>(null);
  const manualInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (copy.state === "manual" && document.activeElement === copyButton.current) manualInput.current?.focus();
  }, [copy]);
  async function copyVersion() {
    if (copy.state === "copying") return;
    // WebKit에서도 클릭한 버튼을 복사 실패 시 초점 이동의 기준으로 삼는다.
    copyButton.current?.focus();
    setCopy({ state: "copying" });
    try {
      await navigator.clipboard.writeText(versionText);
      setCopy({ state: "copied" });
    } catch {
      // API가 없으면 copying과 실패가 한 번에 반영된다. 같은 실패도 새 요청으로 구분해 다시 선택한다.
      setCopy({ state: "manual" });
    }
  }
  return (
    <div className="about-dialog" onKeyDown={cyclePanelTab}>
      <header className="about-header">
        <div>
          <h2 id="about-title">{metadata.name}</h2>
          <p id="about-summary">{t("about.summary")}</p>
        </div>
        <button ref={copyButton} type="button" className="about-version" aria-disabled={copy.state === "copying"}
          aria-label={`${versionText} · ${t("terminal.contextMenu.copy")}`} onClick={copyVersion}>
          v{version} · {t("terminal.contextMenu.copy")}
        </button>
      </header>
      {copy.state === "copied" && <p role="status">{t("terminal.contextMenu.copied")}</p>}
      {copy.state === "manual" && <label className="about-manual-copy">
        <span role="alert">{language === "ko" ? "복사하지 못했습니다. 아래 내용을 직접 복사하세요." : "Copy failed. Select and copy the text below."}</span>
        <input ref={manualInput} readOnly value={versionText} onFocus={event => event.currentTarget.select()} />
      </label>}
      <p className="about-introduction">{t("about.cli")}</p>
      <ul className="about-features">
        {["about.workspace", "about.resources", "about.sessions"].map((key) => <li key={key}>{t(key).replace(/^•\s*/, "")}</li>)}
      </ul>
      <dl className="about-details">
        <div><dt>{t("about.builtWith")}</dt><dd>Tauri · React · xterm.js · Rust</dd></div>
        <div><dt>{t("about.developedBy").replace(/:$/, "")}</dt><dd>{metadata.authors?.join(", ")}</dd></div>
        <div><dt>{t("about.license")}</dt><dd>{metadata.license}</dd></div>
      </dl>
      <footer className="about-footer">
        <button type="button" className="quit-cancel" autoFocus aria-keyshortcuts="Escape" onClick={onClose}>{t("notice.confirm")}</button>
      </footer>
    </div>
  );
}
