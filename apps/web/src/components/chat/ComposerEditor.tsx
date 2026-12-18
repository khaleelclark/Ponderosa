import { revealChatScrollbar } from "./scroll";
import CancelIcon from "@mui/icons-material/Cancel";
import CloseIcon from "@mui/icons-material/Close";
import InsertDriveFileOutlinedIcon from "@mui/icons-material/InsertDriveFileOutlined";
import { Box, Typography } from "@mui/material";
import {
  $addUpdateTag,
  $createLineBreakNode,
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isNodeSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COPY_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_BACKSPACE_COMMAND,
  KEY_ENTER_COMMAND,
  INSERT_PARAGRAPH_COMMAND,
  CUT_COMMAND,
  PASTE_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  DecoratorNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import type { AgentMentionBindingDto } from "@ponderosa/core";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import {
  forwardRef,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ForwardedRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  LONG_TEXT_MAX_UTF8_BYTES,
  messageTagTokens,
  utf8ByteLength,
} from "@ponderosa/core";
import {
  composerSubmissionText,
  engineCommandDisabledReason,
  filesFromClipboard,
  removeComposerPasteSelection,
  shouldExtractLongPaste,
  shouldIgnoreComposerKey,
  shouldConsumeComposerKey,
  shouldConsumeComposerQueueKey,
  shouldSendComposerKey,
} from "./composerUtils";
import type { ComposerMenuSuggestion } from "./Composer.controls";
import { isIOSDevice } from "../../browserPlatform";

// iPadOS can identify as a Mac; font sizing still follows its existing policy.
const isIOSComposer = isIOSDevice();
const isMobileComposer = isIOSComposer || (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent));

export type ComposerMentionDescriptor = {
  start: number;
  end: number;
  handle: string;
  title: string;
  valid: boolean;
  kind: "agent" | "special";
  agentId?: string;
  structural?: boolean;
};

export type ComposerSelectionOffsets = { start: number; end: number };

export type ComposerProjectFileDescriptor = {
  projectId: string;
  artifactId: string;
  historicalFilename: string;
  currentFilename: string;
};

const PROJECT_FILE_REFERENCE_PATTERN = /\[Project file\]\(ponderosa:\/\/project-file\/([^/()\s]+)\/([^?()\s]+)\?historical=([^&()\s]*)&current=([^()\s]*)\)/gu;
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(",");

