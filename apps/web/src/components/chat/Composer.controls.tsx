import AddIcon from "@mui/icons-material/Add";
import ArticleIcon from "@mui/icons-material/Article";
import CloseIcon from "@mui/icons-material/Close";
import ErrorOutlineIcon from "@mui/icons-material/ErrorOutline";
import { MutationErrorDetails } from "../MutationNotifications";
import {
  Alert,
  Box,
  Button,
  Chip,
  ClickAwayListener,
  Divider,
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
  COMPOSER_MAX_FILE_BYTES,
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
  onClose(): void;
  onFilterChange(value: string): void;
  onApplyCapability(capability: EngineComposerCapability): void;
}): JSX.Element {
  const maximumFiles = assetLimits?.maxAssetsPerMessage ?? COMPOSER_MAX_FILES;
  const photoInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const folderPickerSupported = "webkitdirectory" in HTMLInputElement.prototype;
  const capabilityGroups = [
    { label: "Available Skills", items: visibleCapabilities.filter(item => item.status === "available" && item.kind === "skill") },
    { label: "Installed Plugins", items: visibleCapabilities.filter(item => item.status === "available" && item.kind === "plugin") },
    { label: "Connected Apps", items: visibleCapabilities.filter(item => item.status === "available" && item.kind === "connector") },
    { label: "Unavailable Options", items: visibleCapabilities.filter(item => item.status !== "available") },
  ].filter(group => group.items.length > 0);
  const mobile = useMediaQuery(useTheme().breakpoints.down("md"));
  const [browseCapabilities, setBrowseCapabilities] = useState(false);
  const showCapabilities = !mobile || browseCapabilities;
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
      <Tooltip title={mobile ? "" : "Add An Image, File, Skill, Plugin, Or Connector"}>
        <span>
          <IconButton
            ref={buttonRef}
            aria-label="Add Attachment Or Capability"
            aria-haspopup="menu"
            aria-expanded={Boolean(menuAnchor)}
            aria-controls={menuAnchor ? listId : undefined}
            disabled={disabled}
            onClick={event => {
              setBrowseCapabilities(false);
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
            {showCapabilities && <Box sx={{ p: 1, borderBottom: 1, borderColor: "divider", flexShrink: 0 }}>
              {mobile && <Button color="inherit" variant="text" size="small" onClick={() => { setBrowseCapabilities(false); onFilterChange(""); }}>← Back</Button>}
              <TextField
                autoFocus={!mobile}
                fullWidth
                size="small"
                value={filter}
                onChange={event => onFilterChange(event.target.value)}
                placeholder={mobile ? "Search skills & connectors" : "Find a skill, plugin, or connector"}
                inputProps={{ "aria-label": "Filter Runtime Capabilities" }}
                sx={isIOSDevice() ? { "& input": { fontSize: "1rem" } } : undefined}
              />
            </Box>}
            <MenuList
              dense
              id={listId}
              aria-label="Add Attachment Or Runtime Capability"
              sx={{
                maxHeight: mobile ? 260 : "min(38vh, 300px)",
                minHeight: 0,
                overflowY: "auto",
                overscrollBehavior: "contain",
              }}
            >
              {(!mobile || !browseCapabilities) && <ListSubheader sx={{ lineHeight: "32px", bgcolor: "background.paper", fontWeight: 800 }}>Attachments</ListSubheader>}
              {(!mobile || !browseCapabilities) && ["Photos", "Files", "Folder"].map(label => <MenuItem
                key={label}
                disabled={!attachmentsEnabled || fileCount >= maximumFiles || (label === "Folder" && !folderPickerSupported)}
                onClick={() => {
                  onClose();
                  (label === "Photos" ? photoInput : label === "Folder" ? folderInput : fileInput).current?.click();
                }}
                sx={{
                  whiteSpace: "normal",
                  alignItems: "flex-start",
                  minHeight: 54,
                }}
              >
                <Box>
                  <Typography variant="body2">{label}</Typography>
                  {(!mobile || label === "Folder" || !attachmentsEnabled || fileCount >= maximumFiles) && <Typography variant="caption" color="text.secondary">
                    {!attachmentsEnabled
                      ? (attachmentsUnavailableReason ??
                        "Attachments are not supported in this chat.")
                      : fileCount >= maximumFiles
                        ? "Remove an attachment before adding another."
                        : label === "Photos"
                          ? `PNG, JPEG, WebP, HEIC, GIF, or AVIF · ${Math.floor((assetLimits?.maxFileBytes ?? COMPOSER_MAX_FILE_BYTES) / 1024 / 1024)} MiB each`
                          : label === "Folder" ? folderPickerSupported ? `ZIP with paths · up to 2,048 entries. ${FOLDER_PICKER_NOTE}` : "Folder selection is unavailable in this browser. Attach a ZIP instead."
                          : `Up to ${maximumFiles} files, including fonts, documents, code, media and archives · ${Math.floor((assetLimits?.maxFileBytes ?? COMPOSER_MAX_FILE_BYTES) / 1024 / 1024)} MiB each`}
                  </Typography>}
                </Box>
              </MenuItem>)}
              {!browseCapabilities && menuActions?.map(action => <MenuItem
                key={action.id}
                disabled={action.disabled}
                onClick={() => {
                  const trigger = menuAnchor;
                  onClose();
                  trigger?.focus({ preventScroll: true });
                  action.onSelect();
                }}
                sx={{ minHeight: mobile ? 48 : 46, gap: 1, whiteSpace: "normal" }}
              >
                {action.icon ? <Box aria-hidden sx={{ display: "flex", color: "text.secondary" }}>{action.icon}</Box> : null}
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="body2">{action.label}</Typography>
                  {action.description ? <Typography variant="caption" color="text.secondary" sx={{ display: "block", overflowWrap: "anywhere" }}>
                    {action.description}
                  </Typography> : null}
                </Box>
              </MenuItem>)}
              {mobile && !browseCapabilities && <MenuItem sx={{ minHeight: 48 }} onClick={() => setBrowseCapabilities(true)}>Skills &amp; Connectors</MenuItem>}
              {!mobile && <Divider />}
              {showCapabilities && ((capabilities ?? []).length === 0 ? (
                <MenuItem disabled sx={{ whiteSpace: "normal" }}>
                  <Typography variant="caption">
                    No runtime skills, plugins, or connectors are currently
                    available.
                  </Typography>
                </MenuItem>
              ) : visibleCapabilities.length === 0 ? (
                <MenuItem disabled>
                  <Typography variant="caption">
                    No capabilities match “{filter.trim()}”.
                  </Typography>
                </MenuItem>
              ) : (
                capabilityGroups.flatMap(group => [
                  <ListSubheader key={`heading:${group.label}`} sx={{ lineHeight: "32px", bgcolor: "background.paper", fontWeight: 800 }}>{group.label}</ListSubheader>,
                  ...group.items.map(capability => {
                  const reason = composerCapabilityDisabledReason(capability);
                  const automatic =
                    capability.status === "available" && !capability.insertText;
                  return (
                    <MenuItem
                      key={capability.id}
                      disabled={Boolean(reason)}
                      onClick={() => onApplyCapability(capability)}
                      sx={{
                        whiteSpace: "normal",
                        alignItems: "flex-start",
                        minHeight: mobile ? 48 : 58,
                        py: 0.75,
                        ...(automatic
                          ? {
                              "&.Mui-disabled": {
                                opacity: 1,
                                cursor: "default",
                              },
                            }
                          : {}),
                      }}
                    >
                      <Box sx={{ minWidth: 0, width: "100%" }}>
                        <Stack
                          direction="row"
                          spacing={0.75}
                          sx={{ alignItems: "center", minWidth: 0 }}
                        >
                          <Typography
                            variant="body2"
                            noWrap
                            sx={{
                              flex: 1,
                              fontWeight: 650,
                              color: automatic ? "text.primary" : undefined,
                            }}
                          >
                            {capabilityDisplayName(capability)}
                          </Typography>
                          <Chip
                            size="small"
                            variant="outlined"
                            color={automatic ? "success" : "default"}
                            label={capability.kind}
                          />
                        </Stack>
                        {!mobile && <Typography
                          variant="caption"
                          color="text.secondary"
                          sx={{
                            display: "-webkit-box",
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: "vertical",
                            overflow: "hidden",
                            overflowWrap: "anywhere",
                            lineHeight: 1.35,
                          }}
                        >
                          {capability.description}
                        </Typography>}
                        {reason ? (
                          <Typography
                            variant="caption"
                            color={
                              automatic ? "text.secondary" : "text.disabled"
                            }
                            noWrap
                            sx={{ display: "block" }}
                          >
                            {reason}
                          </Typography>
                        ) : null}
                      </Box>
                    </MenuItem>
                  );
                  }),
                ])
              ))}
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
