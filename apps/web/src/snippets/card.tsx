import { TalvyCard, TalvyProvider } from "@talvy/react";
import type { CardDescriptor } from "@talvy/core/client";

export function Catalog({ card }: { card: CardDescriptor }) {
  return (
    <TalvyProvider endpoint="/api/talvy">
      <TalvyCard card={card} />
    </TalvyProvider>
  );
}
