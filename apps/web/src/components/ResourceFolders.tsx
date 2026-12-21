import {isContextMenuKey} from "./contextMenuKeys";
import {restoreOverlayFocus} from "../overlayFocus";
import {createClientId} from '../clientId';
import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import { Box, Dialog, DialogContent, DialogTitle, IconButton, List, ListItemButton, ListItemText, Menu, MenuItem, Paper, Popper, Stack, TextField, Typography, useMediaQuery } from "@mui/material";
import FolderOutlinedIcon from "@mui/icons-material/FolderOutlined";
import StarBorderRoundedIcon from "@mui/icons-material/StarBorderRounded";
import StarRoundedIcon from "@mui/icons-material/StarRounded";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import KeyboardArrowRightIcon from "@mui/icons-material/KeyboardArrowRight";
import type { ProjectSort } from "@ponderosa/core";
import { TextInputDialog } from "./ConfirmationDialogs";
import { SemanticStatus } from "./SemanticStatus";
import { starColor } from "./WorkspaceSidebar.helpers";
import { sortResourceFolderMembers, sortResourceFolders, recentResourceRows, type ResourceFolder, type FolderResource } from "../resourcePreferences";
import { SidebarNotificationBadge } from "./SidebarNotificationBadge";
import type { UnreadNotificationProjection } from "../workspaceNavigation";
import { readBrowserStorage, writeBrowserStorage } from "../browserStorage";

const starredExpansionKey = (kind: string, id: string) => `ponderosa.${kind === "conversation" ? "chat" : kind}-folders.starred-expanded.v1.${id}`;
const initialStarredExpansion = (kind: string, folder: ResourceFolder): boolean => {
  const saved = readBrowserStorage("localStorage", starredExpansionKey(kind, folder.id));
  return saved === "true" ? true : saved === "false" ? false : folder.expanded;
};

