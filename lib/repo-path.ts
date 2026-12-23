/** Trim, normalize separators and strip leading "./" without touching trailing slashes. */
export function trimRepoPath(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

/** Normalized repo-relative file path: forwardslashes, no "./" prefix and no trailing slash. */
export function normalizeRepoPath(raw: string): string {
  return trimRepoPath(raw).replace(/\/+$/, "");
}
