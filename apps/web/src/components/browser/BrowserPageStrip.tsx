import CloseIcon from "@mui/icons-material/Close";
import LanguageIcon from "@mui/icons-material/Language";
import AddIcon from "@mui/icons-material/Add";
import { Box, CircularProgress, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import type { BrowserPageDto } from "@ponderosa/core";

export function BrowserPageStrip({
  pages,
  activePageId,
  canManage,
  busy,
  onActivate,
  onClose,
  onNew,
  agentPageId,
  loadingPageId,
  scrollTabs = false,
}: {
  pages: BrowserPageDto[];
  activePageId?: string;
  canManage: boolean;
  busy?: boolean;
  onActivate(pageId: string): void;
  onClose(pageId: string): void;
  onNew?(): void;
  agentPageId?: string;
  loadingPageId?: string;
  scrollTabs?: boolean;
}): JSX.Element | null {
  if (pages.length === 0) return null;
  const windows = new Map<string | undefined, BrowserPageDto[]>();
  for (const page of pages) {
    const tabs = windows.get(page.windowId);
    if (tabs) tabs.push(page);
    else windows.set(page.windowId, [page]);
  }
  const grouped = pages.some(page => page.windowId !== undefined);
  return (
    <Stack direction="row" spacing={0.25} sx={{ minWidth: 0, overflow: "hidden", height: grouped ? 40 : scrollTabs ? 32 : 26, flexShrink: 0 }}>
      <Stack direction="row" spacing={grouped ? 1 : 0} sx={{ flex: 1, minWidth: 0, overflowX: grouped || scrollTabs ? "auto" : "hidden", scrollbarWidth: "thin" }}>
      {[...windows].map(([windowId, tabs], index) => {
        const label = windowId === undefined ? (grouped ? "Other Tabs" : "Browser Pages") : `Window ${index + 1}`;
        return <Stack key={windowId ?? ""} direction="row" spacing={0.25} alignItems="stretch" sx={{ flex: grouped ? "0 0 auto" : 1, minWidth: 0 }}>
          {grouped ? <Typography variant="caption" sx={{ alignSelf: "center", px: .5, whiteSpace: "nowrap" }}>{label}</Typography> : null}
          <Stack direction="row" spacing={0.25} role="tablist" aria-label={label} sx={{ flex: 1, minWidth: 0 }}>
          {tabs.map((page) => {
              const active = activePageId ? page.id === activePageId : page.active;
              const label = page.title?.trim() || (() => {
                try { return page.url ? new URL(page.url).origin : "New page"; }
                catch { return "New page"; }
              })();
              return (
                <Box key={page.id} role="tab" aria-selected={active}
                  title={label} aria-label={label}
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget || busy) return;
                    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onActivate(page.id); }
                    if (event.key === "Delete" && canManage && page.closable) { event.preventDefault(); onClose(page.id); }
                  }}
                  onClick={() => { if (!active && !busy) onActivate(page.id); }}
                  sx={{ flex: "1 1 130px", minWidth: grouped ? 100 : scrollTabs ? 64 : active ? 40 : 0, maxWidth: 130, display: "flex", overflow: "hidden", containerType: "inline-size",
                    alignItems: "center", gap: 0.25, px: 0.25, py: 0, borderRadius: 0.75,
                    "& .tab-icon": { flexShrink: 0, "@container (max-width: 55px)": { display: "none" } },
                    "& .tab-close": { flexShrink: 0, "@container (max-width: 70px)": { display: active ? "inline-flex" : "none" } },
                    bgcolor: active ? "action.selected" : "action.hover", border: 1,
                    borderColor: active ? "primary.main" : "divider",
                    cursor: !active ? "pointer" : "default" }}>
                  {page.loading || loadingPageId === page.id ? <CircularProgress className="tab-icon" size={13} aria-label="Loading Page" /> : <LanguageIcon className="tab-icon" sx={{ fontSize: 14 }} color={active ? "primary" : "disabled"} />}
                  <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontSize: 12 }}>{label}</Typography>
                  {agentPageId === page.id ? <Tooltip title="Agent Is Working In This Tab"><Box aria-label="Agent Working Tab" sx={{ width: 7, height: 7, borderRadius: "50%", bgcolor: "info.main", flexShrink: 0 }} /></Tooltip> : null}
                  {canManage && page.closable ? (
                    <Tooltip title="Close Page"><span className="tab-close">
                      <IconButton size="small" sx={{ p: .25, fontSize: 14 }} aria-label={"Close " + label} disabled={busy}
                        onClick={(event) => { event.stopPropagation(); onClose(page.id); }}>
                        <CloseIcon fontSize="inherit" />
                      </IconButton>
                    </span></Tooltip>
                  ) : null}
                </Box>
              );
          })}
          </Stack>
        </Stack>;
      })}
      </Stack>
      {onNew ? <Tooltip title={canManage ? "New Tab" : "Take Control To Open A Tab"}><span style={{ flexShrink: 0 }}><IconButton size="small" sx={{ p: .5, "& svg": { fontSize: 16 } }} aria-label="New Browser Tab" disabled={!canManage || busy || pages.length >= 30} onClick={onNew}><AddIcon /></IconButton></span></Tooltip> : null}
    </Stack>
  );
}
