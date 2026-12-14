export type ComputerUseApp = "editor" | "browser";

export type ComputerUseInput =
  | { kind: "click" | "move"; x: number; y: number }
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
  macEditor?: { foregroundAllowed: boolean };
  session?: ComputerUseSession;
}

export type MacEditorPermission = "ready" | "helperUnavailable" | "graphicalSession" | "permission" | "preflightFailed";
