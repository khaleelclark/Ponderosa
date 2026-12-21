import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  dictationErrorMessage,
  dictationUnavailableReason,
  speechRecognitionConstructor,
  type BrowserSpeechRecognition,
  type DictationStatus,
} from "./browserSpeech";
import {
  monitorSpeechSurfaceAccessibility,
  speechSurfaceIsAccessible,
} from "./speechSurfaceAccessibility";

import { claimPageCapture, ownsPageCapture } from "./captureCoordinator";
import { speechSharesCapture, stopSpeech } from "./speechCoordinator";

type RequestedEnd = "pause" | "stop";
const DICTATION_SETTLE_TIMEOUT_MS = 3_000;

export interface DictationController {
  abandon(): void;
  endReason?: "natural" | "no-speech" | "network";
  error?: string;
  status: DictationStatus;
  unavailableReason?: string;
  pause(): void;
  resume(): void;
  start(): void;
  stop(): void;
}

export function useDictation(
  onFinalTranscript: (transcript: string) => void,
  onSettlingChange: (settling: boolean) => void,
  surfaceRef: RefObject<HTMLElement | null>,
  continuous = true,
  endOnSpeechEnd: boolean | (() => boolean) = false,
  recordingInput?: { track(): MediaStreamTrack | undefined },
  recoverableErrors: readonly string[] = [],
  callCapture?: { owner: object; acceptResult(words: string, final: boolean): boolean; onStart?(): void; onSpeechEnd?(): void },
  onInterimTranscript?: (transcript: string) => void,
): DictationController {
  const unavailableReason = dictationUnavailableReason();
  const [status, setStatus] = useState<DictationStatus>("ready");
  const [error, setError] = useState<string>();
  const [endReason, setEndReason] = useState<DictationController["endReason"]>();
  const recognitionRef = useRef<BrowserSpeechRecognition>();
  const generationRef = useRef(0);
  const settlingRef = useRef(false);
  const settleTimerRef = useRef<number>();
  const captureCleanupRef = useRef<() => void>();
  const surfaceCleanupRef = useRef<() => void>();
  const requestedEndRef = useRef<RequestedEnd>();
  const errorRef = useRef(false);
  const mountedRef = useRef(true);
  const transcriptHandlerRef = useRef(onFinalTranscript);
  const settlingHandlerRef = useRef(onSettlingChange);
  const interimHandlerRef = useRef(onInterimTranscript);
  interimHandlerRef.current = onInterimTranscript;
  const interimRef = useRef("");
  const updateInterim = useCallback((words: string) => {
    if (interimRef.current === words) return;
    interimRef.current = words;
    interimHandlerRef.current?.(words);
  }, []);
  transcriptHandlerRef.current = onFinalTranscript;
  settlingHandlerRef.current = onSettlingChange;
  const callCaptureRef = useRef(callCapture); callCaptureRef.current = callCapture;

  const updateSettling = useCallback((next: boolean) => {
    if (settlingRef.current === next) return;
    settlingRef.current = next;
    settlingHandlerRef.current(next);
  }, []);

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== undefined) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
  }, []);

  const stopSurfaceMonitoring = useCallback(() => {
    surfaceCleanupRef.current?.();
    surfaceCleanupRef.current = undefined;
  }, []);

  const releaseRecognition = useCallback(
    (recognition: BrowserSpeechRecognition) => {
      try {
        recognition.onstart = null;
      } catch {
        // Continue fencing even if a browser implementation rejects cleanup.
      }
      try {
        recognition.onresult = null;
      } catch {
        // Continue fencing even if a browser implementation rejects cleanup.
      }
      try {
        recognition.onerror = null;
      } catch {
        // Continue fencing even if a browser implementation rejects cleanup.
      }
      try {
        recognition.onend = null;
        recognition.onspeechend = null;
        recognition.onspeechstart = null;
      } catch {
        // Continue fencing even if a browser implementation rejects cleanup.
      }
      if (recognitionRef.current === recognition) {
        recognitionRef.current = undefined;
        updateInterim("");
        captureCleanupRef.current?.();
        captureCleanupRef.current = undefined;
        stopSurfaceMonitoring();
      }
    },
    [stopSurfaceMonitoring, updateInterim],
  );

  const abandonGeneration = useCallback(
    (
      recognition: BrowserSpeechRecognition | undefined,
      generation: number,
      message: string,
      warnAboutPendingSpeech = true,
    ) => {
      if (generationRef.current !== generation) return;
      generationRef.current += 1;
      clearSettleTimer();
      stopSurfaceMonitoring();
      if (recognition) releaseRecognition(recognition);
      requestedEndRef.current = undefined;
      errorRef.current = true;
      if (recognition) {
        try {
          recognition.abort();
        } catch {
          // The generation is already fenced and every callback detached.
        }
      }
      updateSettling(false);
      if (!mountedRef.current) return;
      setError(
        warnAboutPendingSpeech
          ? `${message} Pending speech may not have been added; review the draft before sending.`
          : message,
      );
      setStatus("error");
    },
    [
      clearSettleTimer,
      releaseRecognition,
      stopSurfaceMonitoring,
      updateSettling,
    ],
  );

  const abandonForSurfaceLoss = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    abandonGeneration(
      recognition,
      generationRef.current,
      "Voice dictation stopped because this message composer became inaccessible.",
    );
  }, [abandonGeneration]);

  const scheduleSettleTimeout = useCallback(
    (recognition: BrowserSpeechRecognition, generation: number) => {
      clearSettleTimer();
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = undefined;
        abandonGeneration(
          recognition,
          generation,
          "Voice dictation did not finish in time.",
        );
      }, DICTATION_SETTLE_TIMEOUT_MS);
    },
    [abandonGeneration, clearSettleTimer],
  );

  const begin = useCallback(() => {
    const Recognition = speechRecognitionConstructor();
    if (!Recognition || unavailableReason) return;
    if (!speechSurfaceIsAccessible(surfaceRef.current)) {
      setError(
        "Voice dictation is unavailable while this message composer is inactive.",
      );
      setStatus("error");
      return;
    }
    const call = callCaptureRef.current;
    // React may not yet expose starting while the owned native call is live.
    if(call&&recognitionRef.current)return;
    if (call && !ownsPageCapture(call.owner)) { setError("This call no longer owns microphone capture."); setStatus("error"); return; }
    if (!call || !speechSharesCapture(call.owner)) stopSpeech();
    clearSettleTimer();
    const existingRecognition = recognitionRef.current;
    if (existingRecognition) releaseRecognition(existingRecognition);
    try {
      existingRecognition?.abort();
    } catch {
      // The old generation is detached before the new one starts.
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    requestedEndRef.current = undefined;
    errorRef.current = false;
    updateSettling(true);
    setError(undefined);
    setEndReason(undefined);
    setStatus("starting");

    let recognition: BrowserSpeechRecognition | undefined;
    try {
      recognition = new Recognition();
      if (generationRef.current !== generation || !mountedRef.current) {
        try {
          recognition.abort();
        } catch {
          // A concurrent lifecycle fence already owns this generation.
        }
        return;
      }
      const activeRecognition = recognition;
      recognitionRef.current = activeRecognition;
      // A recording owns the capture lease and supplies its already admitted input.
      captureCleanupRef.current = recordingInput || call ? undefined : claimPageCapture(abandonForSurfaceLoss);
      activeRecognition.continuous = continuous;
      activeRecognition.interimResults = Boolean(endOnSpeechEnd) || Boolean(call) || Boolean(interimHandlerRef.current);
      activeRecognition.lang = navigator.language || "en-US";
      activeRecognition.maxAlternatives = 1;
      // Newer browsers can infer punctuation from speech without spoken commands.
      if ("unspokenPunctuation" in activeRecognition) {
        activeRecognition.unspokenPunctuation = true;
      }
      // Results contain the session's final-result history, not only new words.
      // Track consumed positions so a replayed result cannot duplicate the draft.
      let nextFinalResultIndex = 0;
      let acceptedCallSpeech = false, speechEnded = false;
      const finishUtterance = () => {
        if (generationRef.current !== generation || requestedEndRef.current) return;
        requestedEndRef.current = "stop";setStatus("stopping");scheduleSettleTimeout(activeRecognition,generation);
        try { activeRecognition.stop(); } catch { abandonGeneration(activeRecognition,generation,"Voice dictation could not finish this turn."); }
      };
      const finishOnSpeechEnd = typeof endOnSpeechEnd === "function" ? endOnSpeechEnd() : endOnSpeechEnd;
      if (generationRef.current !== generation) return;
      activeRecognition.onstart = () => {
        if (call && !ownsPageCapture(call.owner)) { abandonForSurfaceLoss(); return; }
        if (generationRef.current === generation && mountedRef.current && !requestedEndRef.current) {
          clearSettleTimer();
          callCaptureRef.current?.onStart?.();
          setStatus("listening");
        }
      };
      activeRecognition.onresult = event => {
        if (generationRef.current !== generation) return;
        if (call && !ownsPageCapture(call.owner)) { abandonForSurfaceLoss(); return; }
        const finalTranscripts: string[] = [];
        const interimTranscripts: string[] = [];
        for (let index = nextFinalResultIndex; index < event.results.length; index += 1) {
          const result = event.results[index];
          const transcript = result?.[0]?.transcript;
          if (!result?.isFinal) {
            if (transcript?.trim() && callCaptureRef.current?.acceptResult(transcript.trim(), false)) acceptedCallSpeech=true;
            if (!interimHandlerRef.current) break;
            if (transcript?.trim()) interimTranscripts.push(transcript.trim());
            continue;
          }
          nextFinalResultIndex = index + 1;
          if (transcript?.trim() && callCaptureRef.current && !callCaptureRef.current.acceptResult(transcript.trim(), true)) continue;
          if(transcript?.trim()&&call)acceptedCallSpeech=true;
          if (transcript?.trim()) {
            finalTranscripts.push(transcript.trim());
          }
        }
        if (finalTranscripts.length) {
          transcriptHandlerRef.current(finalTranscripts.join(" "));
        }
        updateInterim(interimTranscripts.join(" "));
        if(call&&finishOnSpeechEnd&&speechEnded&&acceptedCallSpeech)finishUtterance();
      };
      // Calls finish on a browser speech boundary, then await final results/onend.
      // Ordinary dictation retains its existing continuous/manual behavior.
      activeRecognition.onspeechstart=call?()=>{if(generationRef.current===generation)speechEnded=false;}:null;
      activeRecognition.onspeechend = finishOnSpeechEnd ? () => {
        if(generationRef.current!==generation)return;
        callCaptureRef.current?.onSpeechEnd?.();
        speechEnded=true;
        if(!call||acceptedCallSpeech)finishUtterance();
      } : null;
      activeRecognition.onerror = event => {
        if (generationRef.current !== generation) return;
        if (event.error === "aborted" && requestedEndRef.current) return;
        if (recoverableErrors.includes(event.error)) {
          // A call may outlive a browser recognizer session. Detach before
          // reporting completion; some browsers send a late onend afterward.
          generationRef.current += 1;
          clearSettleTimer();
          releaseRecognition(activeRecognition);
          requestedEndRef.current = undefined;
          updateSettling(false);
          try { activeRecognition.abort(); }
          catch {
            errorRef.current = true;
            setError("Browser microphone cleanup could not be confirmed. Check browser microphone controls and review the draft.");
            setStatus("error");
            return;
          }
          setEndReason(event.error as "no-speech" | "network");
          setStatus("stopped");
          return;
        }
        abandonGeneration(
          activeRecognition,
          generation,
          dictationErrorMessage(event.error, event.message),
        );
      };
      activeRecognition.onend = () => {
        if (generationRef.current !== generation) return;
        generationRef.current += 1;
        const requestedEnd = requestedEndRef.current;
        const hadPendingSpeech = Boolean(interimRef.current);
        clearSettleTimer();
        releaseRecognition(activeRecognition);
        requestedEndRef.current = undefined;
        updateSettling(false);
        if (!mountedRef.current || errorRef.current) return;
        if (hadPendingSpeech) {
          setError("The browser did not finalize the last words. Review the draft before sending.");
        }
        setEndReason("natural");
        setStatus(requestedEnd === "pause" ? "paused" : "stopped");
      };
      if (generationRef.current !== generation) return;

      const stopMonitoring = monitorSpeechSurfaceAccessibility(
        () => surfaceRef.current,
        abandonForSurfaceLoss,
      );
      if (generationRef.current !== generation) {
        stopMonitoring();
        return;
      }
      surfaceCleanupRef.current = stopMonitoring;
      settleTimerRef.current = window.setTimeout(() => {
        settleTimerRef.current = undefined;
        abandonGeneration(activeRecognition, generation, "Voice dictation did not start in time.");
      }, DICTATION_SETTLE_TIMEOUT_MS);
      if (recordingInput) {
        const track = recordingInput.track();
        if (!track || track.readyState !== "live") throw new Error("The recording audio input is no longer available.");
        if (call && !ownsPageCapture(call.owner)) throw new Error("This call no longer owns microphone capture.");
        activeRecognition.start(track);
      } else activeRecognition.start();
    } catch (startError) {
      const detail =
        startError instanceof Error && startError.message.trim()
          ? ` ${startError.message.trim()}`
          : "";
      abandonGeneration(
        recognition,
        generation,
        `Voice dictation could not start.${detail} Check microphone access and try again.`,
        false,
      );
    }
  }, [
    abandonGeneration,
    abandonForSurfaceLoss,
    clearSettleTimer,
    continuous,
    endOnSpeechEnd,
    scheduleSettleTimeout,
    releaseRecognition,
    recordingInput,
    recoverableErrors,
    surfaceRef,
    unavailableReason,
    updateInterim,
    updateSettling,
  ]);

  const abandon = useCallback(() => {
    const recognition = recognitionRef.current;
    generationRef.current += 1;
    clearSettleTimer();
    stopSurfaceMonitoring();
    if (recognition) releaseRecognition(recognition);
    requestedEndRef.current = undefined;
    let failed = false;
    try { recognition?.abort(); } catch {
      failed = true;
      if (mountedRef.current) setError("Browser microphone cleanup could not be confirmed. Check browser microphone controls.");
    }
    updateSettling(false);
    if (mountedRef.current) setStatus(failed ? "error" : "stopped");
  }, [clearSettleTimer, stopSurfaceMonitoring, releaseRecognition, updateSettling]);

  const pause = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    requestedEndRef.current = "pause";
    setStatus("pausing");
    const generation = generationRef.current;
    scheduleSettleTimeout(recognition, generation);
    try {
      recognition.stop();
    } catch (pauseError) {
      abandonGeneration(
        recognition,
        generation,
        pauseError instanceof Error
          ? pauseError.message
          : "Voice dictation could not pause.",
      );
    }
  }, [abandonGeneration, scheduleSettleTimeout]);

  const stop = useCallback(() => {
    const recognition = recognitionRef.current;
    if (!recognition) {
      const wasSettling = settlingRef.current;
      generationRef.current += 1;
      clearSettleTimer();
      stopSurfaceMonitoring();
      requestedEndRef.current = undefined;
      updateSettling(false);
      if (wasSettling) {
        errorRef.current = true;
        setError(
          "Voice dictation stopped before it finished. Pending speech may not have been added; review the draft before sending.",
        );
        setStatus("error");
      } else {
        setStatus("stopped");
      }
      return;
    }
    requestedEndRef.current = "stop";
    setStatus("stopping");
    const generation = generationRef.current;
    scheduleSettleTimeout(recognition, generation);
    try {
      recognition.stop();
    } catch (stopError) {
      abandonGeneration(
        recognition,
        generation,
        stopError instanceof Error
          ? stopError.message
          : "Voice dictation could not stop cleanly.",
      );
    }
  }, [
    abandonGeneration,
    clearSettleTimer,
    scheduleSettleTimeout,
    stopSurfaceMonitoring,
    updateSettling,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    const endForNavigation = () => {
      const recognition = recognitionRef.current;
      if (!recognition && !settlingRef.current) return;
      abandonGeneration(
        recognition,
        generationRef.current,
        "Voice dictation stopped because this page became inactive.",
      );
    };
    window.addEventListener("pagehide", endForNavigation);
    return () => {
      window.removeEventListener("pagehide", endForNavigation);
      mountedRef.current = false;
      generationRef.current += 1;
      clearSettleTimer();
      stopSurfaceMonitoring();
      requestedEndRef.current = "stop";
      const recognition = recognitionRef.current;
      if (recognition) {
        releaseRecognition(recognition);
        try {
          recognition.abort();
        } catch {
          // Unmount already fenced this generation.
        }
      }
      updateSettling(false);
    };
  }, [
    abandonGeneration,
    clearSettleTimer,
    releaseRecognition,
    stopSurfaceMonitoring,
    updateSettling,
  ]);

  return {
    abandon,
    endReason,
    error,
    status,
    unavailableReason,
    pause,
    resume: begin,
    start: begin,
    stop,
  };
}
