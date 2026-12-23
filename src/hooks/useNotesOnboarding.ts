import { useState, useCallback } from "react";

export function isNotesOnboardingComplete() {
  return localStorage.getItem("notesOnboardingComplete") === "true";
}

export function useNotesOnboarding() {
  const [isComplete, setIsComplete] = useState(isNotesOnboardingComplete);
  const complete = useCallback(() => {
    localStorage.setItem("notesOnboardingComplete", "true");
    setIsComplete(true);
  }, []);
  return { isComplete, complete };
}
