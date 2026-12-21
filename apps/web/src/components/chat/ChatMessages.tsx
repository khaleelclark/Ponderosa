import {productApiPath,productWorkspacePath} from "../../api/productScope.js";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import InsertDriveFileOutlinedIcon from "@mui/icons-material/InsertDriveFileOutlined";
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import { parseRichMessageBlock, messageTagTokens, missingCollaborationRecipients, unicodeCodePointLength } from "@ponderosa/core";
import type { AgentMentionBindingDto, CollaborationRecipientDto, CommunicationDocumentReference, CommunicationIntent, MessageDto, VerifiedCitationDto, WorkspaceFileOwnerDto } from "@ponderosa/core";
import { type ReactNode, type ComponentPropsWithoutRef, useState, useCallback, memo,createContext,useContext,useMemo,useId } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkMessageFormatting, hasMessageVisualization, messageExcerptBlocks, remarkMessageExcerpt } from "./messageMarkdown";
import type {VisualizationScope} from "./VisualizationDisplay";
import { RichMessageDisplay } from "./RichMessageDisplay";
import { ScrollableMessageTable } from "./ScrollableMessageTable";
import { copyText } from "../../clipboard";
import { MESSAGE_TAG_PREFIX, messageTagHandle } from "../../mentions";
import { LazySyntaxHighlightedCode } from "../LazySyntaxHighlightedCode";
import { useMutationNotification } from "../MutationNotifications";
import { useProjectBrowser } from "../ProjectBrowserContext";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import { ChatDocumentCard } from "./ChatDocumentCard";
import { CHAT_PRESERVE_READING_POSITION_EVENT } from "./scroll";
import {
  chatMarkdownUrlTransform,
  parseChatProjectFileHref,
  renderableChatLinkHref,
} from "./chatMarkdownLink";
export { resolveMessageMentionText } from "./messageMentionPresentation";
import { messageProseTagTokens, resolveMessageMentionText } from "./messageMentionPresentation";

/** Live and completed prose keep the same responsive geometry. */
export const messageProseTypography = {
  normal: { fontSize: "1rem", lineHeight: 1.65 },
  small: { fontSize: "0.9375rem", lineHeight: 1.55 },
} as const;

function isLoopbackLink(url: URL): boolean {
  return url.protocol === "http:" && Boolean(url.port) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase());
}


