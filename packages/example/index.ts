// Copy-me template for a deep module: this root file is the package's entry point (its public interface); everything
// in lib/ is private implementation. See packages/README.md. Delete this package once a real one exists.
import { normalizeLabel } from './lib/impl.ts';

/** A stable, lowercase slug for a display label, or null when nothing usable remains. */
export function slugFor(label: string): string | null {
  const slug = normalizeLabel(label);
  return slug.length ? slug : null;
}
