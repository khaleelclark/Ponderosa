import { createContext, useContext, useState } from "react";

export interface ProjectBrowserRequest {
  url?: string;
  requestId: number;
}

export interface ProjectBrowserContextValue {
  projectId?: string;
  managedBrowserOff?: boolean;
  managedBrowserChecking?: boolean;
  open(url?: string): void;
  openAgent?(agentId: string, runId: string): void;
}

export function consumeProjectBrowserRequest(
  current: ProjectBrowserRequest | undefined,
  requestId: number,
): ProjectBrowserRequest | undefined {
  return current?.requestId === requestId ? undefined : current;
}

export const ProjectBrowserContext = createContext<ProjectBrowserContextValue>({ open() {} });

export function useProjectBrowser(): ProjectBrowserContextValue {
  return useContext(ProjectBrowserContext);
}

// Preference events or old mutation responses can omit installation metadata.
export function useManagedBrowserOff(value: boolean | undefined): boolean {
  const [lastKnown, setLastKnown] = useState(value);
  if (value !== undefined && value !== lastKnown) setLastKnown(value);
  return (value ?? lastKnown) === false;
}
