export type NamedProject = { name: string };

const NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

function normalizeName(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase();
}

export function sortProjectsByName<T extends NamedProject>(projects: readonly T[]): T[] {
  return [...projects].sort((a, b) => NAME_COLLATOR.compare(a.name, b.name));
}

// Every whitespace-separated token must appear in the name; accents and case are ignored.
export function filterProjectsByName<T extends NamedProject>(
  projects: readonly T[],
  query: string,
): T[] {
  const tokens = normalizeName(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...projects];
  return projects.filter((project) => {
    const name = normalizeName(project.name);
    return tokens.every((token) => name.includes(token));
  });
}