function adjacentFocusableElement(
  current: HTMLElement,
  backwards: boolean,
): HTMLElement | undefined {
  const focusable = [...document.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter(element =>
      element.tabIndex >= 0 &&
      !element.closest('[aria-hidden="true"]') &&
      !element.closest("[inert]") &&
      element.getClientRects().length > 0
    );
  const currentIndex = focusable.indexOf(current);
  if (currentIndex < 0 || focusable.length < 2) return undefined;
  const nextIndex = (currentIndex + (backwards ? -1 : 1) + focusable.length) % focusable.length;
  return focusable[nextIndex];
}

export function projectFileCanonicalText(
  descriptor: ComposerProjectFileDescriptor,
): string {
  return `[Project file](ponderosa://project-file/${encodeURIComponent(descriptor.projectId)}/${encodeURIComponent(descriptor.artifactId)}?historical=${encodeURIComponent(descriptor.historicalFilename)}&current=${encodeURIComponent(descriptor.currentFilename)})`;
}

function projectFileReferences(text: string): Array<ComposerProjectFileDescriptor & {
  start: number;
  end: number;
}> {
  return [...text.matchAll(PROJECT_FILE_REFERENCE_PATTERN)].flatMap(match => {
    try {
      return [{
        projectId: decodeURIComponent(match[1]!),
        artifactId: decodeURIComponent(match[2]!),
        historicalFilename: decodeURIComponent(match[3]!),
        currentFilename: decodeURIComponent(match[4]!),
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
      }];
    } catch {
      return [];
    }
  });
}

function readableProjectFileReferences(text: string): string {
  const references = projectFileReferences(text);
  if (!references.length) return text;
  let cursor = 0;
  let readable = "";
  for (const reference of references) {
    readable += text.slice(cursor, reference.start);
    readable += `@${reference.currentFilename || reference.historicalFilename}`;
    cursor = reference.end;
  }
  return readable + text.slice(cursor);
}

export interface ComposerEditorHandle {
  placeCaretAfterLoneMention(): void;
  focus(): void;
  isFocused(): boolean;
  isComposing(): boolean;
  getCanonicalText(): string;
  getSelectionOffsets(): ComposerSelectionOffsets;
  setSelectionOffsets(start: number, end: number): void;
  replaceCanonicalRange(start: number, end: number, content: string, options?: { focus?: boolean; caret?: number }): void;
  insertMention(descriptor: Omit<ComposerMentionDescriptor, "start" | "end">, trailingText?: string): void;
  insertProjectFile(
    descriptor: ComposerProjectFileDescriptor,
    replace?: ComposerSelectionOffsets,
    trailingText?: string,
  ): void;
  insertText(text: string): void;
  insertCapability(label: string, invocation: string, caret: number): void;
  removeMention(nodeKey: string): void;
  resetDocument(canonicalText: string): void;
  clear(): void;
}

type SerializedMentionNode = Spread<
  {
    type: "composer-mention";
    version: 1;
    kind: "agent" | "special";
    agentId?: string;
    handle: string;
    title: string;
    valid: boolean;
    structural?: boolean;
  },
  SerializedLexicalNode
>;

type SerializedProjectFileNode = Spread<
  ComposerProjectFileDescriptor & {
    type: "composer-project-file";
    version: 1;
  },
  SerializedLexicalNode
>;

const StructuralDestinationRemovalContext = createContext<
  (() => void) | undefined
>(undefined);
const ComposerMutationLockedContext = createContext(false);

class ComposerMentionNode extends DecoratorNode<ReactNode> {
  __kind: "agent" | "special";
  __agentId?: string;
  __handle: string;
  __title: string;
  __valid: boolean;
  __structural: boolean;

  static override getType(): string {
    return "composer-mention";
  }

  static override clone(node: ComposerMentionNode): ComposerMentionNode {
    return new ComposerMentionNode(
      node.__kind,
      node.__handle,
      node.__title,
      node.__valid,
      node.__agentId,
      node.__structural,
      node.__key,
    );
  }

  static override importJSON(serialized: SerializedMentionNode): ComposerMentionNode {
    return new ComposerMentionNode(
      serialized.kind,
      serialized.handle,
      serialized.title,
      serialized.valid,
      serialized.agentId,
      serialized.structural,
    );
  }

  constructor(
    kind: "agent" | "special",
    handle: string,
    title: string,
    valid: boolean,
    agentId?: string,
    structural = false,
    key?: NodeKey,
  ) {
    super(key);
    this.__kind = kind;
    this.__agentId = agentId;
    this.__handle = handle;
    this.__title = title;
    this.__valid = valid;
    this.__structural = structural;
  }

  override exportJSON(): SerializedMentionNode {
    return {
      ...super.exportJSON(),
      type: "composer-mention",
      version: 1,
      kind: this.__kind,
      agentId: this.__agentId,
      handle: this.__handle,
      title: this.__title,
      valid: this.__valid,
      structural: this.__structural,
    };
  }

  override createDOM(_config: EditorConfig): HTMLElement {
    const element = document.createElement("span");
    element.style.display = "inline";
    element.dataset.composerMentionNode = "true";
    return element;
  }

  override updateDOM(): false {
    return false;
  }

  override isInline(): true {
    return true;
  }

  override isIsolated(): true {
    return true;
  }

  override isKeyboardSelectable(): true {
    return true;
  }

  override getTextContent(): string {
    return `#${this.__handle}`;
  }

  getDescriptor(): Omit<ComposerMentionDescriptor, "start" | "end"> {
    return {
      kind: this.__kind,
      agentId: this.__agentId,
      handle: this.__handle,
      title: this.__title,
      valid: this.__valid,
      structural: this.__structural,
    };
  }

  reconcile(descriptor: Omit<ComposerMentionDescriptor, "start" | "end">): void {
    const writable = this.getWritable();
    writable.__kind = descriptor.kind;
    writable.__agentId = descriptor.agentId;
    writable.__handle = descriptor.handle;
    writable.__title = descriptor.title;
    writable.__valid = descriptor.valid;
    writable.__structural = descriptor.structural ?? false;
  }

  isStructural(): boolean {
    return this.__structural;
  }

  override decorate(): ReactNode {
    return (
      <ComposerMentionToken
        nodeKey={this.__key}
        handle={this.__handle}
        title={this.__title}
        valid={this.__valid}
        kind={this.__kind}
        structural={this.__structural}
      />
    );
  }
}

type SerializedCapabilityNode = Spread<{
  type: "composer-capability";
  label: string;
  invocation: string;
}, SerializedLexicalNode>;

class ComposerCapabilityNode extends DecoratorNode<ReactNode> {
  static override getType(): string { return "composer-capability"; }

  static override clone(node: ComposerCapabilityNode): ComposerCapabilityNode {
    return new ComposerCapabilityNode(node.__label, node.__invocation, node.__key);
  }

  static override importJSON(node: SerializedCapabilityNode): ComposerCapabilityNode {
    return new ComposerCapabilityNode(node.label, node.invocation);
  }

  constructor(private readonly __label: string, private readonly __invocation: string, key?: NodeKey) {
    super(key);
  }

  override exportJSON(): SerializedCapabilityNode {
    return { ...super.exportJSON(), type: "composer-capability", version: 1, label: this.__label, invocation: this.__invocation };
  }

  override createDOM(): HTMLElement { return document.createElement("span"); }
  override updateDOM(): false { return false; }
  override isInline(): true { return true; }
  override isIsolated(): true { return true; }
  override isKeyboardSelectable(): true { return true; }
  override getTextContent(): string { return this.__invocation; }

  override decorate(): ReactNode {
    return <ComposerMentionToken nodeKey={this.__key} handle={this.__label} title={this.__label}
      kind="capability" valid structural={false}/>;
  }
}

class ComposerProjectFileNode extends DecoratorNode<ReactNode> {
  __projectId: string;
  __artifactId: string;
  __historicalFilename: string;
  __currentFilename: string;

  static override getType(): string {
    return "composer-project-file";
  }

  static override clone(node: ComposerProjectFileNode): ComposerProjectFileNode {
    return new ComposerProjectFileNode(node.getDescriptor(), node.__key);
  }

  static override importJSON(
    serialized: SerializedProjectFileNode,
  ): ComposerProjectFileNode {
    return new ComposerProjectFileNode(serialized);
  }

  constructor(descriptor: ComposerProjectFileDescriptor, key?: NodeKey) {
    super(key);
    this.__projectId = descriptor.projectId;
    this.__artifactId = descriptor.artifactId;
    this.__historicalFilename = descriptor.historicalFilename;
    this.__currentFilename = descriptor.currentFilename;
  }

  override exportJSON(): SerializedProjectFileNode {
    return {
      ...super.exportJSON(),
      type: "composer-project-file",
      version: 1,
      ...this.getDescriptor(),
    };
  }

  override createDOM(): HTMLElement {
    const element = document.createElement("span");
    element.style.display = "inline";
    return element;
  }

  override updateDOM(): false {
    return false;
  }

  override isInline(): true {
    return true;
  }

  override isIsolated(): true {
    return true;
  }

  override isKeyboardSelectable(): true {
    return true;
  }

  override getTextContent(): string {
    return projectFileCanonicalText(this.getDescriptor());
  }

  getDescriptor(): ComposerProjectFileDescriptor {
    return {
      projectId: this.__projectId,
      artifactId: this.__artifactId,
      historicalFilename: this.__historicalFilename,
      currentFilename: this.__currentFilename,
    };
  }

  override decorate(): ReactNode {
    return (
      <ComposerProjectFileToken
        nodeKey={this.__key}
        filename={this.__currentFilename || this.__historicalFilename}
      />
    );
  }
}

function $createComposerProjectFileNode(
  descriptor: ComposerProjectFileDescriptor,
): ComposerProjectFileNode {
  return new ComposerProjectFileNode(descriptor);
}

function $isComposerProjectFileNode(
  node: LexicalNode | null | undefined,
): node is ComposerProjectFileNode {
  return node instanceof ComposerProjectFileNode;
}

function $removeComposerNodeAndRestoreSelection(node: LexicalNode): void {
  const parent = node.getParent();
  const index = node.getIndexWithinParent();
  node.remove();
  if (parent) {
    const selection = $createRangeSelection();
    selection.anchor.set(parent.getKey(), index, "element");
    selection.focus.set(parent.getKey(), index, "element");
    $setSelection(selection);
  }
}

function ComposerProjectFileToken({
  nodeKey,
  filename,
}: {
  nodeKey: NodeKey;
  filename: string;
}): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const mutationLocked = useContext(ComposerMutationLockedContext);
  const remove = useCallback(() => {
    if (mutationLocked) return;
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (!$isComposerProjectFileNode(node)) return;
      $removeComposerNodeAndRestoreSelection(node);
    });
    requestAnimationFrame(() => editor.focus());
  }, [editor, mutationLocked, nodeKey]);

  return (
    <Box
      component="span"
      data-composer-project-file="true"
      data-node-key={nodeKey}
      contentEditable={false}
      role="group"
      aria-label={`Project File ${filename}`}
      sx={{
        display: "inline-flex",
        alignItems: "baseline",
        maxWidth: "min(70vw, 360px)",
        mx: "1px",
        px: 0.75,
        py: "1px",
        borderRadius: 1.25,
        bgcolor: "action.selected",
        color: "primary.main",
        boxShadow: "inset 0 0 0 1px rgba(127, 196, 142, .18)",
        fontSize: "1em",
        fontWeight: 700,
        lineHeight: "1.35em",
        verticalAlign: "baseline",
        whiteSpace: "nowrap",
      }}
    >
      <InsertDriveFileOutlinedIcon sx={{ mr: 0.4, fontSize: "1em", alignSelf: "center" }} />
      <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis" }}>
        @{filename}
      </Box>
      <Box
        component="button"
        type="button"
        disabled={mutationLocked}
        aria-label={`Remove @${filename}`}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          remove();
        }}
        sx={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          alignSelf: "center",
          ml: 0.5,
          p: 0,
          border: 0,
          bgcolor: "transparent",
          color: "inherit",
          cursor: "pointer",
          lineHeight: 0,
          minWidth: 24,
          minHeight: 24,
          "@media (pointer: coarse)": { minWidth: 44, minHeight: 44 },
        }}
      >
        <CloseIcon sx={{ fontSize: "1.05em" }} />
      </Box>
    </Box>
  );
}

