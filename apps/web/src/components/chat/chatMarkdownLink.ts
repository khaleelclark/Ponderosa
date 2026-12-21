import { authoredResourceFamily, authoredResourceNavigationPath } from "@ponderosa/core";
import { defaultUrlTransform } from "react-markdown";
import { productApiPath } from "../../api/productScope.js";

export interface ChatProjectFileReference {
  projectId: string;
  artifactId: string;
  historicalFilename: string;
  currentFilename: string;
}

export function parseChatProjectFileHref(url: string | undefined): ChatProjectFileReference | undefined {
  if (!url?.startsWith("ponderosa://project-file/")) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "ponderosa:" || parsed.hostname !== "project-file" || parsed.username || parsed.password || parsed.port || parsed.hash) return undefined;
    const rawSegments = parsed.pathname.slice(1).split("/");
    if (rawSegments.length !== 2 || rawSegments.some(segment => !segment)) return undefined;
    decodeURIComponent(parsed.search);
    const projectId = decodeURIComponent(rawSegments[0]!);
    const artifactId = decodeURIComponent(rawSegments[1]!);
    if (!projectId || !artifactId) return undefined;
    return {
      projectId,
      artifactId,
      historicalFilename: parsed.searchParams.get("historical") ?? "Project file",
      currentFilename: parsed.searchParams.get("current") ?? "",
    };
  } catch {
    return undefined;
  }
}

export function chatMarkdownUrlTransform(url: string, key: string, projectId?: string): string {
  // Match the server's bounded canonical reference grammar, without URL
  // normalization admitting credentials, encoded separators or extra parts.
  const artifact = /^ponderosa:\/\/artifact\/([A-Za-z0-9](?:[A-Za-z0-9._:-]{0,254}[A-Za-z0-9])?)$/u.exec(url);
  if (artifact && artifact[0] === url) {
    return key === "href" && projectId
      ? productApiPath(`/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifact[1]!)}/download`)
      : "";
  }
  return url.startsWith("ponderosa://project-file/")
    ? (parseChatProjectFileHref(url) ? url : "")
    : defaultUrlTransform(url);
}

export const renderableChatLinkHref = (
  href: string | undefined,
): string | undefined => href || undefined;

/** Native routes are rooted at this installation. A similar URL on another
 * origin keeps normal external-link behavior. */
export function applicationLinkHref(href: string, origin: string): string | undefined {
  if (/^#|^\?/.test(href) || href.includes("\\")) return undefined;
  let url: URL;
  try { url = new URL(href, origin); } catch { return undefined; }
  if (url.origin !== origin || url.username || url.password) return undefined;
  const path = url.pathname + url.search + url.hash;
  if (authoredResourceFamily(url)) {
    return authoredResourceNavigationPath + "?" + new URLSearchParams({ path });
  }
  if (/^\/api\/(?:branches\/engine\/)?projects\/[^/]+\/(?:artifacts|agents\/[^/]+\/(?:generated-artifacts|browser-artifacts))(?:\/|$)/u.test(url.pathname)
    || /^\/api\/branches\/[^/]+\/results\/[^/]+$/u.test(url.pathname)
    || /^\/(?:home|messages|assistant|branches|usage|manage\/(?:chats|agents)|apps\/[^/]+|create\/(?:chat|agent)|settings(?:\/(?:general|profile|providers|notifications|activity))?)\/?$/u.test(url.pathname)
    || /^\/projects\/[^/]+\/(?:files\/view|work|browser)\/?$/u.test(url.pathname)) return path;
  return undefined;
}
