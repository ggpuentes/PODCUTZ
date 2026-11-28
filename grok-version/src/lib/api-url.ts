import { previewPathPrefix } from "./preview-path-prefix.ts";

export type ApiLocation = { hostname: string; pathname: string };

/** URLs to try, most specific first. A published app can live under a path prefix. */
export function apiCandidates(path: string, loc?: ApiLocation): string[] {
  const rel = path.startsWith("/") ? path : `/${path}`;
  const out: string[] = [];
  const push = (url: string) => {
    if (url && !out.includes(url)) out.push(url);
  };
  if (!loc) {
    push(rel);
    return out;
  }
  const known = previewPathPrefix(loc.hostname, loc.pathname);
  if (known) push(`${known}${rel}`);
  const pathname = loc.pathname || "/";
  const dir = pathname.endsWith("/") ? pathname : pathname.replace(/\/[^/]*$/, "/");
  if (dir !== "/") push(`${dir.replace(/\/$/, "")}${rel}`);
  push(rel);
  return out;
}

export function apiUrl(path: string): string {
  if (typeof window === "undefined") return path;
  return apiCandidates(path, window.location)[0] ?? path;
}
