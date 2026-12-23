import ViewCarouselOutlinedIcon from "@mui/icons-material/ViewCarouselOutlined";
import {
  Box,
  Button,
  Stack,
  Menu,
  MenuItem,
  ListItemIcon,
  ListItemText,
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
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { IconTitle } from "./IconTitle";
import { ponderosaLayoutTokens as layout, workspaceHeaderSurfaceSx } from "../theme";
import { MobileNavigationButton } from "./MobileNavigationContext";
import { PrimaryHeaderActionsOutlet } from "./PrimaryHeaderActions";

type WorkspaceTabItem<T extends string> = { value: T; label: string; shortLabel?: string; icon?: ReactElement; disabled?: boolean; description?: string };

export interface TabbedWorkspaceFrameProps<T extends string> {
  icon: ReactElement;
  title: string;
  titleControl?: ReactNode;
  identityStatus?: ReactNode;
  context?: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  /** Reuse the persistent usage owner through an owner-specific action menu. */
  primaryActions?: ReactNode;
  /** Fold secondary controls into the owner menu when header space is limited. */
  compactActions?: ReactNode;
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

function WorkspaceTabPicker<T extends string>({ value, items, onChange, label, activeLabel, idPrefix }: TabbedWorkspaceFrameProps<T>["tabs"]): JSX.Element {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const active = items.find(item => item.value === value);
  const name = `${label}: ${activeLabel ?? active?.label ?? "Choose view"}`;
  return <>
    <Button id={idPrefix ? `${idPrefix}-view-picker` : undefined} aria-label={name} aria-description={active?.description} aria-haspopup="menu" aria-controls={anchor ? id : undefined}
      aria-expanded={Boolean(anchor)} onClick={event => setAnchor(event.currentTarget)}
      startIcon={active?.icon ?? <ViewCarouselOutlinedIcon fontSize="small" />}
      sx={{ minHeight: layout.controlHeight, [touch]: { minHeight: layout.touchTarget },
        px: 1, whiteSpace: "nowrap", bgcolor: "action.selected", color: "secondary.main" }}>
      Views
    </Button>
    <Menu id={id} open={Boolean(anchor)} anchorEl={anchor} onClose={() => setAnchor(null)}
      slotProps={{ list: { "aria-label": label, sx: { [touch]: { "& .MuiMenuItem-root": { minHeight: layout.touchTarget } } } } }}>
      {items.map(item => <MenuItem key={item.value} aria-label={item.label} aria-description={item.description} selected={item.value === value} aria-current={item.value === value ? "page" : undefined} disabled={item.disabled}
        onClick={() => { setAnchor(null); onChange(item.value); }}>
        {item.icon && <ListItemIcon>{item.icon}</ListItemIcon>}
        {item.description ? <ListItemText primary={item.label} secondary={item.description}/> : item.label}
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
  icon, title, titleControl, identityStatus, context, meta, status, actions, primaryActions,
  compactActions, tabs,
}: TabbedWorkspaceFrameProps<T>): JSX.Element {
  const mobile = useMediaQuery("(max-width: 899.95px)");
  const touchTargets = useMediaQuery("(max-width: 899.95px), (pointer: coarse)");
  const row = useRef<HTMLDivElement>(null);
  const identity = useRef<HTMLDivElement>(null);
  const trailing = useRef<HTMLDivElement>(null);
  const navigation = useRef<HTMLSpanElement>(null);
  const fullTabs = useRef<HTMLDivElement>(null);
  const shortTabs = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState({ density: "icon" as TabDensity, icons: false, divider: false, compact: mobile });
  const compact = compactActions !== undefined && fit.compact;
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
      const titleWidth = (heading?.scrollWidth ?? titleBox.scrollWidth) + (mobile ? 0 : 28);
      const reserve = (minimum: number, maximum: number) => Math.min(maximum * em, Math.max(minimum * em, titleWidth));
      // Budget against the same typography and padding the actual tabs use.
      const fullWidth = full.getBoundingClientRect().width + reserve(6, 13);
      const shortWidth = short.getBoundingClientRect().width + reserve(5, 7);
      const density = mobile ? "icon"
        : available >= fullWidth ? "full"
        : available >= shortWidth ? "short"
        : "icon";
      const icons = available >= iconWidth + reserve(mobile ? 4 : 6, mobile ? 5 : 8);
      const divider = !mobile && available >= (
        density === "full" ? fullWidth : density === "short" ? shortWidth : iconWidth + reserve(6, 8)
      ) + 15;
      const compact = container.clientWidth < 40 * em;
      setFit(previous => previous.density === density && previous.icons === icons &&
        previous.divider === divider && previous.compact === compact ? previous : { density, icons, divider, compact });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    [container, titleBox, controls, leading, full, short].forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [compact, iconWidth, mobile, tabs.value, title]);

  const density = fit.density;
  const picker = tabs.value === false || (density === "icon" && !fit.icons);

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
        gridTemplateColumns: "auto minmax(0, 1fr) max-content auto",
        gridTemplateAreas: '"nav identity tabs actions"',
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
            {titleControl ?? (mobile
              ? <Typography component="h1" variant="body2" fontWeight={750} noWrap title={title}>{title}</Typography>
              : <IconTitle icon={icon} title={title} component="h1" />)}
          </Box>
          {identityStatus}
          {!compact && context && <Box sx={{ minWidth: 0, overflow: "hidden", flex: "0 2 auto" }}>{context}</Box>}
        </Box>
        <Box data-tab-density={picker ? "picker" : density} sx={{
          gridArea: "tabs", display: "flex", alignItems: "center", minWidth: 0,
        }}>
          {picker ? <WorkspaceTabPicker {...tabs} /> : <WorkspaceTabBar {...tabs} density={density} />}
          {!picker && fit.divider && <Box aria-hidden data-workspace-tabs-divider sx={{
            flex: "0 0 1px", alignSelf: "center", height: 20, bgcolor: "divider", ml: 1.25, mr: .5,
          }} />}
        </Box>
        <Stack ref={trailing} data-workspace-header-actions direction="row" spacing={.25} sx={{
          gridArea: "actions", justifySelf: "end", alignItems: "center",
          [touch]: { "& .MuiIconButton-root": { minWidth: layout.touchTarget, minHeight: layout.touchTarget } },
        }}>
          {status}
          {compact ? compactActions : <>
            {meta}
            {primaryActions === undefined ? <PrimaryHeaderActionsOutlet /> : primaryActions}
            {actions}
          </>}
        </Stack>
      </Box>
    </Box>
  );
}
