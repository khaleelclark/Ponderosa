import { Box, Paper, Stack, Typography } from "@mui/material";
import type { DecisionPrompt } from "../../decisions";
import { DecisionQuestionContent } from "./DecisionQuestionContent";
import { DecisionActions } from "./DecisionActions";

export function DecisionCard({
  decision,
  title,
  context,
  onResolved,
  onRetentionChange,
  inline,
  onOpen,
  onDismiss,
}: {
  decision: DecisionPrompt;
  title?: string;
  context?: string;
  onResolved?(): void;
  onRetentionChange?(decision: DecisionPrompt, retain: boolean): void;
  inline?: boolean;
  onOpen?(): void;
  onDismiss?(): void;
}): JSX.Element {
  return (
    <Paper variant="outlined" component="section" aria-label="Decision" sx={inline
      ? { border: 0, bgcolor: "transparent", px: 1.25, pb: 0.75 }
      : { p: 1.5 }}>
      <Stack spacing={inline ? 0.5 : 1.25}>
        <DecisionActions decision={decision} onResolved={onResolved} onRetentionChange={onRetentionChange} inline={inline} onOpen={onOpen} onDismiss={onDismiss}>
        <Box>
          {decision.questions ? decision.questions.map((question, index) => <Box key={question.id} sx={{ mt: index ? 2 : 0 }}>
            {decision.questions!.length > 1 ? <Typography variant="caption">Question {index + 1} of {decision.questions!.length}</Typography> : null}
            <DecisionQuestionContent {...question} projectId={decision.projectId} />
          </Box>) : <DecisionQuestionContent question={title ?? decision.question ?? "Decision"} context={context ?? decision.context} projectId={decision.projectId} />}
        </Box>
        </DecisionActions>
      </Stack>
    </Paper>
  );
}
