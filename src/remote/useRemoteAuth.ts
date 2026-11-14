import type { useAuth as useDesktopAuth } from "../hooks/useAuth";
import { workspace } from "./context";
import { useEffect } from "react";
import { usePolicyStore } from "../stores/policyStore";

// A read-only projection of the PC's verified business scope. This is not a
// browser business login and exposes no bearer, session cookie or refresh token.
// Account/profile administration stays in the original PC App.
export function useAuth(): ReturnType<typeof useDesktopAuth> {
  const context = workspace().context;
  useEffect(() => {
    if (context.accountId)
      void usePolicyStore.getState().fetchPolicy(context.accountId, context.authGeneration);
  }, [context.accountId, context.authGeneration]);
  const projection = {
    isSignedIn: Boolean(context.accountId),
    isGracePeriodOnly: false,
    isLoaded: true,
    session: null,
    user: context.accountId ? { id: context.accountId, name: "", email: "", image: null } : null,
    refetch: async () => {
      throw new Error(
        "Manage the OpenWhispr business account on the PC, then reconnect this workspace."
      );
    },
  };
  return projection as ReturnType<typeof useDesktopAuth>;
}
