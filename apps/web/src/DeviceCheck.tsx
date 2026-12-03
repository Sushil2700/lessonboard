import { useEffect, useRef, useState } from 'react';
import './device-check.css';
export type CallPreferences = { microphone: boolean; camera: boolean; audioId: string; videoId: string };
export const defaultCallPreferences = (): CallPreferences => ({ microphone: true, camera: true, audioId: '', videoId: '' });
const permissionHelp = 'Your browser is blocking this site. Click the camera or lock icon in the address bar, choose Allow for camera and microphone, then press Ask again. On a phone, allow them in the browser or system settings.';
const deviceError = (e: Error, blocked: boolean) => e.name === 'NotAllowedError' ? blocked ? permissionHelp : 'Camera and microphone access was not allowed. Press Ask again and choose Allow, or switch them off below to continue.'
  : e.name === 'NotReadableError' ? 'Another app or tab is using your camera or microphone. Close it, then press Ask again.'
  : e.name === 'NotFoundError' ? 'No camera or microphone was found. Connect one and press Ask again, or switch the missing device off below.'
  : `Could not open your devices. ${e.message} You can switch off an unavailable device and try again.`;
// Permissions API support varies (Firefox, Safari); treat a failed query as unknown.
const permissionStates = async () => Promise.all((['camera', 'microphone'] as const).map(name => navigator.permissions?.query({ name: name as PermissionName }).catch(() => undefined) ?? undefined));
export function DeviceCheck({ onJoin, close, joinLabel = 'Join lesson', closeLabel = 'Close lobby' }: { onJoin?: (preferences: CallPreferences) => void; close?: () => void; joinLabel?: string; closeLabel?: string }) {
  const [preferences, setPreferences] = useState(defaultCallPreferences), [devices, setDevices] = useState<MediaDeviceInfo[]>([]), [error, setError] = useState(''), [ready, setReady] = useState(false), [attempt, setAttempt] = useState(0), [waiting, setWaiting] = useState(false);
  const video = useRef<HTMLVideoElement>(null), meter = useRef<HTMLMeterElement>(null), current = useRef<MediaStream | null>(null), stuck = useRef(false);
  useEffect(() => {
    let stopped = false, frame = 0, audio: AudioContext | undefined;
    setReady(false); setError(''); setWaiting(false);
    // A prompt the person ignored or never saw leaves getUserMedia pending, so offer to ask again after a few seconds.
    const slow = setTimeout(() => { if (!stopped) setWaiting(true); }, 6000);
    const open = async () => {
      try {
        if (!preferences.microphone && !preferences.camera) { clearTimeout(slow); setReady(true); return; }
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera and microphone checks need HTTPS or localhost.');
        const stream = await navigator.mediaDevices.getUserMedia({ audio: preferences.microphone ? preferences.audioId ? { deviceId: { exact: preferences.audioId } } : true : false, video: preferences.camera ? preferences.videoId ? { deviceId: { exact: preferences.videoId } } : true : false });
        if (stopped) { stream.getTracks().forEach(track => track.stop()); return; }
        clearTimeout(slow); setWaiting(false);
        current.current = stream; if (video.current) video.current.srcObject = stream;
        const available = await navigator.mediaDevices.enumerateDevices(); if (stopped) return;
        setDevices(available); setReady(true);
        if (stream.getAudioTracks().length) {
          audio = new AudioContext(); await audio.resume(); if (stopped) return;
          const analyser = audio.createAnalyser(); analyser.fftSize = 256; audio.createMediaStreamSource(stream).connect(analyser);
          const samples = new Uint8Array(analyser.fftSize);
          const tick = () => { analyser.getByteTimeDomainData(samples); const rms = Math.sqrt(samples.reduce((total, sample) => total + ((sample - 128) / 128) ** 2, 0) / samples.length); if (meter.current) meter.current.value = Math.min(1, rms * 4); frame = requestAnimationFrame(tick); }; tick();
        }
      } catch (e) {
        clearTimeout(slow); if (stopped) return;
        const blocked = (await permissionStates()).some(status => status?.state === 'denied');
        if (!stopped) { setWaiting(false); setError(deviceError(e as Error, blocked)); }
      }
    };
    void open();
    return () => { stopped = true; clearTimeout(slow); cancelAnimationFrame(frame); current.current?.getTracks().forEach(track => track.stop()); current.current = null; if (video.current) video.current.srcObject = null; void audio?.close(); if (meter.current) meter.current.value = 0; };
  }, [preferences.microphone, preferences.camera, preferences.audioId, preferences.videoId, attempt]);
  // Ask again by itself once the person allows access in the browser's site settings.
  useEffect(() => {
    let watched: PermissionStatus[] = [], stopped = false;
    const retry = function (this: PermissionStatus) { if (this.state === 'granted' && stuck.current) setAttempt(n => n + 1); };
    void permissionStates().then(states => { if (stopped) return; watched = states.filter((status): status is PermissionStatus => !!status); watched.forEach(status => status.addEventListener('change', retry)); });
    return () => { stopped = true; watched.forEach(status => status.removeEventListener('change', retry)); };
  }, []);
  const askAgain = (waiting || !!error) && (preferences.microphone || preferences.camera); stuck.current = askAgain;
  return <section className="device-check stack-sm" aria-label="Camera and microphone lobby"><h2>Check your camera and microphone</h2><p className="muted">This preview stays on this device. Speak to check the microphone level before joining.</p>
    <video className="camera-preview" ref={video} autoPlay playsInline muted hidden={!preferences.camera} />{!preferences.camera && <p className="notice">Camera is off</p>}
    <label>Microphone input<meter ref={meter} min={0} max={1} value={0} aria-label="Microphone input level" /></label>
    <div className="row wrap"><label className="checkbox"><input type="checkbox" checked={preferences.camera} onChange={e => setPreferences(p => ({ ...p, camera: e.target.checked }))} />Camera on</label><label className="checkbox"><input type="checkbox" checked={preferences.microphone} onChange={e => setPreferences(p => ({ ...p, microphone: e.target.checked }))} />Microphone on</label></div>
    {(['audioinput', 'videoinput'] as const).map(kind => <label key={kind}>{kind === 'audioinput' ? 'Microphone' : 'Camera'}<select value={kind === 'audioinput' ? preferences.audioId : preferences.videoId} onChange={e => setPreferences(p => ({ ...p, [kind === 'audioinput' ? 'audioId' : 'videoId']: e.target.value }))}><option value="">Default device</option>{devices.filter(device => device.kind === kind && device.deviceId !== 'default').map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Device ${index + 1}`}</option>)}</select></label>)}
    {error && <p className="error" role="alert">{error}</p>}{waiting && !error && <p className="notice" role="alert">Waiting for camera and microphone access. If you see no prompt, look for a camera icon in the address bar or press Ask again.</p>}<p role="status">{ready ? 'Devices ready' : error ? 'Check device permissions or selection' : 'Opening devices…'}</p>
    <div className="row wrap">{askAgain && <button onClick={() => setAttempt(n => n + 1)}>Ask again</button>}{close && <button onClick={close}>{closeLabel}</button>}{onJoin && <button className="primary" disabled={!ready} onClick={() => { current.current?.getTracks().forEach(track => track.stop()); onJoin(preferences); }}>{joinLabel}</button>}</div>
  </section>;
}
