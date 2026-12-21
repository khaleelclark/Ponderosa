import RefreshIcon from "@mui/icons-material/Refresh";
import CloseIcon from "@mui/icons-material/Close";
import DataUsageOutlinedIcon from "@mui/icons-material/DataUsageOutlined";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Divider,
  IconButton,
  LinearProgress,
  Paper,
  Popover,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import { PROVIDER_CREDIT_AUTHORITY_MS, PROVIDER_USAGE_FRESH_MS } from "@ponderosa/core";
import type {
  ProviderUsageFailureCode,
  ProviderUsageStateDto,
  ProviderUsageWindow,
} from "@ponderosa/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { copyText } from "../clipboard";
import {
  loadLatestProviderUsage,
  providerUsageRefreshInterval,
  refreshLatestAgentProviderUsage,
  refreshLatestProviderUsage,
} from "../providerUsageQuery";
import { queryKeys } from "../queryKeys";
import { useMutationNotification } from "./MutationNotifications";
import { providerUsageCollectionPresentation } from "./providerUsagePresentation";

function useClock(active = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = globalThis.setInterval(() => setNow(Date.now()), 1_000);
    return () => globalThis.clearInterval(timer);
  }, [active]);
  return now;
}

function updatedAgo(timestamp: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 1_000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

function resetLabel(timestamp: string): string {
  const value = new Date(timestamp);
  if (!Number.isFinite(value.getTime())) return timestamp;
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(value);
}

function UsageWindowRow({ window }: { window: ProviderUsageWindow }): JSX.Element {
  const reported = window.usedPercent !== undefined;
  const value = reported ? Math.max(0, Math.min(100, window.usedPercent!)) : 0;
  return (
    <Box>
      <Stack direction="row" justifyContent="space-between" spacing={2} sx={{ alignItems: "baseline" }}>
        <Typography variant="body2" fontWeight={700}>{window.label}</Typography>
        <Typography variant="body2" fontWeight={800}>
          {reported ? `${Math.round(value)}% used` : "Not reported"}
        </Typography>
      </Stack>
      {reported ? (
        <LinearProgress
          variant="determinate"
          value={value}
          color={value >= 85 ? "error" : value >= 65 ? "warning" : "primary"}
          sx={{ mt: 0.75, height: 7, borderRadius: 999 }}
        />
      ) : null}
      {window.resetsAt ? (
        <Typography variant="caption" color="text.secondary">
          Resets {resetLabel(window.resetsAt)}
        </Typography>
      ) : null}
    </Box>
  );
}

function usageData(state: ProviderUsageStateDto) {
  return state.status === "fresh" || state.status === "stale" ? state.data : undefined;
}

const formatCreditBalance = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function useCreditAuthorityDeadline(state: ProviderUsageStateDto | undefined, receivedAt: number): number {
  const observation = state?.creditsObservation;
  const { data: revokedThrough } = useQuery<number>({
    queryKey: queryKeys.providerUsage.creditRevokedThrough(observation?.scope),
    enabled: false,
    initialData: 0,
    staleTime: Infinity,
  });
  const verifiedAt = state?.creditsVerifiedAt ?? 0;
  return observation && observation.order > (revokedThrough ?? 0) && verifiedAt > 0 && receivedAt > 0
    ? Math.min(verifiedAt, receivedAt) + PROVIDER_CREDIT_AUTHORITY_MS
    : 0;
}

function useBeforeDeadline(deadline: number): boolean {
  const [expired, expire] = useState(0);
  useEffect(() => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const timer = globalThis.setTimeout(() => expire(deadline), remaining);
    return () => globalThis.clearTimeout(timer);
  }, [deadline]);
  return deadline !== expired && deadline > Date.now();
}

