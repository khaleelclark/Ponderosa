import type { SxProps, Theme } from "@mui/material";

export const composerSurfaceWidth = {
  xs: "calc(100% - 16px)",
  sm: "calc(100% - 32px)",
  md: "min(1180px, calc(100% - 48px))",
  xl: "min(1240px, calc(100% - 64px))",
} as const;

export const composerTraySx = {
  width: Object.fromEntries(Object.entries(composerSurfaceWidth).map(([breakpoint, width]) =>
    [breakpoint, `calc(${width} - ${breakpoint === "xs" ? 8 : 16}px)`])),
  position: "relative",
  zIndex: 2,
  minWidth: 0,
  maxWidth: "100%",
  mx: "auto",
  mb: -1,
  borderRadius: "14px 14px 8px 8px",
  borderBottomWidth: 12,
  borderBottomColor: "transparent",
  bgcolor: "var(--ponderosa-surface-secondary, var(--ponderosa-surface))",
} as const;

export const composerSurfaceSx = {
  position: "relative",
  zIndex: 3,
  border: 1,
  borderColor: "divider",
  '&[data-file-drag-active="true"]': {
    outline: "2px solid",
    outlineColor: "primary.main",
    outlineOffset: -2,
  },
  borderRadius: { xs: 2, sm: 2.25 },
  width: composerSurfaceWidth,
  mx: "auto",
  mb: { xs: 1, sm: 1.5 },
  minWidth: 0,
  maxWidth: "100%",
  overflow: "hidden",
  bgcolor: "background.paper",
  px: { xs: 1, sm: 1.5 },
  pt: { xs: 1, sm: 1.25 },
  pb: {
    xs: "6px",
    md: "max(10px, env(safe-area-inset-bottom))",
  },
  boxShadow: theme =>
    theme.palette.mode === "dark"
      ? "0 10px 30px rgba(3,8,6,.18)"
      : "0 10px 30px rgba(33,45,38,.09)",
} satisfies SxProps<Theme>;
