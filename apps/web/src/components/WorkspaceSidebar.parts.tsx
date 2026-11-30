import AddIcon from "@mui/icons-material/Add";
import SearchIcon from "@mui/icons-material/Search";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import KeyboardArrowRightIcon from "@mui/icons-material/KeyboardArrowRight";
import {
  Box,
  Button,
  ButtonBase,
  IconButton,
  InputAdornment,
  List,
  Menu,
  MenuItem,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import type { ProjectSort } from "@ponderosa/core";
import { Children, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useInfiniteScrollSentinel } from "../hooks/useInfiniteScrollSentinel";
import { IconTitle } from "./IconTitle";
import { LoadingState } from "./LoadingState";
import { sidebarSurface } from "./WorkspaceSidebar.helpers";

function SidebarSectionHeading({
  children,
  endAdornment,
  actionLabel,
  onAction,
  titleCase = false,
}: {
  children: ReactNode;
  endAdornment?: ReactNode;
  actionLabel?: string;
  onAction?(): void;
  titleCase?: boolean;
}): JSX.Element {
  return (
    <Stack
      direction="row"
      sx={{
        alignItems: "center",
        pl: 1,
        pr: 0,
        mb: 0.5,
      }}
    >
      <Typography
        variant="subtitle2"
        component="div"
        color="text.secondary"
        noWrap
        sx={{
          minWidth: 0,
          flex: 1,
          fontSize: titleCase ? 13 : 11,
          fontWeight: { xs: 600, sm: 800 },
          letterSpacing: titleCase ? 0 : ".06em",
          textTransform: titleCase ? "none" : "uppercase",
        }}
      >
        {children}
      </Typography>
      {endAdornment}
      {actionLabel && onAction ? (
        <Tooltip title={actionLabel}>
          <IconButton
            size="small"
            aria-label={actionLabel}
            onClick={onAction}
            sx={{ width: 36, height: 36, flex: "0 0 auto" }}
          >
            <AddIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : null}
    </Stack>
  );
}

function SharedSidebarPanel({
  icon,
  title,
  header,
  total,
  searchLabel,
  searchValue,
  onSearchValueChange,
  hideSearch = false,
  topContent,
  starredRows,
  allRows,
  empty,
  collectionFeedback,
  busy = false,
  loadMoreLabel,
  onLoadMore,
  loadingMore = false,
  newLabel,
  newIcon,
  onNew,
  onNewContextMenu,
  newDisabled = false,
  viewAllLabel,
  viewAllIcon,
  onViewAll,
  onViewAllContextMenu,
  sort,
  onSort,
  createLabel,
  onCreate,
  drawer,
  presentation,
  scrollReady = true,
}: {
  presentation?: {scrollTop:number;starsCollapsed:boolean};
  scrollReady?: boolean;
  icon: ReactNode;
  title: string;
  header?: ReactNode;
  total?: number;
  searchLabel: string;
  searchValue: string;
  onSearchValueChange(value: string): void;
  hideSearch?: boolean;
  topContent?: ReactNode;
  starredRows: ReactNode;
  allRows: ReactNode;
  empty?: ReactNode;
  collectionFeedback?: ReactNode;
  busy?: boolean;
  loadMoreLabel?: string;
  onLoadMore?(): void;
  loadingMore?: boolean;
  newLabel?: string;
  newIcon?: ReactNode;
  onNew?(): void;
  onNewContextMenu?(anchor: HTMLElement): void;
  newDisabled?: boolean;
  viewAllLabel?: string;
  viewAllIcon?: ReactNode;
  onViewAll?(): void;
  onViewAllContextMenu?(anchor: HTMLElement): void;
  sort?: ProjectSort;
  onSort?(sort: ProjectSort): void;
  createLabel?: string;
  onCreate?(): void;
  drawer: boolean;
}): JSX.Element {
  const scrollHost=useRef<HTMLDivElement|null>(null),scrollPositions=useRef<Record<string,number>>({});
  useLayoutEffect(()=>{if(scrollHost.current&&scrollReady)scrollHost.current.scrollTop=presentation?.scrollTop??scrollPositions.current[title]??0;},[title,presentation,scrollReady,allRows]);
  const hasStarredRows = Children.count(starredRows) > 0;
  const [collapsedStars, setCollapsedStars] = useState<Record<string, boolean>>({});
  const [sortAnchor, setSortAnchor] = useState<HTMLElement>();
  const starsCollapsed = presentation?.starsCollapsed??Boolean(collapsedStars[title]);
  const sortLabel = sort === "last_used"
    ? "Recent"
    : sort === "alphabetical"
      ? "A–Z"
      : "Custom";
  return (
    <Box
      sx={{
        minHeight: 0,
        minWidth: 0,
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: "auto auto minmax(0, 1fr) auto",
        flex: 1,
        bgcolor: sidebarSurface,
        ...(drawer ? {
          "& .MuiListItemIcon-root": { minWidth: 30 },
          "& .MuiListItemIcon-root .MuiSvgIcon-root": { fontSize: 20 },
          "& .MuiListItemButton-root": { borderRadius: 1.25 },
        } : {}),
        "@media (max-width: 599.95px)": {
          "& .MuiListItemText-secondary": { fontSize: "0.75rem" },
        },
      }}
    >
      {header ?? (
        <Stack
          direction="row"
          sx={{
            alignItems: "baseline",
            pl: 2.25,
            pr: drawer ? 7 : 2.25,
            pt: 2,
            pb: 1.25,
          }}
        >
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <IconTitle icon={icon} title={title} />
          </Box>
          {total == null ? null : <Typography variant="caption" color="text.secondary">
            {total} total
          </Typography>}
        </Stack>
      )}
      {hideSearch ? <Box /> : <Box sx={{ px: drawer ? 1.5 : 1.75, pb: drawer ? 0.75 : 1.5 }}>
        <TextField
          fullWidth
          size="small"
          value={searchValue}
          onChange={event => onSearchValueChange(event.target.value)}
          placeholder={searchLabel}
          sx={{ "@media (max-width: 599.95px)": { "& input": { fontSize: "1rem" } }, ...(drawer ? { "& .MuiInputBase-root": { minHeight: 44 }, "& .MuiSvgIcon-root": { fontSize: 20 } } : {}) }}
          inputProps={{ "aria-label": searchLabel }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon />
              </InputAdornment>
            ),
          }}
        />
      </Box>}
      <Box
        ref={scrollHost}
        onScroll={event=>{if(!scrollReady||!event.currentTarget.getClientRects().length)return;scrollPositions.current[title]=event.currentTarget.scrollTop;if(presentation)presentation.scrollTop=event.currentTarget.scrollTop;}}
        aria-busy={busy}
        className="ponderosa-scroll"
        sx={{
          minHeight: 0,
          minWidth: 0,
          overflowX: "hidden",
          overflowY: "auto",
          px: 1.25,
          pb: 3,
          scrollPaddingBlockEnd: 24,
        }}
      >
        {topContent}
        {hasStarredRows ? (
          <Box component="section" sx={{ mb: drawer ? 1 : 2 }}>
            <ButtonBase aria-label="Starred" aria-expanded={!starsCollapsed} onClick={() => {if(presentation)presentation.starsCollapsed=!starsCollapsed;setCollapsedStars(current=>({...current,[title]:!starsCollapsed}));}}
              sx={{ width: "100%", justifyContent: "flex-start", minHeight: drawer ? 36 : 28, px: .5, gap: .5, color: "text.secondary", borderRadius: 1 }}>
              {starsCollapsed ? <KeyboardArrowRightIcon sx={{ fontSize: 16 }} /> : <KeyboardArrowDownIcon sx={{ fontSize: 16 }} />}
              <Typography sx={{ fontSize: "0.6875rem", fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase" }}>Starred</Typography>
            </ButtonBase>
            {!starsCollapsed ? <List disablePadding>{starredRows}</List> : null}
          </Box>
        ) : null}
        <Box component="section">
          <SidebarSectionHeading
            titleCase={title !== "Home"}
            endAdornment={sort && onSort ? <>
              <ButtonBase
                aria-label={`Sort ${title}: ${sortLabel}`}
                aria-haspopup="menu"
                aria-expanded={Boolean(sortAnchor)}
                onClick={event => setSortAnchor(event.currentTarget)}
                sx={{
                  minWidth: 0,
                  minHeight: drawer ? 44 : 28,
                  gap: 0.15,
                  px: 0.65,
                  mr: -1.5,
                  borderRadius: 1,
                  color: "text.secondary",
                  "&:hover": { bgcolor: "action.hover", color: "text.primary" },
                }}
              >
                <Typography component="span" noWrap sx={{ fontSize: "0.75rem", fontWeight: 600 }}>
                  {sortLabel}
                </Typography>
                <KeyboardArrowDownIcon sx={{ fontSize: 16 }} />
              </ButtonBase>
              <Menu
                anchorEl={sortAnchor}
                open={Boolean(sortAnchor)}
                onClose={() => setSortAnchor(undefined)}
                anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
                transformOrigin={{ vertical: "top", horizontal: "right" }}
              >
                {([
                  ["last_used", "Recent"],
                  ["alphabetical", "A–Z"],
                  ["custom", "Custom"],
                ] as const).map(([value, label]) => (
                  <MenuItem
                    key={value}
                    selected={sort === value}
                    onClick={() => {
                      onSort(value);
                      setSortAnchor(undefined);
                    }}
                  >
                    {label}
                  </MenuItem>
                ))}
              </Menu>
            </> : undefined}
            actionLabel={createLabel}
            onAction={onCreate}
          >
            {title === "Home" ? "Recents" : `All ${title}`}
          </SidebarSectionHeading>
          <List disablePadding>{allRows}</List>
        </Box>
        {empty}
        {collectionFeedback}
        {loadMoreLabel && onLoadMore ? (
          <SidebarPagination
            title={title}
            label={loadMoreLabel}
            loading={loadingMore}
            onLoadMore={onLoadMore}
          />
        ) : null}
      </Box>
      {(newLabel && onNew) || (viewAllLabel && onViewAll) ? <Box
        data-sidebar-footer
        sx={{
          p: drawer ? 0 : 1.75,
          pb: drawer ? "env(safe-area-inset-bottom, 0px)" : 1.75,
          ...(drawer ? { "& .MuiButton-root": { minHeight: 44, py: 0.5, px: 2, fontSize: "0.8125rem", borderRadius: 0 }, "& .MuiButton-startIcon > *": { fontSize: 18 } } : {}),
          borderTop: 2,
          borderColor: "divider",
          bgcolor: sidebarSurface,
          position: "relative",
          zIndex: 1,
        }}
      >
        {newLabel && onNew ? (
          <Button variant="text"
            fullWidth
            color="inherit"
            startIcon={newIcon ?? <AddIcon />}
            onClick={onNew}
            onContextMenu={event => {
              if (!onNewContextMenu) return;
              event.preventDefault();
              onNewContextMenu(event.currentTarget);
            }}
            disabled={newDisabled}
            sx={{
              justifyContent: "flex-start",
              color: "text.secondary",
              "@media (max-width: 599.95px)": { fontSize: "0.875rem", fontWeight: 600 },
            }}
          >
            {newLabel}
          </Button>
        ) : null}
        {viewAllLabel && onViewAll ? (
          <Button color="inherit" variant="text"
            fullWidth
            startIcon={viewAllIcon}
            onClick={onViewAll}
            onContextMenu={event => {
              if (!onViewAllContextMenu) return;
              event.preventDefault();
              onViewAllContextMenu(event.currentTarget);
            }}
            sx={{
              justifyContent: "flex-start",
              color: "text.secondary",
              "@media (max-width: 599.95px)": { fontSize: "0.875rem", fontWeight: 600 },
            }}
          >
            {viewAllLabel}
          </Button>
        ) : null}
      </Box> : null}
    </Box>
  );
}

function SidebarPagination({
  title,
  label,
  loading,
  onLoadMore,
}: {
  title: string;
  label: string;
  loading: boolean;
  onLoadMore(): void;
}): JSX.Element {
  const sentinelRef = useInfiniteScrollSentinel({
    enabled: true,
    loading,
    onLoadMore,
  });
  return (
    <Stack ref={sentinelRef} spacing={0.5} sx={{ mt: 1 }}>
      {loading ? <LoadingState resource={title} variant="inline" /> : null}
      <Button variant="text"
        fullWidth
        color="inherit"
        disabled={loading}
        onClick={onLoadMore}
        sx={{ color: "text.secondary" }}
      >
        {label}
      </Button>
    </Stack>
  );
}


export { SharedSidebarPanel, SidebarSectionHeading };
