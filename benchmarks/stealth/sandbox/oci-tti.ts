/**
 * OCI Boot TTI suite constants: the reference image every participant must
 * boot, the marker command that proves it booted, and the participant table
 * mapping each provider to its create-time options and mechanism label.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Image } from '@beamcloud/beam-js';
import { daytonaSandboxOptions } from '../../sandbox/daytona-options.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The OCI reference every participant boots. A stock library image on
 * purpose: it is public on Docker Hub, needs no publishing infrastructure,
 * and /etc/os-release gives a self-contained boot marker. Upgrading to a
 * custom image later only changes this ref and the marker check.
 */
export const REFERENCE_IMAGE = 'ubuntu:24.04';

/** Command run inside the sandbox to prove the reference image booted. */
export const MARKER_COMMAND = 'cat /etc/os-release';

/** The reference image's /etc/os-release identifies Ubuntu 24.04. */
export function markerVerified(stdout: string): boolean {
  return /ubuntu/i.test(stdout) && stdout.includes('24.04');
}

/**
 * One entry in oci-tti-artifacts.json: the create-time reference a
 * template-mechanism provider was materialized into, plus provenance.
 */
export interface OciArtifact {
  /** Provider-specific create-time ref (template id, imported image name, pinned image ref). */
  ref: string;
  /** When the artifact was materialized (ISO timestamp). */
  materializedAt?: string;
  /** Wall-clock ms the materialize step took; recorded on every record as context. */
  materializeMs?: number;
  /** Free-form provenance note (e.g. "manual VCR push"). */
  note?: string;
}

export interface OciArtifacts {
  /** The image the artifacts were built from — must match REFERENCE_IMAGE. */
  image?: string;
  artifacts?: Record<string, OciArtifact>;
}

export const ARTIFACTS_PATH = path.join(__dirname, 'oci-tti-artifacts.json');

export function loadArtifacts(): OciArtifacts {
  if (!existsSync(ARTIFACTS_PATH)) return {};
  try {
    return JSON.parse(readFileSync(ARTIFACTS_PATH, 'utf-8')) as OciArtifacts;
  } catch {
    return {};
  }
}

/**
 * 'image'   — sandbox.create() takes the OCI ref directly (the provider may
 *             still build/cache internally; the UX is a raw ref on create).
 * 'template'— create takes a pre-materialized artifact built FROM the image
 *             by oci-tti-materialize.ts (e2b template, runloop blueprint...).
 */
export type OciMechanism = 'image' | 'template';

export interface OciResolved {
  sandboxOptions: Record<string, any>;
  /** The create-time ref actually used (image ref or artifact id) — recorded on every record. */
  imageRef: string;
  /** Materialize wall-clock ms from the artifact registry, when known. */
  materializeMs?: number;
}

interface OciParticipantSpec {
  mechanism: OciMechanism;
  /** Per-provider create timeout in ms (overrides the bench default of 120s), e.g. a provider whose create() waits for a cold image build. */
  createTimeoutMs?: number;
  /**
   * Resolve this provider's create options. Return null to exclude the
   * provider from the run (e.g. its artifact was never materialized).
   */
  resolve: (a: OciArtifacts) => OciResolved | null;
}

const image = (opts?: Record<string, any>): ((a: OciArtifacts) => OciResolved) => () => ({
  sandboxOptions: { image: REFERENCE_IMAGE, ...opts },
  imageRef: REFERENCE_IMAGE,
});

const artifact = (
  key: string,
  apply: (ref: string) => Record<string, any>,
): ((a: OciArtifacts) => OciResolved | null) => (a) => {
  const entry = a.artifacts?.[key];
  if (!entry?.ref) return null;
  return { sandboxOptions: apply(entry.ref), imageRef: entry.ref, materializeMs: entry.materializeMs };
};

/**
 * The OCI-capable set — every provider whose create can be fed the reference
 * image, one way or another. Providers registered in providers.ts but absent
 * here still run and record an oci_tti_unsupported failure.
 */
