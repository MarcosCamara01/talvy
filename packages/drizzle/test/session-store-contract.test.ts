import { describe, it } from "vitest";
import { describeSessionStore } from "../../core/test/helpers/session-store-contract.js";
import { checkConcurrentPruning } from "./helpers/session-races.js";
import { DIALECTS, useEngine } from "./helpers/engines.js";

describe.each(DIALECTS)("$dialect", ({ dialect, open }) => {
  const engine = useEngine(open, []);
  describeSessionStore(dialect, (options) => engine.openStore(options));
  if (dialect !== "mysql") {
    it("preserves active confirmations and ref sequences across pruning and reopen", async () => {
      await checkConcurrentPruning(engine.openStore);
    });
  }
});
