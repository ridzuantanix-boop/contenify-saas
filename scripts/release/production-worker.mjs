import app from '../../.open-next/worker.js';
import { createCanonicalProductionWorker } from './production-origin.mjs';
import { installNeonRestFetch } from './neon-rest-bridge.mjs';

let installed = false;
const canonical = createCanonicalProductionWorker(app);
function prepareDatabase(env) {
  if (!installed && env.AFFIMATIK_NEON_REST_ENABLED === 'true') {
    installNeonRestFetch(() => env);
    installed = true;
  }
}
export default {
  async fetch(request, env, ctx) {
    prepareDatabase(env);
    return canonical.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    prepareDatabase(env);
    return canonical.scheduled?.(controller, env, ctx);
  },
};
