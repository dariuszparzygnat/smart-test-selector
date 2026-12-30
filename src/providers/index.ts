import { jev } from "./jev.ts";
import type { ScoringProvider } from "./types.ts";
const providers: ScoringProvider[] = [jev];
export function providerFor(id: string) {
  return providers.find((provider) => provider.id === id);
}
