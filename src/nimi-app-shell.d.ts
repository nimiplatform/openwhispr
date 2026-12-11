import type { NimiModelPillIntrinsicProps } from "@nimiplatform/app-shell";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "nimi-model-pill": NimiModelPillIntrinsicProps;
    }
  }
}
