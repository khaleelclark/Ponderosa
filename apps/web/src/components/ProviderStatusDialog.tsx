import { Alert, Box, Button, Chip, Stack, Typography } from "@mui/material";
import type { EngineDto, NetworkSecurityPostureDto } from "@ponderosa/core";
import { engineCanTestAccess, engineStatusPresentation } from "../conversationEngine";

export function ProviderStatusDetails({
  engines,
  networkSecurity,
  networkSecurityLoading = false,
  networkSecurityError,
  recheckingEngineId,
  error,
  onTestAccess,
}: {
  engines: EngineDto[];
  networkSecurity?: NetworkSecurityPostureDto;
  networkSecurityLoading?: boolean;
  networkSecurityError?: string;
  recheckingEngineId?: string;
  error?: string;
  onTestAccess(engine: EngineDto): void;
}): JSX.Element {
  return (
      <Stack spacing={1.5} sx={{ pt: 1 }}>
        <Box>
          <Typography variant="subtitle1" fontWeight={650}>Network Access</Typography>
          {networkSecurity ? <Alert severity={networkSecurity.warning ? "warning" : "success"} sx={{ mt: 1 }}>
            <Typography variant="body2" fontWeight={600}>
              User-managed Network
            </Typography>
            <Typography variant="body2">{networkSecurity.detail} Bound to {networkSecurity.bindHost}.</Typography>
            {networkSecurity.warning ? <Typography variant="body2" fontWeight={600} sx={{ mt: 0.5 }}>{networkSecurity.warning}</Typography> : null}
          </Alert> : networkSecurityLoading
            ? <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>Checking network security posture…</Typography>
            : <Alert severity="error" sx={{ mt: 1 }}>{networkSecurityError ?? "Network security posture is unavailable."}</Alert>}
        </Box>
        <Typography variant="body2" color="text.secondary">Account limits: Provider usage · Run telemetry: Provider Activity</Typography>
        {engines.map((engine) => {
          const status = engineStatusPresentation(engine);
          const disabled = engine.enabled === false;
          const accessRejected = engine.authentication === "authenticated" && engine.reachability === "degraded" && engine.availabilityCategory === "authentication";
          return <Box key={engine.id} sx={{ p: 1.5, border: 1, borderColor: "divider", borderRadius: 2 }}>
            <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" sx={{ alignItems: "center" }}>
              <Typography variant="subtitle1" fontWeight={650} sx={{ flex: 1 }}>{engine.displayName}</Typography>
              <Chip size="small" label={disabled ? "Disabled" : "Enabled"} color={disabled ? "default" : "success"} variant="outlined" />
              <Chip size="small" label={accessRejected ? "Access Rejected" : engine.authentication === "authenticated" ? "Sign-In Information Found" : engine.authentication === "checking" ? "Checking Sign-In" : engine.authentication === "error" ? "Sign-In Check Failed" : "Sign-In Needed"} color={accessRejected ? "warning" : engine.authentication === "authenticated" ? "success" : engine.authentication === "checking" ? "default" : "warning"} variant="outlined" />
              <Chip size="small" label={status.label} color={status.color} />
            </Stack>
            <Typography variant="body2" sx={{ mt: 1 }}>{disabled ? "Provider access is inactive while disabled by the operator." : engine.availabilityDetail ?? (engine.intakeReady ? "Provider intake is ready." : "Provider intake is unavailable.")}</Typography>
            {accessRejected ? <Alert severity="warning" sx={{ mt: 1 }}>Sign-in found · provider rejected access · sign in again or test access before sending work</Alert> : engine.authDetail ? <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>{engine.authDetail}</Typography> : null}
            {engine.authObservedAt ? <Typography variant="caption" color="text.secondary" sx={{ display: "block" }}>Sign-in observed: {engine.authObservedAt}{engine.authSource ? ` · ${engine.authSource}` : ""}{engine.authReason ? ` · ${engine.authReason}` : ""}</Typography> : null}
            {engine.resourceAdmission ? <Box component="details" sx={{ mt: 1 }}>
              <Box component="summary" sx={{ cursor: "pointer" }}>{engine.resourceAdmission.reason === "disk_pressure_advisory" ? "High disk activity" : engine.resourceAdmission.state === "held" ? "Waiting for host resources" : engine.resourceAdmission.state === "disabled" ? "Host-resource protection disabled" : engine.resourceAdmission.protected ? "Host-resource protection active" : "Host-resource protection unavailable"}</Box>
              {engine.resourceAdmission.headroom && <Typography variant="caption" component="div">
                {engine.resourceAdmission.holdSignal ? `Hold: ${engine.resourceAdmission.holdSignal.replaceAll("_", " ")}. ` : ""}
                Limit: {engine.resourceAdmission.headroom.limit}. {Math.floor(engine.resourceAdmission.headroom.rawBytes / 1024 ** 2)} MiB raw,
                {" "}{Math.floor(engine.resourceAdmission.headroom.cacheCreditBytes / 1024 ** 2)} MiB cache credit,
                {" "}{Math.floor(engine.resourceAdmission.headroom.effectiveBytes / 1024 ** 2)} MiB effective.
              </Typography>}
              <Typography variant="caption">Accepted work stays queued; existing Runs are not cancelled. {engine.resourceAdmission.observedAt ? `Observed ${engine.resourceAdmission.observedAt}. ` : ""}{engine.resourceAdmission.availableBytes !== undefined ? `${Math.floor(engine.resourceAdmission.availableBytes / 1024 / 1024)} MiB available; ${Math.floor(engine.resourceAdmission.reserveBytes! / 1024 / 1024)} MiB reserved. ` : ""}{engine.resourceAdmission.reason}</Typography>
            </Box> : null}
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 0.5 }}>Provider/host default: {engine.models.find((model) => model.id === engine.defaultModel)?.label ?? engine.defaultModel ?? "provider default"}{engine.defaultEffort ? ` · ${engine.defaultEffort} effort` : ""}</Typography>
            {engine.cliVersion ? <Typography variant="caption" color="text.secondary" sx={{ display: "block", overflowWrap: "anywhere" }}>CLI {engine.cliVersion} · model inventory only; individual model access may differ.</Typography> : null}
            {engineCanTestAccess(engine) ? <Button size="small" sx={{ mt: 1 }} disabled={Boolean(recheckingEngineId)} onClick={() => onTestAccess(engine)}>
              {recheckingEngineId === engine.id ? "Testing…" : "Test Access"}
            </Button> : null}
          </Box>;
        })}
        {error ? <Alert severity="error">{error}</Alert> : null}
      </Stack>
  );
}
