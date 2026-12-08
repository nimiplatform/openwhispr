import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openDesktopIntent } from "@nimiplatform/app-shell/runtime";
import { createNimiDesktopOpenRequestId } from "@nimiplatform/sdk/app";
import {
  ensureNimiSessionReady,
  NIMI_AI_CONFIG_CHANGED_EVENT,
  OPENWHISPR_APP_ID,
} from "../../services/nimiClient";
import { Button } from "../ui/button";
import { cn } from "../lib/utils";

export const openWhisprCapabilities = [
  "audio.transcribe",
  "text.generate",
  "text.embed",
  "audio.speaker.embed",
] as const;

export default function NimiAISettings({
  initialCapability = "audio.transcribe",
}: {
  initialCapability?: string;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [sessionUnavailable, setSessionUnavailable] = useState(false);

  const checkSession = async () => {
    setError(null);
    try {
      await ensureNimiSessionReady();
      setSessionUnavailable(false);
    } catch (cause) {
      const reason =
        cause && typeof cause === "object" && "reasonCode" in cause ? cause.reasonCode : undefined;
      if (
        (cause &&
          typeof cause === "object" &&
          "code" in cause &&
          cause.code === "NIMI_SESSION_UNAVAILABLE") ||
        reason === "runtime-unauthenticated" ||
        (cause instanceof Error && cause.message === "runtime-unauthenticated")
      ) {
        setSessionUnavailable(true);
        setError(String(reason || cause));
      } else {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  };

  useEffect(() => {
    void checkSession();
    const onConfigChanged = () => void checkSession();
    window.addEventListener(NIMI_AI_CONFIG_CHANGED_EVENT, onConfigChanged);
    return () => {
      window.removeEventListener(NIMI_AI_CONFIG_CHANGED_EVENT, onConfigChanged);
    };
  }, []);

  const openNimi = async () => {
    setError(null);
    try {
      const result = await openDesktopIntent({
        requestId: createNimiDesktopOpenRequestId(),
        intent: { kind: "open-apps", appId: OPENWHISPR_APP_ID, section: "ai-models" },
      });
      if (result.status === "rejected") {
        setError(
          `${t(result.reasonCode === "desktop-open-desktop-not-ready" ? "nimi.desktopNotReady" : "nimi.openNimi")} (${result.reasonCode})`
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (sessionUnavailable) {
    return (
      <section className="space-y-3" aria-label={t("nimi.modelsTitle")}>
        <p role="status" className="text-sm font-medium text-foreground">
          {t("nimi.sessionConnectionTitle")}
        </p>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="flex gap-3">
          <Button type="button" size="sm" onClick={() => void openNimi()}>
            {t("nimi.openNimi")}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void checkSession()}>
            {t("nimi.retry")}
          </Button>
        </div>
      </section>
    );
  }

  const slotCardClass = (capability: string) =>
    cn(
      "flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 transition-colors",
      initialCapability === capability
        ? "border-primary/50 bg-primary/5"
        : "border-border bg-card"
    );

  return (
    <section className="flex min-h-0 flex-col space-y-4" aria-label={t("nimi.modelsTitle")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-foreground">{t("nimi.modelsTitle")}</h3>
          <p className="text-sm text-muted-foreground">{t("nimi.modelsDescription")}</p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void openNimi()}>
          {t("nimi.openNimi")}
        </Button>
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="space-y-3">
        <div className={slotCardClass("audio.transcribe")}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-sm font-medium text-foreground">
              {t("settingsModal.sections.speechToText", { defaultValue: "Speech-to-Text" })}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("nimi.slotTranscribeDescription", {
                defaultValue:
                  "Transcribe live dictation, uploaded audio files, and meeting recordings.",
              })}
            </p>
          </div>
          <nimi-model-pill slot-id="transcribe" />
        </div>

        <div className={slotCardClass("text.generate")}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-sm font-medium text-foreground">
              {t("settingsModal.sections.llms", { defaultValue: "Writing & Notes Model" })}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("nimi.slotTextDescription", {
                defaultValue:
                  "Polish dictation text, run AI note actions, and chat with your notes.",
              })}
            </p>
          </div>
          <nimi-model-pill slot-id="main" />
        </div>

        <div className={slotCardClass("text.embed")}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-sm font-medium text-foreground">
              {t("nimi.slotEmbedTitle", { defaultValue: "Note Search Embeddings" })}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("nimi.slotEmbedDescription", {
                defaultValue: "Build semantic note search indexes for fast recall across notes.",
              })}
            </p>
          </div>
          <nimi-model-pill slot-id="embed" />
        </div>

        <div className={slotCardClass("audio.speaker.embed")}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="text-sm font-medium text-foreground">
              {t("nimi.speakerRepresentations")}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("nimi.slotSpeakerDescription", {
                defaultValue:
                  "Match recurring speakers across meeting recordings and imported audio.",
              })}
            </p>
          </div>
          <nimi-model-pill slot-id="speaker" />
        </div>
      </div>
    </section>
  );
}
