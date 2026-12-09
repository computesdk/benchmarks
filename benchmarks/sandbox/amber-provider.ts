import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const adapterPackage = '@computesdk/amber';

/**
 * The Amber compute, loaded when a run asks for it. The provider entries name Amber inline, because
 * the workflows and vault-keys.sh find providers by the `name:` and `requiredEnvVars` of each entry.
 */
export function createAmberCompute() {
  // Keep unrelated benchmarks runnable while the adapter awaits its npm release.
  let adapterPath: string;
  try {
    adapterPath = require.resolve(adapterPackage);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error('Install @computesdk/amber in the benchmark workspace to run Amber.');
  }
  const { amber } = require(adapterPath);
  return amber({ apiKey: process.env.AMBER_API_KEY, network: 'public' });
}
