import { SidebarTooltip } from "./SidebarTooltip";
import { isUnmodifiedPrimaryClick } from "../nativeNavigation";
import type { ReactNode } from "react";
import { Box, IconButton, ListItemButton, ListItemIcon, ListItemText } from "@mui/material";
import { alpha } from "@mui/material/styles";
import MoreHorizIcon from "@mui/icons-material/MoreHoriz";
import StarRoundedIcon from "@mui/icons-material/StarRounded";
import StarBorderRoundedIcon from "@mui/icons-material/StarBorderRounded";
import { starColor } from "./WorkspaceSidebar.helpers";

/** One row presentation for every sidebar resource; ownership/actions stay with callers. */
export function SidebarResourceRow({ id, href, label, title, detail, subtitle, icon, selected, starred, emphasis, boldWhenStarred = true, nested, multiline, status, onOpen, onStar, onContextAction, onOpenMenu }: {
  id: string; href: string; label: string; title: string; detail?: string; subtitle?: string; icon: ReactNode;
  selected?: boolean; starred: boolean; emphasis?: boolean; boldWhenStarred?: boolean; nested?: boolean; multiline?: boolean; status?: ReactNode;
  onOpen(): void; onStar(): void; onContextAction?(anchor: HTMLElement): void; onOpenMenu?(anchor: HTMLElement): void;
}) {
  const coarseTarget = { "@media (pointer: coarse)": { width: 44, height: 44, minWidth: 44, minHeight: 44 } };
  const control = { width: { xs: 44, sm: 32 }, height: { xs: 44, sm: 32 }, minHeight: { xs: 44, sm: 32 }, minWidth: { xs: 44, sm: 32 }, flexShrink: 0, ...coarseTarget };
  const rowHeight = subtitle ? { xs: 52, sm: 44 } : { xs: 44, sm: 32 };
  return <Box sx={{ display: multiline ? "grid" : "flex", gridTemplateColumns: "minmax(0, 1fr) auto auto", flex: 1, minWidth: 0, alignItems: "center", "@media (hover: hover) and (pointer: fine)": { "& .sidebar-secondary": { opacity: 0 }, "&:hover .sidebar-secondary, &:focus-within .sidebar-secondary": { opacity: 1 } } }}>
    <SidebarTooltip title={detail ? `${title} · ${detail}` : title} placement="right">
      <ListItemButton component="a" href={href} data-resource-id={id} aria-label={label} selected={selected} onClick={event => { if (isUnmodifiedPrimaryClick(event)) { event.preventDefault(); onOpen(); } }}
        onContextMenu={event => { if (onContextAction) { event.preventDefault(); event.stopPropagation(); onContextAction(event.currentTarget); } }}
        onKeyDown={event => { if (onContextAction && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) { event.preventDefault(); event.stopPropagation(); onContextAction(event.currentTarget); } }}
        sx={theme => ({ borderRadius: 1.25, px: 1, py: 0, minWidth: 0, height: rowHeight, minHeight: rowHeight, "@media (pointer: coarse)": { minHeight: subtitle ? 52 : 44, height: subtitle ? 52 : 44 }, ...(multiline ? { gridColumn: 1, gridRow: 1, height: "auto", py: .5, "@media (pointer: coarse)": { minHeight: 44 } } : {}), ...(nested ? {
          bgcolor: alpha(theme.palette.primary.main, .07),
          boxShadow: `inset 2px 0 ${alpha(theme.palette.primary.main, .55)}`,
          "&:hover": { bgcolor: alpha(theme.palette.primary.main, .12) },
          "&.Mui-selected": { bgcolor: alpha(theme.palette.primary.main, .20), "&:hover": { bgcolor: alpha(theme.palette.primary.main, .24) } },
        } : {}) })}>
        <ListItemIcon sx={{ minWidth: 30 }}>{icon}</ListItemIcon>
        <ListItemText primary={title} secondary={subtitle} sx={{ my: 0, mr: 1, minWidth: 0, flex: "1 1 0" }} primaryTypographyProps={{ noWrap: !multiline, ...(multiline ? { sx: { display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere", lineHeight: 1.3 } } : {}), fontSize: 14, fontWeight: emphasis ? 800 : starred && boldWhenStarred ? 750 : 500 }} secondaryTypographyProps={{ noWrap: true, fontSize: 11 }} />
      </ListItemButton>
    </SidebarTooltip>
    {status ? <Box sx={{ display: "flex", alignItems: "center", gap: .5, flexShrink: 0, mx: .5, ...(multiline ? { gridColumn: 1, gridRow: 2, pl: 4, minWidth: 0, pb: .5 } : {}) }}>{status}</Box> : null}
    <IconButton className={starred || selected ? undefined : "sidebar-secondary"} size="small"
      data-resource-star-trigger={onOpenMenu ? id : undefined} aria-label={`${starred ? "Unstar" : "Star"} ${title}`} onClick={onStar} sx={multiline ? { ...control, gridColumn: 2, gridRow: "1 / span 2" } : control}>
      {starred ? <StarRoundedIcon fontSize="small" sx={{ color: starColor }} /> : <StarBorderRoundedIcon fontSize="small" />}
    </IconButton>
    {onOpenMenu && <IconButton size="small" data-resource-menu-trigger={id} aria-label={`Actions for ${title}`} aria-haspopup="menu"
      onClick={event => onOpenMenu(event.currentTarget)} sx={multiline ? { ...control, gridColumn: 3, gridRow: "1 / span 2" } : control}><MoreHorizIcon fontSize="small" /></IconButton>}
  </Box>;
}
