/** Commands accepted by the paired extension; arbitrary CDP/JavaScript is never forwarded. */
export type LocalBrowserAction = "info" | "network" | "pages" | "activatePage" | "closePage" | "newPage" | "inspect" | "click" | "submissionClick" | "fill" | "key" | "pointer" | "type" | "scroll" | "capture" | "navigate" | "disconnect" | "upload" | "clearUploads";
export interface LocalBrowserCommand {
  id: string;
  action: LocalBrowserAction;
  expiresAt: number;
  connectionEpoch: number;
  args: Record<string, unknown>;
}
export type LocalBrowserDisconnectReason = "offline" | "stopped";
export interface LocalBrowserConnectionDto {
  instanceId?: string;
  shareAllWindows?: boolean;
  disconnectReason?: LocalBrowserDisconnectReason;
  id: string;
  projectId: string;
  url: string;
  title: string;
  connected: boolean;
  claimed: boolean;
  paused: boolean;
  launchId?: string;
}
export interface LocalBrowserPairingDto { code: string; expiresAt: string; launchUrl?: string; launchId?: string }