function $createComposerMentionNode(
  descriptor: Omit<ComposerMentionDescriptor, "start" | "end">,
): ComposerMentionNode {
  return new ComposerMentionNode(
    descriptor.kind,
    descriptor.handle,
    descriptor.title,
    descriptor.valid,
    descriptor.agentId,
    descriptor.structural,
  );
}

function $isComposerMentionNode(
  node: LexicalNode | null | undefined,
): node is ComposerMentionNode {
  return node instanceof ComposerMentionNode;
}

function ComposerMentionToken({
  nodeKey,
  handle,
  title,
  valid,
  kind,
  structural,
}: {
  nodeKey: NodeKey;
  handle: string;
  title: string;
  valid: boolean;
  kind: "agent" | "special" | "capability";
  structural: boolean;
}): JSX.Element {
  const display = kind === "capability" ? handle : `#${handle}`;
  const [editor] = useLexicalComposerContext();
  const mutationLocked = useContext(ComposerMutationLockedContext);
  const removeStructuralDestination = useContext(
    StructuralDestinationRemovalContext,
  );
  const remove = useCallback(() => {
    if (mutationLocked) return;
    if (structural) {
      removeStructuralDestination?.();
      return;
    }
    editor.update(() => {
      const node = $getNodeByKey(nodeKey);
      if (!$isComposerMentionNode(node) && !(node instanceof ComposerCapabilityNode)) return;
      $removeComposerNodeAndRestoreSelection(node);
    });
    requestAnimationFrame(() => editor.focus());
  }, [editor, mutationLocked, nodeKey, removeStructuralDestination, structural]);

  return (
    <Box
      component="span"
      data-composer-mention={kind !== "capability" || undefined}
      data-composer-capability={kind === "capability" || undefined}
      data-node-key={nodeKey}
      contentEditable={false}
      role="group"
      aria-label={kind === "capability" ? `Tool ${title}` : kind === "special"
        ? `${title} Tag`
        : valid
          ? `Agent Mention ${title}`
          : `Unavailable Agent Mention ${title}`}
      sx={{
        display: "inline-flex",
        alignItems: "center",
        maxWidth: "min(70vw, 320px, 100%)",
        mx: "1px",
        pl: 0,
        pr: 0,
        py: 0,
        height: "1.375rem",
        borderRadius: "8px",
        bgcolor: valid ? "action.selected" : "error.dark",
        color: valid ? "primary.main" : "error.contrastText",
        boxShadow: valid
          ? "inset 0 0 0 1px rgba(127, 196, 142, .18)"
          : undefined,
        fontSize: "inherit",
        fontWeight: 700,
        lineHeight: "1.375rem",
        verticalAlign: "top",
        whiteSpace: "nowrap",
      }}
    >
      <Box component="span" sx={{ px: 0.5, overflow: "hidden", textOverflow: "ellipsis" }}>
        {display}
      </Box>
      <Box
        component="button"
        type="button"
        disabled={mutationLocked}
        aria-label={`Remove ${display}`}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          remove();
        }}
        sx={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          alignSelf: "center",
          ml: -0.25,
          mr: 0.375,
          p: 0,
          border: 0,
          bgcolor: "transparent",
          color: "inherit",
          cursor: "pointer",
          lineHeight: 0,
          minWidth: 18,
          minHeight: 22,
          position: "relative",
          zIndex: 1,
          "@media (pointer: coarse)": {
            "&::before": {
              content: '""',
              position: "absolute",
              // Keep a 44×24px target behind the trailing label without
              // intercepting the visible remove icon on adjacent wrapped lines.
              inset: "-1px 0 -1px -26px",
            },
          },
        }}
      >
        <CancelIcon sx={{ fontSize: 14 }} />
      </Box>
    </Box>
  );
}

function nodeTextLength(node: LexicalNode): number {
  if ($isComposerMentionNode(node) && node.isStructural()) return 0;
  return node.getTextContent().length;
}

function $canonicalText(): string {
  const root = $getRoot();
  const paragraph = root.getFirstChild();
  if (!paragraph || !$isElementNode(paragraph)) return "";
  return paragraph.getChildren().map(node =>
    $isComposerMentionNode(node) && node.isStructural()
      ? ""
      : node.getTextContent(),
  ).join("");
}

function $canonicalOffsetForPoint(point: {
  key: NodeKey;
  offset: number;
  type: "text" | "element";
}): number {
  const root = $getRoot();
  const paragraph = root.getFirstChild();
  if (!paragraph || !$isElementNode(paragraph)) return 0;
  const children = paragraph.getChildren();
  if (point.key === root.getKey()) {
    return point.offset <= 0 ? 0 : $canonicalText().length;
  }
  if (point.key === paragraph.getKey() && point.type === "element") {
    return children
      .slice(0, Math.max(0, Math.min(point.offset, children.length)))
      .reduce((total, node) => total + nodeTextLength(node), 0);
  }
  let offset = 0;
  for (const child of children) {
    if (child.getKey() === point.key) {
      if ($isTextNode(child)) {
        return offset + Math.max(0, Math.min(point.offset, child.getTextContentSize()));
      }
      return offset + (point.offset > 0 ? nodeTextLength(child) : 0);
    }
    offset += nodeTextLength(child);
  }
  return offset;
}

