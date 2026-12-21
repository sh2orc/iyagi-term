import { useI18n } from "../../i18n";
import { useMissionUiStore } from "./uiStore";

export function FleetOutputToggle() {
  const { t } = useI18n();
  const show = useMissionUiStore(state => state.showFleetOutput);
  return <label title={t("missions.fleet.liveOutputHint")}>
    <input type="checkbox" checked={show} data-testid="fleet-output-toggle"
      aria-description={t("missions.fleet.liveOutputHint")}
      onChange={event => useMissionUiStore.setState({ showFleetOutput: event.currentTarget.checked })} />
    {t("missions.fleet.liveOutput")}
  </label>;
}
