// Resolve once outside the timer. BusyBox and BSD sync versions can ignore
// arguments and flush the whole host. Read the GNU file-aware implementation's
// usage string without executing an unknown sync, even with --help.
export const FILE_SYNC_SETUP = `if command -v fsync >/dev/null 2>&1; then
  flush_file() { fsync "$1"; }
elif command -v sync >/dev/null 2>&1 && LC_ALL=C grep -Fq 'If one or more files are specified, sync only them,' "$(command -v sync)" 2>/dev/null; then
  flush_file() { sync -- "$1"; }
elif command -v python3 >/dev/null 2>&1; then
  flush_file() { python3 -c 'import os,sys; f=open(sys.argv[1], "r+b"); os.fsync(f.fileno()); f.close()' "$1"; }
elif command -v node >/dev/null 2>&1; then
  flush_file() { node -e 'const f=require("node:fs"),fd=f.openSync(process.argv[1],"r+"); f.fsyncSync(fd); f.closeSync(fd)' -- "$1"; }
else
  flush_file() { echo 'no file-scoped fsync available' >&2; return 1; }
fi`;

// Some providers disallow dd. Keep the generated write and its flush together.
export function writeZeroFile(path: string, bytes: number): string {
  return `f="${path}" && head -c ${bytes} /dev/zero > "$f" && flush_file "$f"`;
}
