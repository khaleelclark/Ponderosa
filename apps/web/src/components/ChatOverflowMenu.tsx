import MoreVertIcon from "@mui/icons-material/MoreVert";
import CheckIcon from "@mui/icons-material/Check";
import ContentCopyOutlinedIcon from "@mui/icons-material/ContentCopyOutlined";
import DownloadOutlinedIcon from "@mui/icons-material/DownloadOutlined";
import TuneOutlinedIcon from "@mui/icons-material/TuneOutlined";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import {
  Box,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  MenuList,
  Popover,
  Switch,
  Typography,
  Tooltip,
} from "@mui/material";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { downloadMarkdownTranscript } from "../chatTranscript";
import { useMutationNotification } from "./MutationNotifications";

export interface ChatOverflowAction {
  label: string;
  onSelect(anchor: HTMLElement): void;
  icon?: ReactNode;
  disabled?: boolean;
  destructive?: boolean;
}

type ChatOverflowToggle = {
  label: string;
  checked: boolean;
  disabled: boolean;
  pending: boolean;
  description?: string;
  error?: string;
  onToggle(): void;
};

const CHAT_EXPORT_ACTION_LABELS = ["Copy", "Download", "Chat Transcript"] as const;
const menuRowSx = { minHeight: { xs: 44, sm: 36 }, py: 0.75 } as const;

