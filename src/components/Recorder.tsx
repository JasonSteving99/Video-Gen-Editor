import React, {useEffect, useMemo, useRef, useState} from 'react';
import {captureLabel, newSyncGroup, openCamera, openScreen, record, uploadTake, type Capture, type Recording, type Streams} from '../recording';
import type {StoryboardPanel} from '../runtime/types';

/**
 * Free recording without the teleprompter: camera, voice, screen, or screen and camera at once.
 * Screen + camera saves two takes that share a clock, so the director can cut between them in sync.
 */
export const Recorder: React.FC<{id: string; panels: StoryboardPanel[]; onClose: () => void}> = ({id, panels, onClose}) => {
  const [capture, setCapture] = useState<Capture>('screen+camera');
  const [panelId, setPanelId] = useState('');
  const [note, setNote] = useState('');
  const [streams, setStreams] = useState<Streams>({});
  const [error, setError] = useState('');
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState<{camera?: Blob; screen?: Blob} | null>(null);
  const [uploading, setUploading] = useState(false);
  const active = useRef<{camera?: Recording; screen?: Recording}>({});
  const cameraView = useRef<HTMLVideoElement>(null);
  const screenView = useRef<HTMLVideoElement>(null);
  const usesCamera = capture === 'camera' || capture === 'voice' || capture === 'screen+camera';
  const usesScreen = capture === 'screen' || capture === 'screen+camera';

  // The camera opens right away; the screen only on Start, since the browser asks which screen to share.
  useEffect(() => {
    if (!usesCamera) return;
    let current: MediaStream | null = null;
    setError('');
    openCamera(capture !== 'voice')
      .then((s) => {
        current = s;
        setStreams((prev) => ({...prev, camera: s}));
      })
      .catch((e) => setError(`Could not open the ${capture === 'voice' ? 'microphone' : 'camera'}: ${e.message}`));
    return () => {
      current?.getTracks().forEach((t) => t.stop());
      setStreams((prev) => ({...prev, camera: undefined}));
    };
  }, [capture, usesCamera]);

  // Stop sharing the screen if the modal closes mid-take.
  const screenRef = useRef<MediaStream | undefined>(undefined);
  screenRef.current = streams.screen;
  useEffect(() => () => screenRef.current?.getTracks().forEach((t) => t.stop()), []);

  useEffect(() => {
    if (cameraView.current && streams.camera) cameraView.current.srcObject = streams.camera;
    if (screenView.current && streams.screen) screenView.current.srcObject = streams.screen;
  }, [streams, result]);

  useEffect(() => {
    if (!recording) return;
    const startAt = Date.now();
    const t = setInterval(() => setElapsed((Date.now() - startAt) / 1000), 100);
    return () => clearInterval(t);
  }, [recording]);

  const start = async () => {
    setError('');
    try {
      const screen = usesScreen ? await openScreen(capture === 'screen') : undefined;
      if (usesCamera && !streams.camera) throw new Error('The camera is not ready.');
      const fail = (m: string) => setError(m);
      // Stop the take if the user ends sharing from the browser's own bar.
      screen?.getVideoTracks()[0]?.addEventListener('ended', () => void stop());
      active.current = {screen: screen ? record(screen, fail) : undefined, camera: usesCamera ? record(streams.camera!, fail) : undefined};
      setStreams((prev) => ({...prev, screen}));
      setResult(null);
      setElapsed(0);
      setRecording(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const stop = async () => {
    const a = active.current;
    if (!a.camera && !a.screen) return;
    active.current = {};
    setRecording(false);
    try {
      const [camera, screen] = await Promise.all([a.camera?.stop(), a.screen?.stop()]);
      setResult({camera, screen});
    } catch (e) {
      setError((e as Error).message);
    }
    setStreams((prev) => {
      prev.screen?.getTracks().forEach((t) => t.stop());
      return {...prev, screen: undefined};
    });
  };

  const save = async () => {
    if (!result) return;
    setUploading(true);
    try {
      const panel = panels.find((p) => p.id === panelId);
      const base = panel?.title ?? new Date().toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
      const syncGroup = result.camera && result.screen ? newSyncGroup() : undefined;
      const common = {panelId, note, syncGroup, source: 'recording' as const};
      await Promise.all([
        result.screen && uploadTake(id, result.screen, {...common, kind: 'screen', label: `${base} (screen)`}),
        result.camera && uploadTake(id, result.camera, {...common, kind: capture === 'voice' ? 'voice' : 'camera', label: `${base} (${capture === 'voice' ? 'voice' : 'camera'})`}),
      ]);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setUploading(false);
    }
  };

  const playback = useMemo(() => {
    const blob = result?.screen ?? result?.camera;
    return blob ? URL.createObjectURL(blob) : null;
  }, [result]);
  useEffect(() => () => void (playback && URL.revokeObjectURL(playback)), [playback]);

  return (
    <div className="modal-backdrop" onClick={(e) => e.target === e.currentTarget && !recording && onClose()}>
      <div className="modal recorder">
        <div className="modal-head">
          <h2>Record media</h2>
          <button className="ghost" onClick={onClose} disabled={recording}>
            ✕
          </button>
        </div>
        <div className="rec-controls">
          <div className="segmented">
            {(Object.keys(captureLabel) as Capture[]).map((c) => (
              <button key={c} className={capture === c ? 'active' : ''} disabled={recording || !!result} onClick={() => setCapture(c)}>
                {captureLabel[c]}
              </button>
            ))}
          </div>
          <select value={panelId} disabled={recording} onChange={(e) => setPanelId(e.target.value)}>
            <option value="">Any panel</option>
            {panels.map((p, i) => (
              <option key={p.id} value={p.id}>
                For {i + 1}. {p.title}
              </option>
            ))}
          </select>
        </div>
        <div className={`rec-stage ${capture}`}>
          {result && playback ? (
            capture === 'voice' ? (
              <audio src={playback} controls autoPlay />
            ) : (
              <video key="playback" src={playback} controls autoPlay playsInline />
            )
          ) : (
            <>
              {usesScreen &&
                (streams.screen ? (
                  <video key="screen" ref={screenView} autoPlay muted playsInline />
                ) : (
                  <div className="mic-art">Your browser asks which screen or window to share when you press Start.</div>
                ))}
              {capture === 'voice' && <div className="mic-art">{recording ? '● Recording voice' : 'Microphone ready'}</div>}
              {usesCamera && capture !== 'voice' && (
                <video key="camera" ref={cameraView} autoPlay muted playsInline className={`mirror ${usesScreen ? 'cam-pip' : ''}`} />
              )}
            </>
          )}
          {recording && <div className="rec-badge">● REC {elapsed.toFixed(1)}s</div>}
        </div>
        {result?.camera && result.screen && <p className="muted small">Saved as two takes, screen and camera, that stay in sync.</p>}
        <input className="full" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What are you showing? The director reads this." />
        {error && <div className="banner error">{error}</div>}
        <div className="modal-foot">
          {!recording && !result && (
            <button className="record" disabled={usesCamera && !streams.camera} onClick={start}>
              ● Start recording
            </button>
          )}
          {recording && (
            <button className="record active" onClick={stop}>
              ■ Stop
            </button>
          )}
          {result && !recording && (
            <>
              <button onClick={() => setResult(null)} disabled={uploading}>
                Retake
              </button>
              <button className="primary" onClick={save} disabled={uploading}>
                {uploading ? 'Processing…' : 'Add to media'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
