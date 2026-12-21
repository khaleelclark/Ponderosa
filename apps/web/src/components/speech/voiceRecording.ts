export function recordingMimeType(supported:(mime:string)=>boolean):string|undefined {
 return ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(supported);
}
export function recordingExtension(mime:string):string {
 return mime==='audio/mp4'?'m4a':mime==='audio/ogg'?'ogg':mime==='audio/webm'?'webm':'audio';
}

// Existing recordings carry this name across download, reattachment, and history.
export function isVoiceRecording(attachment: { name: string; mediaType: string }): boolean {
  return attachment.mediaType.startsWith("audio/") &&
    /^Voice message \d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.(?:webm|ogg|m4a)$/u.test(attachment.name);
}
