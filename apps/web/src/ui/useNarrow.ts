import { useSyncExternalStore } from "react";

const QUERY = "(max-width: 860px)";

function subscribe(changed: () => void): () => void {
  const media = matchMedia(QUERY);
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
}

/** Whether the page uses its one-column layout. The server assumes it does not. */
export const useNarrow = (): boolean => useSyncExternalStore(subscribe, () => matchMedia(QUERY).matches, () => false);
