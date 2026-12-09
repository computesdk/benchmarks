import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const adapterPackage = '@computesdk/amber';

export const amberProvider = {
  name: 'amber',
  requiredEnvVars: ['AMBER_API_KEY'],
  createCompute: () => {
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
  },
  sandboxOptions: { sizeClass: 'sm' },
  supportsCreateNameOption: true,
};