export function linkPresentation(href: string): { url: URL; hostname: string; destination: string; loopback: boolean } | undefined {
  let url: URL;
  try { url = new URL(href); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return { url, hostname: url.hostname, destination: `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname === "/" ? "" : url.pathname}`, loopback: isLoopbackLink(url) };
}

export interface LinkPreviewScope { projectId: string; agentId: string; runId: string; conversationId?: string }

/** Hide the artifact pointer that is superseded by a structured document card. */
export function stripDocumentPrefixText(text: string, hasDocument: boolean): string {
  return hasDocument
    ? text.replace(
        /^(?:Full response|Full message):\s*ponderosa:\/\/artifact\/\S+\s*$/iu,
        "",
      )
    : text;
}

function stripLeadingRoutingHandle(text: string, handle: string): string {
  const visible = text.trimStart();
  const match = visible.match(
    /^#([\p{L}\p{N}_-]+)(?=$|\s|[.,!?;:])(?:[.,!?;:]?\s*)/u,
  );
  if (
    !match ||
    match[1]!.toLocaleLowerCase() !== handle.toLocaleLowerCase()
  ) {
    return text;
  }
  const remainder = visible.slice(match[0].length);
  return remainder.trim() ? remainder.trimStart() : text;
}

function canonicalRecipientPrefix(
  text: string,
  mentions: readonly AgentMentionBindingDto[] | undefined,
): string {
  const authoredHandles = new Set(messageTagTokens(text)
    .map(token => token.handle.toLocaleLowerCase()));
  const visibleHandles = new Set(messageTagTokens(resolveMessageMentionText(text, mentions))
    .map(token => token.handle.toLocaleLowerCase()));
  return [...new Set((mentions ?? [])
    .filter(mention => !authoredHandles.has(mention.handle.toLocaleLowerCase()) &&
      !visibleHandles.has(mention.currentHandle.toLocaleLowerCase()))
    .map(mention => `#${mention.currentHandle}`))]
    .join(" ");
}

/** Keep recipient handles visible; only the separately badged Broadcast route is redundant. */
export function communicationVisibleText(input: {
  text: string;
  intent?: CommunicationIntent;
  fromAgent: boolean;
  agentMentions?: readonly AgentMentionBindingDto[];
  fixedRecipientAgentId?:string;
}): string {
  if (input.intent === "collaboration") return input.text;
  const routedText = input.intent === "broadcast"
    ? stripLeadingRoutingHandle(input.text, "broadcast")
    : input.text;
  const resolvedText = resolveMessageMentionText(routedText, input.agentMentions);
  const prefix = !input.fromAgent &&
    (!input.fixedRecipientAgentId || input.agentMentions?.some(mention=>mention.agentId!==input.fixedRecipientAgentId)) &&
    (input.intent === "user_dm" ||
      input.agentMentions?.some(mention => mention.handle === "new-agent"))
    ? canonicalRecipientPrefix(input.text, input.agentMentions)
    : "";
  return prefix ? `${prefix} ${resolvedText}` : resolvedText;
}

/** Navigate by stable Agent ID while always displaying the current title. */
export function authoredAgentMentionForHandle(
  handle: string,
  mentions: readonly AgentMentionBindingDto[] | undefined,
): { agentId: string; label: string; authoredLabel: string } | undefined {
  const binding = mentions?.find(
    mention =>
      [mention.handle, mention.currentHandle].some(label => label.toLocaleLowerCase() === handle.toLocaleLowerCase()),
  );
  return binding
    ? {
        agentId: binding.agentId,
        label: binding.currentHandle,
        authoredLabel: binding.handle,
      }
    : undefined;
}

const AGENT_OPENING_EVENT_PREFIX = "agent-opening:";

export function agentOpeningAgentId(
  communicationEventId: string | undefined,
): string | undefined {
  return communicationEventId?.startsWith(AGENT_OPENING_EVENT_PREFIX)
    ? communicationEventId.slice(AGENT_OPENING_EVENT_PREFIX.length) || undefined
    : undefined;
}

/** Fresh-Agent openings are shared context, but not an explicit Broadcast action. */
export function showBroadcastBadge(
  intent: CommunicationIntent | undefined,
  communicationEventId: string | undefined,
): boolean {
  return intent === "broadcast" && !agentOpeningAgentId(communicationEventId);
}

function isLocalWorkspaceHref(href: string): boolean {
  return !/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/iu.test(href) && !href.startsWith("/api/");
}

function projectFileHref(projectId: string | undefined, href: string | undefined, mode: "preview" | "download", fileScope?: WorkspaceFileOwnerDto): string | undefined {
  if (!projectId || !href || !fileScope || !isLocalWorkspaceHref(href)) return undefined;
  const query = new URLSearchParams({ path: href });
  if (fileScope.agentId) query.set("agentId", fileScope.agentId);
  else if (fileScope.conversationId) query.set("conversationId", fileScope.conversationId);
  else return undefined;
  return productApiPath(`/api/projects/${encodeURIComponent(projectId)}/workspace-files/${mode}?${query}`);
}

function projectFileViewerHref(projectId: string | undefined, href: string | undefined, fileScope?: WorkspaceFileOwnerDto): string | undefined {
  if (!projectId || !href || !fileScope || !isLocalWorkspaceHref(href)) return undefined;
  const query = new URLSearchParams({ path: href });
  if (fileScope.agentId) query.set("agentId", fileScope.agentId);
  else if (fileScope.conversationId) query.set("conversationId", fileScope.conversationId);
  else return undefined;
  return productWorkspacePath(`/projects/${encodeURIComponent(projectId)}/files/view?${query}`);
}

/** Working-file ownership survives the Run-specific live-app preview grant. */
export function fileOwnerForMessage(
  message: Pick<MessageDto, "authorAgentId" | "conversationId">,
  fallbackAgentId?: string,
): WorkspaceFileOwnerDto | undefined {
  if (message.authorAgentId) return { agentId: message.authorAgentId };
  if (message.conversationId) return { conversationId: message.conversationId };
  return fallbackAgentId ? { agentId: fallbackAgentId } : undefined;
}

export function linkPreviewScopeForMessage(
  message: Pick<MessageDto, "role" | "authorAgentId" | "executionId">,
  activeScope?: LinkPreviewScope,
): LinkPreviewScope | undefined {
  if (!activeScope || message.role !== "assistant") return undefined;
  if (message.authorAgentId !== activeScope.agentId || message.executionId !== activeScope.runId) return undefined;
  return activeScope;
}

/** Branch records and scoped Request traces are application destinations. */
function applicationLinkHref(href: string): string | undefined {
  if (typeof window === "undefined" || (!href.includes("branches") && !href.includes("/agents/"))) return;
  const origin = window.location.origin;
  let url: URL;
  try { url = new URL(href, window.location.href); } catch { return; }
  if (url.origin !== origin || url.username || url.password) return;
  if (/^\/projects\/[a-z\d_-]+\/agents\/[a-z\d_-]+$/iu.test(url.pathname)) {
    const views = url.searchParams.getAll("view");
    const focuses = url.searchParams.getAll("focus");
    if (url.searchParams.size === 2 && views.length === 1 && views[0] === "technical" &&
        focuses.length === 1 && /^request:[a-z\d_.:-]{1,255}$/iu.test(focuses[0] ?? "") && !url.hash) {
      return url.pathname + url.search;
    }
    return;
  }
  if (!/^\/branches\/?$/u.test(url.pathname)) return;
  if (!url.searchParams.has("branch") && !url.searchParams.has("execution")) return;
  for (const key of ["branch", "execution", "step", "chat"]) {
    const ids = url.searchParams.getAll(key);
    if (ids.length > 1 || ids.some(id => !/^[a-z\d_-]+$/iu.test(id))) return;
  }
  return url.pathname + url.search + url.hash;
}

function ChatLink({ href, children, previewScope, projectId, fileScope, openWebLinksExternally = false }: { href: string; children: ReactNode; previewScope?: LinkPreviewScope; projectId?: string; fileScope?: WorkspaceFileOwnerDto; openWebLinksExternally?: boolean }): JSX.Element {
  const projectBrowser = useProjectBrowser();
  const [chooserOpen, setChooserOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string>();

  const applicationHref = applicationLinkHref(href);
  if (applicationHref) return <a className="chat-text-navigation" href={applicationHref}>{children}</a>;
  const projectFilePreview = projectFileViewerHref(projectId, href, fileScope);
  const link = linkPresentation(href);
  if (projectFilePreview) return <a className="chat-text-navigation" href={projectFilePreview} target="_blank" rel="noreferrer">{children}</a>;
  if (isLocalWorkspaceHref(href)) return <Box component="span">{children}</Box>;
  if (!link) return <a className="chat-text-navigation" href={href} download={/^\/api\/(?:branches\/engine\/)?projects\/[^/]+\/artifacts\/[^/?#]+\/download$/u.test(href) || undefined}>{children}</a>;
  const activate = (event: React.MouseEvent) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (!link.loopback && projectBrowser.projectId) {
      event.preventDefault(); projectBrowser.open(link.url.href); return;
    }
    if (!link.loopback) return;
    event.preventDefault();
    setChooserOpen(true);
    setError(undefined);
  };
  const openInside = async () => {
    setOpening(true); setError(undefined);
    try {
      if (!previewScope) throw new Error("This localhost app is not associated with an active run.");
      const response = await fetch(productApiPath("/api/link-previews"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: link.url.href, ...previewScope }) });
      if (!response.ok) throw new Error("Ponderosa could not open this localhost app.");
      const preview = await response.json() as { openUrl: string };
      window.open(preview.openUrl, "_blank", "noopener,noreferrer");
      setChooserOpen(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Preview unavailable."); }
    finally { setOpening(false); }
  };
  return <>
    <Box className="chat-text-navigation" component="a" href={href}
      target={!link.loopback || openWebLinksExternally ? "_blank" : undefined}
      rel={!link.loopback || openWebLinksExternally ? "noreferrer" : undefined}
      onClick={openWebLinksExternally ? undefined : activate}
      onContextMenu={openWebLinksExternally ? undefined : event => { event.preventDefault(); setChooserOpen(true); setError(undefined); }}
      aria-label={openWebLinksExternally ? undefined : `Open Link To ${link.destination}`}
      sx={{ display: "inline-flex", alignItems: "center", gap: .45, maxWidth: "100%", px: .5, borderRadius: .75, bgcolor: "action.hover", textDecoration: "none !important", verticalAlign: "middle" }}>
      <Box component="span" title={link.url.href} sx={{ minWidth: 0, maxWidth: "18rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{children}</Box>
      <OpenInNewIcon aria-hidden sx={{ fontSize: 14, flex: "0 0 auto" }} />
    </Box>
    {!openWebLinksExternally && <Dialog open={chooserOpen} onClose={() => setChooserOpen(false)} aria-labelledby="link-open-title" maxWidth="xs" fullWidth>
      <DialogTitle id="link-open-title">Open Link</DialogTitle>
      <DialogContent><Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>{link.url.href}</Typography>{error ? <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert> : null}</DialogContent>
      <DialogActions>
        <Button onClick={() => setChooserOpen(false)}>Cancel</Button>
        {projectBrowser.projectId ? <Button onClick={() => { projectBrowser.open(link.url.href); setChooserOpen(false); }}>Open In Ponderosa</Button> : null}
        {link.loopback && previewScope ? <Button disabled={opening} onClick={() => void openInside()}>Open Live App Preview</Button> : null}
        <Button component="a" href={link.url.href} target="_blank" rel="noopener noreferrer" onClick={() => setChooserOpen(false)} endIcon={<OpenInNewIcon />}>Open Externally</Button>
      </DialogActions>
    </Dialog>}
  </>;
}

export function chatMessageLayoutKey(messages: ReadonlyArray<{
  id: string;
  text: string;
  createdAt: string;
  attachments?: readonly unknown[];
  fileActivity?: readonly unknown[];
}>): string {
  const last = messages.at(-1);
  return last
    ? `${messages.length}:${last.id}:${last.createdAt}:${last.text.length}:${last.attachments?.length ?? 0}:${last.fileActivity?.length ?? 0}`
    : "0";
}

function isLongChatMessage(text: string): boolean {
  // Display-only progressive disclosure. Provider input and artifact limits
  // remain governed by the canonical constants imported above.
  return unicodeCodePointLength(text) > 6_400 || text.split("\n").length > 72;
}

export function individualChatSenderLabel(
  role: MessageDto["role"],
  agentName: string,
): string {
  return role === "user" ? "You" : agentName.trim() || "Agent";
}

function codeBlockText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(codeBlockText).join("");
  }
  if (children && typeof children === "object" && "props" in children) {
    return codeBlockText((children as { props: { children?: ReactNode } }).props.children);
  }
  return "";
}

function fencedCodeLanguage(children: ReactNode): string {
  const nodes = Array.isArray(children) ? children : [children];
  for (const node of nodes) {
    if (!node || typeof node !== "object" || !("props" in node)) continue;
    const className = (node as { props: { className?: unknown } }).props.className;
    if (typeof className !== "string") continue;
    const match = /(?:^|\s)language-([^\s]+)/u.exec(className);
    if (match?.[1]) return match[1].toLocaleLowerCase();
  }
  return "text";
}

export function CopyableCodeBlock({ children, text, copyValue, format }: { children?: ReactNode; text?: string; copyValue?: string; format?: string }): JSX.Element {
  const notify = useMutationNotification();
  const code = text ?? codeBlockText(children).replace(/\n$/, "");
  const language = format ?? fencedCodeLanguage(children);
  const highlighted = !["text", "txt", "plaintext", "none", "ponderosa"].includes(language);

  async function copyCode(): Promise<void> {
    try {
      await copyText(copyValue ?? code);
      notify({ key: "copy-code", message: "Copied" });
    } catch {
      notify({ key: "copy-code", message: "Code could not be copied. Check your browser clipboard permissions and try again.", severity: "error" });
    }
  }

  const plainCode = ({ status, retry }: {
    status: "pending" | "failed";
    retry(): void;
  }): ReactNode => <>
    {status === "failed" ? <Stack
      direction="row"
      alignItems="center"
      justifyContent="space-between"
      spacing={1}
      sx={{ px: 2, py: 0.75, borderBottom: 1, borderColor: "divider", color: "text.secondary" }}
    >
      <Typography variant="caption">Syntax highlighting unavailable · plain code retained</Typography>
      <Button size="small" color="inherit" onClick={retry}>Retry Highlighting</Button>
    </Stack> : null}
    <Box
      component="pre"
      sx={{ m: 0, p: "16px 18px", minWidth: "max-content", whiteSpace: "pre", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace", fontSize: "0.875rem", lineHeight: 1.55, color: "text.primary", bgcolor: "transparent" }}
    >{code}</Box>
  </>;

  return (
    <Box className="chat-code-block" sx={{ my: 1, maxWidth: "100%", minWidth: 0, overflow: "hidden", borderRadius: 2, bgcolor: "action.hover", border: 1, borderColor: "divider" }}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ minHeight: 38, px: 1.5, color: "text.secondary", borderBottom: 1, borderColor: "divider" }}>
        <Typography variant="caption" sx={{ fontFamily: "monospace", textTransform: "lowercase" }}>{language}</Typography>
        <Tooltip title="Copy Code">
          <IconButton aria-label="Copy Code" size="small" onClick={() => void copyCode()}>
            <ContentCopyIcon fontSize="inherit" />
          </IconButton>
        </Tooltip>
      </Stack>
      <Box tabIndex={text!==undefined?0:undefined} sx={{ maxWidth: "100%", overflowX: "auto", overscrollBehaviorX: "contain" }}>
        {highlighted ? <LazySyntaxHighlightedCode
            language={language}
            customStyle={{ margin: 0, padding: "16px 18px", minWidth: "max-content", background: "transparent", fontSize: "0.875rem", lineHeight: 1.55 }}
            codeTagProps={{ style: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace" } }}
            renderFallback={plainCode}
          >{code}</LazySyntaxHighlightedCode> : <Box
          component="pre"
          sx={{ m: 0, p: "16px 18px", minWidth: "max-content", whiteSpace: "pre", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace", fontSize: "0.875rem", lineHeight: 1.55, color: "text.primary", bgcolor: "transparent" }}
        >{code}</Box>}
      </Box>
    </Box>
  );
}

const VisualizationContext=createContext<VisualizationScope|undefined>(undefined);

function MessageCodeBlock({ node, children }: { node?: unknown; children?: ReactNode }): JSX.Element {
  const code = (node as { children?: { properties?: Record<string, unknown> }[] })?.children?.[0];
  const block = code?.properties?.["data-ponderosa-closed"] === "true"
    ? parseRichMessageBlock(codeBlockText(children).replace(/\n$/, "")) : undefined;
  const visualizationScope=useContext(VisualizationContext);
  return block ? <RichMessageDisplay block={block} visualizationScope={visualizationScope} /> : <CopyableCodeBlock>{children}</CopyableCodeBlock>;
}

function MessageTableHeader({ node: _node, ...props }: ComponentPropsWithoutRef<"th"> & { node?: unknown }): JSX.Element {
  return <th {...props} scope="col" />;
}

interface MarkdownAstNode {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownAstNode[];
  data?: { hProperties: Record<string, string> };
}

export const messageMentionSx = {
  display: "inline",
  px: 0.45,
  py: 0.1,
  borderRadius: 0.75,
  bgcolor: "action.selected",
  color: "primary.main",
  fontWeight: 700,
  textDecoration: "none",
  boxShadow: "inset 0 0 0 1px rgba(127, 196, 142, .18)",
} as const;

const messageHandleSx = {
  font: "inherit",
  ...messageMentionSx,
  display: "inline-flex",
  alignItems: "center",
  minHeight: 24,
  border: 0,
} as const;

/** An identity-bound mention; display text never selects its navigation target. */
export function AgentMention({ agentId, label, title, onOpenAgent }: {
  agentId: string; label: string; title?: string; onOpenAgent?(agentId: string): void;
}): JSX.Element {
  if (!onOpenAgent) return <Box component="span" title={title} sx={messageHandleSx}>#{label}</Box>;
  return <Box className="chat-text-navigation" component="button" type="button" title={title}
    aria-label={`Open Agent ${label}${title ? `. ${title}` : ""}`} onClick={() => onOpenAgent(agentId)}
    sx={{ ...messageHandleSx, cursor: "pointer", maxWidth: "100%", overflowWrap: "anywhere" }}>#{label}</Box>;
}

/** Add canonical recipients not already represented by authored prose tags. */
function remarkMessageTags(options: { tokens: ReturnType<typeof messageProseTagTokens>; recipients?: readonly CollaborationRecipientDto[]; mentions?: readonly AgentMentionBindingDto[] }) {
  return (tree: MarkdownAstNode): void => {
    const representedIds = new Set<string>();
    for (const { handle } of options.tokens) {
      const bindings = options.mentions?.filter(mention => mention.handle === handle) ?? [];
      if (bindings.length === 1) representedIds.add(bindings[0]!.agentId);
    }
    if (!options.recipients) return;
    const missing = missingCollaborationRecipients(options.recipients, representedIds);
    const prefix: MarkdownAstNode[] = missing.flatMap(recipient => [{ type: "link",
      url: `${MESSAGE_TAG_PREFIX}${encodeURIComponent(recipient.handle ?? "unavailable-recipient")}`,
      data: { hProperties: { "data-ponderosa-recipient": recipient.id } },
      children: [{ type: "text", value: recipient.handle ? `#${recipient.handle}` : "Unavailable recipient" }] },
      { type: "text", value: " " }]);
    if (!prefix.length) return;
    const first = tree.children?.[0];
    if (first?.type === "paragraph") first.children = [...prefix, ...(first.children ?? [])];
    else tree.children = [{ type: "paragraph", children: prefix }, ...(tree.children ?? [])];
  };
}

const ChatMarkdown = memo(function ChatMarkdown({
  children,
  collaborationRecipients,
  agentMentions,
  agentIdForHandle,
  agentMentionForHandle,
  onOpenAgent,
  onOpenBroadcast,
  previewScope,
  fileScope,
  projectId,
  operatorHandle,
  openWebLinksExternally,
  compact = false,
  small = false,
  excerptBlocks,
}: {
  children: string;
  collaborationRecipients?: readonly CollaborationRecipientDto[];
  agentMentions?: readonly AgentMentionBindingDto[];
  agentIdForHandle?(handle: string): string | undefined;
  agentMentionForHandle?(handle: string): { agentId: string; label: string; authoredLabel?: string; available?: boolean; title?: string } | undefined;
  onOpenAgent?(agentId: string): void;
  onOpenBroadcast?(): void;
  previewScope?: LinkPreviewScope;
  fileScope?: WorkspaceFileOwnerDto;
  projectId?: string;
  operatorHandle?: string;
  openWebLinksExternally?: boolean;
  compact?: boolean;
  small?: boolean;
  excerptBlocks?: number;
}): JSX.Element {
  // An unbound, unreserved hash is rendered as ordinary Markdown text. Avoid
  // an extra AST parse when no raw handle can affect that presentation. Keep
  // recipient-prefix accounting on the existing full prose/opaque-region path.
  const needsTagProjection = Boolean(collaborationRecipients?.length) || messageTagTokens(children).some(({ handle }) => {
    const normalized = handle.toLocaleLowerCase();
    return ["user", "pto", "broadcast", "everyone", "new-agent"].includes(normalized)
      || Boolean(operatorHandle && normalized === operatorHandle.toLocaleLowerCase())
      || Boolean(agentMentionForHandle?.(handle))
      || Boolean(agentIdForHandle?.(handle))
      || Boolean(agentMentions?.some(mention => [mention.handle, mention.currentHandle].some(label => label.toLocaleLowerCase() === normalized)));
  });
  const tokens = needsTagProjection ? messageProseTagTokens(children) : [];
  // Insert links at authored source offsets before Markdown decodes entities
  // and escapes. Copy/source text stays untouched; literal regions are excluded.
  let taggedText = children;
  for (const { handle, start, end } of [...tokens].reverse()) {
    taggedText = taggedText.slice(0, start) + `[#${handle}](${MESSAGE_TAG_PREFIX}${encodeURIComponent(handle)})` + taggedText.slice(end);
  }
  return (
    <div className={`chat-prose${compact ? " chat-prose-compact" : ""}${small ? " chat-prose-small" : ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, [remarkMessageExcerpt, { blocks: excerptBlocks }], remarkMessageFormatting, [remarkMessageTags, { tokens, recipients: collaborationRecipients, mentions: agentMentions }]]}
        urlTransform={(url, key) => chatMarkdownUrlTransform(url, key, projectId)}
        components={{
          table: ScrollableMessageTable,
          th: MessageTableHeader,
          pre: MessageCodeBlock,
          img: ({ src, alt }) => {
            const projectPreview = projectFileHref(projectId, src, "preview", fileScope);
            if (src && isLocalWorkspaceHref(src) && !projectPreview) return <Box component="span">{alt ?? "Image unavailable"}</Box>;
            const image = <Box component="img" src={projectPreview ?? src} alt={alt ?? "Agent-provided image"} loading="lazy" sx={{ display: "block", width: "auto", maxWidth: "100%", maxHeight: { xs: 320, md: 520 }, objectFit: "contain", borderRadius: 1.5 }} />;
            return projectPreview
              ? <Box component="a" href={projectPreview} target="_blank" rel="noreferrer" aria-label={`Open ${alt ?? "Agent-Provided Image"} Full Size`} sx={{ display: "inline-block", maxWidth: "100%" }}>{image}</Box>
              : image;
          },
          a: ({ href, children: label, node }) => {
            // Only our AST projection sets this property; authored Markdown
            // never chooses an added recipient's stable navigation identity.
            const recipientId = node?.properties["data-ponderosa-recipient"];
            const recipient = collaborationRecipients?.find(candidate => candidate.id === recipientId);
            if (recipient) return recipient.handle ? <AgentMention agentId={recipient.id} label={recipient.handle}
              title={!recipient.available ? "Agent No Longer Available" : recipient.currentTitle && recipient.currentTitle !== recipient.title ? `Currently ${recipient.currentTitle}` : undefined}
              onOpenAgent={recipient.available ? onOpenAgent : undefined} /> : <Box component="span" sx={messageHandleSx}>Unavailable recipient</Box>;
            const fileReference = parseChatProjectFileHref(href);
            if (fileReference) {
              const filename = fileReference.currentFilename || fileReference.historicalFilename;
              if (!projectId || fileReference.projectId !== projectId) {
                return <Box component="span">@{filename}</Box>;
              }
              const target = `/projects/${encodeURIComponent(projectId)}?view=files&artifact=${encodeURIComponent(fileReference.artifactId)}`;
              return (
                <Box
                  className="chat-text-navigation"
                  component="a"
                  href={target}
                  aria-label={`Open Project File ${filename}`}
                  onClick={event => {
                    if (
                      event.defaultPrevented ||
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    ) return;
                    event.preventDefault();
                    window.history.pushState(null, "", target);
                    window.dispatchEvent(new PopStateEvent("popstate"));
                  }}
                  sx={{
                    ...messageMentionSx,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 0.35,
                    maxWidth: "100%",
                    verticalAlign: "middle",
                  }}
                >
                  <InsertDriveFileOutlinedIcon aria-hidden sx={{ fontSize: "1em", flex: "0 0 auto" }} />
                  <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    @{filename}
                  </Box>
                </Box>
              );
            }
            if (!href?.startsWith(MESSAGE_TAG_PREFIX)) {
              const safeHref = renderableChatLinkHref(href);
              return safeHref
                ? <ChatLink href={safeHref} previewScope={previewScope} fileScope={fileScope} projectId={projectId} openWebLinksExternally={openWebLinksExternally}>{label}</ChatLink>
                : <Box component="span">{label}</Box>;
            }
            const handle = messageTagHandle(href);
            if (!handle) return <Box component="span">{label}</Box>;
            if (handle.toLocaleLowerCase() === "broadcast" && onOpenBroadcast) {
              return <Box className="chat-text-navigation" component="button" type="button" aria-label="Open Originating Broadcast In Chat" onClick={onOpenBroadcast} sx={{ display: "inline", p: 0, border: 0, bgcolor: "transparent", color: "inherit", font: "inherit", fontWeight: 600, textDecoration: "none", cursor: "pointer" }}>{label}</Box>;
            }
            const boundMention = agentMentionForHandle?.(handle);
            const agentId = boundMention?.agentId ?? agentIdForHandle?.(handle);
            // #pto is the stable internal operator route handle. It predates
            // configurable profile handles, so render it as the same inert
            // route chip rather than leaking it as unstyled prose.
            const operatorMention = handle.toLocaleLowerCase() === "user"
              || handle.toLocaleLowerCase() === "pto"
              || Boolean(operatorHandle && handle.toLocaleLowerCase() === operatorHandle.toLocaleLowerCase());
            const visibleLabel = operatorMention && handle.toLocaleLowerCase() !== "pto" && operatorHandle
              ? `#${operatorHandle}`
              : boundMention ? `#${boundMention.label}` : label;
            const mentionTitle = boundMention?.title ?? (boundMention?.authoredLabel &&
              boundMention.authoredLabel.toLocaleLowerCase() !== boundMention.label.toLocaleLowerCase()
                ? `Originally authored as #${boundMention.authoredLabel}`
                : undefined);
            if (operatorMention) return <Box component="span" sx={messageHandleSx}>{visibleLabel}</Box>;
            if (!agentId) {
              if (["broadcast", "everyone", "new-agent"].includes(handle.toLocaleLowerCase())) {
                return <Box component="span" sx={messageMentionSx}>{label}</Box>;
              }
              return <>{label}</>;
            }
            return <AgentMention agentId={agentId} label={boundMention?.label ?? handle} title={mentionTitle} onOpenAgent={boundMention?.available === false ? undefined : onOpenAgent} />;
          },
        }}
      >
        {taggedText}
      </ReactMarkdown>
    </div>
  );
});

function hasReviewedVoiceTranscript(attachments: MessageDto["attachments"]): boolean {
  return attachments?.some(attachment =>
    attachment.mediaType.startsWith("audio/") && Boolean(attachment.voiceTranscript)) ?? false;
}

export function CommunicationDocumentCard({ document, attachments, projectId, fileScope }: { document: CommunicationDocumentReference; attachments?: MessageDto["attachments"]; projectId?: string; fileScope?: WorkspaceFileOwnerDto }): JSX.Element {
  if (document.presentation === "inline" || hasReviewedVoiceTranscript(attachments)) return <></>;
  const displayDocument = document.title === "Pasted text" && document.authorUserId
    ? { ...document, title: "Full message" }
    : document;
  return <ChatDocumentCard document={displayDocument} renderMarkdown={(content) => <ChatMarkdown projectId={projectId} fileScope={fileScope}>{content}</ChatMarkdown>} />;
}

type ChatMessageBodyProps = {
  text: string;
  artifactSource?:Pick<MessageDto,"communicationEventId"|"conversationId"|"artifactIds"|"attachments">;
  collaborationRecipients?: readonly CollaborationRecipientDto[];
  agentMentions?: readonly AgentMentionBindingDto[];
  citations?: VerifiedCitationDto[];
  collapseLongMessage?: boolean;
  agentIdForHandle?(handle: string): string | undefined;
  agentMentionForHandle?(handle: string): { agentId: string; label: string; authoredLabel?: string } | undefined;
  onOpenAgent?(agentId: string): void;
  onOpenBroadcast?(): void;
  previewScope?: LinkPreviewScope;
  fileScope?: WorkspaceFileOwnerDto;
  projectId?: string;
  operatorHandle?: string;
  openWebLinksExternally?: boolean;
  compactMarkdown?: boolean;
  smallText?: boolean;
  document?: CommunicationDocumentReference;
};

export function ChatMessageBody(props: ChatMessageBodyProps): JSX.Element {
  return <MessageText {...props} />;
}

function VoiceTranscript({ body }: { body: ChatMessageBodyProps }): JSX.Element {
  const [open, setOpen] = useState(false);
  return <Box component="details" onToggle={event => setOpen(event.currentTarget.open)}>
    <Box component="summary"
      onClick={event => event.currentTarget.dispatchEvent(new Event(CHAT_PRESERVE_READING_POSITION_EVENT, { bubbles: true }))}
      sx={{ cursor: "pointer", typography: "body2", py: 0.75 }}
    >
      {open ? "Hide Transcript" : "Show Transcript"}
    </Box>
    {open && <MarkdownMessageBody {...body} collapseLongMessage={false} />}
  </Box>;
}

function AuthoredMessageText(body: ChatMessageBodyProps): JSX.Element {
  const recorded = body.artifactSource?.attachments?.filter(attachment =>
    attachment.mediaType.startsWith("audio/") && typeof attachment.voiceTranscript === "string");
  if (!recorded?.length) return <MarkdownMessageBody {...body} />;

  let note = body.text;
  const transcripts: Array<{ id: string; text: string }> = [];
  // Submit appends the reviewed text in attachment order. Only an exact
  // suffix is eligible for collapse, so a matching typed note stays visible.
  const reviewed = recorded.flatMap(attachment => attachment.voiceTranscript
    ? [{ id: attachment.id, text: attachment.voiceTranscript }]
    : []);
  const suffix = reviewed.map(item => item.text).join("\n\n");
  if (suffix && (note === suffix || note.endsWith("\n\n" + suffix))) {
    note = note.slice(0, -suffix.length).trimEnd();
    transcripts.push(...reviewed);
  }
  return <>
    {note.trim() && <MarkdownMessageBody {...body} text={note.trim()} />}
    {transcripts.map(({ id, text }) => <VoiceTranscript key={id} body={{ ...body, text }} />)}
    {recorded.every(attachment => attachment.voiceTranscript === "") &&
      <Typography variant="caption" color="text.secondary">No transcript available</Typography>}
  </>;
}

function MessageText(props: ChatMessageBodyProps): JSX.Element {
  const document = props.document;
  const reviewedVoice = hasReviewedVoiceTranscript(props.artifactSource?.attachments);
  // A bounded preview can end inside the reviewed transcript and cannot prove the split.
  if (document && (document.presentation === "inline" || reviewedVoice)) {
    return <StoredMarkdownMessage key={document.previewUrl} document={document} body={props} label={reviewedVoice ? "message" : "reply"} />;
  }
  const pointer = document && `\n\nFull message: ponderosa://artifact/${document.artifactId}`;
  const text = pointer && props.text.endsWith(pointer)
    ? props.text.slice(0, -pointer.length).replace(/^Message preview \(first [\d,]+ UTF-8 bytes\):\n/u, "")
    : props.text;
  return <AuthoredMessageText {...props} text={text} />;
}

function StoredMarkdownMessage({ document, body, label }: { document: CommunicationDocumentReference; body: ChatMessageBodyProps; label: "reply" | "message" }): JSX.Element {
  const query = useQuery({
    queryKey: ["inline-communication-text", document.previewUrl, document.id, document.artifactId],
    queryFn: async () => {
      const result = await api.getCommunicationDocument(document.previewUrl);
      if (result.id !== document.id || result.artifactId !== document.artifactId) {
        throw new Error("Reply content does not match this message.");
      }
      return result.content;
    },
  });
  if (query.isPending) return <Typography role="status" variant="body2">Loading {label}…</Typography>;
  if (query.isError) return <Alert severity="error" action={<Button onClick={() => void query.refetch()}>Try again</Button>}>
    {label === "message" ? "Message" : "Reply"} text is unavailable.
  </Alert>;
  return <>
    <AuthoredMessageText {...body} text={query.data} collapseLongMessage />
    <Button className="chat-text-navigation" size="small" component="a" href={document.downloadUrl} download>
      Download full message
    </Button>
  </>;
}

function MarkdownMessageBody({ text, citations, collaborationRecipients, agentMentions, collapseLongMessage = true, agentIdForHandle, agentMentionForHandle, onOpenAgent, onOpenBroadcast, previewScope, fileScope, projectId, operatorHandle, openWebLinksExternally, compactMarkdown = false, smallText = false, artifactSource }: ChatMessageBodyProps): JSX.Element {
  const collaborationMention = useCallback((handle: string) => {
    const matches = agentMentions?.filter(mention => mention.handle === handle) ?? [];
    if (matches.length !== 1) return undefined;
    const binding = matches[0]!;
    return { agentId: binding.agentId, label: handle, available: binding.available,
      title: binding.available === false ? "Agent no longer available" : binding.currentHandle !== handle ? `Currently ${binding.currentTitle}` : undefined };
  }, [agentMentions]);
  const excerptBlocks = useMemo(() =>
    collapseLongMessage && isLongChatMessage(text) && !hasMessageVisualization(text) ? messageExcerptBlocks(text) : undefined,
  [collapseLongMessage, text]);
  const collapsible = excerptBlocks !== undefined;
  const bodyId = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="MuiBox-root chat-message-content">
      <div id={bodyId} className="MuiBox-root chat-message-content">
        <VisualizationContext.Provider value={projectId&&artifactSource?.conversationId&&artifactSource.communicationEventId?{projectId,conversationId:artifactSource.conversationId,communicationEventId:artifactSource.communicationEventId,artifactIds:artifactSource.artifactIds??[]}:undefined}>
        <ChatMarkdown collaborationRecipients={collaborationRecipients} agentMentions={agentMentions} agentIdForHandle={collaborationRecipients ? undefined : agentIdForHandle} agentMentionForHandle={collaborationRecipients ? collaborationMention : agentMentionForHandle} onOpenAgent={onOpenAgent} onOpenBroadcast={onOpenBroadcast} previewScope={previewScope} fileScope={fileScope} projectId={projectId} operatorHandle={operatorHandle} openWebLinksExternally={openWebLinksExternally} compact={compactMarkdown} small={smallText} excerptBlocks={expanded ? undefined : excerptBlocks}>
          {text}
        </ChatMarkdown>
        </VisualizationContext.Provider>
      </div>
      {collapsible ? (
        <Button variant="text"
          className="chat-text-navigation"
          size="small"
          color="inherit"
          startIcon={expanded ? <ExpandLessIcon /> : <ExpandMoreIcon />}
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          aria-controls={bodyId}
          sx={{ mt: 0.5 }}
        >
          {expanded ? "See less" : "See more"}
        </Button>
      ) : null}
      {citations?.length ? <Box component="aside" aria-label="Sources" sx={{ mt: 1, pt: 1, borderTop: 1, borderColor: "divider" }}><Typography variant="caption" sx={{ display: "block", fontWeight: 700, mb: .5 }}>Sources</Typography>{citations.map((citation) => <Typography key={citation.url} variant="caption" component="div"><ChatLink href={citation.url} projectId={projectId} fileScope={fileScope} previewScope={previewScope}>{citation.title}</ChatLink></Typography>)}</Box> : null}
    </div>
  );
}
