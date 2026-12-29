import type { FileEntry } from './types.js';

export const variantLabelLimit = 120;

export function labelOf(file: Pick<FileEntry, 'name' | 'variantLabel'>): string {
  return file.variantLabel?.trim() ? file.variantLabel : file.name;
}

// Older rounds may have repeated labels. Never present an ambiguous pick as a winner.
export function uniqueVariant(files: FileEntry[], label: string | null | undefined) {
  if (!label) return;
  const matches = files.filter(file => labelOf(file) === label);
  return matches.length === 1 ? matches[0] : undefined;
}
