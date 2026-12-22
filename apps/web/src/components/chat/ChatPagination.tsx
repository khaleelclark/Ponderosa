import { Button, Stack } from "@mui/material";
import type { ChatHistoryPage } from "./contracts";
import { LoadingState } from "../LoadingState";

export function ChatPagination({ page }: { page?: ChatHistoryPage }): JSX.Element | null {
  if (!page?.hasEarlier) return null;
  return (
    <Stack sx={{ alignItems: "center", mb: 1.5, minHeight: 32 }}>
      {page.loading ? <LoadingState resource="older history" variant="inline" /> : (
        <Button size="small" color="inherit" onClick={page.onLoadEarlier}>
          {page.label ?? "Load Older History"}
        </Button>
      )}
    </Stack>
  );
}
