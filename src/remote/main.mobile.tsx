import { registerPlugin } from "@capacitor/core";
import { createMobileNimiAppSession } from "@nimiplatform/kit/auth/app/mobile";
import type { NimiRemoteAppConfig } from "@nimiplatform/kit/core/app-session";
import { mountRemoteOpenWhispr } from "./remote-app";
import { saveMobileFile, type MobileFiles } from "./mobile-files";
declare const __NIMI_APP_MOBILE_CONFIG__: Omit<NimiRemoteAppConfig, "fetch">;
const files = registerPlugin<MobileFiles>("OpenWhisprFiles");
const status = document.createElement("p");
status.className = "ow-save-status";
status.setAttribute("role", "status");
status.hidden = true;
document.body.append(status);
let saving = false;
const dispose = mountRemoteOpenWhispr(createMobileNimiAppSession(__NIMI_APP_MOBILE_CONFIG__), {
  async saveFile(file, chunks) {
    if (saving) throw new Error("Finish the current file export first.");
    saving = true;
    status.hidden = false;
    status.textContent = "Preparing file. Choose a location in the system Save screen.";
    try {
      const saved = await saveMobileFile(files, file, chunks);
      status.textContent = `Saved ${saved.name || "file"} (${saved.bytesWritten.toLocaleString()} bytes).`;
    } catch (cause) {
      status.textContent =
        (cause as { code?: string }).code === "OPENWHISPR_EXPORT_CANCELED"
          ? "Saving was canceled. The original PC data is unchanged."
          : cause instanceof Error
            ? cause.message
            : String(cause);
      throw cause;
    } finally {
      saving = false;
    }
  },
});
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    dispose();
    status.remove();
  });
