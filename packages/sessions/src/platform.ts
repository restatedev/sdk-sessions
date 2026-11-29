// The platforms the addon ships for. Each is an optional dependency package
// (npm/<platform>, `@restatedev/sessions-<platform>`), and a package manager
// installs only the one matching `os`, `cpu` and `libc`. CI builds them
// (.github/workflows/packages.yml); `pnpm build` builds the one for this machine.

export const PLATFORMS = ['linux-x64-gnu', 'linux-arm64-gnu', 'darwin-arm64'] as const;

/** This machine's platform, as a package of the addon would name it. */
export function platform(): string {
  if (process.platform !== 'linux') return `${process.platform}-${process.arch}`;
  const report = process.report.getReport() as { header?: { glibcVersionRuntime?: string } };
  return `linux-${process.arch}-${report.header?.glibcVersionRuntime ? 'gnu' : 'musl'}`;
}
