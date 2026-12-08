import type { DetailedHTMLProps, HTMLAttributes } from "react";
import type {
  NimiModelPillElement,
  NimiShellElement,
  NimiStatusPillElement,
} from "@nimiplatform/app-shell/runtime";

type NimiShellProps = DetailedHTMLProps<HTMLAttributes<NimiShellElement>, NimiShellElement>;
type NimiStatusPillProps = DetailedHTMLProps<
  HTMLAttributes<NimiStatusPillElement>,
  NimiStatusPillElement
> & {
  variant?: "compact" | "expanded" | "minimal";
  align?: "start" | "end";
};
type NimiModelPillProps = DetailedHTMLProps<
  HTMLAttributes<NimiModelPillElement>,
  NimiModelPillElement
> & {
  "slot-id": string;
  variant?: "compact" | "expanded";
  label?: string;
};

declare global {
  namespace JSX {
    interface IntrinsicElements {
      "nimi-shell": NimiShellProps;
      "nimi-status-pill": NimiStatusPillProps;
      "nimi-model-pill": NimiModelPillProps;
    }
  }
}

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "nimi-shell": NimiShellProps;
      "nimi-status-pill": NimiStatusPillProps;
      "nimi-model-pill": NimiModelPillProps;
    }
  }
}

export {};
