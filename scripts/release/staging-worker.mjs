import app from '../../.open-next/worker.js';
import { createStagingWorker } from './staging-gate.mjs';
import { installNeonRestFetch } from './neon-rest-bridge.mjs';

const staging = createStagingWorker(app);
let installed = false;
function prepareDatabase(env) {
  if (!installed && env.AFFIMATIK_NEON_REST_ENABLED === 'true') {
    installNeonRestFetch(() => env);
    installed = true;
  }
}
export default {
  async fetch(request, env, ctx) {
    prepareDatabase(env);
    return staging.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    prepareDatabase(env);
    return staging.scheduled(controller, env, ctx);
  },
};
