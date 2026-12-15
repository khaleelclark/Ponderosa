export type ComputerUseApp = "editor" | "browser" | "desktop";

export type ComputerUseInput =
  | { kind: "focus" }
  | { kind: "click" | "move"; x: number; y: number }
  | { kind: "menu"; path: string[] }
  | { kind: "key"; key: string }
  | { kind: "type"; text: string };

export interface ComputerUseClickReceipt {
  method: "accessibility" | "process_targeted" | "foreground";
  visualChange?: "changed" | "unchanged";
}

export interface ComputerUseSession {
  id: string;
  agentName: string;
  app: ComputerUseApp;
  mode: "separate" | "foreground";
  width: number;
  height: number;
  revision: number;
  humanActive: boolean;
  stopped: boolean;
  clickReceipt?: ComputerUseClickReceipt;
  cursor?: { x: number; y: number };
}

export interface ComputerUseStatus {
  enabled: boolean;
  available: boolean;
  macDesktop?: { allowed: boolean };
  session?: ComputerUseSession;
}

export type MacDesktopPermission = "screenRecording" | "accessibility";

export type MacDesktopPermissionStatus =
  | { code: "available"; screenRecording: boolean; accessibility: boolean }
  | { code: "helperUnavailable" | "graphicalSession" | "preflightFailed" };
