import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { InferenceMode } from "../../types/electron";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import NimiAISettings from "./NimiAISettings";

interface Props {
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  onModeChange?: (mode: InferenceMode) => void;
  children?: ReactNode;
}

export default function DictationCleanupSettings({
  enabled,
  onEnabledChange,
  children,
}: Props): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="space-y-4">
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("settingsPage.aiModels.enableTextCleanup")}
            description={t("settingsPage.aiModels.enableTextCleanupDescription")}
          >
            <Toggle
              ariaLabel={t("settingsPage.aiModels.enableTextCleanup")}
              checked={enabled}
              onChange={onEnabledChange}
            />
          </SettingsRow>
        </SettingsPanelRow>
      </SettingsPanel>

      <NimiAISettings initialCapability="text.generate" />
      {enabled && children}
    </div>
  );
}
