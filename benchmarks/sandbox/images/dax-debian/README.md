# Dax build image

This Debian image includes the OS build tools and Node used by Dax. The benchmark downloads Bun and OpenCode and installs dependencies in a fresh workspace for every run.

To use it on Tangle, build and push it to a publicly readable OCI repository.

```sh
docker buildx build --platform linux/amd64 --push --metadata-file image.json \
  --tag "$IMAGE_REPO:dax" benchmarks/sandbox/images/dax-debian
export TANGLE_DAX_IMAGE="$IMAGE_REPO@$(jq -er '."containerimage.digest"' image.json)"
pnpm run bench:sandbox:dax --provider tangle
```

Set the repository variable `TANGLE_DAX_IMAGE` to that same reference for the scheduled Dax job. With no variable the job uses the provider's default image. Rebuild when Dax preparation reports that the signed Debian index requires package changes.
