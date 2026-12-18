import { Box, Button, FormControl, InputLabel, MenuItem, Select, Slider, Stack, Typography } from "@mui/material";
import { DEFAULT_SPEECH_PREFERENCES, type WorkspacePreferencesDto } from "@ponderosa/core";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { preparePocketFromGesture, usePocketVoice } from "./pocketPlayer";
import { releaseSpeechSurface, resumeSpeech, speechSnapshot, startPocketSpeech, startSpeech, stopSpeech, subscribeSpeech } from "./speechCoordinator";
import { speechSynthesisUnavailableReason } from "./browserSpeech";

export function BrowserVoiceSettings({ preferences, onPreferences }: {
  preferences: WorkspacePreferencesDto;
  onPreferences(patch: Partial<WorkspacePreferencesDto>): void;
}): JSX.Element {
  const ownerId = useId();
  const surface = useRef<HTMLDivElement>(null);
  const playback = useSyncExternalStore(subscribeSpeech, speechSnapshot);
  const current = playback.ownerId === ownerId ? playback : undefined;
  const available = Boolean(preferences.pocketVoiceAvailable);
  const speech = preferences.speech ?? DEFAULT_SPEECH_PREFERENCES;
  const pocket = usePocketVoice(speech, available);
  const status = preferences.pocketVoiceStatus;
  const voiceStatus = status?.state === "checking" ? "Checking Bria…"
    : available ? "Bria is ready."
    : status?.state === "unavailable" && status.reason === "worker_failed" ? "The Engine could not start Bria."
    : "Bria isn’t installed on this Ponderosa Engine.";
  useEffect(() => () => releaseSpeechSurface(ownerId), [ownerId]);
  const saved = preferences.speech?.speed ?? DEFAULT_SPEECH_PREFERENCES.speed;
  const [speed, setSpeed] = useState(saved);
  useEffect(() => setSpeed(saved), [saved]);
  return <Stack spacing={1} ref={surface}>
    <FormControl size="small" sx={{ maxWidth: 360 }}>
      <InputLabel id={`${ownerId}-voice`}>Voice</InputLabel>
      <Select labelId={`${ownerId}-voice`} label="Voice" value={speech.voice ?? (pocket ? "pocket-bria" : "device")} onChange={event => {
        stopSpeech(ownerId);
        onPreferences({ speech: { ...speech, voice: event.target.value as "pocket-bria" | "device" } });
      }}>
        <MenuItem value="pocket-bria" disabled={!available}>Pocket TTS · Bria</MenuItem>
        <MenuItem value="device">Device voice</MenuItem>
      </Select>
    </FormControl>
    <Box><Button disabled={!pocket && Boolean(speechSynthesisUnavailableReason())} onClick={() => {
      if (current?.status === "gesture") { void resumeSpeech(); return; }
      if (current?.status === "loading" || current?.status === "speaking") { stopSpeech(ownerId); return; }
      if (pocket) {
        preparePocketFromGesture();
        startPocketSpeech(ownerId, { kind: "preview" }, speech, () => surface.current);
      } else startSpeech(ownerId, "Hello. This is your device voice for calls and messages.", speech, () => surface.current);
    }}>{current?.status === "gesture" ? "Play voice preview" :
      current?.status === "speaking" || current?.status === "loading" ? "Stop preview" : "Preview"}</Button></Box>
    <Typography variant="body2" color="text.secondary">{voiceStatus}
      {speech.voice === "pocket-bria" && !available && !speechSynthesisUnavailableReason() ? " Using Device voice." : ""}
    </Typography>
    {current?.error && <Typography role="status" color="error">{current.error}</Typography>}
    <Box sx={{maxWidth:360,px:1}}>
      <Typography id="browser-speech-speed">Speaking speed</Typography>
      <Slider aria-labelledby="browser-speech-speed" min={.75} max={1.25} step={.05} value={speed}
        valueLabelDisplay="auto" onChange={(_,value)=>setSpeed(value as number)}
        onChangeCommitted={(_,value)=>onPreferences({speech:{...speech,speed:value as number}})} />
    </Box>
  </Stack>;
}
