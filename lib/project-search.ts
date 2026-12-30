export type NamedProject = { name: string };
export type NamePart = { text: string; match: boolean };

const NAME_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

function normalizeName(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase();
}

// Splits a name into display parts marking the characters matched by any query token.
// Folding runs per code point so indices map back to the original string.
export function highlightNameParts(name: string, query: string): NamePart[] {
  const tokens = normalizeName(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || name === "") return [{ text: name, match: false }];
  const chars = Array.from(name);
  const folded = chars.map((char) => normalizeName(char));
  const foldedName = folded.join("");
  const marks = new Array<boolean>(foldedName.length).fill(false);
  for (const token of tokens) {
    let from = 0;
    while (from <= foldedName.length) {
      const index = foldedName.indexOf(token, from);
      if (index < 0) break;
      marks.fill(true, index, index + token.length);
      from = index + token.length;
    }
  }
  const parts: NamePart[] = [];
  let foldedIndex = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const foldedPart = folded[index];
    const match =
      foldedPart.length > 0 &&
      marks.slice(foldedIndex, foldedIndex + foldedPart.length).some(Boolean);
    foldedIndex += foldedPart.length;
    const previous = parts.at(-1);
    if (previous !== undefined && previous.match === match) {
      previous.text += chars[index];
    } else {
      parts.push({ text: chars[index], match });
    }
  }
  return parts;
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
