import type { PolicyScope } from "../../types/policy";

/**
 * Nimi Runtime owns all model installation and storage; OpenWhispr never stores
 * standalone local Whisper/Parakeet/LLM files on disk.
 */
export function LocalOffInstalledModels(_props: { scope: PolicyScope }): null {
  return null;
}
