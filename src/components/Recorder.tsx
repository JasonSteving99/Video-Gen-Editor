import React, {useEffect, useMemo, useRef, useState} from 'react';
import {api} from '../api';
import type {StoryboardPanel} from '../runtime/types';

/** Records a camera or voice take in the browser, with the panel's narration as a teleprompter. */
export const Recorder: React.FC<{id: string; panels: StoryboardPanel[]; initialPanel?: StoryboardPanel; onClose: () => void}> = ({
  id,
  panels,
  initialPanel,
  onClose,
}) => {
  const [kind, setKind] = useState<'camera' | 'voice'>(initialPanel?.layout === 'animation' ? 'voice' : 'camera');
  const [panelId, setPanelId] = useState(initialPanel?.id ?? '');
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState('');
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [uploading, setUploading] = useState(false);
  const preview = useRef<HTMLVideoElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stopFallback = useRef<() => void>(() => {});
  const panel = panels.find((p) => p.id === panelId);

  useEffect(() => {
    let current: MediaStream | null = null;
    setError('');
    navigator.mediaDevices
      .getUserMedia({audio: {echoCancellation: true, noiseSuppression: true}, video: kind === 'camera' ? {width: 1920, height: 1080, facingMode: 'user'} : false})
      .then((s) => {
        current = s;
        setStream(s);
      })
      .catch((e) => setError(`Could not open the ${kind === 'camera' ? 'camera' : 'microphone'}: ${e.message}`));
    return () => current?.getTracks().forEach((t) => t.stop());
  }, [kind]);

  useEffect(() => {
    if (preview.current && stream) preview.current.srcObject = stream;
  }, [stream, blob]);

  useEffect(() => {
    if (!recording) return;
    const start = Date.now();
    const t = setInterval(() => setElapsed((Date.now() - start) / 1000), 100);
    return () => clearInterval(t);
  }, [recording]);

  const start = () => {
    if (!stream) return;
    setError('');
    const chunks: Blob[] = [];
    let finished = false;
    const finish = (rec: MediaRecorder) => {
      if (finished) return;
      finished = true;
      if (!chunks.length) return setError('The browser stopped recording without producing any data. Try again, or try another browser.');
      setBlob(new Blob(chunks, {type: rec.mimeType || chunks[0].type}));
    };
    // Browsers disagree on what they record (Safari prefers MP4, Firefox only WebM), and some report a
    // format as supported but then refuse to start, so try each one until a recorder actually starts.
    const candidates =
      kind === 'camera'
        ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm', '']
        : ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', ''];
    const failures: string[] = [];
    for (const type of candidates) {
      if (type && !MediaRecorder.isTypeSupported(type)) continue;
      try {
        const rec = new MediaRecorder(stream, type ? {mimeType: type} : undefined);
        rec.ondataavailable = (e) => void (e.data.size && chunks.push(e.data));
        rec.onstop = () => finish(rec);
        rec.onerror = (e) => setError(`Recording failed: ${(e as ErrorEvent).error?.message ?? 'unknown error'}`);
        rec.start(1000);
        recorder.current = rec;
        stopFallback.current = () => finish(rec);
        setBlob(null);
        setElapsed(0);
        setRecording(true);
        return;
      } catch (e) {
        failures.push(`${type || 'default'}: ${(e as Error).message}`);
      }
    }
    setError(`This browser could not start recording.\n${failures.join('\n')}`);
  };
  const stop = () => {
    const rec = recorder.current;
    setRecording(false);
    if (!rec || rec.state === 'inactive') return stopFallback.current();
    rec.stop();
    // Use what was collected if the browser never fires "stop".
    setTimeout(() => stopFallback.current(), 2000);
  };
  const save = async () => {
    if (!blob) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', blob, `take.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`);
      form.append('kind', kind);
      if (panelId) form.append('panelId', panelId);
      form.append('label', `${panel?.title ?? 'Take'} (${kind})`);
      await api(`/api/projects/${id}/takes`, {body: form});
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setUploading(false);
    }
  };

  const playbackUrl = useMemo(() => (blob ? URL.createObjectURL(blob) : null), [blob]);
  useEffect(() => () => void (playbackUrl && URL.revokeObjectURL(playbackUrl)), [playbackUrl]);

  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && !recording && onClose()}>
      <div className="modal recorder">
        <div className="modal-head">
          <h2>Record a take</h2>
          <button className="ghost" onClick={onClose} disabled={recording}>
            ✕
          </button>
        </div>
        <div className="rec-controls">
          <div className="segmented">
            <button className={kind === 'camera' ? 'active' : ''} disabled={recording} onClick={() => setKind('camera')}>
              🎥 Camera + voice
            </button>
            <button className={kind === 'voice' ? 'active' : ''} disabled={recording} onClick={() => setKind('voice')}>
              🎙 Voiceover only
            </button>
          </div>
          <select value={panelId} disabled={recording} onChange={(e) => setPanelId(e.target.value)}>
            <option value="">Not tied to a panel</option>
            {panels.map((p, i) => (
              <option key={p.id} value={p.id}>
                {i + 1}. {p.title}
              </option>
            ))}
          </select>
        </div>
        <div className={`rec-stage ${kind}`}>
          {blob && playbackUrl ? (
            // Separate keys so React mounts a new element: reusing the live preview keeps its srcObject,
            // which wins over src and shows the live camera instead of the recording.
            kind === 'camera' ? <video key="playback" src={playbackUrl} controls autoPlay playsInline /> : <audio src={playbackUrl} controls autoPlay />
          ) : kind === 'camera' ? (
            <video key="live" ref={preview} autoPlay muted playsInline className="mirror" />
          ) : (
            <div className="mic-art">{recording ? '● Recording voiceover' : 'Microphone ready'}</div>
          )}
          {panel?.narration && !blob && <div className="teleprompter">{panel.narration}</div>}
          {recording && <div className="rec-badge">● REC {elapsed.toFixed(1)}s</div>}
        </div>
        {error && <div className="banner error">{error}</div>}
        <div className="modal-foot">
          {!recording && !blob && (
            <button className="record" disabled={!stream} onClick={start}>
              ● Start recording
            </button>
          )}
          {recording && (
            <button className="record active" onClick={stop}>
              ■ Stop
            </button>
          )}
          {blob && !recording && (
            <>
              <button onClick={() => setBlob(null)} disabled={uploading}>
                Retake
              </button>
              <button className="primary" onClick={save} disabled={uploading}>
                {uploading ? 'Processing…' : 'Use this take'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
