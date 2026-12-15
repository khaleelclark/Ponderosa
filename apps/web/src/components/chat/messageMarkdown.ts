import {unified} from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type {CommunicationAttachmentDto} from "@ponderosa/core";
import { RICH_MESSAGE_MAX_BLOCKS, parseRichMessageBlock } from "@ponderosa/core";

interface Node {
  type: string;
  value?: string;
  lang?: string | null;
  meta?: string | null;
  children?: Node[];
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, string> };
}

export function closedPonderosaFence(source: string, node: Node): boolean {
  if (node.lang?.toLowerCase() !== "ponderosa" || node.meta) return false;
  const start = node.position?.start.offset, end = node.position?.end.offset;
  if (start === undefined || end === undefined || end <= start) return false;
  const lines = source.slice(start, end).split(/\r\n?|\n/);
  if (lines.length < 2) return false;
  const open = /^(`{3,}|~{3,})[\t ]*ponderosa[\t ]*$/i.exec(lines[0]!);
  const close = /^[\t >]*(`+|~+)[\t ]*$/.exec(lines.at(-1)!);
  return Boolean(open && close && open[1]![0] === close[1]![0] && close[1]!.length >= open[1]!.length);
}

const markdown = unified().use(remarkParse).use(remarkGfm);

/** Return a root-block boundary, keeping the first complete content block. */
export function messageExcerptBlocks(source: string): number | undefined {
  const blocks = (markdown.parse(source) as Node).children?.filter(node => node.type !== "definition") ?? [];
  const firstContent = blocks.findIndex(node => node.type !== "heading");
  if (firstContent < 0) return undefined;
  const boundary = blocks.findIndex((node, index) =>
    index > firstContent && ((node.position?.end.offset ?? 0) > 1400 || (node.position?.end.line ?? 0) > 18));
  return boundary < 0 ? undefined : boundary;
}

/** Preserve definitions from the whole message so excerpt links keep their targets. */
export function remarkMessageExcerpt({ blocks }: { blocks?: number }) {
  return (root: Node): void => {
    if (blocks === undefined || !root.children) return;
    const definitions: Node[] = [];
    const visit = (node: Node): void => {
      if (!node.children) return;
      node.children = node.children.filter(child => {
        if (child.type === "definition") {
          definitions.push(child);
          return false;
        }
        visit(child);
        return true;
      });
    };
    visit(root);
    root.children = [...root.children.slice(0, blocks), ...definitions];
  };
}
/** The same closed fence and eight-block budget used by the actual renderer. */
export function messageVisualizationArtifactIds(source: string): string[] {
  if (!source.toLowerCase().includes("ponderosa")) return [];
  let richBlocks = 0;const ids=new Set<string>();
  const visit = (node: Node): void => {
    if(node.type==="code"){
      if(closedPonderosaFence(source,node)&&richBlocks++<RICH_MESSAGE_MAX_BLOCKS){const block=parseRichMessageBlock(node.value??"");if(block?.type==="visualization")ids.add(block.artifactId);}
      return;
    }
    for(const child of node.children??[])visit(child);
  };
  visit(markdown.parse(source) as Node);return [...ids];
}
/** Interactive controls must never be clipped or remounted by a prose preview. */
export const hasMessageVisualization=(source:string):boolean=>messageVisualizationArtifactIds(source).length>0;

/** Hide only the managed HTML already represented by this exact canonical Agent message. */
export function attachmentsOutsideVisualizations(input:{text:string;projectId?:string;communicationEventId?:string;conversationId?:string;artifactIds?:readonly string[];fromAgent:boolean;attachments?:CommunicationAttachmentDto[]}):CommunicationAttachmentDto[]{
 const attachments=input.attachments??[];
 if(!input.projectId||!input.communicationEventId||!input.conversationId||!input.fromAgent||!input.artifactIds?.length)return attachments;
 const ids=new Set(messageVisualizationArtifactIds(input.text).filter(id=>input.artifactIds!.includes(id)));
 return attachments.filter(item=>!(ids.has(item.id)&&item.artifactKind==='generated_file'&&item.mediaType==='text/html'&&!item.unavailable));
}

/** Authored prose breaks, never the separator text generated later by remark-rehype. */
export function remarkMessageFormatting() {
  return (tree: Node, file: { value: unknown }): void => {
    const source = String(file.value), lines = source.split(/\r\n?|\n/);
    let richBlocks = 0;
    const visit = (node: Node): void => {
      if (node.type === "code") {
        if (closedPonderosaFence(source, node) && richBlocks++ < RICH_MESSAGE_MAX_BLOCKS) {
          node.data = { ...node.data, hProperties: { ...node.data?.hProperties, "data-ponderosa-closed": "true" } };
        }
        return;
      }
      if (!node.children || node.type === "inlineCode" || node.type === "html") return;
      const children = node.children;
      children.forEach(visit);
      node.children = children.flatMap((child, index) => {
        const result: Node[] = [];
        const previous = children[index - 1];
        if (["root", "blockquote", "listItem"].includes(node.type) && previous?.position && child.position) {
          const end = previous.position.end.line, start = child.position.start.line;
          const extra = start - end - 2;
          if (extra > 0 && lines.slice(end, start - 1).every(line => /^[\t >]*$/.test(line))) {
            result.push({ type: "paragraph", children: [], data: { hName: "div", hProperties: {
              style: `height:${extra}lh`, "aria-hidden": "true", "data-authored-blank-lines": String(extra),
            } } });
          }
        }
        if (child.type === "text" && child.value?.includes("\n")) {
          child.value.split("\n").forEach((value, index) => {
            if (index) result.push({ type: "break" });
            result.push({ type: "text", value });
          });
        } else result.push(child);
        return result;
      });
    };
    visit(tree);
  };
}
