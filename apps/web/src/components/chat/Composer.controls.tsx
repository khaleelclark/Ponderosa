import AttachFileIcon from "@mui/icons-material/AttachFile";
import PhotoOutlinedIcon from "@mui/icons-material/PhotoOutlined";
import PhotoCameraOutlinedIcon from "@mui/icons-material/PhotoCameraOutlined";
import FolderOpenOutlinedIcon from "@mui/icons-material/FolderOpenOutlined";
import AutoAwesomeOutlinedIcon from "@mui/icons-material/AutoAwesomeOutlined";
import ExtensionOutlinedIcon from "@mui/icons-material/ExtensionOutlined";
import AppsOutlinedIcon from "@mui/icons-material/AppsOutlined";
import AddIcon from "@mui/icons-material/Add";
import ArticleIcon from "@mui/icons-material/Article";
import CloseIcon from "@mui/icons-material/Close";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutline";
import { MutationErrorDetails } from "../MutationNotifications";
import {
  Alert,
  Box,
  Button,
  ClickAwayListener,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  ListSubheader,
  MenuItem,
  MenuList,
  Paper,
  Popper,
  Stack,
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import type {
  AgentMentionBindingDto,
  AssetLimitsDto,
  ConversationDraftConflictDto,
  EngineCommand,
  EngineComposerCapability,
  ArtifactDto,
} from "@ponderosa/core";
import { type RefObject, useEffect, useRef, useState } from "react";
import { FOLDER_PICKER_NOTE } from "./folderAttachments";
import { isIOSDevice } from "../../browserPlatform";
import type { ComposerMenuAction } from "./composerContracts";
import { compactPreviewText } from "./Composer.helpers";
import { ComposerMentionStatus } from "./Composer.parts";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerMentionDescriptor,
} from "./ComposerEditor";
import {
  COMPOSER_MAX_FILES,
  composerCapabilityDisabledReason,
  engineCommandDisabledReason,
  capabilityDisplayName,
} from "./composerUtils";

export function ComposerNotices({
  pastedText,
  pastedTextBytes,
  error,
  attachmentError = false,
  compactError = false,
  draftConflict,
  failedDraftContents,
  onShowPastedText,
  onRemovePastedText,
  onRestoreDraft,
  onDiscardDraft,
  restoringDraft,
  mutationLocked,
  onRetryDraftContent,
  onRemoveDraftContent,
  onClearError,
}: {
  pastedText?: string;
  pastedTextBytes: number;
  error?: string;
  attachmentError?: boolean;
  compactError?: boolean;
  draftConflict?: ConversationDraftConflictDto;
  failedDraftContents: Array<{ id: string; name: string }>;
  onShowPastedText(): void;
  onRemovePastedText(): void;
  onRestoreDraft(): void;
  onDiscardDraft(): void;
  restoringDraft: boolean;
  mutationLocked: boolean;
  onRetryDraftContent(id: string): void;
  onRemoveDraftContent(id: string): void;
  onClearError(): void;
}): JSX.Element {
  return (
    <>
      {pastedText ? (
        <Paper
          variant="outlined"
          sx={{
            mb: 1,
            px: 1,
            py: 0.75,
            display: "flex",
            alignItems: "center",
            gap: 1,
            maxWidth: 360,
          }}
        >
          <ArticleIcon color="action" fontSize="small" />
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="body2" noWrap>
              Pasted text
            </Typography>
            <Button
              disabled={mutationLocked}
              size="small"
              sx={{ p: 0, minWidth: 0, textTransform: "none" }}
              onClick={onShowPastedText}
            >
              View Or Edit
            </Button>
          </Box>
          <Typography variant="caption" color="text.secondary">
            {pastedTextBytes.toLocaleString()} bytes
          </Typography>
          <IconButton
            disabled={mutationLocked}
            size="small"
            aria-label="Remove Pasted Text"
            onClick={onRemovePastedText}
          >
            <CloseIcon fontSize="small" />
          </IconButton>
        </Paper>
      ) : null}
      {!compactError && <MutationErrorDetails title={attachmentError ? "Attachment Needs Attention" : "Draft Needs Attention"} error={error}><Button size="small" onClick={onClearError}>Close</Button></MutationErrorDetails>}
      {failedDraftContents.map(item => (
        <MutationErrorDetails
          key={item.id}
          title={`${item.name} Needs Restoration`}
          error="This item could not be restored from the saved draft."
        >
            <Stack direction="row" spacing={0.5}>
              <Button size="small" disabled={mutationLocked} onClick={() => onRetryDraftContent(item.id)}>
                Retry
              </Button>
              <Button color="error" size="small" disabled={mutationLocked} onClick={() => onRemoveDraftContent(item.id)}>
                Remove
              </Button>
            </Stack>
        </MutationErrorDetails>
      ))}
      {draftConflict ? (
        <Alert
          severity="warning"
          sx={{ mb: 1 }}
          action={
            <Stack direction="row" spacing={0.5}>
              <Button color="error" size="small" disabled={restoringDraft || mutationLocked} onClick={onDiscardDraft}>
                Discard
              </Button>
              <Button size="small" disabled={restoringDraft || mutationLocked} onClick={onRestoreDraft}>
                {restoringDraft ? "Working…" : "Restore"}
              </Button>
            </Stack>
          }
        >
          This draft changed elsewhere. Your version is preserved.
          {draftConflict.displaced.text
            ? ` Text: “${compactPreviewText(draftConflict.displaced.text)}”`
            : ""}
          {draftConflict.displaced.pastedTextAttachmentId
            ? " It includes pasted text."
            : ""}
          {draftConflict.displaced.attachmentIds.length > 0
            ? ` It includes ${draftConflict.displaced.attachmentIds.length} attachment${draftConflict.displaced.attachmentIds.length === 1 ? "" : "s"}.`
            : ""}
          {!draftConflict.displaced.text &&
          !draftConflict.displaced.pastedTextAttachmentId &&
          draftConflict.displaced.attachmentIds.length === 0
            ? " It is an empty draft."
            : ""}
        </Alert>
      ) : null}
    </>
  );
}