export const OCI_PARTICIPANTS: Record<string, OciParticipantSpec> = {
  // --- 'image': create() takes the OCI ref directly ---
  'run-cloud': { mechanism: 'image', resolve: image({ templateId: REFERENCE_IMAGE }) },
  arker: { mechanism: 'image', resolve: image() },
  // Sprites S2: create({ image }) -> config.image_url (needs the org's custom-images feature).
  sprites: { mechanism: 'image', resolve: image() },
  runtime: { mechanism: 'image', resolve: image() },
  // groundbox turns a public Docker image into a disk at create.
  groundbox: { mechanism: 'image', resolve: image() },
  // tangle's create() sends `image` as its `environment` (a container image ref).
  tangle: { mechanism: 'image', resolve: image() },
  // archil defaults to exec mode where create() only resolves a disk handle;
  // ephemeral: false forces persistent mode, where image → baseImage.
  archil: { mechanism: 'image', resolve: image({ ephemeral: false }) },
  // beam-js crashes on a bare image string — it requires an Image object
  // (the @computesdk/beam adapter forwards providerOptions untouched).
  beam: {
    mechanism: 'image',
    resolve: () => ({
      sandboxOptions: { name: 'computesdk-oci-tti', image: Image.fromRegistry(REFERENCE_IMAGE) },
      imageRef: REFERENCE_IMAGE,
    }),
  },
  createos: { mechanism: 'image', resolve: image() },
  // The Daytona v2 adapter builds and boots the requested registry image.
  // resolveOciParticipants replaces the shared sandboxOptions, so keep the
  // CPU pin, 1h lifetime and idle cleanup that other Daytona suites use.
  daytona: {
    mechanism: 'image',
    resolve: () => {
      const { templateId: _templateId, resources: _resources, ...shared } = daytonaSandboxOptions();
      return {
        sandboxOptions: { ...shared, image: REFERENCE_IMAGE },
        imageRef: REFERENCE_IMAGE,
      };
    },
  },
  // givemeanode requires a digest-pinned ref — resolved by the materialize script.
  sfcompute: { mechanism: 'image', resolve: artifact('sfcompute', (ref) => ({ image: ref })) },
  // boxlite's create() boots an OCI `image` ref directly.
  boxlite: { mechanism: 'image', resolve: image() },
  // codewire's create() boots an OCI container `image` ref directly.
  codewire: { mechanism: 'image', resolve: image() },
  // buddy maps image → its `os` field; only the two Ubuntu refs are valid,
  // which is all REFERENCE_IMAGE needs.
  buddy: { mechanism: 'image', resolve: image() },
  briq: { mechanism: 'image', resolve: image() },
  isorun: { mechanism: 'image', resolve: image() },
  // lithosbox's create() boots an OCI `image` ref directly.
  lithosbox: { mechanism: 'image', resolve: image() },
  // offbox's create() boots an OCI `image` ref directly.
  offbox: { mechanism: 'image', resolve: image() },
  // floo's create() boots an OCI registry `image` ref directly (image id and
  // templateId are accepted too; the default image is node:22).
  floo: { mechanism: 'image', resolve: image() },
  // Mosaic's create() boots a registry image ref directly — the adapter maps an
  // `image` containing `:` / `/` / `@` to `{ image }` on POST /v1/sandboxes
  // (bare names still map to snapshot_id), with a 210s create wait.
  mosaic: { mechanism: 'image', resolve: image(), createTimeoutMs: 240_000 },
  microsandbox: { mechanism: 'image', resolve: image() },
  miosa: { mechanism: 'image', resolve: image() },
  // platinum's create() maps `image` to image.base_image (built in the org on
  // first use, then cached).
  platinum: { mechanism: 'image', resolve: image() },
  // kedge's create() accepts an OCI `image` ref on supported hosts.
  kedge: { mechanism: 'image', resolve: image() },
  // buildpulse's create() takes a public container image ref as `image` (built
  // once per organization and region, then reused).
  buildpulse: { mechanism: 'image', resolve: image() },
  uno: { mechanism: 'image', resolve: image() },
  // modal resolves templateId → images.fromRegistry (built + cached server-side).
  modal: {
    mechanism: 'image',
    resolve: () => ({ sandboxOptions: { templateId: REFERENCE_IMAGE }, imageRef: REFERENCE_IMAGE }),
  },

  namespace: { mechanism: 'image', resolve: image() },
  // northflank maps image → deployment.external.imagePath.
  northflank: { mechanism: 'image', resolve: image() },
  // promigence builds a snapshot from the image on first create, then reuses it.
  promigence: { mechanism: 'image', resolve: image() },
  // sail builds the image on an account's first create, then reuses it.
  sail: { mechanism: 'image', resolve: image() },
  // vercel resolves image against its Container Registry — the ref must be
  // pushed there first (see oci-tti-materialize.ts --provider vercel).
  vercel: {
    mechanism: 'image',
    resolve: artifact('vercel', (ref) => ({ image: ref, persistent: false })),
  },

  // --- 'template': create() takes a materialized artifact ---
  // blaxel cannot boot a library image; the materializer builds it into a
  // workspace image with Blaxel's sandbox API as entrypoint.
  blaxel: { mechanism: 'template', resolve: artifact('blaxel', (ref) => ({ image: ref })) },
  codesandbox: { mechanism: 'template', resolve: artifact('codesandbox', (ref) => ({ templateId: ref })) },
  e2b: { mechanism: 'template', resolve: artifact('e2b', (ref) => ({ templateId: ref, timeout: 600_000 })) },
  gravixlayer: { mechanism: 'template', resolve: artifact('gravixlayer', (ref) => ({ templateId: ref })) },
  // getrollouts serves the E2B API: the materializer builds an E2B-style template FROM the image
  // on getrollouts.dev, and create() boots it by templateId.
  getrollouts: { mechanism: 'template', resolve: artifact('getrollouts', (ref) => ({ templateId: ref })) },
  lumicage: { mechanism: 'template', resolve: artifact('lumicage', (ref) => ({ templateId: ref })) },
  luxor: { mechanism: 'template', resolve: artifact('luxor', (ref) => ({ templateId: ref })) },
  novita: { mechanism: 'template', resolve: artifact('novita', (ref) => ({ templateId: ref })) },
  // runloop blueprint ids (bpt_*) map to blueprint_id on create.
  runloop: { mechanism: 'template', resolve: artifact('runloop', (ref) => ({ templateId: ref })) },
  // superserve ignores `image` on create; Template.create({from}) takes OCI
  // refs, so materialize builds the template and create takes its UUID via
  // templateId → fromTemplate.
  superserve: { mechanism: 'template', resolve: artifact('superserve', (ref) => ({ templateId: ref })) },
  // digitalocean builds templates from an OCI ref via template.create({ sourceOciRef })
  // and boots them with create({ templateId }).
  digitalocean: { mechanism: 'template', resolve: artifact('digitalocean', (ref) => ({ templateId: ref })) },
  // inis imports a public OCI image with template.create({ image }) (waits until
  // it is ready) and boots it with create({ templateId }).
  inis: { mechanism: 'template', resolve: artifact('inis', (ref) => ({ templateId: ref })) },
  // maritime builds a customer template from exactly one of image/dockerfile
  // (template.create) and boots it with create({ templateId: <name> }).
  maritime: { mechanism: 'template', resolve: artifact('maritime', (ref) => ({ templateId: ref })) },
  // amber has no registry pull: the reference image is prebuilt on its hosts
  // as template `ubuntu-24-04` (template names allow no ':' or '.'), and
  // templateId → template on create. Nothing to materialize.
  amber: {
    mechanism: 'template',
    resolve: () => ({ sandboxOptions: { templateId: 'ubuntu-24-04' }, imageRef: 'ubuntu-24-04' }),
  },
  // corevelos refuses raw image refs on create; template.create({ image })
  // builds a MicroVM template from the OCI ref and create takes templateId.
  corevelos: { mechanism: 'template', resolve: artifact('corevelos', (ref) => ({ templateId: ref })) },
};