function creditEligibilityEnds(state: ProviderUsageStateDto | undefined): number {
  if (state?.provider !== "codex" || !state.authenticated || state.status !== "fresh" || state.refreshing || state.data.stale ||
      state.data.rateLimitReachedType !== "rate_limit_reached") return 0;
  const credits = state.data.credits;
  if (credits?.hasCredits !== true ||
      !(credits.unlimited === true || credits.unlimited === false && credits.balance &&
        !credits.balance.startsWith("-") && /[1-9]/u.test(credits.balance))) return 0;
  const freshUntil = Date.parse(state.data.fetchedAt) + PROVIDER_USAGE_FRESH_MS;
  if (!Number.isFinite(freshUntil)) return 0;
  return Math.min(freshUntil, Math.max(0, ...state.data.windows.flatMap(window => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    return window.limitId === "codex" && window.usedPercent === 100 && Number.isFinite(reset) ? [reset] : [];
  })));
}

function failureActions(code: ProviderUsageFailureCode) {
  return {
    settings: ["provider_not_installed", "provider_not_authenticated", "provider_disabled"].includes(code),
    diagnostics: ["command_timeout", "provider_rate_limited", "provider_temporarily_unavailable", "unknown_failure", "server_environment_invalid"].includes(code),
    support: code === "invalid_provider_response",
    retry: !["provider_not_installed", "provider_not_authenticated", "provider_disabled", "usage_not_supported"].includes(code),
  };
}

