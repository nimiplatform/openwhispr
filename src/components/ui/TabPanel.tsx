import { useContext, type ReactNode } from "react";
import { SettingsTabActiveContext } from "./settingsTabActivity";
import { PanelVisibleProvider, usePanelVisible } from "./usePanelVisible";

/**
 * Keeps an inactive tab mounted but hidden, and tells what it holds whether it is shown,
 * so a hidden panel's checks wait. A tab is shown only while every TabPanel around it is
 * active.
 */
export function TabPanel({ active, children }: { active: boolean; children: ReactNode }) {
  const parentTabActive = useContext(SettingsTabActiveContext);
  const shown = usePanelVisible() && parentTabActive && active;
  return (
    <div className={active ? undefined : "hidden"}>
      <SettingsTabActiveContext.Provider value={shown}>
        <PanelVisibleProvider value={shown}>{children}</PanelVisibleProvider>
      </SettingsTabActiveContext.Provider>
    </div>
  );
}
