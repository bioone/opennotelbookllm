import { useEffect, useRef, useState } from 'react'
import { Mic, Play, Square } from 'lucide-react'
import { errorMessage, request } from '../api'
import { EgressBlockedNotice } from '../egress-policy'
import { startVoiceRecording } from './recording'
import { useEpisodePlayback } from './useEpisodePlayback'
import { VoiceAnswer, VoiceReplyDetails, type VoiceReply, type VoiceReplyText } from './VoiceAnswer'
import './podcast-player.css'

type Phase = 'idle' | 'text' | 'saving' | 'microphone' | 'recording' | 'finishing' | 'captured' | 'sending' | 'answer' | 'failed' | 'resuming'
type Recording = Awaited<ReturnType<typeof startVoiceRecording>>
type Capture = { requestId: string; positionMs: number; timeline: string; controller: AbortController; recording?: Recording; sample?: string }
type TextReply = { answer: string; evidence_excerpt: string; resume_position_ms: number }

const statusText: Partial<Record<Phase, string>> = {
  saving: '正在保存播放位置…', microphone: '正在申请麦克风…', recording: '正在录音…',
  finishing: '正在结束录音…', captured: '录音已达时长上限。可以发送此次录音或取消。',
  sending: '正在转写并生成主持人回答…', text: '正在核对台词并回答…', resuming: '正在恢复原节目…',
}
function timecode(ms: number) {
  return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}