/** Shared presentation-only grouping for Chats and Branch workflows. */
export function ResourceFolders<Item extends FolderResource>({ resourceKind, resourceLabel, items, starredItems = items, openItems = [], folders, sort, starredIds, filtering, folderUnread, notificationState, renderFolderStatus, renderRow, onChange, onRename, renameLabel = "Rename", onDelete, onOpenInNewTab, rowActions, onSelect, selecting, bulkMove, onReorder, children }: {
  resourceKind: "conversation" | "branch"; resourceLabel: string;
  starredItems?: Item[];
  items: Item[]; folders: ResourceFolder[]; sort: ProjectSort; starredIds: ReadonlySet<string>; filtering: boolean;
  openItems?: Item[];
  folderUnread?: Record<string, UnreadNotificationProjection>;
  notificationState?: "loading" | "unavailable";
  renderFolderStatus?(folder: ResourceFolder): ReactNode;
  renderRow(item: Item, openMenu: (anchor: HTMLElement) => void): ReactNode;
  rowActions?(item: Item): {id: string; label: string; run(): void; restoreFocus?: boolean}[];
  onSelect?(item: Item): void;
  selecting?: boolean;
  bulkMove?: { ids: readonly string[]; onClose(): void };
  onChange(folders: ResourceFolder[], customOrder?: boolean): void;
  renameLabel?: string;
  onRename?(item: Item): void; onDelete?(item: Item): void; onOpenInNewTab?(item: Item): void;
  onReorder(source: string, target: string, position: "before" | "after", folders?: ResourceFolder[]): void;
  children(rows: { starredRows: ReactNode; allRows: ReactNode; openRows: ReactNode }): ReactNode;
}) {
  const dragType = `application/x-ponderosa-${resourceKind === "conversation" ? "chat" : resourceKind}`;
  // The main list retains its existing preference; Starred is a separate display
  // location, seeded once from the legacy value, never linked after that.
  const [starredExpanded, setStarredExpanded] = useState(() => new Map(folders.filter(folder => folder.starred).map(folder => [folder.id, initialStarredExpansion(resourceKind, folder)])));
  useEffect(() => {
    const starredFolders = folders.filter(folder => folder.starred);
    for (const folder of starredFolders) {
      const saved = readBrowserStorage("localStorage", starredExpansionKey(resourceKind, folder.id));
      if (saved !== "true" && saved !== "false") {
        writeBrowserStorage("localStorage", starredExpansionKey(resourceKind, folder.id), String(starredExpanded.get(folder.id) ?? folder.expanded));
      }
    }
    setStarredExpanded(previous => {
      const missing = starredFolders.filter(folder => !previous.has(folder.id));
      return missing.length ? new Map([...previous, ...missing.map(folder => [folder.id, initialStarredExpansion(resourceKind, folder)] as const)]) : previous;
    });
  }, [folders, starredExpanded]);
  const [dragged, setDragged] = useState<string>();
  const [draggedFolder, setDraggedFolder] = useState<string>();
  const [target, setTarget] = useState<{ id: string; zone: "group" | "before" | "after" }>();
  const [folderTarget, setFolderTarget] = useState<{ id: string; position: "before" | "after" }>();
  const [menu, setMenu] = useState<{ anchor: HTMLElement; item?: Item; folder?: ResourceFolder }>();
  const restoreAfterMenu = useRef<() => void>();
  const press = useRef<{ timer: number; x: number; y: number }>();
  const suppressPressClick = useRef(false);
  const stopPress = () => {
    window.clearTimeout(press.current?.timer);
    press.current = undefined;
  };
  useEffect(() => stopPress, []);
  const suppressReleaseClick = (event: MouseEvent) => {
    if (!suppressPressClick.current || !event.detail) return;
    suppressPressClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  };
  const menuOpen = Boolean(menu);
  useEffect(() => {
    if (!menuOpen || !suppressPressClick.current) return;
    // A held touch can release over a newly opened menu item or its backdrop.
    // A fresh pointer press belongs to the next interaction.
    const newPress = () => { suppressPressClick.current = false; };
    window.addEventListener("pointerdown", newPress, { capture: true, once: true });
    return () => window.removeEventListener("pointerdown", newPress, true);
  }, [menuOpen]);
  const [renaming, setRenaming] = useState<ResourceFolder>();
  const [moving, setMoving] = useState<Item>();
  const [folderSearch, setFolderSearch] = useState("");
  const desktopHover = useMediaQuery("(min-width: 600px) and (hover: hover) and (pointer: fine)");
  const [moveAnchor, setMoveAnchor] = useState<HTMLElement>();
  const pickerReturnFocus = useRef<() => void>();
  const pickerHistory = useRef<{ id: string; href: string; returning?: boolean }>();
  useEffect(() => {
    if (resourceKind !== "conversation") return;
    const pop = (event: PopStateEvent) => {
      const entry = pickerHistory.current;
      if (!entry || event.state?.chatMovePicker === entry.id) return;
      pickerHistory.current = undefined;
      setMoving(undefined);
      if (window.location.href === entry.href) {
        // The picker owns this same-URL Back, so the Chat router can keep its current route.
        event.stopImmediatePropagation();
      } else {
        pickerReturnFocus.current = undefined;
      }
    };
    window.addEventListener("popstate", pop, true);
    return () => window.removeEventListener("popstate", pop, true);
  }, [resourceKind]);
  const pickerPaper = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>();
  const stopTimer = () => { clearTimeout(hoverTimer.current); };
  const closePicker = () => {
    stopTimer();
    setMoving(undefined);
    setMoveAnchor(undefined);
    bulkMove?.onClose();
    const entry = pickerHistory.current;
    if (entry && !entry.returning && window.history.state?.chatMovePicker === entry.id) {
      entry.returning = true;
      window.history.back();
    }
  };
  const closeMenu = () => { closePicker(); setMenu(undefined); };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const openPicker = (anchor: HTMLElement, focus = false) => {
    if (!menu?.item) return;
    stopTimer(); setFolderSearch(""); setMoving(menu.item);
    if (desktopHover) {
      setMoveAnchor(anchor);
      if (focus) requestAnimationFrame(() => pickerPaper.current?.querySelector("input")?.focus());
    } else {
      const opener = menu.anchor;
      pickerReturnFocus.current = () => restoreOverlayFocus(opener);
      if (resourceKind === "conversation" && !pickerHistory.current) {
        const entry = { id: createClientId(), href: window.location.href };
        window.history.pushState({ ...window.history.state, chatMovePicker: entry.id }, "");
        pickerHistory.current = entry;
      }
      setMenu(undefined);
    }
  };
  const bulkMoveOpen = Boolean(bulkMove);
  useEffect(() => {
    if (bulkMoveOpen) setFolderSearch("");
  }, [bulkMoveOpen]);
  const leavePicker = () => {
    stopTimer();
    if (!pickerPaper.current?.contains(document.activeElement)) hoverTimer.current = setTimeout(closePicker, 250);
  };
  const folderFor = (id: string) => folders.find(folder => folder.memberIds.includes(id));
  const destinations = folders.filter(folder => folder.memberIds.length
    && folder.id !== (moving ? folderFor(moving.id)?.id : undefined)
    && folder.name.toLocaleLowerCase().includes(folderSearch.trim().toLocaleLowerCase()));
  // Keep empty sources until the preferences writer rebases. Only Ungroup omits a folder.
  const remove = (id: string) => folders.map(folder => ({ ...folder, memberIds: folder.memberIds.filter(member => member !== id) }));
  const move = (id: string, destination?: string) => {
    if (folderFor(id)?.id === destination) return;
    onChange(remove(id).map(folder => folder.id === destination ? { ...folder, memberIds: [...folder.memberIds, id] } : folder));
  };
  const group = (source: string, destination: string) => {
    if (source === destination) return;
    const existing = folderFor(destination);
    if (existing) move(source, existing.id);
    else onChange([...remove(source), { id: createClientId(), name: "New folder", expanded: true, memberIds: [destination, source] }]);
  };
  const toggleFolderStar = (id: string) =>
    onChange(folders.map(folder => folder.id === id ? { ...folder, starred: !folder.starred } : folder));
  const zone = (event: DragEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientY - rect.top) / rect.height;
    return ratio < .25 ? "before" : ratio > .75 ? "after" : "group";
  };
  const endDrag = () => { setDragged(undefined); setTarget(undefined); setDraggedFolder(undefined); setFolderTarget(undefined); };
  const reorderFolder = (source: string, targetId: string, position: "before" | "after") => {
    if (source === targetId) return;
    const displayed = sortResourceFolders(folders, items, sort);
    const next = displayed.filter(folder => folder.id !== source);
    const sourceFolder = displayed.find(folder => folder.id === source);
    const targetIndex = next.findIndex(folder => folder.id === targetId);
    if (!sourceFolder || targetIndex < 0) return;
    next.splice(targetIndex + (position === "after" ? 1 : 0), 0, sourceFolder);
    onChange(next, true);
  };
  const action = (run: () => void) => { closeMenu(); run(); };
  const moveSelection = (destination?: string) => {
    if (!bulkMove) return;
    const ids = new Set(bulkMove.ids);
    onChange(folders.map(folder => {
      if (folder.id !== destination) return { ...folder, memberIds: folder.memberIds.filter(id => !ids.has(id)) };
      const existing = new Set(folder.memberIds);
      return { ...folder, memberIds: [...folder.memberIds, ...bulkMove.ids.filter(id => !existing.has(id))] };
    }));
    closeMenu();
  };
  const row = (item: Item) => {
    const id = item.id;
    const openMenu = (anchor: HTMLElement) => {
      restoreAfterMenu.current = undefined;
      if (rowActions || onSelect) anchor.focus({preventScroll: true});
      setMenu({anchor, item});
    };
    return <Box component="li" key={id} {...{[resourceKind === "conversation" ? "data-chat-folder-row" : "data-branch-folder-row"]: id}} draggable={!selecting}
      onPointerDown={onSelect ? event => {
        stopPress();
        suppressPressClick.current = false;
        const anchor = (event.target as Element).closest<HTMLElement>("a,button");
        if (!anchor || event.pointerType !== "touch" || selecting) return;
        const { clientX: x, clientY: y } = event;
        press.current = { x, y, timer: window.setTimeout(() => {
          stopPress();
          suppressPressClick.current = true;
          openMenu(anchor);
        }, 500) };
      } : undefined}
      onPointerMove={onSelect ? event => {
        const start = press.current;
        if (start && Math.hypot(start.x - event.clientX, start.y - event.clientY) > 8) stopPress();
      } : undefined}
      onPointerUp={onSelect ? stopPress : undefined}
      onPointerCancel={onSelect ? stopPress : undefined}
      onPointerLeave={onSelect ? stopPress : undefined}
      onClickCapture={onSelect ? suppressReleaseClick : undefined}
      onDragStart={event => { setDragged(id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData(dragType, id); }}
      onDragEnd={endDrag}
      onDragOver={event => { if (dragged && dragged !== id) { event.preventDefault(); setTarget({ id, zone: zone(event) }); } }}
      onDrop={event => {
        event.preventDefault(); event.stopPropagation();
        if (dragged && dragged !== id) {
          const position = zone(event);
          if (position === "group") group(dragged, id);
          else {
            const destination = folderFor(id);
            if (destination) onChange(remove(dragged).map(folder => {
              if (folder.id !== destination.id) return folder;
              const visible = sortResourceFolderMembers(folder, items, sort).map(item => item.id);
              const visibleIds = new Set(visible);
              const members = sort === "custom" ? [...folder.memberIds] : [...visible, ...folder.memberIds.filter(member => !visibleIds.has(member))];
              members.splice(members.indexOf(id) + (position === "after" ? 1 : 0), 0, dragged);
              return { ...folder, memberIds: members };
            }), true);
            else onReorder(dragged, id, position, folderFor(dragged) ? remove(dragged) : undefined);
          }
        }
        endDrag();
      }}
      onContextMenu={event => {
        event.preventDefault();
        if (onSelect) {
          stopPress();
          if (suppressPressClick.current) return;
        }
        const anchor = rowActions || onSelect
          ? (event.target as Element).closest<HTMLElement>("a,button,[tabindex]") ?? event.currentTarget.querySelector<HTMLElement>("a")
          : event.currentTarget;
        openMenu(anchor ?? event.currentTarget);
      }}
      onKeyDown={event => {
        if (!isContextMenuKey(event)) return;
        event.preventDefault();
        openMenu(rowActions || onSelect ? event.target as HTMLElement : event.currentTarget);
      }}
      sx={{ position: "relative", minWidth: 0, borderRadius: 1, opacity: dragged === id ? .5 : 1,
        outline: target?.id === id && target.zone === "group" ? "2px solid" : "none", outlineColor: "info.main",
        "&::after": target?.id === id && target.zone !== "group" ? { content: '""', position: "absolute", left: 0, right: 0,
          [target.zone === "before" ? "top" : "bottom"]: 0, height: 2, bgcolor: "primary.main", pointerEvents: "none" } : undefined,
        display: "flex", alignItems: "center", "& > .chat-row-content": { flex: 1, minWidth: 0 } }}>
      <Box className="chat-row-content">{renderRow(item, openMenu)}</Box>
    </Box>;
  };
  const grouped = new Set(folders.flatMap(folder => folder.memberIds));
  const ungrouped = items.filter(item => !grouped.has(item.id));
  const starred = (item: Item) => starredIds.has(`${resourceKind}:${item.id}`);
  const byId = new Map(items.map(item => [item.id, item]));
  const visibleFolders = sortResourceFolders(folders.filter(folder => folder.memberIds.length &&
    (!filtering || folder.memberIds.some(id => byId.has(id)))), items, sort);
  const folderRow = (folder: ResourceFolder, section: "starred" | "all") => {
    const members = sortResourceFolderMembers(folder, section === "starred" ? starredItems : items, sort);
    const savedExpanded = section === "starred" ? starredExpanded.get(folder.id) ?? initialStarredExpansion(resourceKind, folder) : folder.expanded;
    const expanded = filtering || savedExpanded;
    const active = members.some(item => (item.runningAgentCount ?? 0) > 0);
    const unread = folderUnread?.[folder.id];
    return <Box component="li" key={`${section}:${folder.id}`} {...{[resourceKind === "conversation" ? "data-chat-folder" : "data-branch-folder"]: folder.id}} data-folder-section={section} sx={{ minWidth: 0, mt: .5, mb: 1 }}>
      <Stack direction="row" draggable
        onDragStart={event => { setDraggedFolder(folder.id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData(`${dragType}-folder`, folder.id); }}
        onDragEnd={endDrag}
        onDragOver={event => {
          if (draggedFolder && draggedFolder !== folder.id) {
            event.preventDefault();
            setFolderTarget({ id: folder.id, position: event.clientY < event.currentTarget.getBoundingClientRect().top + event.currentTarget.clientHeight / 2 ? "before" : "after" });
          } else if (dragged) { event.preventDefault(); setTarget({ id: folder.id, zone: "group" }); }
        }}
        onDrop={event => {
          event.preventDefault(); event.stopPropagation();
          if (draggedFolder && draggedFolder !== folder.id) reorderFolder(draggedFolder, folder.id, event.clientY < event.currentTarget.getBoundingClientRect().top + event.currentTarget.clientHeight / 2 ? "before" : "after");
          else if (dragged) move(dragged, folder.id);
          endDrag();
        }}
        onContextMenu={event => { event.preventDefault(); setMenu({ anchor: event.currentTarget, folder }); }}
        sx={{ borderRadius: 1, outline: target?.id === folder.id ? "2px solid" : "none", outlineColor: "info.main",
          ...(folderTarget?.id === folder.id ? { borderTop: folderTarget.position === "before" ? 2 : 0, borderBottom: folderTarget.position === "after" ? 2 : 0, borderColor: "primary.main" } : {}),
          "@media (hover: hover) and (pointer: fine)": { "& .sidebar-secondary": { opacity: 0 }, "&:hover .sidebar-secondary, &:focus-within .sidebar-secondary": { opacity: 1 } } }}>
        <ListItemButton aria-expanded={expanded}
          aria-description={"Folder" + (unread ? ". " + unread.importantCount + " important unread; " + unread.ordinaryCount + " ordinary unread" :
            notificationState ? ". Folder notifications " + notificationState : "")}
          onClick={() => {
            if (section === "starred") {
              const next = !savedExpanded;
              setStarredExpanded(previous => new Map(previous).set(folder.id, next));
              writeBrowserStorage("localStorage", starredExpansionKey(resourceKind, folder.id), String(next));
            } else onChange(folders.map(value => value.id === folder.id ? { ...value, expanded: !folder.expanded } : value));
          }}
          onKeyDown={event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); setMenu({ anchor: event.currentTarget, folder }); } }}
          sx={{ px: .5, py: 0, minWidth: 0, minHeight: { xs: 44, sm: 34 }, gap: .75 }}>
          {expanded ? <KeyboardArrowDownIcon fontSize="small" /> : <KeyboardArrowRightIcon fontSize="small" />}
          <FolderOutlinedIcon fontSize="small" sx={{ color: "info.main" }} />
          <ListItemText primary={folder.name} primaryTypographyProps={{ noWrap: true, fontSize: 12.5, fontWeight: 750, letterSpacing: ".015em" }} sx={{ minWidth: 0 }} />
          {renderFolderStatus ? renderFolderStatus(folder) : active ? <SemanticStatus status="running" /> : null}
          {!renderFolderStatus && !active && !filtering && members.length < folder.memberIds.length ? <Typography component="span" role="img" aria-label="Activity Not Yet Available" variant="caption">?</Typography> : null}
          {unread ? <SidebarNotificationBadge unread={unread} /> : notificationState ?
            <Typography component="span" role="img" aria-label={notificationState === "loading" ? "Folder Notifications Loading" : "Folder Notifications Unavailable"} variant="caption">…</Typography> : null}
          <Typography variant="caption" color="text.secondary">{folder.memberIds.length}</Typography>
        </ListItemButton>
        <IconButton className={folder.starred ? undefined : "sidebar-secondary"} size="small"
          aria-label={`${folder.starred ? "Unstar" : "Star"} Folder ${folder.name}`}
          onClick={() => toggleFolderStar(folder.id)}
          sx={{ width: { xs: 44, sm: 32 }, minWidth: { xs: 44, sm: 32 }, height: { xs: 44, sm: 32 }, minHeight: { xs: 44, sm: 32 }, flexShrink: 0 }}>
          {folder.starred ? <StarRoundedIcon fontSize="small" sx={{ color: starColor }} /> : <StarBorderRoundedIcon fontSize="small" />}
        </IconButton>
      </Stack>
      {expanded ? <List disablePadding sx={{ pl: 1.5, borderLeft: 1, borderColor: "divider", ml: 1.5 }}>
        {members.map(row)}
        {!filtering && members.length < folder.memberIds.length ? <Typography component="li" sx={{ p: 1 }} variant="caption" color="text.secondary">More {resourceLabel.toLocaleLowerCase()} in this folder may appear as you load the list.</Typography> : null}
      </List> : null}
    </Box>;
  };
  const loose = ungrouped.filter(item => !starred(item));
  const allRows = sort === "last_used"
    ? recentResourceRows(visibleFolders, items, loose).map(entry => entry.folder ? folderRow(entry.folder, "all") : row(entry.item!))
    : [...visibleFolders.map(folder => folderRow(folder, "all")), ...loose.map(row)];
  const pickerFolders = bulkMove ? folders.filter(folder => folder.name.toLocaleLowerCase().includes(folderSearch.trim().toLocaleLowerCase())) : destinations;
  const pickerContent = <>
    <TextField id="move-folder-search" autoFocus={!moveAnchor} fullWidth size="small" label="Search Folders" value={folderSearch} onChange={event => setFolderSearch(event.target.value)} sx={{ mt: .5 }} />
    <List sx={{ mt: 1, maxHeight: "min(45dvh, 320px)", overflowY: "auto", overflowX: "hidden" }}>
      {bulkMove && !folderSearch.trim() ? <Box component="li"><ListItemButton onClick={() => moveSelection()} sx={{ minHeight: 44 }}>Remove From Folders</ListItemButton></Box> : null}
      {pickerFolders.map(folder => <Box component="li" key={folder.id}><ListItemButton onClick={() => {
        if (bulkMove) moveSelection(folder.id);
        else if (moving) {
          const kind = resourceKind === "conversation" ? "chat" : "branch";
          const target = `[data-${kind}-folder="${CSS.escape(folder.id)}"]`;
          const row = `[data-${kind}-folder-row="${CSS.escape(moving.id)}"] [data-resource-id]`;
          const restore = () => restoreOverlayFocus(undefined, [
            `${target} ${row}`,
            `${target} > :first-child > [aria-expanded]`,
          ]);
          if (moveAnchor) restoreAfterMenu.current = restore;
          else pickerReturnFocus.current = restore;
          move(moving.id, folder.id);
          closeMenu();
        }
      }} sx={{ minHeight: 44, gap: 1 }}>
        <FolderOutlinedIcon fontSize="small" /><ListItemText primary={folder.name} primaryTypographyProps={{ sx: { overflowWrap: "anywhere" } }} />
      </ListItemButton></Box>)}
      {!pickerFolders.length ? <Typography component="li" color="text.secondary" sx={{ p: 1 }}>{folderSearch.trim() ? "No matching folders." : "No other folders available."}</Typography> : null}
    </List>
  </>;
  return <>
    {children({ openRows: openItems.map(row), starredRows: [...sortResourceFolders(visibleFolders.filter(folder => folder.starred), starredItems, sort).map(folder => folderRow(folder, "starred")), ...starredItems.filter(starred).map(row)], allRows })}
    <Menu open={Boolean(menu)} anchorEl={menu?.anchor} onClose={closeMenu}
      onClickCapture={onSelect ? suppressReleaseClick : undefined} disableEnforceFocus={Boolean(moveAnchor)}
      slotProps={{
        transition:{onExited: () => {
          const restore = restoreAfterMenu.current;
          restoreAfterMenu.current = undefined;
          restore?.();
        }},
        ...((rowActions || onSelect) && menu?.item ? {list:{'aria-label':`Actions for ${menu.item.title}`},paper:{sx:{'& .MuiMenuItem-root':{minHeight:44}}}} : {}),
      }}>
      {menu?.item ? [
        ...(onOpenInNewTab ? [<MenuItem key="open-tab" onClick={() => action(() => onOpenInNewTab(menu.item!))}>Open In New Tab</MenuItem>] : []),
        ...(onRename ? [<MenuItem key="rename" onClick={() => action(() => onRename(menu.item!))}>{renameLabel}</MenuItem>] : []),
        ...(rowActions?.(menu.item).map(entry => <MenuItem key={entry.id} onClick={() => action(() => {
          entry.run();
          if (entry.restoreFocus) {
            // Starring can move the workflow between sidebar sections and replace its opener.
            const {anchor} = menu;
            const id = menu.item!.id;
            const openerAttribute = ["data-resource-menu-trigger", "data-resource-star-trigger", "data-resource-status-trigger"]
              .find(attr => anchor.hasAttribute(attr)) ?? "data-resource-id";
            const sidebar = '[aria-label="Workflows Navigation"]';
            const folder = folderFor(id);
            restoreAfterMenu.current = () => restoreOverlayFocus(anchor, [
              `${sidebar} [${openerAttribute}="${CSS.escape(id)}"]`,
              ...(folder ? [`${sidebar} [data-branch-folder="${CSS.escape(folder.id)}"][data-folder-section=all] [role=button][aria-expanded=false]`] : []),
              `${sidebar} [aria-label="Starred"][aria-expanded="false"]`,
            ]);
          }
        })}>{entry.label}</MenuItem>) ?? []),
        ...(onSelect ? [<MenuItem key="select" onClick={() => action(() => onSelect(menu.item!))}>Select</MenuItem>] : []),
        <MenuItem key="create" onClick={() => action(() => onChange([...remove(menu.item!.id), { id: createClientId(), name: "New folder", expanded: true, memberIds: [menu.item!.id] }]))}>Create Folder</MenuItem>,
        <MenuItem key="move" aria-haspopup="dialog" aria-expanded={Boolean(moving)}
          onMouseEnter={event => { if (!desktopHover) return; stopTimer(); const anchor = event.currentTarget; hoverTimer.current = setTimeout(() => openPicker(anchor), 180); }}
          onMouseLeave={() => { if (desktopHover) leavePicker(); }}
          onKeyDown={event => { if (event.key === "ArrowRight") { event.preventDefault(); openPicker(event.currentTarget, true); } }}
          onClick={event => openPicker(event.currentTarget, true)}>Move To<Box sx={{ flex: 1, minWidth: 24 }} /><KeyboardArrowRightIcon fontSize="small" /></MenuItem>,
        ...(folderFor(menu.item.id) ? [<MenuItem key="remove" onClick={() => action(() => move(menu.item!.id))}>Remove From Folder</MenuItem>] : []),
        ...(onDelete ? [<MenuItem key="delete" sx={{ color: "error.main" }} onClick={() => action(() => onDelete(menu.item!))}>Delete</MenuItem>] : []),
      ] : menu?.folder ? [
        <MenuItem key="rename" onClick={() => action(() => setRenaming(menu.folder))}>Rename Folder</MenuItem>,
        <MenuItem key="ungroup" onClick={() => action(() => onChange(folders.filter(folder => folder.id !== menu.folder!.id)))}>Ungroup {resourceLabel}</MenuItem>,
      ] : null}
    </Menu>
    <Popper open={Boolean(moving && moveAnchor && menu)} anchorEl={moveAnchor} placement="right-start" modifiers={[{ name: "offset", options: { offset: [0, 2] } }, { name: "flip", options: { fallbackPlacements: ["left-start"] } }]} sx={{ zIndex: theme => theme.zIndex.modal + 1 }}>
      <Paper ref={pickerPaper} role="dialog" aria-label="Move To" elevation={8} data-prioritize-escape onMouseEnter={stopTimer} onMouseLeave={leavePicker}
        onKeyDown={event => {
          if (event.key === "Tab") {
            const controls = event.currentTarget.querySelectorAll<HTMLElement>('input, [tabindex="0"]');
            const first = controls[0], last = controls[controls.length - 1];
            if (event.target === (event.shiftKey ? first : last)) {
              event.preventDefault();
              (event.shiftKey ? last : first)?.focus();
            }
          } else if (event.key === "Escape" || (event.key === "ArrowLeft" && !(event.target instanceof HTMLInputElement))) {
            event.preventDefault();
            event.stopPropagation();
            closePicker();
            moveAnchor?.focus();
          }
        }}
        sx={{ p: 1.5, width: 280, maxWidth: "calc(100vw - 32px)" }}>
        {pickerContent}
      </Paper>
    </Popper>
    <Dialog open={Boolean(bulkMove || moving && !moveAnchor)} onClose={closePicker} fullWidth maxWidth="xs" aria-labelledby="move-chat-title"
      data-prioritize-escape disableRestoreFocus={Boolean(moving && !bulkMove)} slotProps={{transition:{onExited:()=>{
        const restore = pickerReturnFocus.current;
        pickerReturnFocus.current = undefined;
        restore?.();
      }}}}>
      <DialogTitle id="move-chat-title">Move To</DialogTitle>
      <DialogContent sx={{ overflow: "hidden" }}>
        {pickerContent}
      </DialogContent>
    </Dialog>
    <TextInputDialog open={Boolean(renaming)} title="Rename Folder" label="Folder Name" initialValue={renaming?.name ?? ""} confirmLabel="Rename"
      onCancel={() => setRenaming(undefined)} onConfirm={name => { if (renaming) onChange(folders.map(folder => folder.id === renaming.id ? { ...folder, name: name.trim().slice(0, 100) || folder.name } : folder)); setRenaming(undefined); }} />
  </>;
}
