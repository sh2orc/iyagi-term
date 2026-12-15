import { useState } from "react";
import { useI18n } from "../i18n";
import { cyclePanelTab } from "./dialogFocus";
import { nativeAboutMetadata } from "./nativeAbout";
import "./aboutDialog.css";

export function AboutDialog({ version, onClose }: { version: string; onClose: () => void }): JSX.Element {
  const { t, language } = useI18n();
  const metadata = nativeAboutMetadata(language, version);
  const versionText = `${metadata.name} v${version}`;
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "manual">("idle");
  async function copyVersion() {
    if (copyState === "copying") return;
    setCopyState("copying");
    try {
      await navigator.clipboard.writeText(versionText);
      setCopyState("copied");
    } catch {
      setCopyState("manual");
    }
  }
  return (
    <div className="about-dialog" onKeyDown={cyclePanelTab}>
      <header className="about-header">
        <div>
          <h2 id="about-title">{metadata.name}</h2>
          <p>{t("about.summary")}</p>
        </div>
        <button type="button" className="about-version" aria-disabled={copyState === "copying"}
          aria-label={`${versionText} · ${t("terminal.contextMenu.copy")}`} onClick={copyVersion}>
          v{version} · {t("terminal.contextMenu.copy")}
        </button>
      </header>
      {copyState === "copied" && <p role="status">{t("terminal.contextMenu.copied")}</p>}
      {copyState === "manual" && <label className="about-manual-copy">
        <span role="alert">{language === "ko" ? "복사하지 못했습니다. 아래 내용을 직접 복사하세요." : "Copy failed. Select and copy the text below."}</span>
        <input readOnly value={versionText} onFocus={event => event.currentTarget.select()} />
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
