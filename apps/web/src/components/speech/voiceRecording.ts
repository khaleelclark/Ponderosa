export function recordingMimeType(supported:(mime:string)=>boolean):string|undefined {
 return ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(supported);
}
export function recordingExtension(mime:string):string {
 return mime==='audio/mp4'?'m4a':mime==='audio/ogg'?'ogg':mime==='audio/webm'?'webm':'audio';
}

// File.type survives draft IndexedDB structured cloning. Hex retains case
// through File's MIME normalization. Uploads send the decoded UTF-8 prefix.
const transcriptParameter = ";ponderosa-voice-transcript=";

export function voiceRecordingFile(file: File, transcript: string): File {
  const encoded = new TextEncoder().encode(transcript);
  const hex = Array.from(encoded, byte => byte.toString(16).padStart(2, "0")).join("");
  return new File([file], file.name, {
    type: file.type + transcriptParameter + hex,
    lastModified: file.lastModified,
  });
}

export function ordinaryAttachmentFile(file: File): File {
  const marker = file.type.indexOf(transcriptParameter);
  return marker < 0 ? file : new File([file], file.name, {
    type: file.type.slice(0, marker),
    lastModified: file.lastModified,
  });
}

function voiceTranscriptBytes(file: File): Uint8Array<ArrayBuffer> | undefined {
  const marker = file.type.indexOf(transcriptParameter);
  if (marker < 0) return undefined;
  const hex = file.type.slice(marker + transcriptParameter.length);
  return Uint8Array.from(hex.match(/.{2}/gu) ?? [], byte => Number.parseInt(byte, 16));
}

export function reviewedVoiceTranscript(file: File): string | undefined {
  const bytes = voiceTranscriptBytes(file);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

export function attachmentUpload(file: File): { body: Blob; headers: Record<string, string> } {
  const transcript = voiceTranscriptBytes(file);
  if (transcript === undefined) {
    return { body: file, headers: { "x-ponderosa-media-type": file.type || "application/octet-stream" } };
  }
  return {
    body: new Blob([transcript, file]),
    headers: {
      "x-ponderosa-media-type": file.type.split(transcriptParameter, 1)[0]!,
      "x-ponderosa-voice-transcript-bytes": String(transcript.length),
    },
  };
}