export function ProviderUsageCard({
  state,
  onRefresh,
  onClose,
  onOpenProviderSettings,
  compact = false,
  requestPending = false,
  usageRequestFailed = false,
  creditAuthorityDeadline = 0,
}: {
  state: ProviderUsageStateDto;
  onRefresh?: () => void;
  onClose?: () => void;
  onOpenProviderSettings?: () => void;
  compact?: boolean;
  requestPending?: boolean;
  usageRequestFailed?: boolean;
  creditAuthorityDeadline?: number;
}): JSX.Element {
  const now = useClock();
  const notify = useMutationNotification();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const reading = usageData(state);
  const creditAuthorityActive = useBeforeDeadline(creditAuthorityDeadline);
  const credits = state.provider === "codex" && creditAuthorityActive && !usageRequestFailed && !requestPending && !state.refreshing
    ? reading?.credits : undefined;
  const accountLabel = reading?.credits && !credits ? undefined : reading?.accountLabel;
  const creditBalance = credits?.unlimited === true ? credits.hasCredits === false ? "Not reported" : "Unlimited"
    : credits?.balance !== undefined ? formatCreditBalance.format(credits.balance)
    : credits?.hasCredits === false ? "None" : credits ? "Not reported" : undefined;
  const failure = state.status === "stale" || state.status === "unavailable" ? state.failure : undefined;
  const actions = failure ? failureActions(failure.code) : undefined;
  const reportIdentity = JSON.stringify([state.provider, state.status, failure?.correlationId]);
  const currentReport = useRef(reportIdentity);
  currentReport.current = reportIdentity;
  const reportCopy = useMutation({ mutationKey: ["copy-support-report", state.provider, state.status, failure?.correlationId], mutationFn: async (_identity: string) => {
    if (!failure) throw new Error("No support report is available.");
    await copyText(JSON.stringify({
      provider: state.provider,
      status: state.status,
      failure: {
        code: failure.code,
        correlationId: failure.correlationId,
        occurredAt: failure.occurredAt,
        durationMs: failure.durationMs,
        exitCode: failure.exitCode,
        timedOut: failure.timedOut,
        runtimeVersion: failure.runtimeVersion,
      },
    }, null, 2));
  }, onSuccess: (_copied, identity) => {
    if (identity === currentReport.current) notify({ key: "copy-support-report", message: "Copied" });
  } });
  return (
    <Paper
      variant="outlined"
      aria-live="polite"
      sx={{ p: compact ? 1.5 : 2, minWidth: 0 }}
    >
      <Stack direction="row" justifyContent="space-between" spacing={1} sx={{ alignItems: "center" }}>
        <Box sx={{ minWidth: 0 }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
            <Typography variant="subtitle2" fontWeight={800}>{state.displayName} Usage</Typography>
            {state.refreshing ? <CircularProgress size={14} aria-label={`Refreshing ${state.displayName} Usage`} /> : null}
          </Stack>
          {accountLabel ? (
            <Typography variant="caption" color="text.secondary" noWrap>{accountLabel}</Typography>
          ) : null}
        </Box>
        <Stack direction="row" spacing={0.5}>
          {onRefresh && !failure ? (
            <Button
              size="small"
              startIcon={<RefreshIcon />}
              disabled={requestPending || state.refreshing || !state.authenticated}
              onClick={onRefresh}
            >
              {requestPending || state.refreshing ? "Refreshing…" : "Refresh"}
            </Button>
          ) : null}
          {onClose ? (
            <Button color="inherit" variant="text" size="small" aria-label="Close Provider Usage" onClick={onClose}>
              <CloseIcon fontSize="small" />
            </Button>
          ) : null}
        </Stack>
      </Stack>

      {!reading && (state.refreshing || state.status === "loading") ? (
        <Stack direction="row" spacing={1.25} sx={{ alignItems: "center", py: 2 }}>
          <CircularProgress size={20} />
          <Typography variant="body2">Loading provider usage…</Typography>
        </Stack>
      ) : !reading && failure ? (
        <Alert severity={failure.code === "usage_not_supported" ? "info" : "warning"} sx={{ mt: 1.25 }}>
          {failure.code === "provider_not_authenticated"
            ? `Sign in to ${state.displayName} on the Ponderosa host.`
            : failure.message}
        </Alert>
      ) : reading ? (
        <>
          <Stack spacing={1.5} sx={{ mt: 1.5 }}>
            {reading.windows.map((window) => (
              <UsageWindowRow key={window.id} window={window} />
            ))}
          </Stack>
          {creditBalance !== undefined ? (
            <Box sx={{ mt: 1.25 }}>
              <Stack direction="row" justifyContent="space-between" spacing={1}>
                <Typography variant="body2">Credits remaining</Typography>
                <Typography variant="body2" fontWeight={700} sx={{ overflowWrap: "anywhere", textAlign: "right" }}>
                  {creditBalance}
                </Typography>
              </Stack>
              {creditEligibilityEnds(state) > now ? (
                <Typography variant="caption" color="text.secondary">
                  Included allowance reached. This account has credits for eligible additional Codex usage.
                </Typography>
              ) : null}
            </Box>
          ) : null}
          <Divider sx={{ my: 1.5 }} />
          <Stack direction="row" justifyContent="space-between" spacing={2}>
            <Typography variant="caption" color="text.secondary">
              Updated {updatedAgo(reading.fetchedAt, now)}
              {state.status === "stale" ? " · stale" : ""}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {reading.source === "provider-command" ? "Subscription CLI command" : "Subscription CLI RPC"}
            </Typography>
          </Stack>
          {failure ? (
            <Alert severity="warning" sx={{ mt: 1.25 }}>
              {failure.message} Showing the last successful reading.
            </Alert>
          ) : null}
        </>
      ) : null}
      {failure && actions ? (
        <>
          <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" sx={{ mt: 1.25 }}>
            {actions.settings && onOpenProviderSettings ? (
              <Button size="small" onClick={onOpenProviderSettings}>Open Provider Settings</Button>
            ) : null}
            {actions.retry && onRefresh ? (
              <Button size="small" startIcon={<RefreshIcon />} disabled={requestPending || state.refreshing} onClick={onRefresh}>Try Again</Button>
            ) : null}
            {actions.diagnostics ? (
              <Button size="small" onClick={() => setDiagnosticsOpen(value => !value)}>View Diagnostics</Button>
            ) : null}
            {actions.support ? (
              <Button size="small" disabled={reportCopy.isPending} onClick={() => reportCopy.mutate(reportIdentity)}>Copy Support Report</Button>
            ) : null}
          </Stack>
          {actions.support && reportCopy.isError ? <Alert severity="error" sx={{ mt: 1 }}>Support report could not be copied. Try again or check your browser clipboard permissions.</Alert> : null}
          <Collapse in={diagnosticsOpen}>
            <Box sx={{ mt: 1, p: 1, borderRadius: 1, bgcolor: "action.hover" }}>
              <Typography variant="caption" component="div">Code: {failure.code}</Typography>
              <Typography variant="caption" component="div">Reference: {failure.correlationId}</Typography>
              {failure.runtimeVersion ? <Typography variant="caption" component="div">Runtime: {failure.runtimeVersion}</Typography> : null}
              {failure.durationMs !== undefined ? <Typography variant="caption" component="div">Duration: {failure.durationMs} ms</Typography> : null}
            </Box>
          </Collapse>
        </>
      ) : null}
    </Paper>
  );
}

function constrainedProvider(providers: ProviderUsageStateDto[]): ProviderUsageStateDto | undefined {
  return providers
    .filter((provider) =>
      provider.authenticated &&
      !(provider.status === "unavailable" && provider.failure.code === "provider_disabled")
    )
    .sort((left, right) => {
      const leftUsed = Math.max(-1, ...(usageData(left)?.windows.map((window) => window.usedPercent ?? -1) ?? [-1]));
      const rightUsed = Math.max(-1, ...(usageData(right)?.windows.map((window) => window.usedPercent ?? -1) ?? [-1]));
      return rightUsed - leftUsed || left.displayName.localeCompare(right.displayName);
    })[0];
}

export function ProviderQuotaIndicator({
  preferredProvider,
  mobile = false,
  showMobileUsageLabel = false,
  renderTrigger,
  portalTarget,
  onOpenProviderSettings,
}: {
  preferredProvider?: string;
  mobile?: boolean;
  showMobileUsageLabel?: boolean;
  renderTrigger?: (open: (element: HTMLElement) => void, fullTrigger?: ReactNode) => ReactNode;
  portalTarget?: Element | null;
  onOpenProviderSettings?: () => void;
}): JSX.Element {
  const queryClient = useQueryClient();
  const [anchor, setAnchor] = useState<HTMLElement>();
  const triggerRef = useRef<HTMLDivElement>(null);
  const restoreTriggerFocusRef = useRef(false);
  const [selectedProvider, setSelectedProvider] = useState<string>();
  const [roomy, setRoomy] = useState(false);
  const customTrigger = renderTrigger !== undefined;
  useLayoutEffect(() => {
    const header = customTrigger ? portalTarget?.closest('[data-workspace-header]') : undefined;
    if (!header || typeof ResizeObserver === "undefined") {
      setRoomy(false);
      return;
    }
    // ponytail: reserve title/tab/action space at 960px; remeasure this cutoff if the controls change.
    const measure = () => setRoomy(header.getBoundingClientRect().width >= 960);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [portalTarget, customTrigger]);
  const query = useQuery({
    queryKey: queryKeys.providerUsage.all,
    queryFn: () => api.getProviderUsage(),
    refetchInterval: current =>
      providerUsageRefreshInterval(current.state.data),
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    staleTime: 30_000,
  });
  const load = useMutation({
    mutationFn: () => loadLatestProviderUsage(
      queryClient,
      () => api.getProviderUsage(true),
    ),
  });
  const refreshRequest = useMutation({
    mutationFn: (providerId: string) => refreshLatestProviderUsage(
      queryClient,
      () => api.refreshProviderUsage(providerId),
    ),
  });
  const providers = useMemo(
    () => query.data?.providers ?? [],
    [query.data],
  );
  useEffect(() => {
    setSelectedProvider(undefined);
  }, [preferredProvider]);
  const constrained = constrainedProvider(providers);
  const selected = providers.find((provider) => provider.provider === selectedProvider)
    ?? providers.find((provider) => provider.provider === preferredProvider)
    ?? constrained
    ?? providers[0];
  const selectedData = selected ? usageData(selected) : undefined;
  const maximum = selectedData
    ? Math.max(...selectedData.windows.map((window) => window.usedPercent ?? -1))
    : undefined;
  const creditAuthorityDeadline = useCreditAuthorityDeadline(selected, query.dataUpdatedAt);
  const creditEligible = useBeforeDeadline(Math.min(creditAuthorityDeadline, creditEligibilityEnds(selected)));
  const hasCurrentCredits = creditEligible && !query.isFetching && !query.isError && !load.isError && !load.isPending &&
    !(refreshRequest.variables === selected?.provider && (refreshRequest.isError || refreshRequest.isPending));
  const label = selected && hasCurrentCredits
    ? `${selected.displayName} · Credits`
    : selected
      ? maximum !== undefined && maximum >= 0
        ? `${selected.displayName} · ${Math.round(maximum)}%`
        : selected.refreshing ? `${selected.displayName} · Loading` : "Provider Usage"
      : query.isLoading ? "Provider Usage" : "Provider Usage Unavailable";
  const accessibleLabel = label === "Provider Usage"
    ? "Open Provider Usage"
    : `Open Provider Usage: ${label}`;

  const open = (element: HTMLElement) => {
    setAnchor(element);
    setSelectedProvider(preferredProvider ?? constrained?.provider);
    load.mutate();
  };
  const refresh = (providerId: string) => {
    refreshRequest.mutate(providerId);
  };
  const selectedRefreshFailed = refreshRequest.isError &&
    refreshRequest.variables === selected?.provider;
  const requestError = selectedRefreshFailed
    ? refreshRequest.error
    : load.error ?? query.error;
  const presentation = providerUsageCollectionPresentation(
    providers.length,
    query.isPending || load.isPending,
    requestError,
  );
  useEffect(() => {
    if (!anchor) return;
    if (
      !anchor.isConnected ||
      (portalTarget !== undefined && !portalTarget?.contains(anchor))
    ) {
      // The persistent usage panel follows its header outlet without resetting its selection.
      const next = triggerRef.current?.querySelector<HTMLElement>('button, [role="button"]');
      if (next?.isConnected) restoreTriggerFocusRef.current = true;
      setAnchor(next?.isConnected ? next : undefined);
    }
  }, [anchor, portalTarget, mobile, renderTrigger, roomy]);

  const fullTrigger = (
    <Chip
      size="small"
      variant="outlined"
      label={label}
      icon={query.isLoading || constrained?.refreshing ? <CircularProgress size={13} /> : undefined}
      aria-label={accessibleLabel}
      onClick={(event) => open(event.currentTarget)}
      sx={{
        cursor: "pointer",
        maxWidth: 170,
        "& .MuiChip-label": { overflow: "hidden", textOverflow: "ellipsis" },
      }}
    />
  );
  const trigger = renderTrigger ? renderTrigger(open, roomy ? fullTrigger : undefined) : mobile ? (
    <Tooltip title={label}>
      <IconButton
        aria-label={accessibleLabel}
        onClick={(event) => open(event.currentTarget)}
        sx={{
          position: "relative",
          flexShrink: 0,
          width: showMobileUsageLabel ? "auto" : 44,
          minWidth: 44,
          height: 44,
          gap: showMobileUsageLabel ? 0.5 : 0,
          whiteSpace: "nowrap",
        }}
      >
        <DataUsageOutlinedIcon />
        {showMobileUsageLabel ? <Typography component="span" variant="body2">Usage</Typography> : null}
        {query.isLoading || constrained?.refreshing ? (
          <CircularProgress
            size={16}
            aria-hidden
            sx={{ position: "absolute", ...(showMobileUsageLabel ? { left: 3 } : { right: 3 }), bottom: 3 }}
          />
        ) : null}
      </IconButton>
    </Tooltip>
  ) : fullTrigger;

  const renderedTrigger = <Box ref={triggerRef} sx={{display:"flex",alignItems:"center"}}>{trigger}</Box>;
  return (
    <>
      {portalTarget === null
        ? null
        : portalTarget
          ? createPortal(renderedTrigger, portalTarget)
          : renderedTrigger}
      <Popover
        open={Boolean(anchor)}
        anchorEl={anchor}
        onClose={() => setAnchor(undefined)}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
        transformOrigin={{ vertical: "top", horizontal: "right" }}
        slotProps={{
          transition: {onExited: () => {
            if (restoreTriggerFocusRef.current) triggerRef.current?.querySelector<HTMLElement>('button, [role="button"]')?.focus();
            restoreTriggerFocusRef.current = false;
          }},
          paper: {
            sx: {
              width: "min(420px, calc(100vw - 24px))",
              maxHeight: "calc(100dvh - 24px)",
              overflowY: "auto",
              mt: 1,
            },
          },
        }}
      >
        <Box sx={{ p: 1.5 }}>
          <Typography variant="overline" color="text.secondary">Provider Usage</Typography>
          <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap" sx={{ mb: 1.25 }}>
            {[...providers]
              .sort((left, right) =>
                Number(right.provider === preferredProvider) - Number(left.provider === preferredProvider) ||
                left.displayName.localeCompare(right.displayName)
              )
              .map((provider) => (
                <Chip
                  key={provider.provider}
                  size="small"
                  label={provider.displayName}
                  color={selected?.provider === provider.provider ? "primary" : "default"}
                  variant={selected?.provider === provider.provider ? "filled" : "outlined"}
                  onClick={() => setSelectedProvider(provider.provider)}
                />
              ))}
          </Stack>
          {selected ? (
            <ProviderUsageCard
              state={selected}
              onRefresh={() => refresh(selected.provider)}
              onClose={() => setAnchor(undefined)}
              onOpenProviderSettings={onOpenProviderSettings ? () => {
                restoreTriggerFocusRef.current = false;
                setAnchor(undefined);
                onOpenProviderSettings();
              } : undefined}
              compact
              creditAuthorityDeadline={creditAuthorityDeadline}
              usageRequestFailed={Boolean(requestError)}
              requestPending={load.isPending || (selected.provider === "codex" && query.isFetching) || (
                refreshRequest.isPending &&
                refreshRequest.variables === selected.provider
              )}
            />
          ) : presentation.kind === "loading" ? (
            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
              <CircularProgress size={18} />
              <Typography variant="body2">Loading provider usage…</Typography>
            </Stack>
          ) : presentation.kind === "error" ? (
            <Alert
              severity="error"
              action={<Button color="inherit" size="small" onClick={() => load.mutate()}>Retry</Button>}
            >
              {presentation.message}
            </Alert>
          ) : (
            <Alert severity="info">No provider is configured.</Alert>
          )}
          {presentation.kind === "ready" && presentation.warning ? (
            <Alert
              severity="warning"
              sx={{ mt: 1 }}
              action={(
                <Button
                  color="inherit"
                  size="small"
                  disabled={load.isPending || refreshRequest.isPending}
                  onClick={() => {
                    if (selectedRefreshFailed && selected) refresh(selected.provider);
                    else load.mutate();
                  }}
                >
                  Retry
                </Button>
              )}
            >
              {presentation.warning} Showing the last available reading.
            </Alert>
          ) : null}
        </Box>
      </Popover>
    </>
  );
}

export function AgentProviderUsageCard({
  agentId,
  initialState,
  onClose,
}: {
  agentId: string;
  initialState: ProviderUsageStateDto;
  onClose(): void;
}): JSX.Element {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.providerUsage.agent(agentId),
    queryFn: () => api.getAgentProviderUsage(agentId),
    initialData: initialState,
    refetchInterval: (current) => current.state.data?.refreshing ? 750 : false,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });
  const state = query.data ?? initialState;
  const creditAuthorityDeadline = useCreditAuthorityDeadline(state, query.dataUpdatedAt);
  const refreshRequest = useMutation({
    mutationFn: () => refreshLatestAgentProviderUsage(
      queryClient,
      agentId,
      () => api.refreshProviderUsage(state.provider),
    ),
  });
  const presentation = providerUsageCollectionPresentation(
    1,
    query.isPending,
    refreshRequest.error ?? query.error,
  );
  return (
    <Box sx={{ mx: 1.5, mt: 1 }}>
      <ProviderUsageCard
        state={state}
        creditAuthorityDeadline={creditAuthorityDeadline}
        onClose={onClose}
        onOpenProviderSettings={() => globalThis.location.assign("/settings/providers")}
        onRefresh={() => refreshRequest.mutate()}
        requestPending={refreshRequest.isPending || (state.provider === "codex" && query.isFetching)}
        usageRequestFailed={Boolean(refreshRequest.error ?? query.error)}
      />
      {presentation.kind === "ready" && presentation.warning ? (
        <Alert
          severity="warning"
          sx={{ mt: 1 }}
          action={(
            <Button
              color="inherit"
              size="small"
              disabled={refreshRequest.isPending}
              onClick={() => refreshRequest.mutate()}
            >
              Retry
            </Button>
          )}
        >
          {presentation.warning} Showing the last available reading.
        </Alert>
      ) : null}
    </Box>
  );
}
