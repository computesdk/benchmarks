export function tangleDaxOptions(image?: string) {
  const resources = { cpu: 8, memory: 16384, timeout: 900_000 };
  if (!image) return resources;
  if (!/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error('TANGLE_DAX_IMAGE must be pinned by repository@sha256 digest');
  }
  return { ...resources, image };
}
