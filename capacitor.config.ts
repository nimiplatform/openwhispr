import type { CapacitorConfig } from "@capacitor/cli";
import type { NimiRemoteAppConfig } from "@nimiplatform/kit/core/app-session";
import { resolveDevelopmentRealm } from "@nimiplatform/app-tools/development";

const realm = resolveDevelopmentRealm();
if (realm.name !== "local")
  throw new Error(
    "OpenWhispr Android currently has only a local development source. Select the local realm."
  );
export const mobileAccess: Omit<NimiRemoteAppConfig, "fetch"> = {
  appId: "ai.nimi.openwhispr",
  clientId: "ai.nimi.openwhispr.android.dev",
  realmEnvironmentId: realm.environmentId,
  realmBaseUrl: realm.apiOrigin,
  officialWebBaseUrl: realm.webOrigin,
  redirectUri: "ai.nimi.apps.openwhispr.dev:/oauth/callback",
};
const config: CapacitorConfig = {
  appId: "ai.nimi.apps.openwhispr.dev",
  appName: "OpenWhispr (Dev)",
  webDir: "dist-mobile",
  loggingBehavior: "none",
  server: { androidScheme: "https" },
  plugins: {
    NimiAppAccess: {
      realmBaseUrl: mobileAccess.realmBaseUrl,
      clientId: mobileAccess.clientId,
      redirectUri: mobileAccess.redirectUri,
    },
  },
};
export default config;