/**
 * Why a provider cannot run the OCI boot, for providers whose reason is more
 * specific than "no OCI_PARTICIPANTS spec".
 */
const UNSUPPORTED_REASONS: Record<string, string> = {
  tuist: "unsupported: tuist create takes a Tuist sandbox template name (templateId), not an OCI image ref — no path boots an arbitrary OCI image",
  cubicle: "unsupported: cubicle's create() only boots its curated base images (debian-desktop, debian-cloud, omarchy-desktop, ubuntu-ci) — no path imports an arbitrary OCI ref",
  pcplace: "unsupported: pcplace create supports neither templates nor snapshots on create — every PC boots the same Ubuntu 24.04 image, so no path imports an arbitrary OCI ref",
};

/**
 * Non-empty when a provider cannot boot the reference image: it has no
 * OCI_PARTICIPANTS spec, or its template/registry artifact was never
 * materialized. The task turns this into a failed iteration (score 0).
 */
export function ociUnsupportedReason(name: string, artifacts: OciArtifacts): string | undefined {
  const spec = OCI_PARTICIPANTS[name];
  if (!spec) {
    return UNSUPPORTED_REASONS[name] ?? `unsupported: no create-time path to boot an arbitrary OCI image is wired for ${name}`;
  }
  if (!spec.resolve(artifacts)) {
    return `unsupported: no ${name} artifact in oci-tti-artifacts.json (pnpm materialize:oci-tti --provider ${name} has not succeeded)`;
  }
  return undefined;
}

/**
 * Keep every provider in the shared registry, resolving sandboxOptions for the
 * OCI-capable ones against the committed artifact registry. Providers that
 * cannot boot the image stay as participants so their legs record failed
 * tasks (see ociUnsupportedReason) instead of disappearing from results.
 */
export function resolveOciParticipants<
  T extends { name: string; sandboxOptions?: Record<string, any>; requiredEnvVars?: string[] },
>(providers: T[], artifacts: OciArtifacts): T[] {
  return providers.map((p) => {
    const resolved = OCI_PARTICIPANTS[p.name]?.resolve(artifacts);
    return resolved ? { ...p, sandboxOptions: resolved.sandboxOptions } : p;
  });
}

/** Per-record context fields for a participant (mechanism + resolved refs). */
export function recordContext(
  name: string,
  artifacts: OciArtifacts,
): Record<string, string | number> {
  const spec = OCI_PARTICIPANTS[name];
  const resolved = spec?.resolve(artifacts);
  return {
    mechanism: spec?.mechanism ?? 'image',
    image_ref: resolved?.imageRef ?? '',
    ...(resolved?.materializeMs ? { materializeMs: resolved.materializeMs } : {}),
  };
}
