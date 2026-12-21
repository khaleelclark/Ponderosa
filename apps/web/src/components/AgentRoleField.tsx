import { TextField, Typography } from "@mui/material";

export function AgentRoleField({ label, placeholder, value, disabled, error, onChange }: {
  label: string;
  placeholder: string;
  value: string;
  disabled: boolean;
  error?: string;
  onChange(value: string): void;
}): JSX.Element {
  return <>
    <TextField label={label} placeholder={placeholder} multiline minRows={3}
      value={value} disabled={disabled} error={Boolean(error)} helperText={error}
      onChange={event => onChange(event.target.value)} />
    <Typography variant="caption" color="text.secondary">Applies when the next Run starts. Active work keeps its accepted instructions.</Typography>
  </>;
}
