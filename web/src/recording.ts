import {api} from './api';
import type {LineMark, Take} from '@studio/runtime/types';

// Browser recording shared by the teleprompter and the media recorder.

export type Capture = 'camera' | 'voice' | 'screen' | 'screen+camera';

export const captureLabel: Record<Capture, string> = {
  camera: '🎥 Camera',
  voice: '🎙 Voice only',
  screen: '🖥 Screen + mic',
  'screen+camera': '🖥 Screen + 🎥 camera',
};

export interface Streams {
  /** Camera with mic, or mic only for voice. */
  camera?: MediaStream;
  /** Screen video; for screen-only captures it also carries the mic. */
  screen?: MediaStream;
}

export const openCamera = (video: boolean) =>
  navigator.mediaDevices.getUserMedia({
    audio: {echoCancellation: true, noiseSuppression: true},
    video: video ? {width: 1920, height: 1080, facingMode: 'user'} : false,
  });

/** Asks for a screen to share. Must run inside a click handler. Screen-only captures get the mic mixed in. */
export async function openScreen(withMic: boolean): Promise<MediaStream> {
  const screen = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: 30}, audio: true});
  if (!withMic) return screen;
  const mic = await openCamera(false);
  return new MediaStream([...screen.getVideoTracks(), ...mic.getAudioTracks()]);
}

export interface Recording {
  recorder: MediaRecorder;
  /** Stops and resolves with what was recorded. */
  stop: () => Promise<Blob>;
  /** Stops and throws the data away. */
  cancel: () => void;
}

/**
 * Starts recording a stream. Browsers disagree on formats (Safari prefers MP4, Firefox only WebM) and some
 * report a format as supported but refuse to start, so try each until one starts.
 */
export function record(stream: MediaStream, onError: (message: string) => void): Recording {
  const video = stream.getVideoTracks().length > 0;
  const types = video
    ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm', '']
    : ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', ''];
  const failures: string[] = [];
  for (const type of types) {
    if (type && !MediaRecorder.isTypeSupported(type)) continue;
    try {
      const chunks: Blob[] = [];
      const recorder = new MediaRecorder(stream, type ? {mimeType: type} : undefined);
      recorder.ondataavailable = (e) => void (e.data.size && chunks.push(e.data));
      recorder.onerror = (e) => onError(`Recording failed: ${(e as ErrorEvent).error?.message ?? 'unknown error'}`);
      recorder.start(1000);
      const blob = () => {
        if (!chunks.length) throw new Error('The browser stopped recording without producing any data. Try again, or try another browser.');
        return new Blob(chunks, {type: recorder.mimeType || chunks[0].type});
      };
      return {
        recorder,
        stop: () =>
          new Promise<Blob>((resolve, reject) => {
            const done = () => {
              try {
                resolve(blob());
              } catch (e) {
                reject(e);
              }
            };
            if (recorder.state === 'inactive') return done();
            recorder.onstop = done;
            recorder.stop();
            // Use what was collected if the browser never fires "stop".
            setTimeout(done, 2000);
          }),
        cancel: () => {
          recorder.onstop = null;
          if (recorder.state !== 'inactive') recorder.stop();
        },
      };
    } catch (e) {
      failures.push(`${type || 'default'}: ${(e as Error).message}`);
    }
  }
  throw new Error(`This browser could not start recording.\n${failures.join('\n')}`);
}

export interface TakeFields {
  kind: Take['kind'];
  label?: string;
  note?: string;
  panelId?: string;
  source?: 'recording' | 'upload';
  trimStartSec?: number;
  scriptStartSec?: number;
  scriptEndSec?: number;
  panelIds?: string[];
  syncGroup?: string;
  /** Self-paced takes: when each line began. */
  lineMarks?: LineMark[];
}

export function uploadTake(blob: Blob, fields: TakeFields): Promise<Take> {
  const form = new FormData();
  const ext = blob instanceof File ? blob.name.split('.').pop() : blob.type.includes('mp4') ? 'mp4' : 'webm';
  form.append('file', blob, `take.${ext}`);
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === '') continue;
    form.append(k, Array.isArray(v) ? JSON.stringify(v) : String(v));
  }
  return api<Take>(`/api/project/takes`, {body: form});
}

export const newSyncGroup = () => `g-${Math.random().toString(16).slice(2, 10)}`;
