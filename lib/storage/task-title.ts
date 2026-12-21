const PRIMARY_EXT_GROUPS: readonly (readonly string[])[] = [
  [".docx", ".doc", ".pdf", ".md", ".txt", ".rtf"],
  [".zip"],
  [".pptx", ".ppt"],
  [".xlsx", ".xls", ".csv", ".tsv"],
];

function extractBaseName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").trim();
}

function getLowerExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return "";
  return filename.slice(dot).toLowerCase();
}

function pickPrimaryUploadName(names: string[]): string {
  for (const group of PRIMARY_EXT_GROUPS) {
    const match = names.find((name) => group.includes(getLowerExtension(name)));
    if (match) return match;
  }
  return names[0] ?? "";
}

export function deriveTitleFromUploadNames(rawNames: string[]): string {
  const seen = new Set<string>();
  const names: string[] = [];

  for (const raw of rawNames) {
    const base = extractBaseName(raw);
    if (!base || seen.has(base)) continue;
    seen.add(base);
    names.push(base);
  }

  if (names.length === 0) return "";
  if (names.length === 1) return names[0];

  const primary = pickPrimaryUploadName(names);
  return `${primary} 等 ${names.length} 项`;
}

export function resolveTaskDisplayTitle(meta: {
  id: string;
  title?: string;
  files?: Array<{ name: string; fromZip?: string }>;
}): string {
  const trimmed = meta.title?.trim();
  if (trimmed) return trimmed;

  const reconstructed: string[] = [];
  const seen = new Set<string>();
  for (const file of meta.files ?? []) {
    const candidate = file.fromZip || file.name;
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    reconstructed.push(candidate);
  }

  return deriveTitleFromUploadNames(reconstructed) || meta.id;
}
