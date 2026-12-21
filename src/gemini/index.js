import { definitions } from './contracts.js';
import { createAccess } from './access/gateway.js';

export function createGemini(home, provider) {
  return createAccess(home, provider, definitions);
}
