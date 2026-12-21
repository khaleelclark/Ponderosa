import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  TextField,
  type DialogProps,
} from "@mui/material";
import type { ReactNode } from "react";
import {WorkflowInspectorPage} from "./branches/WorkflowInspectorPage";
import { useEffect, useRef, useState } from "react";

interface FormDialogShellProps {
  open: boolean;
  inWorkflowInspector?: boolean;
  title: ReactNode;
  children: ReactNode;
  pending?: boolean;
  error?: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  confirmColor?: "primary" | "error";
  confirmDisabled?: boolean;
  cancelLabel?: string;
  focusCancel?: boolean;
  focusConfirm?: boolean;
  disableBackdropClose?: boolean;
  disableRestoreFocus?: boolean;
  prioritizeEscape?: boolean;
  maxWidth?: DialogProps["maxWidth"];
  secondaryAction?: { label: string; onClick(): void; disabled?: boolean };
  onCancel(): void;
  onExited?(): void;
  onConfirm(): void | Promise<unknown>;
}

function FormDialogShell({
  open,
  inWorkflowInspector,
  title,
  children,
  pending = false,
  error,
  confirmLabel,
  pendingLabel,
  confirmColor = "primary",
  confirmDisabled = false,
  cancelLabel = "Cancel",
  focusCancel = false,
  focusConfirm = true,
  disableBackdropClose = false,
  disableRestoreFocus,
  prioritizeEscape,
  maxWidth = "xs",
  secondaryAction,
  onCancel,
  onExited,
  onConfirm,
}: FormDialogShellProps): JSX.Element {
  // Mutation pending arrives on a later render; fence the first click now.
  const confirming = useRef(false);
  const close = (): void => {
    if (!pending && !confirming.current) onCancel();
  };
  const body = <>
        {children}
        {error ? <Alert severity="error" role="alert" sx={{ mt: 2 }}>{error}</Alert> : null}
  </>;
  const secondary = secondaryAction && <Button onClick={secondaryAction.onClick} disabled={pending || secondaryAction.disabled}>{secondaryAction.label}</Button>;
  const confirm = (
    <Button
          autoFocus={!inWorkflowInspector && !focusCancel && focusConfirm}
          color={confirmColor}
          variant="contained"
          loading={pending}
          loadingPosition="start"
          disabled={pending || confirmDisabled}
          onClick={() => {
            if (pending || confirmDisabled || confirming.current) return;
            confirming.current = true;
            try {
              const submission = onConfirm();
              if (submission) {
                // The caller owns error presentation; settlement only releases the click fence.
                void submission.then(() => { confirming.current = false; }, () => { confirming.current = false; });
              } else confirming.current = false;
              return submission;
            } catch (error) {
              confirming.current = false;
              throw error;
            }
          }}
        >
          {pending ? pendingLabel ?? `${confirmLabel.replace(/\s+$/, "")}…` : confirmLabel}
        </Button>
  );
  if (inWorkflowInspector) return open
    ? <WorkflowInspectorPage title={title} pending={pending} onBack={close} actions={<>{secondary}{confirm}</>}>{body}</WorkflowInspectorPage>
    : <></>;
  return (
    <Dialog open={open} onClose={(_event, reason) => {
      if (reason !== "backdropClick" || !disableBackdropClose) close();
    }} fullWidth maxWidth={maxWidth} disableRestoreFocus={disableRestoreFocus}
      data-prioritize-escape={prioritizeEscape || undefined}
      aria-busy={pending || undefined} slotProps={{ transition: { onExited } }}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent sx={secondary ? { overflowWrap: "anywhere" } : undefined}>{body}</DialogContent>
      <DialogActions disableSpacing={Boolean(secondary)} sx={secondary ? {
        flexWrap: "wrap", gap: 0.5, "& .MuiButton-root": { minHeight: 44, textAlign: "center" },
      } : undefined}>
        <Button autoFocus={focusCancel} onClick={close} disabled={pending}>{cancelLabel}</Button>
        {secondary}
        {confirm}
      </DialogActions>
    </Dialog>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  inWorkflowInspector?: boolean;
  title: ReactNode;
  children: ReactNode;
  confirmLabel?: string;
  pendingLabel?: string;
  pending?: boolean;
  error?: ReactNode;
  confirmDisabled?: boolean;
  cancelLabel?: string;
  focusCancel?: boolean;
  focusConfirm?: boolean;
  disableBackdropClose?: boolean;
  disableRestoreFocus?: boolean;
  prioritizeEscape?: boolean;
  secondaryAction?: FormDialogShellProps["secondaryAction"];
  maxWidth?: DialogProps["maxWidth"];
  onCancel(): void;
  onExited?(): void;
  onConfirm(): void | Promise<unknown>;
}

export function ConfirmDialog({
  confirmLabel = "Continue",
  ...props
}: ConfirmDialogProps): JSX.Element {
  return <FormDialogShell {...props} confirmLabel={confirmLabel} />;
}

export function DestructiveConfirmDialog({
  confirmLabel = "Delete",
  ...props
}: ConfirmDialogProps): JSX.Element {
  return (
    <FormDialogShell
      {...props}
      confirmLabel={confirmLabel}
      confirmColor="error"
    />
  );
}

export interface ResourceDeletionDialogProps
  extends Omit<ConfirmDialogProps, "title"> {
  resourceType: string;
  resourceName?: string;
  title?: ReactNode;
}

/**
 * Shared destructive-action language for workspace resources. Callers provide
 * the resource-specific consequences while the title, confirmation action,
 * pending state, and error treatment remain consistent.
 */
export function ResourceDeletionDialog({
  resourceType,
  resourceName,
  title,
  confirmLabel,
  ...props
}: ResourceDeletionDialogProps): JSX.Element {
  return (
    <DestructiveConfirmDialog
      {...props}
      title={
        title ??
        `Delete ${resourceType}${resourceName ? ` “${resourceName}”` : ""}?`
      }
      confirmLabel={confirmLabel ?? `Delete ${resourceType}`}
    />
  );
}

export interface TextInputDialogProps extends Omit<ConfirmDialogProps, "children" | "onConfirm"> {
  label: string;
  initialValue?: string;
  helperText?: ReactNode;
  validate?(value: string): string | undefined;
  onConfirm(value: string): void;
}

export function TextInputDialog({
  open,
  label,
  initialValue = "",
  helperText,
  validate,
  onConfirm,
  ...props
}: TextInputDialogProps): JSX.Element {
  const [value, setValue] = useState(initialValue);
  const wasOpen = useRef(open);
  const validationError = validate?.(value);

  useEffect(() => {
    if (open && !wasOpen.current) setValue(initialValue);
    wasOpen.current = open;
  }, [initialValue, open]);

  return (
    <ConfirmDialog
      {...props}
      open={open}
      confirmDisabled={Boolean(validationError)}
      onConfirm={() => onConfirm(value)}
    >
      <TextField
        autoFocus
        fullWidth
        label={label}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        error={Boolean(validationError)}
        helperText={validationError ?? helperText}
        sx={{ mt: 1 }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && !props.pending && !validationError) {
            event.preventDefault();
            onConfirm(value);
          }
        }}
      />
    </ConfirmDialog>
  );
}
