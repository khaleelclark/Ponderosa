import ViewCarouselOutlinedIcon from "@mui/icons-material/ViewCarouselOutlined";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import KeyboardArrowUpIcon from "@mui/icons-material/KeyboardArrowUp";
import {
  Box,
  IconButton,
  Stack,
  Menu,
  MenuItem,
  ListItemIcon,
  Tab,
  type TabProps,
  Tabs,
  Tooltip,
  Typography,
  useMediaQuery,
} from "@mui/material";
import {
  forwardRef,
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { IconTitle } from "./IconTitle";
import { ponderosaLayoutTokens as layout, workspaceHeaderSurfaceSx } from "../theme";
import { MobileNavigationButton } from "./MobileNavigationContext";
import { PrimaryHeaderActionsOutlet } from "./PrimaryHeaderActions";

type WorkspaceTabItem<T extends string> = { value: T; label: string; shortLabel?: string; icon?: ReactElement; disabled?: boolean; description?: string };

const WORKSPACE_HEADER_COLLAPSED_KEY = "ponderosa.workspace-header.collapsed.v1";
const workspaceHeaderListeners = new Set<() => void>();
let memoryHeaderCollapsed = false;

function readHeaderCollapsed(): boolean {
  try {
    if (typeof window === "undefined") return memoryHeaderCollapsed;
    const stored = window.localStorage.getItem(WORKSPACE_HEADER_COLLAPSED_KEY);
    return stored === null ? memoryHeaderCollapsed : stored === "true";
  } catch {
    return memoryHeaderCollapsed;
  }
}

function subscribeHeaderCollapsed(listener: () => void): () => void {
  workspaceHeaderListeners.add(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== WORKSPACE_HEADER_COLLAPSED_KEY) return;
    memoryHeaderCollapsed = event.newValue === "true";
    listener();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    workspaceHeaderListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

function writeHeaderCollapsed(collapsed: boolean): void {
  memoryHeaderCollapsed = collapsed;
  try {
    window.localStorage.setItem(
      WORKSPACE_HEADER_COLLAPSED_KEY,
      String(collapsed),
    );
  } catch {
    // The in-memory preference keeps controls usable without device storage.
  }
  workspaceHeaderListeners.forEach(listener => listener());
}

export function useWorkspaceHeaderCollapse(): {
  collapsed: boolean;
  toggleCollapsed(): void;
} {
  const mobile = useMediaQuery("(max-width: 899.95px)");
  const [mobileCollapsed, setMobileCollapsed] = useState(true);
  const collapsed = useSyncExternalStore(
    subscribeHeaderCollapsed,
    readHeaderCollapsed,
    () => false,
  );
  return {
    collapsed: mobile ? mobileCollapsed : collapsed,
    toggleCollapsed: () => mobile
      ? setMobileCollapsed(value => !value)
      : writeHeaderCollapsed(!collapsed),
  };
}

export interface TabbedWorkspaceFrameProps<T extends string> {
  icon: ReactElement;
  title: string;
  titleControl?: ReactNode;
  context?: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  /** Reuse the persistent usage owner through an owner-specific action menu. */
  primaryActions?: ReactNode;
  actionRow?: ReactNode;
  /** A collapsed owner may reuse shared controls through its own action menu. */
  collapsedActions?: ReactNode;
  /** Keep owner status beside identity, ahead of shared usage controls. */
  statusBeforePrimaryActions?: boolean;
  tabs: {
    idPrefix?: string;
    activeLabel?: string;
    value: T | false;
    items: readonly WorkspaceTabItem<T>[];
    onChange(value: T): void;
    label: string;
  };
}

type TabDensity = "full" | "short" | "icon";

const touch = "@media (max-width: 899.95px), (pointer: coarse)";
const tabIconSize = 20;
const labeledTabSx = {
  typography: "button",
  px: 1.5,
  gap: .5,
  whiteSpace: "nowrap",
  fontSize: ".8125rem",
} as const;
const shortTabSx = { px: 1.25, gap: .375 } as const;

function workspaceTabLabel(item: WorkspaceTabItem<string>, density: TabDensity) {
  return density === "short" ? item.shortLabel ?? item.label : item.label;
}
const headerControl = {
  width: layout.iconControlSize,
  height: layout.iconControlSize,
  [touch]: { width: layout.touchTarget, height: layout.touchTarget },
};

// MUI Tabs needs to clone its selection and keyboard props onto the Tab.
const WorkspaceTab = forwardRef<HTMLDivElement, TabProps>(function WorkspaceTab(props, ref) {
  const tab = <Tab {...props} ref={ref} />;
  return props.disabled ? tab : <Tooltip title={props["aria-label"]} disableInteractive>{tab}</Tooltip>;
});

export function WorkspaceTabBar<T extends string>({ value, items, onChange, label, idPrefix, density }: TabbedWorkspaceFrameProps<T>["tabs"] & { density: TabDensity }): JSX.Element {
  return (
    <Tabs
      aria-label={label}
      value={value}
      onChange={(_, next: T) => onChange(next)}
      variant="scrollable"
      scrollButtons={false}
      sx={{
        minHeight: layout.controlHeight,
        flexShrink: 0,
        [touch]: { minHeight: layout.touchTarget },
        "& .MuiTabs-indicator": { bgcolor: "secondary.main" },
      }}
    >
      {items.map(item => <WorkspaceTab
        key={item.value}
        id={idPrefix ? `${idPrefix}-${item.value}-tab` : undefined}
        aria-controls={idPrefix ? `${idPrefix}-${item.value}-panel` : undefined}
        value={item.value}
        disabled={item.disabled}
        icon={item.icon}
        iconPosition="start"
        label={density === "icon" ? undefined : workspaceTabLabel(item, density)}
        aria-label={item.label}
        aria-description={item.description}
        sx={{
          minHeight: layout.controlHeight,
          minWidth: layout.controlHeight,
          [touch]: { minHeight: layout.touchTarget, minWidth: layout.touchTarget },
          ...labeledTabSx,
          ...(density === "short" ? shortTabSx : density === "icon" ? { px: 0 } : {}),
          py: .25,
          "& .MuiTab-icon": { m: 0, width: tabIconSize, height: tabIconSize,
            "& > svg": { width: tabIconSize, height: tabIconSize },
          },
        }}
      />)}
    </Tabs>
  );
}

function WorkspaceTabPicker<T extends string>({ value, items, onChange, label, activeLabel }: TabbedWorkspaceFrameProps<T>["tabs"]): JSX.Element {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const active = items.find(item => item.value === value);
  const name = `${label}: ${activeLabel ?? active?.label ?? "Choose view"}`;
  return <>
    <Tooltip title={name} disableInteractive>
      <IconButton aria-label={name} aria-haspopup="menu" aria-controls={anchor ? id : undefined}
        aria-expanded={Boolean(anchor)} onClick={event => setAnchor(event.currentTarget)}
        sx={{ ...headerControl, bgcolor: "action.selected", color: "secondary.main" }}>
        {active?.icon ?? <ViewCarouselOutlinedIcon fontSize="small" />}
      </IconButton>
    </Tooltip>
    <Menu id={id} open={Boolean(anchor)} anchorEl={anchor} onClose={() => setAnchor(null)}
      slotProps={{ list: { "aria-label": label } }}>
      {items.map(item => <MenuItem key={item.value} selected={item.value === value} aria-current={item.value === value ? "page" : undefined} disabled={item.disabled}
        onClick={() => { setAnchor(null); onChange(item.value); }}>
        {item.icon && <ListItemIcon>{item.icon}</ListItemIcon>}
        {item.label}
      </MenuItem>)}
    </Menu>
  </>;
}

export function CompactWorkspaceHeader({
  icon,
  title,
  titleControl,
  context,
  action,
  hideIcon = false,
  status,
  primaryActions,
  actionRow,
}: {
  icon: ReactElement;
  title: string;
  titleControl?: ReactNode;
  context?: ReactNode;
  action?: ReactNode;
  hideIcon?: boolean;
  status?: ReactNode;
  primaryActions?: ReactNode;
  actionRow?: ReactNode;
}): JSX.Element {
  const primary = primaryActions === undefined ? <PrimaryHeaderActionsOutlet /> : primaryActions;
  return (
    <Box
      data-workspace-header
      sx={theme => ({
        ...workspaceHeaderSurfaceSx(theme),
        minWidth: 0,
        containerType: "inline-size",
        borderBottom: 1,
        borderColor: "divider",
      })}
    >
      <Stack
        direction="row"
        spacing={1}
        sx={{
          minHeight: { xs: 44, sm: 40 },
          px: { xs: 1, sm: 1.5 },
          alignItems: "center",
          minWidth: 0,
          ...(status ? {"@container (max-width: 27.5rem)":{flexWrap:"wrap",justifyContent:"flex-end",rowGap:0}} : {}),
        }}
      >
        <MobileNavigationButton />
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1,
            minWidth: 0,
            flexGrow: 1,
            ...(status ? {"@container (max-width: 27.5rem)":{flexBasis:"calc(100% - 52px)"}} : {}),
          }}
        >
          <Box
            sx={{
              color: "text.secondary",
              display: hideIcon ? "none" : "flex",
              flexShrink: 0,
            }}
          >
            {icon}
          </Box>
          {titleControl ?? <Typography
            variant="body2"
            component="h1"
            title={title}
            fontWeight={700}
            noWrap
            sx={{ minWidth: 0, flexShrink: 1 }}
          >
            {title}
          </Typography>}
          {status}
          {context ? (
            <Typography
              variant="caption"
              color="text.secondary"
              noWrap
              sx={{ flexShrink: 0, "@container (max-width: 640px)": { display: "none" } }}
            >
              · {context}
            </Typography>
          ) : null}
        </Box>
        {primary}
        {action}
      </Stack>
      {actionRow}
    </Box>
  );
}

