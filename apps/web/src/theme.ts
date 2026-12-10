import { alpha, createTheme, getContrastRatio } from "@mui/material/styles";
import type { Theme } from "@mui/material/styles";
import { WORKSPACE_SIDEBAR_DEFAULT_WIDTH } from "./workspaceSidebarState";
import { readBrowserStorage } from "./browserStorage";

import {COLOR_MODE_STORAGE_KEY, THEME_BACKGROUNDS, resolveColorMode, type ColorMode} from "./browserTheme";
export {COLOR_MODE_STORAGE_KEY, type ColorMode} from "./browserTheme";

declare module "@mui/material/Button" {
  interface ButtonPropsVariantOverrides {
    soft: true;
  }
}

const ponderosaFocusIndicator = {
  light: "#123126",
  dark: "#9ED4AA",
} as const;

/** Shared geometry for navigation and collection surfaces. */
export const ponderosaLayoutTokens = {
  sidebarRailWidth: 64,
  sidebarPanelWidth: WORKSPACE_SIDEBAR_DEFAULT_WIDTH,
  workspaceHeaderHeight: 50,
  iconControlSize: 32,
  controlHeight: 36,
  primaryControlHeight: 40,
  controlRadius: 8,
  contentMaxWidth: 1320,
  compactControlHeight: 40,
  touchTarget: 44,
  collectionRowRadius: 12,
  panelRadius: 12,
} as const;

/** Shared translucent workspace chrome with an opaque CSS fallback. */
export function workspaceHeaderSurfaceSx(
  theme: Theme,
) {
  return {
    backgroundColor: theme.palette.background.default,
    "@supports (background-color: rgb(0 0 0 / 50%))": {
      backgroundColor: alpha(
        theme.palette.background.default,
        theme.palette.mode === "dark" ? 0.94 : 0.92,
      ),
    },
  };
}

const ponderosaColorTokens = {
  light: {
    background: THEME_BACKGROUNDS.light,
    rail: "#17221E",
    topbar: "#1D2A26",
    railBorder: "#354542",
    railForeground: "#B2BBB4",
    railForegroundActive: "#7CBF8A",
    sidebar: "#E5ECE8",
    surface: "#F1F5F2",
    surfaceSecondary: "#E8EFEB",
    inputSurface: "#FFFFFF",
    delegatedSurface: "#DFE9E3",
    delegatedHover: "#D2E0D8",
    elevated: "#FFFFFF",
    hover: "#E2EAE5",
    selected: "#D5E3DB",
    border: "#C6D1CB",
    textPrimary: "#10231C",
    textSecondary: "#455B51",
    textMuted: "#66796F",
    brand: "#123126",
    brandHover: "#1B4536",
    accent: "#47785D",
    highlight: "#5E9B6B",
    activityLabel: "#47785D",
    star: "#987400",
    userMessage: "#EFF0EB",
  },
  dark: {
    background: THEME_BACKGROUNDS.dark,
    rail: "#151A18",
    topbar: "#181D1B",
    railBorder: "#343B38",
    railForeground: "#B5BCB8",
    railForegroundActive: "#7CBF8A",
    sidebar: "#171C1A",
    surface: "#1C211F",
    surfaceSecondary: "#222725",
    inputSurface: "#1C211F",
    delegatedSurface: "#26302B",
    delegatedHover: "#303D36",
    elevated: "#292E2C",
    hover: "#303633",
    selected: "#263A30",
    border: "#383F3C",
    textPrimary: "#E7E9E6",
    textSecondary: "#B4BAB6",
    textMuted: "#818A85",
    brand: "#315C48",
    brandHover: "#416F58",
    accent: "#4D8065",
    highlight: "#7CBF8A",
    activityLabel: "#68A97C",
    star: "#BFA34A",
    userMessage: "#27332F",
  },
} as const;

