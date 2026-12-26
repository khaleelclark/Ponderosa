import {MutationErrorDetails} from "../MutationNotifications";
import LaunchIcon from "@mui/icons-material/Launch";
import {
  Alert,
  Autocomplete,
  Button,
  Checkbox,
  FormControlLabel,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { safeProviderConnectionUrl, type RuntimeElicitationActionDto } from "@ponderosa/core";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api } from "../../api";
import type { DecisionPrompt, DecisionResponse } from "../../decisions";

interface FormField {
  name: string;
  label: string;
  description?: string;
  type: "string" | "number" | "integer" | "boolean";
  required: boolean;
  options?: string[];
  allowOther?: boolean;
  secret?: boolean;
}

interface FormDescription {
  fields: FormField[];
  supported: boolean;
}

function titleCase(value: string): string {
  return value
    .replaceAll(/[_-]+/gu, " ")
    .replaceAll(/\b\p{L}/gu, (letter) => letter.toLocaleUpperCase());
}

function describeForm(action: RuntimeElicitationActionDto | undefined): FormDescription {
  if (!action || action.mode === "url") return { fields: [], supported: true };
  const schema = action.requestedSchema;
  if (schema.type !== undefined && schema.type !== "object") return { fields: [], supported: false };
  if (schema.properties !== undefined &&
      (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties))) {
    return { fields: [], supported: false };
  }
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const required = new Set(Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string")
    : []);
  let supported = schema.required === undefined ||
    (Array.isArray(schema.required) && schema.required.every((item) => typeof item === "string"));
  const fields = Object.entries(properties).flatMap<FormField>(([name, raw]) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      supported = false;
      return [];
    }
    const property = raw as Record<string, unknown>;
    const type = property.type;
    if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
      supported = false;
      return [];
    }
    const options = Array.isArray(property.enum) && property.enum.every((item) => typeof item === "string")
      ? property.enum as string[]
      : undefined;
    if (property.enum !== undefined && (type !== "string" || !options)) supported = false;
    return [{
      name,
      label: typeof property.title === "string" && property.title.trim() ? property.title : titleCase(name),
      ...(typeof property.description === "string" ? { description: property.description } : {}),
      type,
      required: required.has(name),
      ...(options ? { options, allowOther: property["x-allow-other"] === true } : {}),
      ...(property.writeOnly === true || property.format === "password" ? { secret: true } : {}),
    }];
  });
  if ([...required].some((name) => !Object.hasOwn(properties, name))) supported = false;
  return { fields, supported };
}

