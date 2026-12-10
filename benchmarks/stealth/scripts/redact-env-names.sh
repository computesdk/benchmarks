# Sourced by load-vault-secrets.sh. Decides which vault-loaded names go in
# BENCH_REDACT_ENV, whose values @benchsdk/api scrubs from every upload
# (results, lifecycle errors, worker logs).
#
# Everything is redacted except public vocabulary: a region, zone, instance
# type or SSH user name (`us-east-1`, `t3.large`, `ubuntu`) identifies nothing
# and also shows up in other providers' results, so scrubbing it would corrupt
# benchmark data. Account-specific config (URLs, IDs, workspaces, emails)
# stays redacted. Credential-shaped names are redacted by @benchsdk/api anyway.

bench_redacts_env_name() {
  case "$1" in
    *_REGION | *_ZONE | *_INSTANCE_TYPE | *_SSH_USER) return 1 ;;
    *) return 0 ;;
  esac
}