/** Shared conversation colors for the workspace and embedded Assistant/Output roots. */
export function ponderosaSurfaceVariables(mode: ColorMode) {
  const colors = ponderosaColorTokens[mode];
  return {
    "--ponderosa-focus-ring": ponderosaFocusIndicator[mode],
    "--ponderosa-canvas": colors.background,
    "--ponderosa-surface": colors.surface,
    "--ponderosa-border": colors.border,
    "--ponderosa-accent": mode === "dark" ? colors.highlight : colors.brand,
    "--ponderosa-surface-secondary": colors.surfaceSecondary,
    "--ponderosa-input-surface": colors.inputSurface,
    "--ponderosa-elevated": colors.elevated,
    "--ponderosa-text-primary": colors.textPrimary,
    "--ponderosa-text-secondary": colors.textSecondary,
    "--ponderosa-message-bubble": colors.userMessage,
    "--ponderosa-message-bubble-text": colors.textPrimary,
    "--ponderosa-prose-divider": colors.border,
    "--ponderosa-prose-hover": colors.hover,
    "--ponderosa-prose-link": mode === "dark" ? colors.highlight : colors.brand,
  };
}

export function loadColorMode(): ColorMode {
  if (typeof window === "undefined") {
    return "light";
  }

  const savedMode = readBrowserStorage("localStorage", COLOR_MODE_STORAGE_KEY);
  return resolveColorMode(savedMode, window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false);
}