export function RuntimeElicitationActions({
  decision,
  pending,
  error,
  onRespond,
}: {
  decision: DecisionPrompt;
  pending: boolean;
  error?: string;
  onRespond(response: DecisionResponse): Promise<unknown>;
}): JSX.Element {
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [otherOpen, setOtherOpen] = useState(false);
  const [otherText, setOtherText] = useState("");
  const action = useQuery({
    queryKey: ["decision-action", decision.id],
    queryFn: () => api.getDecisionAction(decision.id),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const form = useMemo(() => describeForm(action.data), [action.data]);
  const fields = form.fields;
  const bareConfirmation = decision.options.some(
    (option) => option.id === "allow_run",
  );
  const allowForRun = bareConfirmation;
  const allowBrowsing = decision.options.some(option => option.id === "allow_chat_browsing");
  const submitDisabled =
    pending ||
    !form.supported ||
    (fields.length === 0 && !bareConfirmation);
  const provider = titleCase(decision.runtimeAction?.serverName ?? "Provider");
  const submit = async (): Promise<void> => {
    const content: Record<string, unknown> = {};
    const nextErrors: Record<string, string> = {};
    for (const field of fields) {
      const value = values[field.name];
      if (field.type === "boolean") {
        if (field.required || value !== undefined) content[field.name] = value === true;
        continue;
      }
      if (field.required && (value === undefined || value === "")) {
        nextErrors[field.name] = `${field.label} is required.`;
        continue;
      }
      if (value === undefined || value === "") continue;
      if (field.type === "number" || field.type === "integer") {
        const number = Number(value);
        if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number))) {
          nextErrors[field.name] = `Enter a valid ${field.type}.`;
          continue;
        }
        content[field.name] = number;
      } else {
        content[field.name] = value;
      }
    }
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length) return;
    await onRespond({ optionId: "submit", content });
  };
  const submitOther = async (): Promise<void> => {
    const text = otherText.trim();
    if (!text) return;
    await onRespond({ text });
  };
  const otherResponse = otherOpen ? (
    <Stack spacing={0.75}>
      <TextField
        autoFocus
        fullWidth
        multiline
        minRows={2}
        label="Tell The Agent What You Want Instead"
        value={otherText}
        onChange={(event) => setOtherText(event.target.value)}
      />
      <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap">
        <Button size="small" variant="contained" disabled={pending || !otherText.trim()} onClick={() => void submitOther()}>Send To Agent</Button>
        <Button size="small" color="inherit" disabled={pending} onClick={() => { setOtherOpen(false); setOtherText(""); }}>Cancel</Button>
      </Stack>
      <Typography variant="caption" color="text.secondary">
        This declines the provider request and sends your response to the Agent.
      </Typography>
    </Stack>
  ) : null;

  if (action.isPending) return <Typography variant="body2" color="text.secondary">Preparing request…</Typography>;
  if (action.isError || !action.data) {
    return <Alert severity="warning">{action.error instanceof Error ? action.error.message : "This connection request is no longer available."}</Alert>;
  }

  if (action.data.mode === "url") {
    const connectionUrl = safeProviderConnectionUrl(action.data.url);
    if (!connectionUrl) {
      return <Alert severity="warning">This provider supplied an unsafe connection link. Ask the Agent to try another connection method.</Alert>;
    }
    const secureConnection = new URL(connectionUrl).protocol === "https:";
    return (
      <Stack spacing={1}>
        <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap">
          <Button
            component="a"
            href={connectionUrl}
            target="_blank"
            rel="noreferrer"
            variant="contained"
            size="small"
            endIcon={<LaunchIcon />}
          >
            Connect {provider}
          </Button>
          <Button size="small" disabled={pending} onClick={() => void onRespond({ optionId: "accept" })}>
            I&apos;ve Connected
          </Button>
          <Button size="small" color="inherit" disabled={pending} onClick={() => void onRespond({ optionId: "decline" })}>
            Not Now
          </Button>
          <Button size="small" color="inherit" disabled={pending} onClick={() => setOtherOpen(true)}>Other</Button>
        </Stack>
        <Typography variant="caption" color="text.secondary">
          The {secureConnection ? "secure" : "local"} connection opens in a new tab. Return here and confirm when it is complete.
        </Typography>
        {otherResponse}
        <MutationErrorDetails title="Decision Response Needs Review" error={error}/>
      </Stack>
    );
  }

  return (
    <Stack spacing={1.25}>
      <Typography variant="body2">{action.data.message}</Typography>
      {fields.map((field) => field.type === "boolean" ? (
        <Stack key={field.name} spacing={0}>
          <FormControlLabel
            control={<Checkbox checked={values[field.name] === true} onChange={(event) => {
              setValues((current) => ({ ...current, [field.name]: event.target.checked }));
              setFieldErrors((current) => {
                const { [field.name]: _removed, ...rest } = current;
                return rest;
              });
            }} />}
            label={`${field.label}${field.required ? " *" : ""}`}
          />
          {fieldErrors[field.name] || field.description ? <Typography variant="caption"
            color={fieldErrors[field.name] ? "error" : "text.secondary"}>{fieldErrors[field.name] ?? field.description}</Typography> : null}
        </Stack>
      ) : field.options?.length && field.allowOther ? (
        <Autocomplete
          key={field.name}
          freeSolo
          options={field.options}
          inputValue={String(values[field.name] ?? "")}
          onInputChange={(_event, value) => {
            setValues((current) => ({ ...current, [field.name]: value }));
            setFieldErrors((current) => {
              const { [field.name]: _removed, ...rest } = current;
              return rest;
            });
          }}
          renderInput={(params) => <TextField {...params} fullWidth size="small" label={field.label}
            required={field.required} type={field.secret ? "password" : "text"}
            error={Boolean(fieldErrors[field.name])} helperText={fieldErrors[field.name] ?? field.description} />}
        />
      ) : (
        <TextField
          key={field.name}
          fullWidth
          size="small"
          label={field.label}
          required={field.required}
          multiline={field.type === "string" && !field.options?.length && !field.secret}
          minRows={field.type === "string" && !field.options?.length && !field.secret ? 2 : undefined}
          type={field.secret ? "password" : field.type === "number" || field.type === "integer" ? "number" : "text"}
          value={String(values[field.name] ?? "")}
          error={Boolean(fieldErrors[field.name])}
          helperText={fieldErrors[field.name] ?? field.description}
          select={Boolean(field.options?.length)}
          onChange={(event) => {
            setValues((current) => ({ ...current, [field.name]: event.target.value }));
            setFieldErrors((current) => {
              const { [field.name]: _removed, ...rest } = current;
              return rest;
            });
          }}
        >
          {field.options?.map((option) => <MenuItem key={option} value={option}>{option}</MenuItem>)}
        </TextField>
      ))}
      {!form.supported || (fields.length === 0 && !bareConfirmation) ? (
        <Alert severity="warning">
          This provider requested a form Ponderosa cannot safely display.
          Choose Other to tell the Agent how to proceed.
        </Alert>
      ) : null}
      {fields.length ? <Typography variant="caption" color="text.secondary">
        Your answers go directly to the provider and are not saved in Ponderosa.
      </Typography> : null}
      <Stack direction="row" spacing={0.75} useFlexGap flexWrap="wrap">
        <Button
          size="small"
          variant="contained"
          disabled={submitDisabled}
          onClick={() => void submit()}
        >
          {action.data.nativeApproval?.kind === "question"
            ? "Send Answers"
            : action.data.nativeApproval
            ? "Respond To Native Request"
            : fields.length > 0
            ? "Submit"
            : bareConfirmation
              ? "Allow Once"
              : "Submit"}
        </Button>
        {allowForRun ? <Button size="small" disabled={pending} onClick={() => void onRespond({ optionId: "allow_run" })}>Allow For This Run</Button> : null}
        {allowBrowsing && <Button size="small" disabled={pending} onClick={() => void onRespond({ optionId: "allow_chat_browsing" })}>
          Always allow browsing in this Chat
        </Button>}
        <Button size="small" color="inherit" disabled={pending} onClick={() => void onRespond({ optionId: "decline" })}>Not Now</Button>
        <Button size="small" color="inherit" disabled={pending} onClick={() => setOtherOpen(true)}>Other</Button>
      </Stack>
      {allowForRun ? <Typography variant="caption" color="text.secondary">
        {allowBrowsing
          ? "Chat access covers navigation, page snapshots, typing without Enter and closing pages on any site. Clicks and uploads keep their usual prompts."
          : <>Allow for this run remembers only this exact {provider} confirmation.</>}
      </Typography> : null}
      {otherResponse}
      <MutationErrorDetails title="Decision Response Needs Review" error={error}/>
    </Stack>
  );
}