export function ChatOverflowMenu({
  label = "Chat Actions",
  actions,
  copyActions = [],
  downloadActions = [],
  transcriptMarkdown,
  transcriptFileName,
  details,
  detailsLabel = "Setup",
  leadingToggle,
  showExports = true,
}: {
  label?: string;
  actions: ChatOverflowAction[];
  copyActions?: ChatOverflowAction[];
  downloadActions?: ChatOverflowAction[];
  transcriptMarkdown: string | (() => string);
  transcriptFileName: string;
  details?: ReactNode;
  detailsLabel?: string;
  leadingToggle?: ChatOverflowToggle;
  showExports?: boolean;
}): JSX.Element {
  const toggleDescriptionId = useId();
  const toggleFeedbackId = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [detailsAnchor, setDetailsAnchor] = useState<HTMLElement | null>(null);
  const [exportMenu, setExportMenu] = useState<{ kind: "copy" | "download"; anchor: HTMLElement }>();
  const notify = useMutationNotification();
  const mounted = useRef(false);
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(0), 3_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const close = () => setAnchor(null);
  const afterMenuClose = useRef<(() => void)>();
  const finishMenuAction = () => {
    const action = afterMenuClose.current;
    afterMenuClose.current = undefined;
    action?.();
  };
  const run = (action: ChatOverflowAction["onSelect"]) => {
    const mainAnchor = anchor;
    if (!mainAnchor?.isConnected || afterMenuClose.current) return;
    // Let the old focus trap finish before another dialog or popover opens.
    afterMenuClose.current = () => { if (mainAnchor.isConnected) action(mainAnchor); };
    close();
  };
  return <>
    <Tooltip title={copied ? "Copied" : label}>
      <IconButton
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor ? "true" : undefined}
        onClick={(event) => {
          if (leadingToggle) event.currentTarget.focus();
          setAnchor(event.currentTarget);
        }}
        sx={{ display: "inline-flex" }}
      >
        {copied ? <CheckIcon color="success" /> : <MoreVertIcon />}
        <Box component="span" role="status" aria-live="polite" sx={{ position: "absolute", width: "1px", height: "1px", p: 0, m: "-1px", overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap", border: 0 }}>{copied ? "Copied" : ""}</Box>
      </IconButton>
    </Tooltip>
    <Menu
      anchorEl={anchor}
      open={Boolean(anchor)}
      onClose={close}
      TransitionProps={{ onExited: finishMenuAction }}
      MenuListProps={{ "aria-label": label, dense: true }}
      slotProps={{ paper: { sx: { minWidth: 240, maxWidth: "min(360px, calc(100vw - 24px))", "& .MuiMenuItem-root": { minHeight: { xs: 44, sm: 36 }, py: 0.75 } } } }}
    >
      {leadingToggle ? <MenuItem
        role="menuitemcheckbox"
        aria-label={leadingToggle.label}
        aria-checked={leadingToggle.checked}
        aria-busy={leadingToggle.pending || undefined}
        aria-disabled={leadingToggle.disabled || leadingToggle.pending || undefined}
        aria-describedby={[
          leadingToggle.description && toggleDescriptionId,
          (leadingToggle.pending || leadingToggle.error) && toggleFeedbackId,
        ].filter(Boolean).join(" ") || undefined}
        disabled={leadingToggle.disabled}
        sx={{ "&&": { minHeight: 44 }, gap: 1, whiteSpace: "normal" }}
        onClick={() => {
          if (leadingToggle.disabled || leadingToggle.pending) return;
          // Close before showing the disable confirmation. Enable can report progress in the menu.
          if (leadingToggle.checked) run(leadingToggle.onToggle);
          else leadingToggle.onToggle();
        }}
      >
        <ListItemText sx={{ overflowWrap: "anywhere" }} primary={leadingToggle.label}
          secondary={leadingToggle.description && <span id={toggleDescriptionId}>{leadingToggle.description}</span>} />
        <Switch aria-hidden size="small" checked={leadingToggle.checked}
          inputProps={{ disabled: true, tabIndex: -1 }} sx={{ pointerEvents: "none", flexShrink: 0 }} />
      </MenuItem> : null}
      {leadingToggle && (leadingToggle.pending || leadingToggle.error) ? <Typography
        component="li" variant="caption" id={toggleFeedbackId} role={leadingToggle.error && !leadingToggle.pending ? "alert" : "status"}
        color={leadingToggle.error && !leadingToggle.pending ? "error.main" : "text.secondary"}
        sx={{ px: 2, pb: 1, overflowWrap: "anywhere", listStyle: "none" }}
      >{leadingToggle.pending ? "Saving availability…" : leadingToggle.error}</Typography> : null}
      {leadingToggle ? <Divider /> : null}
      {details ? <MenuItem sx={menuRowSx} onClick={() => run(setDetailsAnchor)}>
        <ListItemIcon><TuneOutlinedIcon fontSize="small" /></ListItemIcon>
        <ListItemText>{detailsLabel}</ListItemText>
      </MenuItem> : null}
      {details ? <Divider /> : null}
      {actions.map((action) => <MenuItem
        key={action.label}
        disabled={action.disabled}
        onClick={() => run(action.onSelect)}
        sx={{ ...menuRowSx, ...(action.destructive ? { color: "error.main" } : {}) }}
      >
        {action.icon ? <ListItemIcon sx={action.destructive ? { color: "inherit" } : undefined}>{action.icon}</ListItemIcon> : null}
        <ListItemText>{action.label}</ListItemText>
      </MenuItem>)}
      {actions.length && showExports ? <Divider /> : null}
      {showExports ? <MenuItem sx={menuRowSx} onClick={() => run(anchor => setExportMenu({ kind: "copy", anchor }))}>
        <ListItemIcon><ContentCopyOutlinedIcon fontSize="small" /></ListItemIcon>
        <ListItemText>{CHAT_EXPORT_ACTION_LABELS[0]}</ListItemText>
        <ChevronRightIcon fontSize="small" />
      </MenuItem> : null}
      {showExports ? <MenuItem sx={menuRowSx} onClick={() => run(anchor => setExportMenu({ kind: "download", anchor }))}>
        <ListItemIcon><DownloadOutlinedIcon fontSize="small" /></ListItemIcon>
        <ListItemText>{CHAT_EXPORT_ACTION_LABELS[1]}</ListItemText>
        <ChevronRightIcon fontSize="small" />
      </MenuItem> : null}
    </Menu>
    <Popover
      open={Boolean(exportMenu)}
      anchorEl={exportMenu?.anchor}
      onClose={() => setExportMenu(undefined)}
      anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
      transformOrigin={{ vertical: "top", horizontal: "right" }}
      slotProps={{ paper: { sx: { minWidth: 260, maxWidth: "min(360px, calc(100vw - 24px))", "& .MuiMenuItem-root": { minHeight: { xs: 44, sm: 36 }, py: 0.75 } } } }}
    >
      <MenuList dense aria-label={`${exportMenu?.kind === "download" ? "Download" : "Copy"} Options`}>
        {(exportMenu?.kind === "download" ? downloadActions : copyActions).map((action) => <MenuItem
          key={action.label}
          sx={menuRowSx}
          disabled={action.disabled}
          onClick={() => {
            const mainAnchor = exportMenu?.anchor;
            if (!mainAnchor?.isConnected) return;
            setExportMenu(undefined);
            action.onSelect(mainAnchor);
          }}
        >
          {action.icon ? <ListItemIcon>{action.icon}</ListItemIcon> : null}
          <ListItemText>{action.label}</ListItemText>
        </MenuItem>)}
        {(exportMenu?.kind === "download" ? downloadActions : copyActions).length ? <Divider /> : null}
        <MenuItem sx={menuRowSx} onClick={() => {
          const kind = exportMenu?.kind;
          setExportMenu(undefined);
          let markdown: string;
          try {
            markdown = typeof transcriptMarkdown === "function" ? transcriptMarkdown() : transcriptMarkdown;
          } catch (error) {
            notify({ key: "copy-transcript", message: error instanceof Error ? error.message : "Chat transcript could not be prepared", severity: "error" });
            return;
          }
          if (kind === "download") {
            downloadMarkdownTranscript(markdown, transcriptFileName);
            return;
          }
          void copyText(markdown)
            .then(() => { if (mounted.current) setCopied(current => current + 1); })
            .catch((error) => notify({ key: "copy-transcript", message: error instanceof Error ? error.message : "Chat transcript could not be copied", severity: "error" }));
        }}>
          <ListItemIcon>{exportMenu?.kind === "download" ? <DownloadOutlinedIcon fontSize="small" /> : <ContentCopyOutlinedIcon fontSize="small" />}</ListItemIcon>
          <ListItemText>{CHAT_EXPORT_ACTION_LABELS[2]}</ListItemText>
        </MenuItem>
      </MenuList>
    </Popover>
    <Popover
      open={Boolean(detailsAnchor)}
      anchorEl={detailsAnchor}
      onClose={() => setDetailsAnchor(null)}
      anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
      transformOrigin={{ vertical: "top", horizontal: "right" }}
      slotProps={{ paper: { sx: { width: 300, maxWidth: "calc(100vw - 24px)", p: 1.5 } } }}
    >
      {details}
    </Popover>
  </>;
}