export function createPonderosaTheme(mode: ColorMode, variant: "standard" | "assistant" = "standard") {
  const assistant = variant === "assistant";
  const colors = ponderosaColorTokens[mode];
  const dark = mode === "dark";
  const focusIndicator = ponderosaFocusIndicator[mode];
  const filledButton = (backgroundColor: string, color: string, hover: string, pressed: string) => ({
    backgroundColor, color, boxShadow: "none",
    "@media (hover: hover)": { "&:hover": { backgroundColor: hover, boxShadow: "none" } },
    "&:active, &[aria-pressed='true']": { backgroundColor: pressed, boxShadow: "none" },
    "&.Mui-disabled": { backgroundColor: colors.hover, color: colors.textMuted },
    "&.MuiButton-loading.MuiButton-loadingPositionCenter": { color: "transparent" },
  });

  return createTheme({
    palette: {
      mode,
      contrastThreshold: 4.5,
      primary: {
        // In dark mode primary.main is used for links and outlined controls, so it
        // must be a readable foreground rather than the much darker brand surface.
        main: dark ? colors.highlight : colors.brand,
        dark: dark ? colors.brand : colors.brandHover,
        light: dark ? "#9ED4AA" : colors.highlight,
        contrastText: dark ? "#10231C" : "#F8F6EF",
      },
      secondary: {
        main: dark ? "#91AAB6" : "#607A87",
        dark: dark ? "#708894" : "#48606C",
        light: dark ? "#B8C8CF" : "#8FA5AF",
      },
      background: {
        default: colors.background,
        paper: colors.surface,
      },
      divider: colors.border,
      text: {
        primary: colors.textPrimary,
        secondary: colors.textSecondary,
        disabled: colors.textMuted,
      },
      action: {
        active: colors.textSecondary,
        hover: colors.hover,
        selected: colors.selected,
        disabled: colors.textMuted,
        disabledBackground: dark
          ? "rgba(126,139,132,.14)"
          : "rgba(135,148,142,.14)",
        focus: dark ? "rgba(124,191,138,.20)" : "rgba(92,138,101,.16)",
      },
      success: { main: dark ? "#57C77A" : "#2E8B57" },
      info: { main: dark ? "#79B8D1" : "#356F8B" },
      warning: { main: dark ? "#D8B85A" : "#8A6C22" },
      error: { main: dark ? "#D66A5C" : "#B74D43" },
    },
    transitions: {
      duration: { shortest: 160, shorter: 180, short: 200, standard: 200, complex: 220, enteringScreen: 220, leavingScreen: 180 },
      easing: { easeInOut: "cubic-bezier(0.2, 0, 0, 1)", easeOut: "cubic-bezier(0.2, 0, 0, 1)", easeIn: "cubic-bezier(0.4, 0, 1, 1)", sharp: "cubic-bezier(0.2, 0, 0, 1)" },
    },
    shape: {
      borderRadius: 12,
    },
    typography: {
      fontFamily:
        'var(--ponderosa-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif)',
      h1: { letterSpacing: "-0.025em" },
      h2: { letterSpacing: "-0.022em" },
      h3: { letterSpacing: "-0.02em" },
      h4: { letterSpacing: "-0.018em" },
      h5: { fontSize: "1.375rem", fontWeight: 650, letterSpacing: "-0.025em", lineHeight: 1.35 },
      h6: { fontSize: "1.0625rem", fontWeight: 650, letterSpacing: "-0.018em", lineHeight: 1.4 },
      button: { textTransform: "none", fontWeight: 600, letterSpacing: 0 },
      body1: { fontSize: "0.9375rem", lineHeight: 1.55 },
      body2: { fontSize: "0.875rem", lineHeight: 1.5 },
    },
    components: {
      MuiCssBaseline: {
        styleOverrides: {
          body: {
            backgroundColor: colors.background,
            color: colors.textPrimary,
            ...ponderosaSurfaceVariables(mode),
            "--ponderosa-motion-duration": "200ms",
            "--ponderosa-rail": colors.rail,
            "--ponderosa-topbar": colors.topbar,
            "--ponderosa-rail-border": colors.railBorder,
            "--ponderosa-rail-foreground": colors.railForeground,
            "--ponderosa-rail-foreground-active": colors.railForegroundActive,
            "--ponderosa-sidebar": colors.sidebar,
            "--ponderosa-activity-label": colors.activityLabel,
            "--ponderosa-star": colors.star,
            "--ponderosa-delegated-surface": colors.delegatedSurface,
            "--ponderosa-delegated-hover": colors.delegatedHover,
            "--ponderosa-touch-target": `${ponderosaLayoutTokens.touchTarget}px`,
          },
          a: { textDecoration: "none" },
          "a:hover, a:focus-visible": { textDecoration: "none" },
          "::selection": {
            backgroundColor: dark
              ? "rgba(124,191,138,.28)"
              : "rgba(92,138,101,.22)",
          },
        },
      },
      MuiAlert: {
        styleOverrides: {
          filled: ({ theme, ownerState }) => {
            const background = theme.palette[ownerState.color ?? ownerState.severity ?? "success"][theme.palette.mode === "dark" ? "dark" : "main"];
            return { color: getContrastRatio(background, "#FFFFFF") >= 4.5 ? "#FFFFFF" : "#000000" };
          },
        },
      },
      MuiButtonBase: {
        defaultProps: { disableRipple: true },
        styleOverrides: {
          root: {
            "&.Mui-focusVisible:focus-within, &:focus-visible": {
              outline: `2px solid ${focusIndicator}`,
              outlineOffset: 2,
            },
            "html[data-pointer-focus] &:focus-within": { outline: "none" },
          },
        },
      },
      MuiLink: {
        defaultProps: { underline: "none" },
        styleOverrides: {
          root: {
            "&:hover": { color: dark ? colors.highlight : colors.brand },
          },
        },
      },
      MuiButton: {
        defaultProps: { variant: "soft" },
        styleOverrides: {
          root: { minHeight: ponderosaLayoutTokens.controlHeight,
            "&.MuiButton-contained": { minHeight: ponderosaLayoutTokens.primaryControlHeight },
            "@media (max-width: 899.95px), (pointer: coarse)": {
              minHeight: ponderosaLayoutTokens.touchTarget,
              "&.MuiButton-contained": { minHeight: ponderosaLayoutTokens.touchTarget },
            },
            borderRadius: ponderosaLayoutTokens.controlRadius, paddingInline: 12, transition: "background-color 180ms ease, border-color 180ms ease, color 180ms ease" },
          containedPrimary: filledButton(colors.brand, "#FFFFFF", colors.brandHover, dark ? "#284A3A" : "#0D261D"),
          containedError: filledButton(dark ? "#A33931" : "#A02F28", "#FFFFFF", dark ? "#B04438" : "#8E2923", dark ? "#8C3028" : "#77221D"),
          outlined: {
            borderColor: colors.border,
            "&:hover": {
              borderColor: colors.textMuted,
              backgroundColor: colors.hover,
            },
          },
        },
        variants: [
          {
            props: { variant: "soft" },
            style: filledButton(colors.selected, colors.textPrimary, dark ? "#30483B" : "#C5D8CB", dark ? "#395747" : "#B9D0C0"),
          },
          {
            props: { variant: "soft", color: "error" },
            style: dark
              ? filledButton("#492C29", "#FFB4AA", "#5C3530", "#6B3C35")
              : filledButton("#F6DCD8", "#842D25", "#F0CCC5", "#E9BBB3"),
          },
        ],
      },
      MuiPaper: {
        styleOverrides: {
          root: { backgroundImage: "none" },
          elevation1: {
            boxShadow: dark
              ? "0 10px 28px rgba(3,8,6,.18)"
              : "0 10px 30px rgba(33,45,38,.08)",
          },
        },
      },
      MuiCard: {
        styleOverrides: {
          root: {
            borderColor: colors.border,
            boxShadow: "none",
          },
        },
      },
      ...(assistant ? {
      MuiDialog: {
        defaultProps: { transitionDuration: { enter: 220, exit: 180 } },
        styleOverrides: {
          container: ({ ownerState }) => ({
            ...(ownerState.maxWidth !== "xs" && !ownerState.fullScreen ? { "@media (max-width: 599.95px)": { alignItems: "flex-end" } } : {}),
          }),
          paper: ({ ownerState }) => ({
            backgroundColor: colors.surface,
            border: `1px solid ${colors.border}`,
            borderRadius: 20,
            boxShadow: dark ? "0 24px 80px rgba(0,0,0,.36)" : "0 24px 80px rgba(28,34,28,.16)",
            overscrollBehavior: "contain",
            ...(ownerState.maxWidth !== "xs" && !ownerState.fullScreen ? { "@media (max-width: 599.95px)": {
              margin: 0, width: "100%", maxWidth: "100%", maxHeight: "calc(100dvh - 24px)",
              borderRadius: "20px 20px 0 0", borderBottom: 0,
            } } : {}),
          }),
          paperFullScreen: { borderRadius: 0, "@media (max-width: 599.95px)": { maxHeight: "100dvh", borderRadius: 0 } },
        },
      },
      MuiDialogTitle: { styleOverrides: { root: { padding: "24px 24px 16px", fontSize: "1.125rem", fontWeight: 650, letterSpacing: "-0.02em" } } },
      MuiDialogContent: { styleOverrides: { root: { padding: "8px 24px 24px", overscrollBehavior: "contain", scrollbarGutter: "stable" } } },
      MuiDialogActions: { styleOverrides: { root: { padding: "12px 24px max(16px, env(safe-area-inset-bottom, 0px))", gap: 8, borderTop: `1px solid ${colors.border}`, backgroundColor: colors.surface, flexWrap: "wrap" } } },
      MuiBackdrop: { styleOverrides: { root: { backgroundColor: dark ? "rgba(0,0,0,.56)" : "rgba(29,35,30,.28)" } } },
      MuiDrawer: {
        defaultProps: { transitionDuration: { enter: 220, exit: 180 } },
        styleOverrides: { paper: { backgroundColor: colors.surface, backgroundImage: "none", overscrollBehavior: "contain" } },
      },
      } : {}),
      MuiMenu: {
        defaultProps: { transitionDuration: { enter: 160, exit: 120 } },
        styleOverrides: {
          paper: { padding: 4, border: `1px solid ${colors.border}`, borderRadius: 14, backgroundColor: colors.elevated, boxShadow: dark ? "0 12px 40px rgba(0,0,0,.32)" : "0 12px 40px rgba(28,34,28,.14)" },
          list: { padding: 0 },
        },
      },
      MuiMenuItem: { styleOverrides: { root: { minHeight: 44, paddingInline: 12, paddingBlock: 10, borderRadius: 8, fontSize: "0.875rem", whiteSpace: "normal", "&.Mui-selected": { backgroundColor: colors.selected }, "@media (min-width: 600px)": { minHeight: 44 } } } },
      MuiAccordion: { defaultProps: { elevation: 0 }, styleOverrides: { root: { backgroundColor: "transparent", borderBottom: `1px solid ${colors.border}`, "&:before": { display: "none" }, "&.Mui-expanded": { margin: 0 } } } },
      MuiAccordionSummary: { styleOverrides: { root: { minHeight: 56, paddingInline: 0, "&.Mui-expanded": { minHeight: 56 } }, content: { marginBlock: 14, "&.Mui-expanded": { marginBlock: 14 } } } },
      MuiAccordionDetails: { styleOverrides: { root: { padding: "0 0 24px" } } },
      MuiTooltip: { styleOverrides: { tooltip: { borderRadius: 8, padding: "8px 12px", fontSize: "0.75rem" } } },
      MuiTabs: { styleOverrides: { indicator: { height: 2, borderRadius: 2 } } },
      MuiInputLabel: {
        styleOverrides: {
          root: {
            "&.MuiInputLabel-outlined.MuiInputLabel-shrink": {
              zIndex: 1,
              marginLeft: -4,
              paddingInline: 4,
              backgroundColor: colors.inputSurface,
            },
          },
        },
      },
      MuiOutlinedInput: {
        styleOverrides: {
          root: {
            backgroundColor: colors.inputSurface,
            borderRadius: ponderosaLayoutTokens.controlRadius,
            "& fieldset": {
              borderColor: dark ? colors.textMuted : colors.border,
            },
            "&:hover fieldset": { borderColor: colors.textMuted },
            "&.Mui-focused fieldset": {
              borderColor: colors.accent,
              borderWidth: 1,
            },
            "&.Mui-disabled fieldset": { borderColor: colors.border },
          },
        },
      },
      MuiIconButton: {
        styleOverrides: {
          root: {
            minWidth: ponderosaLayoutTokens.iconControlSize,
            minHeight: ponderosaLayoutTokens.iconControlSize,
            padding: 4,
            borderRadius: ponderosaLayoutTokens.controlRadius,
            "@media (max-width: 899.95px), (pointer: coarse)": {
              minWidth: ponderosaLayoutTokens.touchTarget,
              minHeight: ponderosaLayoutTokens.touchTarget,
            },
          },
        },
      },
      MuiTab: {
        styleOverrides: {
          root: { minHeight: 48, minWidth: 72 },
        },
      },
      MuiListItemButton: {
        styleOverrides: {
          root: {
            minHeight: 44,
            borderRadius: 8,
            "&.Mui-selected": {
              backgroundColor: colors.selected,
              color: colors.textPrimary,
              boxShadow: "none",
              "&:hover": { backgroundColor: colors.hover },
            },
          },
        },
      },
      MuiChip: {
        styleOverrides: {
          root: { borderRadius: 8 },
        },
      },
      MuiToggleButton: {
        styleOverrides: {
          root: {
            minHeight: 44,
            borderRadius: 8,
            ...(!dark ? {
              "&.Mui-selected": {
                backgroundColor: colors.selected,
                color: colors.textPrimary,
                "&:hover": { backgroundColor: colors.hover },
              },
            } : {}),
          },
        },
      },
    },
  });
}