function $selectionOffsets(): ComposerSelectionOffsets {
  const selection = $getSelection();
  const end = $canonicalText().length;
  if (!$isRangeSelection(selection)) return { start: end, end };
  return {
    start: $canonicalOffsetForPoint(selection.anchor),
    end: $canonicalOffsetForPoint(selection.focus),
  };
}

function $pointForCanonicalOffset(offset: number): {
  key: NodeKey;
  offset: number;
  type: "text" | "element";
} {
  const root = $getRoot();
  const paragraph = root.getFirstChild();
  if (!paragraph || !$isElementNode(paragraph)) {
    return { key: root.getKey(), offset: 0, type: "element" };
  }
  const children = paragraph.getChildren();
  const bounded = Math.max(0, Math.min(offset, $canonicalText().length));
  let cursor = 0;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!;
    const length = nodeTextLength(child);
    if ($isTextNode(child) && bounded >= cursor && bounded <= cursor + length) {
      return { key: child.getKey(), offset: bounded - cursor, type: "text" };
    }
    if (bounded <= cursor + length) {
      return {
        key: paragraph.getKey(),
        offset: bounded - cursor < length / 2 ? index : index + 1,
        type: "element",
      };
    }
    cursor += length;
  }
  return { key: paragraph.getKey(), offset: children.length, type: "element" };
}

function $setSelectionOffsets(start: number, end: number): void {
  const anchor = $pointForCanonicalOffset(start);
  const focus = $pointForCanonicalOffset(end);
  const selection = $createRangeSelection();
  selection.anchor.set(anchor.key, anchor.offset, anchor.type);
  selection.focus.set(focus.key, focus.offset, focus.type);
  $setSelection(selection);
}

function descriptorsForCanonicalText(
  text: string,
  descriptors: readonly ComposerMentionDescriptor[],
): ComposerMentionDescriptor[] {
  if (!text) return [];
  const sourceTokens = messageTagTokens(text);
  const exact = descriptors.filter(descriptor =>
    sourceTokens.some(
      token =>
        token.start === descriptor.start &&
        token.end === descriptor.end &&
        token.handle.toLocaleLowerCase() ===
          descriptor.handle.toLocaleLowerCase(),
    ),
  );
  if (exact.length > 0 || descriptors.length === 0) return exact;
  const byHandle = new Map(
    descriptors.map(descriptor => [descriptor.handle.toLocaleLowerCase(), descriptor]),
  );
  return messageTagTokens(text).flatMap(token => {
    const descriptor = byHandle.get(token.handle.toLocaleLowerCase());
    return descriptor
      ? [{ ...descriptor, start: token.start, end: token.end }]
      : [];
  });
}

function $appendCanonicalContent(
  text: string,
  descriptors: readonly ComposerMentionDescriptor[],
): LexicalNode[] {
  const nodes: LexicalNode[] = [];
  const references = [
    ...descriptorsForCanonicalText(text, descriptors).map(descriptor => ({
      kind: "mention" as const,
      start: descriptor.start,
      end: descriptor.end,
      descriptor,
    })),
    ...projectFileReferences(text).map(descriptor => ({
      kind: "project-file" as const,
      start: descriptor.start,
      end: descriptor.end,
      descriptor,
    })),
  ].sort((a, b) => a.start - b.start);
  let cursor = 0;
  const appendText = (value: string) => {
    const parts = value.split("\n");
    parts.forEach((part, index) => {
      if (part) nodes.push($createTextNode(part));
      if (index < parts.length - 1) nodes.push($createLineBreakNode());
    });
  };
  for (const reference of references) {
    if (reference.start < cursor) continue;
    appendText(text.slice(cursor, reference.start));
    nodes.push(reference.kind === "mention"
      ? $createComposerMentionNode(reference.descriptor)
      : $createComposerProjectFileNode(reference.descriptor));
    cursor = reference.end;
  }
  appendText(text.slice(cursor));
  return nodes;
}

function $resetCanonicalDocument(
  text: string,
  descriptors: readonly ComposerMentionDescriptor[],
  selection?: ComposerSelectionOffsets | null,
  structuralDestination?: Omit<ComposerMentionDescriptor, "start" | "end">,
): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);
  if (structuralDestination) {
    paragraph.append($createComposerMentionNode({
      ...structuralDestination,
      structural: true,
    }));
  }
  paragraph.append(...$appendCanonicalContent(text, descriptors));
  if (selection === null) {
    $setSelection(null);
    return;
  }
  const next = selection ?? { start: text.length, end: text.length };
  $setSelectionOffsets(
    Math.min(next.start, text.length),
    Math.min(next.end, text.length),
  );
}

function $insertCanonicalContent(
  text: string,
  descriptors: readonly ComposerMentionDescriptor[],
): void {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return;
  selection.insertNodes($appendCanonicalContent(text, descriptors));
}

function $removeSelectedContent(): void {
  const selection = $getSelection();
  removeComposerPasteSelection(
    $isRangeSelection(selection)
      ? { kind: "range", removeText: () => selection.removeText() }
      : $isNodeSelection(selection)
        ? {
            kind: "node",
            removeNodes: () => selection.getNodes().forEach(node => node.remove()),
          }
        : { kind: "other" },
  );
}

