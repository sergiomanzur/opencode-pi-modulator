// OpenCode V2 plugin entry point.
// The host reads the default export's `id` and `setup(ctx)`.

import { createModulatorRuntime } from './adapter.js';

export default {
  id: 'opencode-pi-modulator',
  async setup(ctx) {
    try {
      return await createModulatorRuntime(ctx);
    } catch (error) {
      // Never let a plugin setup failure take down the V2 plugin generation.
      console.error('[opencode-pi-modulator] setup failed:', error);
    }
  },
};