/** Chat, Agent and Workflow share the same responsive identity and navigation. */
export function TabbedWorkspaceFrame<T extends string>({
  icon, title, titleControl, context, meta, status, actions, primaryActions,
  actionRow, collapsedActions, statusBeforePrimaryActions = false, tabs,
}: TabbedWorkspaceFrameProps<T>): JSX.Element {
  const { collapsed, toggleCollapsed } = useWorkspaceHeaderCollapse();
  const mobile = useMediaQuery("(max-width: 899.95px)");
  const touchTargets = useMediaQuery("(max-width: 899.95px), (pointer: coarse)");
  const row = useRef<HTMLDivElement>(null);
  const identity = useRef<HTMLDivElement>(null);
  const trailing = useRef<HTMLDivElement>(null);
  const navigation = useRef<HTMLSpanElement>(null);
  const fullTabs = useRef<HTMLDivElement>(null);
  const shortTabs = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ density: "icon" as TabDensity, icons: false, divider: false });
  const targetSize = touchTargets ? layout.touchTarget : layout.controlHeight;
  const iconWidth = tabs.items.length * targetSize;
  useLayoutEffect(() => {
    const container = row.current, titleBox = identity.current;
    const controls = trailing.current, leading = navigation.current;
    const full = fullTabs.current, short = shortTabs.current;
    if (!container || !titleBox || !controls || !leading || !full || !short) return;
    const measure = () => {
      const style = getComputedStyle(container);
      const em = parseFloat(style.fontSize);
      const chrome = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 3 * parseFloat(style.columnGap);
      const available = container.clientWidth - chrome - controls.getBoundingClientRect().width - leading.offsetWidth;
      const heading = titleBox.querySelector("h1");
      const titleWidth = (heading?.scrollWidth ?? titleBox.scrollWidth) + (mobile || collapsed ? 0 : 28);
      const reserve = (minimum: number, maximum: number) => Math.min(maximum * em, Math.max(minimum * em, titleWidth));
      // Budget against the same typography and padding the actual tabs use.
      const fullWidth = full.getBoundingClientRect().width + reserve(6, 13);
      const shortWidth = short.getBoundingClientRect().width + reserve(5, 7);
      const density = mobile ? "icon"
        : available >= fullWidth ? "full"
        : available >= shortWidth ? "short"
        : "icon";
      const icons = available >= iconWidth + reserve(mobile ? 4 : 6, mobile ? 5 : 8);
      // Budget the rule and its margins only after choosing a labeled mode.
      const divider = density !== "icon" && available >= (density === "full" ? fullWidth : shortWidth) + 15;
      setFit(previous => previous.density === density && previous.icons === icons && previous.divider === divider
        ? previous : { density, icons, divider });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    [container, titleBox, controls, leading, full, short].forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [collapsed, iconWidth, mobile]);

  const density = fit.density;
  const band = !collapsed && (mobile || (density === "icon" && !fit.icons));
  const picker = collapsed && density === "icon" && !fit.icons;
  const hasAlternateControls = collapsed && collapsedActions !== undefined;
  const toggleLabel = collapsed ? "Expand Workspace Header" : "Collapse Workspace Header";

  return (
    <Box data-workspace-header sx={theme => ({
      ...workspaceHeaderSurfaceSx(theme),
      minWidth: 0,
      position: "relative",
      containerType: "inline-size",
      borderBottom: 1,
      borderColor: "divider",
      fontSize: "1rem",
    })}>
      <Box aria-hidden sx={{ position: "absolute", top: 0, left: 0, width: 0, height: 0, overflow: "hidden", visibility: "hidden" }}>
        {(["full", "short"] as const).map(mode => <Box key={mode} ref={mode === "full" ? fullTabs : shortTabs}
          sx={{ display: "flex", width: "max-content" }}>
          {tabs.items.map(item => <Box key={item.value} sx={{
            ...labeledTabSx, ...(mode === "short" ? shortTabSx : {}),
            display: "flex", alignItems: "center", justifyContent: "center", minWidth: targetSize,
          }}>
            {item.icon && <Box sx={{ width: tabIconSize }} />}
            {workspaceTabLabel(item, mode)}
          </Box>)}
        </Box>)}
      </Box>
      <Box ref={row} sx={{
        display: "grid",
        gridTemplateColumns: band ? "auto minmax(0, 1fr) auto" : "auto minmax(0, 1fr) max-content auto",
        gridTemplateAreas: band ? '"nav identity actions" "tabs tabs tabs"' : '"nav identity tabs actions"',
        alignItems: "center",
        columnGap: { xs: .25, md: .75 },
        minHeight: layout.workspaceHeaderHeight,
        // Keep the center of the hamburger clear of the drawer edge gesture.
        px: { xs: 1.25, md: 1.5 },
      }}>
        <Box ref={navigation} component="span" sx={{ gridArea: "nav", display: "flex" }}>
          <MobileNavigationButton />
        </Box>
        <Box ref={identity} sx={{ gridArea: "identity", minWidth: 0, display: "flex", alignItems: "center", gap: .75 }}>
          <Box sx={{ minWidth: 0, ...(titleControl === undefined ? {
            "@container (max-width: 52rem)": {
              "& > .MuiStack-root > [aria-hidden='true']": { display: "none" },
              "& > .MuiStack-root > h1": { ml: 0, fontSize: ".9375rem" },
            },
          } : {}) }}>
            {titleControl ?? (mobile || collapsed
              ? <Typography component="h1" variant="body2" fontWeight={750} noWrap title={title}>{title}</Typography>
              : <IconTitle icon={icon} title={title} component="h1" />)}
            {!collapsed && context && <Box sx={{ minWidth: 0, overflow: "hidden" }}>{context}</Box>}
          </Box>
          {statusBeforePrimaryActions && status}
        </Box>
        <Box data-tab-density={picker ? "picker" : density} sx={{
          gridArea: "tabs", display: "flex", alignItems: "center", minWidth: 0, justifySelf: band ? "stretch" : "start",
          ...(band ? {
            display: "flex", alignItems: "center", justifyContent: mobile ? "space-between" : "flex-end", gap: .5,
            borderTop: "1px solid", borderColor: "divider", gridColumn: "1 / -1",
          } : {}),
        }}>
          {picker ? <WorkspaceTabPicker {...tabs} /> : <WorkspaceTabBar {...tabs} density={density} />}
          {!band && fit.divider && <Box aria-hidden data-workspace-tabs-divider sx={{
            flex: "0 0 1px", alignSelf: "center", height: 20, bgcolor: "divider", ml: 1.25, mr: .5,
          }} />}
          {mobile && band && meta && <Box sx={{ flex: "0 1 auto", minWidth: 0, pr: .5 }}>{meta}</Box>}
        </Box>
        <Stack ref={trailing} direction="row" spacing={.25} sx={{
          gridArea: "actions", justifySelf: "end", alignItems: "center",
        }}>
          {hasAlternateControls ? collapsedActions : <>
            {!statusBeforePrimaryActions && status}
            {!collapsed && !mobile && meta}
            {primaryActions === undefined ? <PrimaryHeaderActionsOutlet /> : primaryActions}
            {actions}
          </>}
          <Tooltip title={toggleLabel} disableInteractive>
            <IconButton size="small" aria-label={toggleLabel} aria-expanded={!collapsed} onClick={event => {
              event.currentTarget.focus();
              toggleCollapsed();
            }} sx={headerControl}>
              {collapsed ? <KeyboardArrowDownIcon /> : <KeyboardArrowUpIcon />}
            </IconButton>
          </Tooltip>
        </Stack>
      </Box>
      {!collapsed && actionRow}
    </Box>
  );
}
