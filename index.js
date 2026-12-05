import { createAttemptStore } from "./src/checkin.js";
import { createProvider } from "./src/provider.js";

export async function HiyoFreePlugin(input) {
  return createProvider({
    fetch: (...args) => globalThis.fetch(...args),
    attempts: createAttemptStore(input?.magpie ? input.directory : undefined),
  });
}
