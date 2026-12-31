import { useEffect, useState } from "react";
import { useI18n } from "../../i18n";
import type { InputSourcesResult } from "../../generated/InputSourcesResult";
import type { DaemonClient, RemoteDevice } from "../daemon/client";

/** A size in the largest unit that keeps it below 1024: `36 B`, `1.5 KiB`. */
export function inputSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  // Step up on the value as written: 1023.96 KiB reads "1.0 MiB", not "1024.0 KiB".
  while (Number(value.toFixed(1)) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

/**
 * 입력 기록: 각 연결(이 컴퓨터의 사람·페어링된 기기)이 이 컴퓨터의 터미널에 보낸 입력의 양.
 * 데몬이 횟수와 바이트만 세어 두었다 — 입력한 글은 어디에도 없다. 기기 목록이 다시 읽히면
 * (새로고침) 같이 다시 읽는다.
 */
export function InputHistory({ client, devices }: {
  client: DaemonClient;
  devices: readonly RemoteDevice[] | undefined;
}): JSX.Element | null {
  const { t, language } = useI18n();
  const [state, setState] = useState<InputSourcesResult | "failed">();
  const read = client.remoteInputSources;
  useEffect(() => {
    if (!read) return;
    let current = true;
    void read.call(client).then(
      next => { if (current) setState(next); },
      () => { if (current) setState("failed"); },
    );
    return () => { current = false; };
  }, [client, read, devices]);
  if (!read) return null;
  const report = state === "failed" ? undefined : state;
  const count = new Intl.NumberFormat(language);
  return (
    <section className="hosts-input-history" aria-labelledby="hosts-input-history-title">
      <h4 id="hosts-input-history-title">{t("hosts.inputHistory")}</h4>
      <p className="muted">{t("hosts.inputHistoryHint")}</p>
      {!state && <p className="muted" role="status">{t("hosts.loading")}</p>}
      {state === "failed" && <p role="alert">{t("hosts.inputHistoryFailed")}</p>}
      {report && report.sources.length === 0 && <p className="muted">{t("hosts.inputHistoryEmpty")}</p>}
      {report && report.sources.length > 0 && (
        <ul>
          {report.sources.map(source => {
            const device = source.device_id
              ? devices?.find(item => item.device_id === source.device_id)
              : undefined;
            const who = source.origin === "local"
              ? t("hosts.inputHistoryLocal")
              : device?.name ?? t("hosts.inputHistoryDevice");
            return (
              <li key={`${source.origin}:${source.device_id ?? ""}`} title={source.device_id ?? undefined}>
                <span>{who}{device && <> <code>{source.device_id?.slice(0, 8)}</code></>}</span>
                <small>
                  {t("hosts.inputHistoryAmount", {
                    inputs: count.format(source.inputs),
                    bytes: inputSize(source.bytes),
                  })} · {t("hosts.inputHistoryLast", {
                    time: new Date(source.last_minute_ms).toLocaleString(language),
                  })}
                </small>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
