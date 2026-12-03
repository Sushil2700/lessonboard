import { useEffect, useRef, useState } from 'react';
import { ConnectionState, DisconnectReason, Room, RoomEvent, Track, VideoPresets, type Participant, type RemoteParticipant } from 'livekit-client';
import { api, socketUrl } from '../api';
import { Icon } from '../icons';
import { useAction } from '../hooks';
import type { CallPreferences } from '../DeviceCheck';
function useDrag() {
  const wrapper = useRef<HTMLDivElement>(null), position = useRef({ x: 0, y: 0 });
  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !wrapper.current || (event.target as Element).closest('button')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const start = { x: event.clientX - position.current.x, y: event.clientY - position.current.y }, target = event.currentTarget;
    const move = (e: PointerEvent) => { position.current = { x: e.clientX - start.x, y: e.clientY - start.y }; if (wrapper.current) wrapper.current.style.transform = `translate(${position.current.x}px,${position.current.y}px)`; };
    const end = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end); };
    target.addEventListener('pointermove', move); target.addEventListener('pointerup', end); target.addEventListener('pointercancel', end);
  };
  return { wrapper, drag };
}
/** Bottom-left corner handle that resizes a floating tile (the panel is anchored to the right). */
function resizeTile(event: React.PointerEvent<HTMLElement>) {
  const tile = event.currentTarget.parentElement; if (event.button !== 0 || !tile) return;
  event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
  const target = event.currentTarget, start = { x: event.clientX, y: event.clientY, width: tile.offsetWidth, height: tile.offsetHeight };
  const move = (e: PointerEvent) => { tile.style.width = `${Math.min(640, Math.max(96, start.width + start.x - e.clientX))}px`; tile.style.height = `${Math.min(480, Math.max(68, start.height + e.clientY - start.y))}px`; };
  const end = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end); };
  target.addEventListener('pointermove', move); target.addEventListener('pointerup', end); target.addEventListener('pointercancel', end);
}
/** The lesson call, shown once the person has chosen their devices in the lobby. */
export function Video({ bookingId, testId, docked, preferences }: { bookingId?: string; testId?: string; docked: boolean; preferences: CallPreferences }) {
  return <Call joinPath={testId ? `/connection-tests/${testId}/join` : `/bookings/${bookingId}/join`} initialPreferences={preferences} docked={docked} />;
}
function Call({ joinPath, initialPreferences, docked }: { joinPath: string; initialPreferences: CallPreferences; docked: boolean }) {
  const [room] = useState(() => new Room({ adaptiveStream: true, dynacast: true, audioCaptureDefaults: { deviceId: initialPreferences.audioId || undefined }, videoCaptureDefaults: { resolution: VideoPresets.h720.resolution, deviceId: initialPreferences.videoId || undefined } }));
  const [status, setStatus] = useState('Connecting'), [revision, refresh] = useState(0), [collapsed, setCollapsed] = useState(false), [audioOnly, setAudioOnly] = useState(false), [devices, setDevices] = useState<MediaDeviceInfo[]>([]), [picker, setPicker] = useState(false);
  const cameraBeforeAudioOnly = useRef(initialPreferences.camera);
  const preferences = useRef({ microphone: initialPreferences.microphone, camera: initialPreferences.camera });
  const [ended, setEnded] = useState(false), test = joinPath.startsWith('/connection-tests/');
  // A connection test shows this device's own camera and microphone as received back from the media server.
  const [echo] = useState(() => test ? new Room({ adaptiveStream: false, dynacast: false }) : null), [hear, setHear] = useState(false);
  const [connectError, setConnectError] = useState(''), { run, error, busy } = useAction(), { wrapper, drag } = useDrag();
  useEffect(() => {
    let stopped = false;
    const update = () => refresh(n => n + 1), state = (value: ConnectionState) => setStatus(value === ConnectionState.Connected ? 'Connected' : value === ConnectionState.Reconnecting ? 'Reconnecting' : value === ConnectionState.Disconnected ? 'Disconnected' : 'Connecting');
    const disconnected = (reason?: DisconnectReason) => { if (reason === DisconnectReason.ROOM_DELETED) setEnded(true); };
    room.on(RoomEvent.Disconnected, disconnected); room.on(RoomEvent.ConnectionStateChanged, state);
    const events = [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackPublished, RoomEvent.TrackUnpublished, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.ConnectionQualityChanged, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished, RoomEvent.AudioPlaybackStatusChanged];
    events.forEach(event => room.on(event, update));
    void (async () => { try { const session = await api<{ token: string; url: string }>(joinPath, {}); if (stopped) return; await room.connect(socketUrl(session.url), session.token, { autoSubscribe: false }); if (stopped) { await room.disconnect(); return; } await room.localParticipant.setMicrophoneEnabled(preferences.current.microphone); await room.localParticipant.setCameraEnabled(preferences.current.camera); setDevices(await Room.getLocalDevices()); } catch (e) { if (!stopped) { if (room.state === ConnectionState.Disconnected) setStatus('Disconnected'); setConnectError((e as Error).name === 'NotAllowedError' ? 'Allow camera and microphone access in your browser (camera or lock icon in the address bar), then press Ask again.' : 'The call could not connect. Check your connection and reconnect. Your whiteboard stays available.'); } } })();
    return () => { stopped = true; events.forEach(event => room.off(event, update)); room.off(RoomEvent.Disconnected, disconnected); room.off(RoomEvent.ConnectionStateChanged, state); void room.disconnect(); };
  }, [room, joinPath]);
  useEffect(() => {
    if (!echo) return;
    const update = () => refresh(n => n + 1), events = [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.TrackPublished, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.ConnectionStateChanged];
    events.forEach(event => echo.on(event, update));
    return () => { events.forEach(event => echo.off(event, update)); void echo.disconnect(); };
  }, [echo]);
  useEffect(() => {
    if (!echo || status !== 'Connected' || echo.state !== ConnectionState.Disconnected) return;
    void (async () => { try { const session = await api<{ token: string; url: string }>(joinPath, { echo: true }); await echo.connect(socketUrl(session.url), session.token, { autoSubscribe: false }); } catch { setConnectError('Your call connected, but the return copy from the media server could not be opened.'); } })();
  }, [echo, status, joinPath]);
  const userId = room.localParticipant.identity.split(':')[0];
  useEffect(() => {
    // Same-account devices do not consume duplicate media; a collapsed panel keeps audio subscribed.
    for (const participant of room.remoteParticipants.values()) for (const publication of participant.trackPublications.values()) {
      const own = participant.identity.split(':')[0] === userId;
      publication.setSubscribed(!own && (publication.kind !== Track.Kind.Video || (!audioOnly && (docked || !collapsed))));
    }
  }, [room, userId, audioOnly, collapsed, docked, revision]);
  const participants = [...[...room.remoteParticipants.values()].filter(participant => participant.identity.split(':')[0] !== userId), room.localParticipant];
  const returned = echo?.remoteParticipants.get(room.localParticipant.identity);
  // The receiver subscribes only to this device's own tracks, not to the account's other test devices.
  useEffect(() => { if (echo) for (const participant of echo.remoteParticipants.values()) for (const publication of participant.trackPublications.values()) publication.setSubscribed(participant === returned && (publication.kind !== Track.Kind.Video || !audioOnly)); }, [echo, returned, revision, audioOnly]);
  return <div ref={wrapper} className={`video-panel ${collapsed && !docked ? 'collapsed' : ''}`}><div className="video-drag" onPointerDown={docked ? undefined : drag} title={docked ? undefined : 'Drag video controls'}><span className={status === 'Connected' && !collapsed && !docked ? 'screen-reader' : ''}>{status === 'Connected' ? test ? 'Test call' : 'Lesson call' : status}</span>{!docked && <button title={collapsed ? 'Show video' : 'Collapse video'} onClick={() => setCollapsed(!collapsed)}>{collapsed ? '⌃' : '−'}</button>}</div>
    <div className="video-tiles" hidden={!docked && collapsed}>{participants.length === 1 && <div className="video-tile waiting">{joinPath.startsWith('/connection-tests/') ? status === 'Connected' ? 'Test call connected' : 'Connecting test call…' : 'Waiting for the other person'}</div>}{participants.map(participant => participant === room.localParticipant && echo ? returned ? <VideoTile key="returned" participant={returned} local returned hear={hear} audioOnly={audioOnly} docked={docked} /> : <div key="returned" className="video-tile self waiting">{status === 'Connected' ? 'Waiting for your video from the server…' : 'Connecting…'}</div> : <VideoTile key={participant.identity || 'self'} participant={participant} local={participant === room.localParticipant} audioOnly={audioOnly} docked={docked} />)}</div>
    <div className="video-controls"><button title={room.localParticipant.isMicrophoneEnabled ? 'Mute microphone' : 'Unmute microphone'} aria-pressed={room.localParticipant.isMicrophoneEnabled} disabled={busy || status !== 'Connected'} onClick={() => run(async () => { const enabled = !room.localParticipant.isMicrophoneEnabled; await room.localParticipant.setMicrophoneEnabled(enabled); preferences.current.microphone = enabled; setConnectError(''); })}><Icon name="mic" />{!room.localParticipant.isMicrophoneEnabled && <span className="mute-slash" />}</button><button title={room.localParticipant.isCameraEnabled ? 'Turn camera off' : 'Turn camera on'} aria-pressed={room.localParticipant.isCameraEnabled} disabled={busy || audioOnly || status !== 'Connected'} onClick={() => run(async () => { const enabled = !room.localParticipant.isCameraEnabled; await room.localParticipant.setCameraEnabled(enabled); preferences.current.camera = enabled; setConnectError(''); })}><Icon name="camera" />{!room.localParticipant.isCameraEnabled && <span className="mute-slash" />}</button><button title="Call devices" onClick={() => { setPicker(!picker); void run(async () => setDevices(await Room.getLocalDevices())); }}><Icon name="settings" /></button><button title="Leave call" onClick={() => run(async () => { await echo?.disconnect(); await room.disconnect(); setStatus('Disconnected'); })}><Icon name="close" /></button></div>
    {picker && <div className="video-settings stack-sm"><label className="checkbox"><input type="checkbox" disabled={busy || status !== 'Connected'} checked={audioOnly} onChange={e => { const enabled = e.target.checked; if (enabled) cameraBeforeAudioOnly.current = room.localParticipant.isCameraEnabled; setAudioOnly(enabled); void run(async () => { try { const camera = !enabled && cameraBeforeAudioOnly.current; await room.localParticipant.setCameraEnabled(camera); preferences.current.camera = camera; } catch (error) { setAudioOnly(!enabled); throw error; } }); }} />Audio only</label>{echo && <label className="checkbox"><input type="checkbox" checked={hear} onChange={e => setHear(e.target.checked)} />Play my returned audio (use headphones)</label>}{(['audioinput', 'videoinput', 'audiooutput'] as const).map(kind => <label key={kind}>{kind === 'audioinput' ? 'Microphone' : kind === 'videoinput' ? 'Camera' : 'Speaker'}<select disabled={busy} value={room.getActiveDevice(kind) || 'default'} onChange={e => run(() => room.switchActiveDevice(kind, e.target.value))}><option value="default">Default</option>{devices.filter(d => d.kind === kind && d.deviceId !== 'default').map((device, i) => <option value={device.deviceId} key={device.deviceId}>{device.label || `${kind} ${i + 1}`}</option>)}</select></label>)}</div>}
    {(error || connectError || status === 'Reconnecting') && <p className="video-notice" role="status">{error || connectError || 'Reconnecting the call. Your whiteboard stays available.'}{connectError && status === 'Connected' && <button onClick={() => run(async () => { await room.localParticipant.setMicrophoneEnabled(preferences.current.microphone); await room.localParticipant.setCameraEnabled(preferences.current.camera); setConnectError(''); })}>Ask again</button>}</p>}
    {status === 'Connected' && !room.canPlaybackAudio && <button onClick={() => run(() => room.startAudio())}>Enable call audio</button>}
    {ended && <p className="video-notice" role="status">The lesson call has ended. Your whiteboard stays available.</p>}
    {status === 'Disconnected' && !ended && <button disabled={busy} onClick={() => run(async () => { setConnectError(''); const data = await api<{ url: string; token: string }>(joinPath, {}); await room.connect(socketUrl(data.url), data.token, { autoSubscribe: false }); await room.localParticipant.setMicrophoneEnabled(preferences.current.microphone); await room.localParticipant.setCameraEnabled(preferences.current.camera); })}>Reconnect call</button>}
  </div>;
}
function VideoTile({ participant, local, returned, hear, audioOnly, docked }: { participant: Participant | RemoteParticipant; local: boolean; returned?: boolean; hear?: boolean; audioOnly: boolean; docked: boolean }) {
  const video = useRef<HTMLVideoElement>(null), audio = useRef<HTMLAudioElement>(null), level = useRef<HTMLSpanElement>(null), { wrapper, drag } = useDrag();
  const videoTrack = participant.getTrackPublication(Track.Source.Camera)?.track, audioTrack = participant.getTrackPublication(Track.Source.Microphone)?.track;
  useEffect(() => {
    const videoElement = video.current, audioElement = audio.current;
    if (videoElement && videoTrack && !audioOnly) videoTrack.attach(videoElement);
    if (audioElement && audioTrack && (!local || returned)) { audioTrack.attach(audioElement); audioElement.muted = local && !hear; }
    // The meter measures the returned microphone track, so it moves only when audio has made the round trip.
    let frame = 0, context: AudioContext | undefined;
    if (returned && audioTrack && level.current) {
      context = new AudioContext(); void context.resume();
      const analyser = context.createAnalyser(), samples = new Uint8Array(analyser.fftSize); context.createMediaStreamSource(new MediaStream([audioTrack.mediaStreamTrack])).connect(analyser);
      const draw = () => { analyser.getByteTimeDomainData(samples); const peak = samples.reduce((max, sample) => Math.max(max, Math.abs(sample - 128)), 0) / 128; if (level.current) level.current.style.width = `${Math.min(100, Math.round(peak * 200))}%`; frame = requestAnimationFrame(draw); };
      draw();
    }
    return () => { cancelAnimationFrame(frame); void context?.close(); if (videoElement && videoTrack) videoTrack.detach(videoElement); if (audioElement && audioTrack) audioTrack.detach(audioElement); };
  }, [videoTrack, audioTrack, audioOnly, local, returned, hear]);
  return <div className={`video-tile ${local ? 'self' : ''} ${returned ? 'returned' : ''}`} ref={wrapper}><video ref={video} autoPlay playsInline muted={local} hidden={audioOnly || !participant.isCameraEnabled} /><audio ref={audio} autoPlay />{(audioOnly || !participant.isCameraEnabled) && <span className="video-initial">{participant.name?.[0] ?? '?'}</span>}{!docked && <span className="tile-resize" title="Resize video" onPointerDown={resizeTile} />}<div className="video-caption" onPointerDown={docked ? undefined : drag} title={docked ? undefined : 'Drag video tile'}><span>{returned ? 'You · from server' : local ? 'You' : participant.name || 'Joining…'}</span>{returned && <span className="returned-level" title="Microphone level received from the server"><span ref={level} /></span>}{!participant.isMicrophoneEnabled && <span>Muted</span>}</div></div>;
}
