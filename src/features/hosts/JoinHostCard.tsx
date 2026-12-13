import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import { currentPlatform } from "../terminal/shortcuts";
import { allowedAddress, parseInvitation, readInvitationClipboard, readInvitationImage } from "./invitation";

type AddHost = Parameters<HostClientManager["add"]>[0];

export function JoinHostCard({ busy, add, localId }: {
  busy: boolean;
  add: (input: AddHost, reset: () => void) => void;
  localId?: string;
}): JSX.Element {
  const { t } = useI18n();
  const [raw, setRaw] = useState("");
  const [reading, setReading] = useState(false);
  const [issue, setIssue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const invite = useMemo(() => parseInvitation(raw), [raw]);
  const [now, setNow] = useState(Date.now);
  const disabled = busy || reading;
  const android = currentPlatform() === "android";

  useEffect(() => {
    if (!invite) return;
    const delay = invite.expires_at_ms - Date.now();
    // Only schedule a wakeup for a real five-minute invitation.
    if (delay <= 0 || delay > 600_000) return;
    const timer = setTimeout(() => setNow(Date.now()), delay + 1);
    return () => clearTimeout(timer);
  }, [invite]);

  const receive = (text: string) => {
    setRaw(text);
    setNow(Date.now());
    setIssue("");
  };
  const read = async (source: File | "clipboard") => {
    setReading(true);
    receive("");
    try {
      const text = source === "clipboard" ? await readInvitationClipboard() : await readInvitationImage(source);
      if (!text.trim() || text.length > 4096) throw new Error();
      receive(text);
    } catch {
      setIssue(source === "clipboard" ? "hosts.clipboardFailed" : "hosts.qrFailed");
    } finally {
      setReading(false);
    }
  };
  const problem = issue || (invite
    ? invite.expires_at_ms <= now ? "hosts.expired" : invite.host_id === localId ? "hosts.sameHost" : ""
    : raw.trim() ? (/^[a-z2-7]{8}$/i.test(raw.trim()) ? "hosts.shortCode" : "hosts.invalidInvite") : "");

  const connect = () => {
    if (!invite || disabled || problem) return;
    if (invite.expires_at_ms <= Date.now()) {
      setNow(Date.now());
      return;
    }
    const { host_id, direct_addr, pairing_code } = invite;
    add({ host_id, direct_addr, pairing_code }, () => receive(""));
  };
  const selectImage = (element: HTMLInputElement) => {
    const image = element.files?.[0];
    element.value = "";
    if (image) void read(image);
  };

  return (
    <section className="hosts-card host-join" aria-labelledby="hosts-add-title">
      <h3 id="hosts-add-title">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7V4h12v16H9v-3M3 12h12m-5-5 5 5-5 5" /></svg>
        {t("hosts.addTitle")}
      </h3>
      <p className="muted">{t("hosts.joinHint")}</p>
      <details className="host-cli">
        <summary>{t("hosts.noScreen")}</summary>
        <div className="host-manual">
          <p>{t("hosts.cliHint")}</p>
          <code>iyagi-termd remote enable</code>
          <code>iyagi-termd remote status</code>
          <code>iyagi-termd remote pair --invite</code>
          <code>iyagi-termd remote pair --qr</code>
        </div>
      </details>
      <div className="host-invite-field">
        <input ref={input} aria-label={t("hosts.invite")} placeholder={t("hosts.invitePlaceholder")}
          type="password" autoComplete="off" spellCheck={false} disabled={disabled} maxLength={4096}
          value={raw} onChange={(event) => receive(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") connect(); }}
          onPaste={(event) => {
            const image = event.clipboardData.files?.[0];
            if (image) { event.preventDefault(); void read(image); }
          }} />
        {raw ? (
          <button type="button" disabled={disabled} onClick={() => { receive(""); input.current?.focus(); }}>{t("hosts.clear")}</button>
        ) : (
          <button type="button" disabled={disabled} onClick={() => void read("clipboard")}>{t("hosts.paste")}</button>
        )}
      </div>
      {problem && <p role="alert">{t(problem)}</p>}
      {invite && !problem ? (
        <>
          <div className="host-preview">
            <strong>{invite.direct_addr}</strong>
            <small>{t("hosts.verifyId")} <code>{invite.host_id.slice(0, 8)}…{invite.host_id.slice(-8)}</code></small>
          </div>
          <button type="button" className="primary" disabled={disabled} onClick={connect}>{t("hosts.connect")}</button>
        </>
      ) : (
        <div className="host-actions">
          {android && <button type="button" className="primary" disabled={disabled} onClick={() => camera.current?.click()}>{t("hosts.capture")}</button>}
          <button type="button" disabled={disabled} onClick={() => file.current?.click()}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h4m-7 1v3h3m4 0h.01M21 14h.01" /></svg>
            {t("hosts.qrFile")}
          </button>
          {reading && <span role="status">{t("hosts.reading")}</span>}
        </div>
      )}
      <input type="file" hidden ref={file} accept="image/*" onChange={(event) => selectImage(event.target)} />
      {android && <input type="file" hidden ref={camera} accept="image/*" capture="environment" onChange={(event) => selectImage(event.target)} />}
      <details>
        <summary>{t("hosts.manual")}</summary>
        <ManualHostForm busy={disabled} add={add} />
      </details>
    </section>
  );
}

function ManualHostForm({ busy, add }: { busy: boolean; add: (input: AddHost, reset: () => void) => void }): JSX.Element {
  const { t } = useI18n();
  const [hostId, setHostId] = useState("");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const invalidAddress = !!address.trim() && !allowedAddress(address.trim().toLowerCase());
  const invalidCode = !!code.trim() && !/^[a-z2-7]{8}$/i.test(code.trim());
  return (
    <div className="host-manual">
      <label>{t("hosts.endpointId")}<input disabled={busy} value={hostId} onChange={(event) => setHostId(event.target.value)} autoComplete="off" /></label>
      <label>{t("hosts.directAddress")}<input disabled={busy} value={address} onChange={(event) => setAddress(event.target.value)} placeholder="100.x.y.z:47391" autoComplete="off" /></label>
      <label>{t("hosts.pairingCode")}<input disabled={busy} value={code} onChange={(event) => setCode(event.target.value)} maxLength={8} autoComplete="off" /></label>
      <label>{t("hosts.optionalName")}<input disabled={busy} value={name} onChange={(event) => setName(event.target.value)} maxLength={64} /></label>
      {invalidAddress && <p role="alert">{t("hosts.invalidAddress")}</p>}
      {invalidCode && <p role="alert">{t("hosts.invalidCode")}</p>}
      <button type="button" className="primary" disabled={busy || invalidAddress || invalidCode || !hostId.trim() || !address.trim()} onClick={() => add({
        host_id: hostId.trim(),
        direct_addr: address.trim(),
        pairing_code: code.trim().toUpperCase(),
        ...(name.trim() ? { name: name.trim() } : {}),
      }, () => { setHostId(""); setAddress(""); setCode(""); setName(""); })}>
        {t("hosts.add")}
      </button>
    </div>
  );
}
