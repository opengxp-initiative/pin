import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Finding = { package: { name: string; version: string }; advisory: { id: string } | null; kind?: string };
function identifier(finding: Finding) {
  return finding.advisory?.id ?? finding.kind ?? 'unknown finding';
}
export type AuditReport = { vulnerabilities: { list: Finding[] }; warnings: Record<string, Finding[]> };
export type CargoGraph = {
  packages: { id: string; name: string; version: string }[];
  resolve: { root: string; nodes: { id: string; dependencies: string[] }[] };
};

/** Lockfiles include Linux dependencies even when Cargo excludes them from the shipped targets. */
export class DesktopAudit {
  static readonly targets = ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc'];
  static readonly manifest = 'apps/desktop/src-tauri/Cargo.toml';

  static async run() {
    const { status, stdout } = this.cargo(['audit', '--file', 'apps/desktop/src-tauri/Cargo.lock', '--json']);
    const audit = JSON.parse(stdout) as AuditReport;
    // Preserve the entire report, including warnings outside shipped targets.
    await mkdir('sbom', { recursive: true });
    await writeFile('sbom/pin-desktop-audit.json', JSON.stringify(audit, null, 2) + '\n');
    const issues = audit.vulnerabilities.list.map(f => `${identifier(f)}: ${f.package.name} ${f.package.version}`);
    if (status !== 0 && !issues.length) throw new Error('cargo audit failed; inspect its complete report');
    for (const target of this.targets) {
      const metadata = this.cargo(['metadata', '--locked', '--format-version', '1', '--manifest-path', this.manifest]);
      if (metadata.status !== 0) throw new Error(`Cargo metadata failed for ${target}`);
      // Metadata can include disabled optional dependencies. Cargo tree resolves actual target features.
      const tree = this.cargo([
        'tree',
        '--locked',
        '--manifest-path',
        this.manifest,
        '--target',
        target,
        '--edges',
        'normal,build,dev',
        '--prefix',
        'none',
        '--format',
        '{p}',
      ]);
      if (tree.status !== 0) throw new Error(`Cargo tree failed for ${target}`);
      const exposed = this.exposure(audit, JSON.parse(metadata.stdout) as CargoGraph, tree.stdout);
      issues.push(...exposed.map(f => `${target}: ${identifier(f)}: ${f.package.name} ${f.package.version}`));
      console.log(`${target}: ${exposed.length} reachable RustSec findings`);
    }
    for (const finding of Object.values(audit.warnings).flat())
      console.log(
        `Full-lockfile warning retained: ${identifier(finding)}: ${finding.package.name} ${finding.package.version}`,
      );
    if (issues.length) throw new Error(issues.join('\n'));
  }

  static exposure(audit: AuditReport, graph: CargoGraph, tree?: string): Finding[] {
    const nodes = new Map(graph.resolve.nodes.map(node => [node.id, node]));
    const packages = new Map(graph.packages.map(pkg => [pkg.id, pkg]));
    if (!nodes.has(graph.resolve.root)) throw new Error('Cargo graph has no root');
    const visited = new Set<string>();
    const pending = [graph.resolve.root];
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      const node = nodes.get(id);
      if (!node || !packages.has(id)) throw new Error(`Incomplete Cargo graph: ${id}`);
      visited.add(id);
      pending.push(...node.dependencies);
    }
    const reachable = new Set(
      [...visited].map(id => {
        const pkg = packages.get(id)!;
        return `${pkg.name}@${pkg.version}`;
      }),
    );
    if (tree !== undefined) {
      const built = new Set(
        tree
          .trim()
          .split(/\r?\n/)
          .map(line => {
            const match = /^(\S+) v(\S+)/.exec(line);
            if (!match) throw new Error('Malformed Cargo tree');
            const key = match[1] + '@' + match[2];
            if (!reachable.has(key)) throw new Error('Package missing from Cargo metadata: ' + key);
            return key;
          }),
      );
      const root = packages.get(graph.resolve.root)!;
      if (!built.has(root.name + '@' + root.version) || built.size < 2) throw new Error('Incomplete Cargo tree');
      for (const key of reachable) if (!built.has(key)) reachable.delete(key);
    }
    return [...audit.vulnerabilities.list, ...Object.values(audit.warnings).flat()].filter(finding =>
      reachable.has(`${finding.package.name}@${finding.package.version}`),
    );
  }

  private static cargo(args: string[]) {
    const result = spawnSync('cargo', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) throw result.error;
    if (result.status === null) throw new Error(`Cargo terminated: ${result.signal}`);
    return { status: result.status, stdout: result.stdout };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await DesktopAudit.run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