function EditorBridge({
  editorRef,
  text,
  mentionDescriptors,
  mentionBindings,
  structuralDestination,
  onClearStructuralDestination,
  disabled,
  attachmentsEnabled,
  pastedText,
  onFiles,
  onPastedText,
  onPasteError,
  onTextChange,
}: {
  editorRef: ForwardedRef<ComposerEditorHandle>;
  text: string;
  mentionDescriptors: readonly ComposerMentionDescriptor[];
  mentionBindings: readonly AgentMentionBindingDto[];
  structuralDestination?: Omit<ComposerMentionDescriptor, "start" | "end">;
  onClearStructuralDestination?(): void;
  disabled: boolean;
  attachmentsEnabled: boolean;
  pastedText?: string;
  onFiles(files: File[]): void;
  onPastedText(value: string): void;
  onPasteError(message: string): void;
  onTextChange(value: string, caret: number): void;
}): null {
  const [editor] = useLexicalComposerContext();
  const canonicalRef = useRef(text);
  const interactionVersion = useRef(0);
  useEffect(() => {
    const interacted = () => { interactionVersion.current++; };
    document.addEventListener("pointerdown", interacted, true);
    document.addEventListener("keydown", interacted, true);
    document.addEventListener("beforeinput", interacted, true);
    return () => {
      document.removeEventListener("pointerdown", interacted, true);
      document.removeEventListener("keydown", interacted, true);
      document.removeEventListener("beforeinput", interacted, true);
    };
  }, []);
  const focusAfterUpdate = () => {
    const capturedInteraction = interactionVersion.current;
    const root = editor.getRootElement();
    requestAnimationFrame(() => {
      if (interactionVersion.current !== capturedInteraction || editor.getRootElement() !== root || editor.isComposing()) return;
      editor.focus();
    });
  };
  useEffect(() => {
    // Canonical text/offsets use one paragraph. Keep all newline insertion in
    // that paragraph, including accessibility and soft-keyboard beforeinput.
    // A React keydown insertion would race Lexical's native event handling.
    return editor.registerCommand(INSERT_PARAGRAPH_COMMAND, () => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return false;
      selection.insertLineBreak();
      return true;
    }, COMMAND_PRIORITY_HIGH);
  }, [editor]);
  useEffect(() => editor.registerCommand(KEY_ENTER_COMMAND, event => {
    if (!event || editor.isComposing() ||
        shouldIgnoreComposerKey({ isComposing: event.isComposing, keyCode: event.keyCode })) return false;
    if (shouldConsumeComposerQueueKey(event)) {
      event.preventDefault();
      return true;
    }
    if (disabled) return false;
    if (isMobileComposer || (event.shiftKey && window.matchMedia("(max-width: 899.95px)").matches)) return false;
    // Lexical's native listener runs before React's bubbled keydown. Suppress
    // its default paragraph mutation; React owns desktop Send/menu/Shift+Return.
    // A blocked Send must not create an invisible second canonical paragraph.
    event.preventDefault();
    return true;
  }, COMMAND_PRIORITY_HIGH), [disabled, editor]);
  // Lexical can delete text before React's bubbled keydown, especially in WebKit.
  // Handle the atomic chip here so the final letter and recipient need separate presses.
  useEffect(() => editor.registerCommand(KEY_BACKSPACE_COMMAND, event => {
    if (
      disabled || !event || event.altKey || event.ctrlKey || event.metaKey ||
      shouldIgnoreComposerKey({ isComposing: event.isComposing, keyCode: event.keyCode })
    ) return false;
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
    const { start } = $selectionOffsets();
    const canonical = $canonicalText();
    const paragraph = $getRoot().getFirstChild();
    if (!$isElementNode(paragraph)) return false;
    let offset = 0;
    let precedingChip: { start: number } | undefined;
    let structuralChip: ComposerMentionNode | undefined;
    for (const child of paragraph.getChildren()) {
      const length = nodeTextLength(child);
      if ($isComposerMentionNode(child) && child.isStructural()) {
        structuralChip = child;
      } else if (
        ($isComposerMentionNode(child) || $isComposerProjectFileNode(child) || child instanceof ComposerCapabilityNode) &&
        offset + length <= start && !canonical.slice(offset + length, start).trim()
      ) {
        precedingChip = { start: offset };
      }
      offset += length;
    }
    if (precedingChip) {
      event.preventDefault();
      $setSelectionOffsets(precedingChip.start, start);
      $removeSelectedContent();
      return true;
    }
    if (structuralChip && !canonical.slice(0, start).trim()) {
      event.preventDefault();
      if (start > 0) {
        $setSelectionOffsets(0, start);
        $removeSelectedContent();
      }
      structuralChip.remove();
      return true;
    }
    return false;
  }, COMMAND_PRIORITY_HIGH), [disabled, editor]);
  const descriptorsRef = useRef(mentionDescriptors);
  const structuralDestinationRef = useRef(structuralDestination);
  descriptorsRef.current = mentionDescriptors;
  structuralDestinationRef.current = structuralDestination;

  useImperativeHandle(editorRef, () => ({
    placeCaretAfterLoneMention: () => {
      if (editor.isComposing()) return;
      if (!editor.getRootElement()?.contains(document.activeElement)) return;
      if (editor.getRootElement()?.ownerDocument.getSelection()?.isCollapsed === false) return;
      editor.update(() => {
        // Native input may reach the DOM before Lexical imports it. Preserve
        // that caret instead of selecting the stale chip-only model's end.
        if (editor.getRootElement()?.textContent !== $getRoot().getTextContent()) return;
        const selection = $getSelection();
        if (selection && (!$isRangeSelection(selection) || !selection.isCollapsed())) return;
        const paragraph = $getRoot().getFirstChild();
        if (!$isElementNode(paragraph)) return;
        const children = paragraph.getChildren();
        const mentions = children.filter($isComposerMentionNode);
        if (mentions.length !== 1) return;
        if (children.some(node => !$isComposerMentionNode(node) && (!$isTextNode(node) || node.getTextContent().trim()))) return;
        // Pointer focus can land on the leading side of an atomic reply chip.
        // Only a chip-only draft has an unambiguous intended typing position.
        const end = $canonicalText().length;
        $setSelectionOffsets(end, end);
      }, { discrete: true });
    },
    focus: () => editor.focus(),
    isFocused: () => editor.getRootElement()?.contains(document.activeElement) ?? false,
    isComposing: () => editor.isComposing(),
    // Native input can be queued before the update-listener cache catches up.
    getCanonicalText: () => editor.read("pending", $canonicalText),
    getSelectionOffsets: () => editor.read("pending", $selectionOffsets),
    setSelectionOffsets: (start, end) => {
      editor.update(() => $setSelectionOffsets(start, end));
    },
    replaceCanonicalRange: (start, end, content, options) => {
      editor.update(() => {
        $setSelectionOffsets(start, end);
        const parsed = descriptorsForCanonicalText(content, descriptorsRef.current);
        $insertCanonicalContent(content, parsed);
        if (options?.caret !== undefined) $setSelectionOffsets(options.caret, options.caret);
      }, { discrete: true, tag: options?.focus === false ? SKIP_DOM_SELECTION_TAG : undefined });
      if (options?.focus !== false) focusAfterUpdate();
    },
    insertMention: (descriptor, trailingText = "") => {
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        selection.insertNodes([$createComposerMentionNode(descriptor),
          ...(trailingText ? [$createTextNode(trailingText)] : [])]);
      }, { discrete: true });
      focusAfterUpdate();
    },
    insertProjectFile: (descriptor, replace, trailingText = "") => {
      editor.update(() => {
        if (replace) $setSelectionOffsets(replace.start, replace.end);
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        selection.insertNodes([
          $createComposerProjectFileNode(descriptor),
          ...(trailingText ? [$createTextNode(trailingText)] : []),
        ]);
      }, { discrete: true });
      focusAfterUpdate();
    },
    insertCapability: (label, invocation, caret) => {
      editor.update(() => {
        const text = $canonicalText();
        const offset = Math.min(caret, text.length);
        // Keep the provider's invocation intact and separate it from neighboring words.
        const prefix = offset > 0 && !/\s/u.test(text[offset - 1]!) && !/^\s/u.test(invocation) ? " " : "";
        const suffix = offset < text.length && !/\s/u.test(text[offset]!) && !/\s$/u.test(invocation) ? " " : "";
        $setSelectionOffsets(offset, offset);
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        selection.insertNodes([new ComposerCapabilityNode(label, prefix + invocation + suffix)]);
      }, { discrete: true });
      focusAfterUpdate();
    },
    insertText: value => {
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        selection.insertNodes($appendCanonicalContent(value, descriptorsRef.current));
      });
      focusAfterUpdate();
    },
    removeMention: nodeKey => {
      editor.update(() => {
        const node = $getNodeByKey(nodeKey);
        if ($isComposerMentionNode(node)) node.remove();
      });
    },
    resetDocument: value => {
      editor.update(() => $resetCanonicalDocument(
        value,
        descriptorsRef.current,
        undefined,
        structuralDestinationRef.current,
      ), { discrete: true });
    },
    clear: () => {
      editor.update(() => $resetCanonicalDocument(
        "",
        [],
        undefined,
        structuralDestinationRef.current,
      ));
    },
  }), [editor]);

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves }) => {
      editorState.read(() => {
        const canonical = $canonicalText();
        const offsets = $selectionOffsets();
        canonicalRef.current = canonical;
        const structuralNodes = $getRoot().getChildren().flatMap(rootChild =>
          $isElementNode(rootChild)
            ? rootChild.getChildren().filter(
                child =>
                  $isComposerMentionNode(child) && child.isStructural(),
              )
            : [],
        );
        if (structuralDestination) {
          if (structuralNodes.length === 0) {
            queueMicrotask(() => onClearStructuralDestination?.());
          }
        } else if (structuralNodes.length > 0) {
          const structuralNodeKeys = structuralNodes.map(node => node.getKey());
          queueMicrotask(() => editor.update(() => {
            for (const structuralNodeKey of structuralNodeKeys) {
              const current = $getNodeByKey(structuralNodeKey);
              if ($isComposerMentionNode(current) && current.isStructural()) {
                current.remove();
              }
            }
          }));
        }
        if (dirtyElements.size > 0 || dirtyLeaves.size > 0) {
          onTextChange(canonical, offsets.end);
        } else {
          onTextChange(canonical, offsets.end);
        }
      });
    });
  }, [editor, onClearStructuralDestination, onTextChange, structuralDestination]);

  useLayoutEffect(() => {
    if (text === canonicalRef.current) return;
    editor.update(() => {
      const selection = $selectionOffsets();
      $resetCanonicalDocument(
        text,
        mentionDescriptors,
        selection,
        structuralDestination,
      );
      canonicalRef.current = text;
    });
  }, [editor, mentionDescriptors, structuralDestination, text]);

  useEffect(() => {
    editor.update(() => {
      const desired = descriptorsForCanonicalText(canonicalRef.current, mentionDescriptors);
      const mentionNodes: ComposerMentionNode[] = [];
      const visit = (node: LexicalNode) => {
        if ($isComposerMentionNode(node)) mentionNodes.push(node);
        if ($isElementNode(node)) node.getChildren().forEach(visit);
      };
      $getRoot().getChildren().forEach(visit);
      const structuralNodes = mentionNodes.filter(node => node.isStructural());
      const selectionBeforeStructuralSync = $selectionOffsets();
      let structuralChanged = false;
      let structuralMetadataChanged = false;
      if (structuralDestination) {
        const existing = structuralNodes[0];
        if (existing) {
          const current = existing.getDescriptor();
          if (
            current.handle !== structuralDestination.handle ||
            current.title !== structuralDestination.title ||
            current.valid !== structuralDestination.valid ||
            current.agentId !== structuralDestination.agentId
          ) {
            existing.reconcile({
              ...structuralDestination,
              structural: true,
            });
            if (current.agentId === structuralDestination.agentId && current.kind === structuralDestination.kind) {
              structuralMetadataChanged = true;
            } else structuralChanged = true;
          }
        } else {
          const paragraph = $getRoot().getFirstChild();
          if ($isElementNode(paragraph)) {
            const node = $createComposerMentionNode({
              ...structuralDestination,
              structural: true,
            });
            const first = paragraph.getFirstChild();
            if (first) first.insertBefore(node);
            else paragraph.append(node);
            structuralChanged = true;
          }
        }
        for (const duplicate of structuralNodes.slice(1)) {
          duplicate.remove();
          structuralChanged = true;
        }
      } else {
        for (const node of structuralNodes) {
          node.remove();
          structuralChanged = true;
        }
      }
      if (structuralChanged) {
        $setSelectionOffsets(
          selectionBeforeStructuralSync.start,
          selectionBeforeStructuralSync.end,
        );
        return;
      }
      if (structuralMetadataChanged) {
        $addUpdateTag(SKIP_DOM_SELECTION_TAG);
        return;
      }
      const authoredMentionNodes = mentionNodes.filter(
        node => !node.isStructural(),
      );
      const currentById = new Map(
        mentionBindings.map(binding => [binding.agentId, binding]),
      );
      let lifecycleChanged = false;
      for (const node of authoredMentionNodes) {
        const current = node.getDescriptor();
        if (current.kind !== "agent" || !current.agentId) continue;
        const binding = currentById.get(current.agentId);
        const reconciled = binding
          ? {
              ...current,
              title: binding.currentTitle,
              valid: true,
            }
          : { ...current, valid: false };
        if (
          current.handle !== reconciled.handle ||
          current.title !== reconciled.title ||
          current.valid !== reconciled.valid
        ) {
          node.reconcile(reconciled);
          lifecycleChanged = true;
        }
      }
      if (lifecycleChanged) {
        // Presentation refreshes can race native input before Lexical imports its selection.
        $addUpdateTag(SKIP_DOM_SELECTION_TAG);
        return;
      }
      if (authoredMentionNodes.length !== desired.length) {
        const selection = $selectionOffsets();
        $resetCanonicalDocument(
          canonicalRef.current,
          desired,
          selection,
          structuralDestination,
        );
        return;
      }
      let metadataChanged = false;
      let contentChanged = false;
      for (let index = 0; index < authoredMentionNodes.length; index += 1) {
        const node = authoredMentionNodes[index]!;
        const descriptor = desired[index]!;
        const current = node.getDescriptor();
        if (
          current.handle !== descriptor.handle ||
          current.title !== descriptor.title ||
          current.valid !== descriptor.valid ||
          current.agentId !== descriptor.agentId ||
          current.kind !== descriptor.kind
        ) {
          node.reconcile(descriptor);
          if (current.handle === descriptor.handle) metadataChanged = true;
          else contentChanged = true;
        }
      }
      if (metadataChanged && !contentChanged) $addUpdateTag(SKIP_DOM_SELECTION_TAG);
    });
  }, [editor, mentionBindings, mentionDescriptors, structuralDestination]);

  useEffect(() => {
    const copy = (event: ClipboardEvent | KeyboardEvent | null): boolean => {
      if (!event || !("clipboardData" in event) || !event.clipboardData) return false;
      const selection = $getSelection();
      if (!selection) return false;
      const offsets = $selectionOffsets();
      const start = Math.min(offsets.start, offsets.end);
      const end = Math.max(offsets.start, offsets.end);
      const selectedText = $isNodeSelection(selection)
        ? selection.getTextContent()
        : $canonicalText().slice(start, end);
      event.clipboardData.setData(
        "text/plain",
        readableProjectFileReferences(selectedText),
      );
      event.preventDefault();
      return true;
    };
    const unregisterCopy = editor.registerCommand(
      COPY_COMMAND,
      copy,
      4,
    );
    const unregisterCut = editor.registerCommand(
      CUT_COMMAND,
      event => {
        if (!copy(event)) return false;
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.removeText();
        else if ($isNodeSelection(selection)) selection.getNodes().forEach(node => node.remove());
        return true;
      },
      4,
    );
    return () => {
      unregisterCopy();
      unregisterCut();
    };
  }, [editor]);

  useEffect(() => editor.registerCommand(
    PASTE_COMMAND,
    event => {
      if (
        disabled ||
        !event ||
        !("clipboardData" in event) ||
        !event.clipboardData
      ) return false;
      if (attachmentsEnabled) {
        const files = filesFromClipboard(
          event.clipboardData.items,
          event.clipboardData.files,
        );
        if (files.length > 0) {
          event.preventDefault();
          onFiles(files);
          return true;
        }
      }
      const pasted = event.clipboardData.getData("text/plain");
      event.preventDefault();
      if (shouldExtractLongPaste(pasted)) {
        const combined = composerSubmissionText(pastedText ?? "", pasted);
        if (utf8ByteLength(combined) > LONG_TEXT_MAX_UTF8_BYTES) {
          onPasteError("Pasted text exceeds the 8 MiB limit.");
        } else {
          $removeSelectedContent();
          onPastedText(combined);
        }
        return true;
      }
      $insertCanonicalContent(
        pasted,
        descriptorsForCanonicalText(pasted, descriptorsRef.current),
      );
      return true;
    },
    4,
  ), [
    attachmentsEnabled,
    disabled,
    editor,
    onFiles,
    onPasteError,
    onPastedText,
    pastedText,
  ]);

  return null;
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, {
  text: string;
  disabled: boolean;
  locked: boolean;
  placeholder?: string;
  comboboxEnabled: boolean;
  menuOpen: boolean;
  listId: string;
  highlighted: number;
  attachmentsEnabled: boolean;
  pastedText?: string;
  menuSuggestions: ComposerMenuSuggestion[];
  destinationMode?: "project-chat" | "fixed" | "target-required";
  requiredRecipient?: { handle: string; title: string; onClear(): void };
  inlineDestination?: {
    handle: string;
    title: string;
    agentId?: string;
    onClear(): void;
  };
  mentionDescriptors: ComposerMentionDescriptor[];
  mentionBindings: AgentMentionBindingDto[];
  canSend: boolean;
  canQueue?: boolean;
  onTextChange(value: string, caret: number): void;
  onFiles(files: File[]): void;
  onPastedText(value: string): void;
  onPasteError(message: string): void;
  onHighlightChange(index: number): void;
  onSuppressMenu(): void;
  onApplySuggestion(suggestion: ComposerMenuSuggestion): void;
  onClearRequiredRecipient(): void;
  onSend(): void;
  onQueue?(): void;
}>(function ComposerEditor({
  text,
  disabled,
  locked,
  placeholder,
  comboboxEnabled,
  menuOpen,
  listId,
  highlighted,
  attachmentsEnabled,
  pastedText,
  menuSuggestions,
  destinationMode,
  requiredRecipient,
  inlineDestination,
  mentionDescriptors,
  mentionBindings,
  canSend,
  canQueue = false,
  onTextChange,
  onFiles,
  onPastedText,
  onPasteError,
  onHighlightChange,
  onSuppressMenu,
  onApplySuggestion,
  onClearRequiredRecipient,
  onSend,
  onQueue,
}, ref): JSX.Element {
  const bridgeRef = useRef<ComposerEditorHandle | null>(null);
  const assignBridgeRef = useCallback((handle: ComposerEditorHandle | null) => {
    bridgeRef.current = handle;
    if (typeof ref === "function") ref(handle);
    else if (ref) ref.current = handle;
  }, [ref]);
  const initialTextRef = useRef(text);
  const initialDescriptorsRef = useRef(mentionDescriptors);
  const structuralDestination = inlineDestination
    ? {
        kind: "agent" as const,
        agentId: inlineDestination.agentId,
        handle: inlineDestination.handle,
        title: inlineDestination.title,
        valid: true,
        structural: true,
      }
    : undefined;
  const leadingAgentChip = Boolean(inlineDestination || mentionDescriptors.some(
    descriptor => descriptor.start === 0 && descriptor.kind === "agent",
  ));
  const initialStructuralDestinationRef = useRef(structuralDestination);
  const initialConfig = useRef({
    namespace: "PonderosaComposer",
    nodes: [ComposerMentionNode, ComposerProjectFileNode, ComposerCapabilityNode],
    onError(error: Error) {
      throw error;
    },
    editorState: () => {
      const navigationShouldNotFocusComposer = window.matchMedia(
        "(max-width: 899.95px), (pointer: coarse)",
      ).matches;
      $resetCanonicalDocument(
        initialTextRef.current,
        initialDescriptorsRef.current,
        navigationShouldNotFocusComposer ? null : undefined,
        initialStructuralDestinationRef.current,
      );
    },
  }).current;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      bridgeRef.current?.isComposing() || shouldIgnoreComposerKey({
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.nativeEvent.keyCode,
      })
    ) {
      event.stopPropagation();
      return;
    }
    if (shouldConsumeComposerQueueKey({ ...event, isComposing: event.nativeEvent.isComposing })) {
      event.preventDefault();
      if (!disabled && !locked && canQueue && !event.repeat && !event.metaKey && !event.altKey) onQueue?.();
      return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      // A desktop continuation can finish hydrating after native focus. Do not
      // let the first printable key reuse its pre-chip selection.
      bridgeRef.current?.placeCaretAfterLoneMention();
    }
    if (event.key === "Enter" && (isMobileComposer || (
      event.shiftKey && window.matchMedia("(max-width: 899.95px)").matches
    ))) {
      if (menuOpen) onSuppressMenu();
      // Lexical owns mobile newlines, including soft-keyboard beforeinput.
      return;
    }
    if (
      event.key === "Enter" &&
      event.shiftKey
    ) {
      event.preventDefault();
      bridgeRef.current?.insertText("\n");
      return;
    }
    if (menuOpen && event.key === "ArrowDown") {
      event.preventDefault();
      onHighlightChange((highlighted + 1) % menuSuggestions.length);
      return;
    }
    if (menuOpen && event.key === "ArrowUp") {
      event.preventDefault();
      onHighlightChange(
        (highlighted - 1 + menuSuggestions.length) % menuSuggestions.length,
      );
      return;
    }
    const selectedSuggestion = menuSuggestions[highlighted];
    const selectedSuggestionDisabled = selectedSuggestion?.kind === "command" &&
      Boolean(engineCommandDisabledReason(selectedSuggestion.command));
    if (
      menuOpen &&
      event.key === "Enter" &&
      !event.shiftKey
    ) {
      event.preventDefault();
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        selectedSuggestion &&
        !selectedSuggestionDisabled
      ) {
        onApplySuggestion(selectedSuggestion);
      }
      return;
    }
    if (
      menuOpen &&
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      selectedSuggestion &&
      !selectedSuggestionDisabled
    ) {
      event.preventDefault();
      onApplySuggestion(selectedSuggestion);
      return;
    }
    if (menuOpen && event.key === "Escape") {
      event.preventDefault();
      onSuppressMenu();
      return;
    }
    if (event.key === "Tab") {
      if (menuOpen) onSuppressMenu();
      const next = adjacentFocusableElement(event.currentTarget, event.shiftKey);
      if (next) {
        event.preventDefault();
        next.focus();
      }
      return;
    }
    if (
      event.key === "Escape" &&
      destinationMode === "target-required" &&
      requiredRecipient
    ) {
      event.preventDefault();
      onClearRequiredRecipient();
      return;
    }
    const sendKey = {
      key: event.key,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing,
      repeat: event.repeat,
    };
    if (shouldConsumeComposerKey(sendKey)) {
      event.preventDefault();
      if (canSend && shouldSendComposerKey(sendKey)) onSend();
    }
  };

  return (
    <ComposerMutationLockedContext.Provider value={disabled || locked}>
    <StructuralDestinationRemovalContext.Provider
      value={inlineDestination?.onClear}
    >
    <LexicalComposer initialConfig={initialConfig}>
      <Box
        onKeyDownCapture={event => {
          // Tag buttons retain native activation instead of triggering editor Send/Backspace.
          if (["Enter", " ", "Backspace", "Delete"].includes(event.key) &&
              (event.target as Element).closest("button")) event.stopPropagation();
        }}
        sx={{
          position: "relative",
          display: "grid",
          minWidth: 0,
          "& .composer-editor-input": {
            gridArea: "1 / 1",
            minWidth: 0,
            minHeight: "1.375rem",
            maxHeight: 110,
            scrollbarWidth: "thin",
            overflowY: "auto",
            px: 0.25,
            pt: 0.75,
            pb: 0.5,
            outline: 0,
            color: "text.primary",
            fontFamily: "inherit",
            // Avoid iOS focus zoom without disabling user-controlled pinch zoom.
            fontSize: isIOSComposer ? "1rem" : "0.9375rem",
            lineHeight: "1.375rem",
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            WebkitUserSelect: "text",
            userSelect: "text",
          },
          "& .composer-editor-input p": {
            m: 0,
          },
          "& .composer-editor-input[contenteditable='false']": {
            color: "text.disabled",
            cursor: "default",
          },
        }}
      >
        <RichTextPlugin
          contentEditable={
            <ContentEditable
              className="composer-editor-input"
              onScroll={event => revealChatScrollbar(event.currentTarget)}
              tabIndex={disabled || locked ? -1 : 0}
              aria-label="Message"
              role="textbox"
              aria-multiline="true"
              aria-autocomplete={comboboxEnabled ? "list" : undefined}
              aria-controls={menuOpen ? listId : undefined}
              aria-activedescendant={menuOpen
                ? `${listId}-option-${highlighted}`
                : undefined}
              onKeyDown={handleKeyDown}
              onFocus={() => {
                // Native focus can restore a pre-chip DOM selection after the
                // focus handler. Reconcile once it has finished, before typing.
                queueMicrotask(() => bridgeRef.current?.placeCaretAfterLoneMention());
                requestAnimationFrame(() => bridgeRef.current?.placeCaretAfterLoneMention());
              }}
              onClick={() => bridgeRef.current?.placeCaretAfterLoneMention()}
            />
          }
          placeholder={leadingAgentChip ? null :
            <Typography
              component="span"
              sx={{
                // Share the editor's cell so wrapped hints reserve their full height.
                gridArea: "1 / 1",
                minWidth: 0,
                px: 0.25,
                pt: 0.75,
                pb: 0.5,
                overflowWrap: "anywhere",
                color: "text.secondary",
                fontSize: isIOSComposer ? "1rem" : "0.9375rem",
                lineHeight: "1.375rem",
                pointerEvents: "none",
              }}
            >
              {locked ? "Agent is working" : (placeholder ?? "Send a message")}
            </Typography>
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <EditorBridge
          editorRef={assignBridgeRef}
          text={text}
          mentionDescriptors={mentionDescriptors}
          mentionBindings={mentionBindings}
          structuralDestination={structuralDestination}
          onClearStructuralDestination={inlineDestination?.onClear}
          disabled={disabled || locked}
          attachmentsEnabled={attachmentsEnabled}
          pastedText={pastedText}
          onFiles={onFiles}
          onPastedText={onPastedText}
          onPasteError={onPasteError}
          onTextChange={onTextChange}
        />
      </Box>
    </LexicalComposer>
    </StructuralDestinationRemovalContext.Provider>
    </ComposerMutationLockedContext.Provider>
  );
});
