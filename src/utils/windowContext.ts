const hasRouteFlag = (name: string): boolean =>
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get(name) === "true";

const isRemoteWorkspaceDocument = (): boolean =>
  typeof document !== "undefined" &&
  document.documentElement?.hasAttribute?.("data-openwhispr-workspace") === true;

// Window creation tags the control panel with ?panel=true and the agent window
// with ?agent=true, in development and packaged builds alike; the dictation
// panel is the plain URL. Remote Web/Mobile documents always host the control panel.
export const isControlPanelWindow = (): boolean =>
  hasRouteFlag("panel") || isRemoteWorkspaceDocument();

export const isAgentWindow = (): boolean => hasRouteFlag("agent");

export const isDictationPanelWindow = (): boolean =>
  typeof window !== "undefined" && !isControlPanelWindow() && !isAgentWindow();
