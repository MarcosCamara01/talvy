import { describe } from "vitest";
import { describeSessionStore } from "../../core/test/helpers/session-store-contract.js";
import { DIALECTS, useEngine } from "./helpers/engines.js";

describe.each(DIALECTS)("$dialect", ({ dialect, open }) => {
  const engine = useEngine(open, []);
  describeSessionStore(dialect, (options) => engine.openStore(options));
});