export function PodcastPlayer({ clip, notebookId, episodeId, timelineId }: {
  clip: Blob; notebookId: string; episodeId: string; timelineId?: string | null
}) {
  const base = `/api/notebooks/${notebookId}/podcasts/${episodeId}/playback`
  const playback = useEpisodePlayback(clip, base, timelineId)
  const [question, setQuestion] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const phaseNow = useRef<Phase>('idle')
  const scope = useRef<symbol | null>(null)
  const capture = useRef<Capture | null>(null)
  const [textReply, setTextReply] = useState<TextReply | null>(null)
  const [voiceReply, setVoiceReply] = useState<VoiceReply | null>(null)
  const [lastReply, setLastReply] = useState<VoiceReplyText | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  function move(next: Phase) { phaseNow.current = next; setPhase(next) }
  function release() {
    const session = capture.current
    capture.current = null
    session?.controller.abort()
    session?.recording?.cancel()
    if (session) session.sample = undefined
  }
  useEffect(() => {
    scope.current = Symbol()
    move('idle'); setQuestion(''); setTextReply(null); setVoiceReply(null); setLastReply(null); setError(''); setNotice('')
    return () => { scope.current = null; release() }
  }, [base, clip, timelineId])

  async function send(session: Capture) {
    if (capture.current !== session || !session.sample) return
    // Keep audio only until this explicit submission. A retry after interruption
    // is a new user recording; reopening the player never resends a sample.
    const audio_base64 = session.sample
    session.sample = undefined
    move('sending'); setError(''); setNotice('')
    try {
      const reply = await request<VoiceReply>('POST', `${base}/voice-interrupt`, {
        position_ms: session.positionMs, timeline_id: session.timeline, request_id: session.requestId, audio_base64,
      })
      if (capture.current !== session) return
      playback.persisted(reply.resume_position_ms, session.timeline)
      setVoiceReply(reply); release(); move('answer')
    } catch (cause) {
      if (capture.current === session) {
        await playback.checkPause()
        if (capture.current === session) { release(); setError(errorMessage(cause)); move('failed') }
      }
    }
  }
  async function finish(session: Capture, submit: boolean) {
    if (capture.current !== session || !session.recording || phaseNow.current !== 'recording') return
    move('finishing')
    try {
      const sample = await session.recording.finish()
      if (capture.current !== session) return
      session.recording = undefined; session.sample = sample
      if (submit) await send(session)
      else move('captured')
    } catch (cause) {
      if (capture.current === session) { release(); setError(errorMessage(cause)); move('failed') }
    }
  }
  async function beginVoice() {
    if (!playback.timeline || !playback.loaded || !['idle', 'failed'].includes(phaseNow.current)) return
    const token = scope.current
    const timeline = playback.timeline
    let positionMs: number
    try { positionMs = playback.freeze() } catch (cause) { setError(errorMessage(cause)); return }
    release()
    const session: Capture = { requestId: crypto.randomUUID(), positionMs, timeline, controller: new AbortController() }
    capture.current = session
    setError(''); setNotice(''); setTextReply(null); setVoiceReply(null); setLastReply(null); move('saving')
    const paused = request('POST', `${base}/voice-pause`, { position_ms: positionMs, timeline_id: timeline }).then(() => {
      if (scope.current === token && capture.current === session) {
        playback.persisted(positionMs, timeline); move('microphone')
      }
    })
    try {
      // Arm permission during the click. The recorder opens the actual device
      // only after the pause was persisted for the exact bytes being played.
      const acquiring = startVoiceRecording({
        signal: session.controller.signal, whenPaused: paused,
        onLimit: () => { void finish(session, false) },
        onError: cause => {
          if (capture.current === session) { release(); setError(errorMessage(cause)); move('failed') }
        },
      }).then(recording => {
        if (capture.current !== session) { recording.cancel(); return }
        session.recording = recording; move('recording')
      })
      await Promise.all([paused, acquiring])
    } catch (cause) {
      // Permission can fail before the independent checkpoint acknowledgement.
      // Let that local write settle before offering a resume or another request.
      await paused.catch(() => {})
      if (capture.current === session) await playback.checkPause()
      if (capture.current === session) {
        release(); setError(errorMessage(cause)); move('failed')
      }
    }
  }
  function cancelVoice() {
    if (!['microphone', 'recording', 'finishing', 'captured'].includes(phaseNow.current)) return
    release(); move('idle'); setError(''); setNotice('录音已取消，节目停留在插问位置。')
  }
  async function askText() {
    if (!question.trim() || !playback.loaded || !['idle', 'failed'].includes(phaseNow.current)) return
    const token = scope.current
    move('text'); setError(''); setNotice(''); setTextReply(null); setLastReply(null)
    try {
      const position_ms = playback.freeze()
      const reply = await request<TextReply>('POST', `${base}/interrupt`, { position_ms, question: question.trim() })
      if (scope.current !== token) return
      playback.persisted(reply.resume_position_ms, playback.timeline ?? undefined)
      setTextReply(reply); move('idle')
    } catch (cause) {
      if (scope.current === token) await playback.checkPause()
      if (scope.current === token) { setError(errorMessage(cause)); move('idle') }
    }
  }
  async function resume() {
    if (!playback.checkpoint || !['idle', 'failed', 'sending', 'answer'].includes(phaseNow.current)) return
    const token = scope.current
    // Discard a late remote reply and unmount the answer audio before starting
    // the program. The core cancels a pending voice receipt as part of resume.
    if (voiceReply) {
      const { audio_base64: _audio, ...text } = voiceReply
      setLastReply(text)
    }
    move('resuming'); release(); setVoiceReply(null); setTextReply(null); setError(''); setNotice('')
    try {
      await playback.resume()
      if (scope.current === token) move('idle')
    } catch (cause) {
      if (scope.current === token) { setError(errorMessage(cause)); move('failed') }
    }
  }
  const idle = phase === 'idle' || phase === 'failed'
  const held = !!playback.checkpoint
  const message = error || playback.error
  return <section className="podcast-player" aria-label="播客播放器">
    <audio controls preload="metadata" ref={playback.audio} aria-label="播客原节目" inert={held || !playback.loaded} />
    {playback.checkpoint && <p className="podcast-checkpoint">暂停位置 <time>{timecode(playback.checkpoint.positionMs)}</time></p>}
    <div className="podcast-voice-controls">
      {idle && <button type="button" className="button secondary" disabled={!playback.timeline || !playback.loaded} onClick={() => void beginVoice()}>
        <Mic size={14} />{phase === 'failed' ? '重新录音' : '语音插问'}</button>}
      {phase === 'recording' && <button type="button" className="button primary" onClick={() => { if (capture.current) void finish(capture.current, true) }}>
        <Square size={13} />结束录音并提问</button>}
      {phase === 'captured' && <button type="button" className="button primary" onClick={() => { if (capture.current) void send(capture.current) }}>发送此次录音</button>}
      {['microphone', 'recording', 'finishing', 'captured'].includes(phase) && <button type="button" className="text-button" onClick={cancelVoice}>取消录音</button>}
      {held && (idle || phase === 'answer' || phase === 'sending') && <button type="button" className="button primary" onClick={() => void resume()}>
        <Play size={13} />从原位置继续</button>}
    </div>
    {statusText[phase] && <p role="status" className="podcast-phase">{statusText[phase]}</p>}
    {notice && <p role="status">{notice}</p>}
    {playback.loaded && !playback.timeline && <p className="podcast-hint">这份音频没有可核对的语音插问时间线。</p>}
    {voiceReply && phase === 'answer' && <VoiceAnswer reply={voiceReply} onEnded={() => void resume()} />}
    {lastReply && <details><summary>刚才的语音插问 · {lastReply.speaker_name}</summary><VoiceReplyDetails reply={lastReply} /></details>}
    <label>插话提问<input aria-label="插话提问" value={question} disabled={!idle} onChange={e => setQuestion(e.target.value)} placeholder="播放时问一个关于当前台词的问题" /></label>
    <button type="button" className="button secondary" disabled={!idle || !playback.loaded || !question.trim()} onClick={() => void askText()}>暂停并提问</button>
    {textReply && <p role="status"><strong>{textReply.answer}</strong><small>证据：{textReply.evidence_excerpt}</small></p>}
    {message && <p className="task-center-error" role="alert">{message}</p>}
    <EgressBlockedNotice error={message} />
  </section>
}
