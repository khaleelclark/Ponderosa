export type ComputerUseApp = "editor" | "browser" | "desktop";

export type ComputerUseInput =
  | { kind: "focus" }
  | { kind: "click" | "move"; x: number; y: number }
  | { kind: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { kind: "drag"; x: number; y: number; toX: number; toY: number }
  | { kind: "menu"; path: string[] }
  | { kind: "key"; key: string }
  | { kind: "type"; text: string };

export interface ComputerUseClickReceipt {
  method: "accessibility" | "process_targeted" | "foreground";
  visualChange?: "changed" | "unchanged";
  textStatus?: "sent" | "verified";
}

export interface ComputerUseSession {
  id: string;
  agentName: string;
  app: ComputerUseApp;
  mode: "separate" | "foreground" | "background";
  width: number;
  height: number;
  revision: number;
  humanActive: boolean;
  stopped: boolean;
  windowId?: string;
  windowTitle?: string;
  epoch?: number;
  awaitingForeground?: boolean;
  clickReceipt?: ComputerUseClickReceipt;
  cursor?: { x: number; y: number };
}

export interface ComputerUseCursorState {
  epoch: number;
  cursor?: { x: number; y: number; width: number; height: number; epoch: number };
}

export interface ComputerUseStatus {
  enabled: boolean;
  available: boolean;
  macDesktop?: { allowed: boolean };
  session?: ComputerUseSession;
  sessions?: ComputerUseSession[];
}

export type MacDesktopPermission = "screenRecording" | "accessibility";

export type MacDesktopPermissionStatus =
  | { code: "available"; screenRecording: boolean; accessibility: boolean }
  | { code: "helperUnavailable" | "graphicalSession" | "preflightFailed" };
