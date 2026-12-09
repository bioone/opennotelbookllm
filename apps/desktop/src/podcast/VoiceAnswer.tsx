import { useEffect, useRef, useState } from 'react'

export type VoiceReply = {
  transcript: string; answer: string; speaker_name: string; line_position: number
  evidence_id: string; evidence_excerpt: string; resume_position_ms: number
  audio_base64: string; latency_ms: number
}

export type VoiceReplyText = Omit<VoiceReply, 'audio_base64'>
export function VoiceReplyDetails({ reply }: { reply: VoiceReplyText }) {
  return <>
    <p className="form-hint">第 {reply.line_position + 1} 条台词 · 响应耗时 {reply.latency_ms} 毫秒</p>
    <dl><dt>提问转写</dt><dd>{reply.transcript}</dd><dt>主持人回答</dt><dd>{reply.answer}</dd></dl>
    <div className="artifact-evidence"><strong>引用证据</strong> <code>{reply.evidence_id}</code>
      <blockquote>{reply.evidence_excerpt}</blockquote></div>
  </>
}

function audioBlob(encoded: string) {
  const binary = atob(encoded)
  if (!binary.length) throw new Error('empty audio')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'audio/wav' })
}

export function VoiceAnswer({ reply, onEnded }: { reply: VoiceReply; onEnded: () => void }) {
  const player = useRef<HTMLAudioElement>(null)
  const retry = useRef<(() => void) | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const audio = player.current
    if (!audio) return
    let current = true
    let url: string | undefined
    const mediaError = () => {
      if (audio.error) setError('无法解码或播放回答音频。你仍可阅读下方回答。')
    }
    function play() {
      if (!current || !audio) return
      setError('')
      if (!url) {
        try { url = URL.createObjectURL(audioBlob(reply.audio_base64)) }
        catch { setError('无法读取回答音频。你仍可阅读下方回答。'); return }
        audio.src = url
      } else if (audio.error) audio.load()
      void audio.play().catch((cause: unknown) => {
        if (!current) return
        if (cause instanceof DOMException && cause.name === 'AbortError' && !audio.error) return
        if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
          setError('浏览器已阻止播放，请点击「重试播放回答」。')
        } else setError('无法播放回答音频。你可以重试或继续收听原节目。')
      })
    }
    retry.current = play
    audio.addEventListener('error', mediaError)
    play()
    return () => {
      current = false
      retry.current = null
      audio.removeEventListener('error', mediaError)
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      if (url) URL.revokeObjectURL(url)
    }
  }, [reply.audio_base64, reply.transcript, reply.answer, reply.resume_position_ms, reply.latency_ms])

  return <section aria-label="语音插问回答" className="podcast-voice-answer">
    <h4>{reply.speaker_name}的语音回答</h4>
    <audio ref={player} controls aria-label="主持人语音回答" onPlaying={() => setError('')} onEnded={onEnded} />
    {error && <div><p role="alert" className="task-center-error">{error}</p>
      <button type="button" className="button secondary" onClick={() => retry.current?.()}>重试播放回答</button></div>}
    <VoiceReplyDetails reply={reply} />
  </section>
}
