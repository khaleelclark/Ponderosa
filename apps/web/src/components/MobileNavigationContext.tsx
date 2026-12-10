import { ponderosaLayoutTokens as layout } from "../theme";
import MenuIcon from "@mui/icons-material/Menu";
import { IconButton, Tooltip } from "@mui/material";
import { createContext, useContext, type ReactNode, type Ref } from "react";

const MobileNavigationContext = createContext<{
  onOpen(opener: HTMLButtonElement): void;
  desktopVisible: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
} | undefined>(undefined);

export function MobileNavigationProvider({
  onOpen,
  desktopVisible = false,
  buttonRef,
  children,
}: {
  onOpen(opener: HTMLButtonElement): void;
  desktopVisible?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  children: ReactNode;
}): JSX.Element {
  return (
    <MobileNavigationContext.Provider value={{ onOpen, desktopVisible, buttonRef }}>
      {children}
    </MobileNavigationContext.Provider>
  );
}

export function MobileNavigationButton(): JSX.Element | null {
  const navigation = useContext(MobileNavigationContext);
  if (!navigation) return null;
  return (
    <Tooltip title="Open Navigation">
      <IconButton
        ref={navigation.buttonRef}
        aria-label="Open Workspace Navigation"
        onClick={event => navigation.onOpen(event.currentTarget)}
        sx={{
          display: { xs: "inline-flex", md: navigation.desktopVisible ? "inline-flex" : "none" },
          width: { xs: layout.touchTarget, md: layout.iconControlSize },
          height: { xs: layout.touchTarget, md: layout.iconControlSize },
          ml: -0.5,
          flex: "0 0 auto",
        }}
      >
        <MenuIcon />
      </IconButton>
    </Tooltip>
  );
}