/** Fits the existing control row; opening Details never sends or clears a draft. */
export function ComposerErrorReview({error}: {error?:string}): JSX.Element | null {
  const [open,setOpen]=useState(false);
  if(!error)return null;
  return <><Tooltip title="Review Message Error"><IconButton color="warning" aria-label="Review Message Error" onClick={()=>setOpen(true)} sx={{width:44,height:44}}><ErrorOutlineIcon/></IconButton></Tooltip>
    <Dialog open={open} onClose={()=>setOpen(false)} fullWidth maxWidth="sm"><DialogTitle>Message Needs Attention</DialogTitle><DialogContent sx={{overflowWrap:"anywhere",whiteSpace:"pre-wrap"}}>{error}</DialogContent><DialogActions><Button onClick={()=>setOpen(false)}>Close</Button></DialogActions></Dialog></>;
}

export function ComposerTextInput({
  text,
  inputRef,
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
  mentionTokens,
  mentionBindings,
  mentionedBusyHandles,
  mentionedHandles,
  canSend,
  canQueue,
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
}: {
  text: string;
  inputRef: RefObject<ComposerEditorHandle>;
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
  mentionTokens: ComposerMentionDescriptor[];
  mentionBindings: AgentMentionBindingDto[];
  mentionedBusyHandles: string[];
  mentionedHandles: string[];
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
}): JSX.Element {
  return (
    <>
      <ComposerEditor
        ref={inputRef}
        text={text}
        disabled={disabled}
        locked={locked}
        placeholder={placeholder}
        comboboxEnabled={comboboxEnabled}
        menuOpen={menuOpen}
        listId={listId}
        highlighted={highlighted}
        attachmentsEnabled={attachmentsEnabled}
        pastedText={pastedText}
        menuSuggestions={menuSuggestions}
        destinationMode={destinationMode}
        requiredRecipient={requiredRecipient}
        inlineDestination={inlineDestination}
        mentionDescriptors={mentionTokens}
        mentionBindings={mentionBindings}
        canSend={canSend}
        canQueue={canQueue}
        onTextChange={onTextChange}
        onFiles={onFiles}
        onPastedText={onPastedText}
        onPasteError={onPasteError}
        onHighlightChange={onHighlightChange}
        onSuppressMenu={onSuppressMenu}
        onApplySuggestion={onApplySuggestion}
        onClearRequiredRecipient={onClearRequiredRecipient}
        onSend={onSend}
        onQueue={onQueue}
      />
      <ComposerMentionStatus
        destinationMode={destinationMode}
        mentionedBusyHandles={mentionedBusyHandles}
        mentionedHandles={mentionedHandles}
      />
    </>
  );
}
export function ComposerCapabilityPicker({
  fileInput,
  disabled,
  menuAnchor,
  listId,
  filter,
  attachmentsEnabled,
  attachmentsUnavailableReason,
  fileCount,
  assetLimits,
  capabilities,
  menuActions,
  buttonRef,
  visibleCapabilities,
  onFiles,
  onFolderFiles,
  onOpen,
  onRememberCaret,
  onClose,
  onFilterChange,
  onApplyCapability,
}: {
  fileInput: RefObject<HTMLInputElement>;
  disabled: boolean;
  menuAnchor: HTMLElement | null;
  listId: string;
  filter: string;
  attachmentsEnabled: boolean;
  attachmentsUnavailableReason?: string;
  fileCount: number;
  assetLimits?: AssetLimitsDto;
  capabilities?: EngineComposerCapability[];
  menuActions?: ComposerMenuAction[];
  buttonRef?: RefObject<HTMLButtonElement>;
  visibleCapabilities: EngineComposerCapability[];
  onFiles(files: File[]): void;
  onFolderFiles(files: File[]): void;
  onOpen(anchor: HTMLElement): void;
  onRememberCaret(): void;
  onClose(): void;
  onFilterChange(value: string): void;
  onApplyCapability(capability: EngineComposerCapability): void;
}): JSX.Element {
  const maximumFiles = assetLimits?.maxAssetsPerMessage ?? COMPOSER_MAX_FILES;
  const photoInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const resultList = useRef<HTMLUListElement>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const folderPickerSupported = "webkitdirectory" in HTMLInputElement.prototype;
  const capabilityGroups = [
    { label: "Available Skills", items: visibleCapabilities.filter(item => item.status === "available" && item.kind === "skill") },
    { label: "Installed Plugins", items: visibleCapabilities.filter(item => item.status === "available" && item.kind === "plugin") },
    { label: "Connected Apps", items: visibleCapabilities.filter(item => item.status === "available" && item.kind === "connector") },
    { label: "Unavailable Options", items: visibleCapabilities.filter(item => item.status !== "available") },
  ].filter(group => group.items.length > 0);
  const mobile = useMediaQuery(useTheme().breakpoints.down("md"));
  const phone = useMediaQuery("(max-width: 899.95px) and (pointer: coarse)");
  const canCapture = phone && "capture" in HTMLInputElement.prototype;
  const [chooseFiles, setChooseFiles] = useState(false);
  const attachmentReason = !attachmentsEnabled
    ? attachmentsUnavailableReason ?? "Attachments are not supported in this chat."
    : fileCount >= maximumFiles ? `Remove an attachment before adding another (up to ${maximumFiles}).` : undefined;
  const query = filter.trim().toLocaleLowerCase();
  const matches = (labels: string) => labels.toLocaleLowerCase().includes(query);
  const attachmentRows = [
    { label: "Files and folders", aliases: "files and folders documents zip upload", icon: <AttachFileIcon fontSize="small"/>, select: () => setChooseFiles(true) },
    { label: "Photos", aliases: "photos images pictures", icon: <PhotoOutlinedIcon fontSize="small"/>, select: () => { onClose(); photoInput.current?.click(); } },
    ...(canCapture ? [{ label: "Camera", aliases: "camera capture photo", icon: <PhotoCameraOutlinedIcon fontSize="small"/>, select: () => { onClose(); cameraInput.current?.click(); } }] : []),
  ].filter(row => matches(row.aliases));
  useEffect(() => {
    if (resultList.current) resultList.current.scrollTop = 0;
  }, [query, chooseFiles]);
  const [popper, setPopper] = useState<{ update(): Promise<unknown> } | null>(null);
  useEffect(() => {
    if (!mobile || !menuAnchor || !popper) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { void popper.update(); });
    };
    // The iOS app frame resizes after VisualViewport events. Popper's default
    // window listener can measure the anchor before that layout has settled.
    const observer = new ResizeObserver(update);
    const root = document.getElementById("root");
    if (root) observer.observe(root);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [mobile, menuAnchor, popper]);
  return (
    <>
      <input
        ref={fileInput}
        aria-label="Choose Files"
        hidden
        type="file"
        multiple
        onChange={event => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <input ref={element => { folderInput.current = element; if (element) element.webkitdirectory = true; }}
        aria-label="Choose Folder" hidden type="file" multiple onChange={event => {
          onFolderFiles(Array.from(event.target.files ?? [])); event.target.value = "";
        }} />
      <input
        ref={photoInput}
        aria-label="Choose Photos"
        hidden
        type="file"
        accept="image/*"
        multiple
        onChange={event => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      {canCapture && <input ref={cameraInput} aria-label="Take Photo" hidden type="file" accept="image/*" capture="environment"
        onChange={event => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}/>}
      <Tooltip title={mobile ? "" : "Add An Image, File, Skill, Plugin, Or Connector"}>
        <span>
          <IconButton
            ref={buttonRef}
            aria-label="Add Attachment Or Capability"
            aria-haspopup="menu"
            aria-expanded={Boolean(menuAnchor)}
            aria-controls={menuAnchor ? listId : undefined}
            disabled={disabled}
            onPointerDown={onRememberCaret}
            onMouseDown={event => event.preventDefault()}
            onClick={event => {
              setChooseFiles(false);
              onOpen(event.currentTarget);
            }}
          >
            <AddIcon />
          </IconButton>
        </span>
      </Tooltip>
      <Popper
        popperRef={setPopper}
        open={Boolean(menuAnchor)}
        anchorEl={menuAnchor}
        placement="top-start"
        style={{ zIndex: 1400 }}
      >
        <ClickAwayListener onClickAway={onClose}>
          <Paper
            elevation={5}
            sx={{
              mb: 0.5,
              width: mobile ? "min(340px, calc(100vw - 24px))" : "min(420px, calc(100vw - 24px))",
              maxHeight: mobile ? "min(390px, calc(var(--ponderosa-app-viewport-block-size, 100dvh) - 80px))" : "min(52vh, 390px)",
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
            }}
            onKeyDown={event => {
              if (event.key === "Escape") {
                onClose();
                menuAnchor?.focus({ preventScroll: true });
              }
            }}
          >
            <Box sx={{ p: 1, borderBottom: 1, borderColor: "divider", flexShrink: 0 }}>
              {chooseFiles ? <Button color="inherit" onClick={() => setChooseFiles(false)}>Back to attachments and tools</Button>
                : <TextField
                  autoFocus={!mobile}
                  fullWidth
                  size="small"
                  value={filter}
                  onChange={event => onFilterChange(event.target.value)}
                  onKeyDown={event => {
                    if (event.key !== "ArrowDown") return;
                    event.preventDefault();
                    resultList.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
                  }}
                  placeholder="Search attachments and tools"
                  inputProps={{ "aria-label": "Filter Runtime Capabilities" }}
                  sx={isIOSDevice() ? { "& input": { fontSize: "1rem" } } : undefined}
                />}
            </Box>
            <MenuList dense ref={resultList} id={listId} aria-label="Add Attachment Or Runtime Capability"
              sx={{ minHeight: 0, overflowY: "auto", overscrollBehavior: "contain",
                "& .MuiMenuItem-root": { minHeight: mobile ? 44 : 36, gap: 1, whiteSpace: "normal" } }}>
              {chooseFiles ? <>
                <MenuItem autoFocus onClick={() => { onClose(); fileInput.current?.click(); }}>
                  <AttachFileIcon fontSize="small"/> Choose files
                </MenuItem>
                {folderPickerSupported ? <MenuItem onClick={() => { onClose(); folderInput.current?.click(); }}>
                  <FolderOpenOutlinedIcon fontSize="small"/> Choose a folder
                </MenuItem> : <ListSubheader sx={{lineHeight:1.5,py:1,whiteSpace:"normal"}}>
                  Folder selection is unavailable in this browser. Attach a ZIP instead.
                </ListSubheader>}
                {folderPickerSupported && <ListSubheader sx={{lineHeight:1.5,py:1,whiteSpace:"normal"}}>{FOLDER_PICKER_NOTE}</ListSubheader>}
              </> : <>
                {attachmentRows.map(row => <MenuItem key={row.label} disabled={Boolean(attachmentReason)} onClick={row.select}>
                  {row.icon}<Typography variant="body2">{row.label}</Typography>
                </MenuItem>)}
                {attachmentRows.length > 0 && attachmentReason && <ListSubheader sx={{lineHeight:1.5,py:1,whiteSpace:"normal"}}>{attachmentReason}</ListSubheader>}
                {!query && menuActions?.map(action => <MenuItem key={action.id} disabled={action.disabled} onClick={() => {
                  onClose();
                  menuAnchor?.focus({ preventScroll: true });
                  action.onSelect();
                }}>
                  {action.icon}<Box sx={{minWidth:0}}>
                    <Typography variant="body2">{action.label}</Typography>
                    {action.description && <Typography variant="caption" color="text.secondary">{action.description}</Typography>}
                  </Box>
                </MenuItem>)}
                {capabilityGroups.flatMap(group => [
                  <ListSubheader key={group.label} sx={{ lineHeight: "26px", bgcolor: "background.paper" }}>{group.label}</ListSubheader>,
                  ...group.items.map(capability => {
                    const reason = composerCapabilityDisabledReason(capability);
                    const Icon = capability.kind === "skill" ? AutoAwesomeOutlinedIcon
                      : capability.kind === "plugin" ? ExtensionOutlinedIcon : AppsOutlinedIcon;
                    return <MenuItem key={capability.id} disabled={Boolean(reason)} onClick={() => onApplyCapability(capability)}
                      sx={{ "&.Mui-disabled": {opacity: 1}, alignItems: "center" }}>
                      <Icon fontSize="small" color="action"/>
                      <Box sx={{minWidth:0}}>
                        <Typography variant="body2" sx={{overflowWrap:"anywhere"}}>{capabilityDisplayName(capability)}</Typography>
                        {(reason || capability.description) && <Typography variant="caption" color="text.secondary" sx={{
                          display:"-webkit-box",WebkitLineClamp:reason?2:1,WebkitBoxOrient:"vertical",overflow:"hidden",overflowWrap:"anywhere",
                        }}>{reason || capability.description}</Typography>}
                      </Box>
                    </MenuItem>;
                  }),
                ])}
                {visibleCapabilities.length === 0 && attachmentRows.length === 0 && <MenuItem disabled>No matches for “{filter.trim()}”.</MenuItem>}
                {!query && !capabilities?.length && <MenuItem disabled>No runtime tools available.</MenuItem>}
              </>}
            </MenuList>
          </Paper>
        </ClickAwayListener>
      </Popper>
    </>
  );
}

export type ComposerMenuSuggestion =
  | { kind: "command"; command: EngineCommand }
  | { kind: "mention"; handle: string }
  | { kind: "file"; entry: ArtifactDto };

export function ComposerAutocompleteMenu({
  open,
  anchor,
  listId,
  suggestions,
  highlighted,
  onDismiss,
  onSelect,
}: {
  open: boolean;
  anchor: HTMLElement | null;
  listId: string;
  suggestions: ComposerMenuSuggestion[];
  highlighted: number;
  onDismiss(): void;
  onSelect(suggestion: ComposerMenuSuggestion): void;
}): JSX.Element {
  const hasCommands = suggestions.some(item => item.kind === "command");
  const hasMentions = suggestions.some(item => item.kind === "mention");
  return (
    <Popper
      open={open}
      anchorEl={anchor}
      placement="top-start"
      style={{ zIndex: 1400 }}
    >
      <ClickAwayListener onClickAway={onDismiss}>
        <Paper
          elevation={4}
          sx={{
            mb: 0.5,
            minWidth: 180,
            maxWidth: "min(720px, calc(100vw - 24px))",
          }}
        >
          <MenuList
            dense
            id={listId}
            role="listbox"
            aria-label={
              hasCommands
                ? "Commands"
                : hasMentions
                  ? "Agent Tags"
                  : "Project Files & Results"
            }
            sx={{
              maxHeight: "min(40vh, 360px)",
              overflowY: "auto",
              overscrollBehavior: "contain",
            }}
          >
            {suggestions.map((suggestion, index) => {
              const commandReason =
                suggestion.kind === "command"
                  ? engineCommandDisabledReason(suggestion.command)
                  : undefined;
              return (
                <MenuItem
                  key={
                    suggestion.kind === "mention"
                      ? suggestion.handle
                      : suggestion.kind === "file"
                        ? suggestion.entry.id
                        : suggestion.command.name
                  }
                  id={`${listId}-option-${index}`}
                  role="option"
                  aria-selected={index === highlighted}
                  selected={index === highlighted}
                  disabled={Boolean(commandReason)}
                  sx={{ whiteSpace: "normal", alignItems: "flex-start" }}
                  onMouseDown={event => event.preventDefault()}
                  onClick={event => {
                    event.stopPropagation();
                    onSelect(suggestion);
                  }}
                >
                  {suggestion.kind === "mention" ? (
                    `#${suggestion.handle}`
                  ) : suggestion.kind === "file" ? (
                    <Box>
                      <Typography variant="body2">
                        @{suggestion.entry.path}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        Files &amp; Results · {suggestion.entry.kind}
                      </Typography>
                    </Box>
                  ) : (
                    <Box sx={{ minWidth: 0 }}>
                      <Typography variant="body2">
                        {suggestion.command.insertText.trimEnd()}
                      </Typography>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ display: "block", overflowWrap: "anywhere" }}
                      >
                        {suggestion.command.source} ·{" "}
                        {commandReason ?? suggestion.command.description}
                      </Typography>
                    </Box>
                  )}
                </MenuItem>
              );
            })}
          </MenuList>
        </Paper>
      </ClickAwayListener>
    </Popper>
  );
}
