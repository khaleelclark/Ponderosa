import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import { Box, Paper, Typography } from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DecisionDto } from "@ponderosa/core";
import { api } from "../../api";
import { productApiPath } from "../../api/productScope";
import { queryKeys } from "../../queryKeys";
import { workspaceRead } from "../../workspaceAvailability";
import { WorkspaceQueryError } from "../WorkspaceQueryError";
import { composerTraySx } from "../chat/Composer.styles";
import type { DecisionPrompt } from "../../decisions";
import { DecisionCard } from "./DecisionCard";

export const DECISION_IDLE_COLLAPSE_MS = 60_000;
type Props = { projectId: string; conversationId: string; agentId?: string; active?: boolean; decisions?: readonly DecisionDto[]; focusDecisionId?: string; agentTitle?(id: string): string | undefined };

function PendingQuestion({ decision, active, focused, title, onRetentionChange }: {
  decision: DecisionPrompt; active: boolean; focused: boolean; title: string;
  onRetentionChange(decision: DecisionPrompt, retain: boolean): void;
}) {
  const [expanded, setExpanded] = useState(true);
  const element = useRef<HTMLDetailsElement>(null), summary = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const resetIdle = useCallback(() => {
    clearTimeout(timer.current);
    if (!expanded || !active) return;
    timer.current = setTimeout(() => {
      if (element.current?.contains(document.activeElement)) summary.current?.focus({ preventScroll: true });
      setExpanded(false);
    }, DECISION_IDLE_COLLAPSE_MS);
  }, [expanded, active]);
  useEffect(() => { resetIdle(); return () => clearTimeout(timer.current); }, [resetIdle]);
  useEffect(() => {
    if (!active || !focused) return;
    setExpanded(true); summary.current?.focus({ preventScroll: true });
  }, [active, focused]);
  return <Box component="details" ref={element} id={`decision:${decision.id}`} open={expanded}
    onToggle={event => {
      const open = event.currentTarget.open; setExpanded(open);
      if (open) {
        const input = element.current?.querySelector('textarea');
        if (input?.getClientRects().length) input.focus({ preventScroll: true });
      } else if (element.current?.contains(document.activeElement)) summary.current?.focus({ preventScroll: true });
    }}
    onInputCapture={resetIdle} onPointerDownCapture={resetIdle} onKeyDownCapture={resetIdle} onFocusCapture={resetIdle} onScrollCapture={resetIdle}
    sx={{
      minWidth: 0,
      "& > summary": {
        cursor: "pointer", minHeight: 32, display: "flex", alignItems: "center",
        justifyContent: "space-between", gap: 1, px: 1.25, outlineOffset: -2,
        "&::-webkit-details-marker": { display: "none" },
        "@media (pointer: coarse)": { minHeight: 44 },
      },
      "&[open] > summary svg": { transform: "rotate(180deg)" },
      "& + details": { borderTop: 1, borderColor: "divider" },
    }}>
    <summary ref={summary}>
      <Typography component="span" variant="body2" fontWeight={650} sx={{ overflowWrap: "anywhere" }}>Question from {title}</Typography>
      <ExpandMoreIcon fontSize="small" />
    </summary>
    <DecisionCard decision={decision} inline onRetentionChange={onRetentionChange} onDismiss={() => {
      summary.current?.focus({ preventScroll: true }); setExpanded(false);
    }} />
  </Box>;
}

