export type ComputerUseApp = "editor" | "browser" | "desktop";

export type ComputerUseInput =
  | { kind: "click" | "move"; x: number; y: number }
  | { kind: "right_click" | "double_click"; x: number; y: number }
  | { kind: "drag"; x: number; y: number; toX: number; toY: number }
  | { kind: "scroll"; x: number; y: number; dx: number; dy: number }
  | { kind: "key"; key: string }
  | { kind: "type"; text: string };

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
  cursor?: { x: number; y: number };
}

export interface ComputerUseStatus {
  enabled: boolean;
  available: boolean;
  macDesktop?: { allowed: boolean };
  session?: ComputerUseSession;
}

export type MacDesktopPermission = "ready" | "helperUnavailable" | "graphicalSession" | "screenRecording" | "accessibility" | "inputMonitoring" | "preflightFailed";