function ScopedDecisionPanel({ projectId, conversationId, agentId, active = true, decisions, focusDecisionId, agentTitle }: Props) {
  const query = useQuery({ queryKey: [...queryKeys.decisions.all, 'chat-panel', productApiPath('/api/decisions'), projectId, conversationId, agentId],
    queryFn: ({ signal }) => api.listDecisions({ projectId, conversationId, ...(agentId ? { agentId } : {}), status: 'pending' }, signal), enabled: active && decisions === undefined });
  const focused = useQuery({
    queryKey:[...queryKeys.decisions.all,'chat-panel-focus',productApiPath('/api/decisions'),projectId,conversationId,agentId,focusDecisionId],
    queryFn:({signal})=>api.listDecisions({id:focusDecisionId,projectId,conversationId,agentId},signal),
    enabled:active&&Boolean(focusDecisionId)&&decisions===undefined,
  });
  // Retain only the existing mounted response owner while its approval/action
  // completion is pending or uncertain. Canonical Decision state stays in Query.
  const [retained, setRetained] = useState(new Map<string, DecisionPrompt>());
  const retain = useCallback((decision: DecisionPrompt, keep: boolean) => setRetained(previous => {
    if (keep ? previous.get(decision.id) === decision : !previous.has(decision.id)) return previous;
    const next = new Map(previous); if (keep) next.set(decision.id, decision); else next.delete(decision.id); return next;
  }), []);
  const belongs = (decision:DecisionDto) => decision.projectId === projectId && (decision.conversationId === conversationId || (!decision.conversationId && agentId && decision.agentId === agentId)) && (!agentId || decision.agentId === agentId);
  // The exact read checks the owning Chat even for an Agent-scoped decision.
  const exact = focused.data?.find(decision=>decision.id===focusDecisionId&&decision.projectId===projectId
    &&(!decision.conversationId||decision.conversationId===conversationId)&&(!agentId||decision.agentId===agentId));
  const pending = (decisions ?? query.data ?? []).filter(decision=>belongs(decision)&&decision.status==='pending'&&decision.id!==exact?.id);
  if(exact?.status==='pending')pending.unshift(exact);
  const receipt=exact&&exact.status!=='pending'?exact:undefined;
  const receiptHeading=useRef<HTMLElement>(null);
  useEffect(()=>{if(receipt&&active)receiptHeading.current?.focus({preventScroll:true});},[receipt?.id,active]);
  const questions = [...new Map<string, DecisionPrompt>([...retained, ...pending.map(decision => [decision.id, decision] as const)]).values()];
  if (!questions.length && !receipt && !focused.isError && (decisions !== undefined || !query.isError)) return null;
  return <Paper variant="outlined" role="region" aria-label="Chat Questions" hidden={!active} sx={{
    ...composerTraySx,
    display: active ? "block" : "none",
    maxHeight: "min(45dvh, max(76px, calc(var(--ponderosa-app-viewport-block-size, 100dvh) - 12rem)))",
    overflowY: "auto", overflowX: "hidden", overscrollBehavior: "contain",
  }}>
    {decisions === undefined && <WorkspaceQueryError read={workspaceRead(`questions:${conversationId}`, 'Questions', query)} />}
    <WorkspaceQueryError read={workspaceRead(`questions:${conversationId}:focused`, 'Selected question', focused, active&&Boolean(focusDecisionId))} />
    {receipt?.appApproval ? <DecisionCard decision={receipt} inline /> : receipt&&<Box sx={{p:1.25,overflowWrap:'anywhere'}}>
      <Typography ref={receiptHeading} tabIndex={-1} variant="subtitle2">{receipt.status==='resolved'?'Decision recorded':'Decision cancelled'}</Typography>
      <Typography variant="body2">{receipt.question}</Typography>
      {receipt.response?.optionId&&<Typography variant="body2">{receipt.options.find(option=>option.id===receipt.response?.optionId)?.label??'Selection recorded'}</Typography>}
      {receipt.response?.text&&<Typography variant="body2" sx={{whiteSpace:'pre-wrap'}}>{receipt.response.text}</Typography>}
    </Box>}
    {questions.map(decision => <PendingQuestion key={decision.id} decision={decision} active={active} focused={focusDecisionId === decision.id}
      title={agentTitle?.(decision.agentId ?? '') ?? 'Agent'} onRetentionChange={retain} />)}
  </Paper>;
}

/** Ownership changes remount presentation, never another Chat's answer draft. */
export function ChatDecisionPanel(props: Props) {
  return <ScopedDecisionPanel key={JSON.stringify([productApiPath('/api/decisions'), props.projectId, props.conversationId, props.agentId])} {...props} />;
}
