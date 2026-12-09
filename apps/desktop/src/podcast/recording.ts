import { nativeBridge } from '../api'

type RecordingOptions = {
  signal: AbortSignal
  whenPaused?: Promise<unknown>
  onLimit: () => void
  onError?: (error: Error) => void
}

type VoiceRecording = {
  finish: () => Promise<string>
  cancel: () => void
}

const SAMPLE_RATE = 16_000
const aborted = () => new DOMException('语音录制已取消。', 'AbortError')

function wavBase64(batches: Int16Array[], frames: number, rate: number): string {
  if (!frames) throw new Error('没有录到语音，请重新录制。')
  const bytes = new Uint8Array(44 + frames * 2)
  const view = new DataView(bytes.buffer)
  bytes.set([82, 73, 70, 70], 0) // RIFF
  view.setUint32(4, bytes.length - 8, true)
  bytes.set([87, 65, 86, 69, 102, 109, 116, 32], 8) // WAVEfmt
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  bytes.set([100, 97, 116, 97], 36) // data
  view.setUint32(40, frames * 2, true)
  let offset = 44
  for (const batch of batches) {
    for (const sample of batch) {
      view.setInt16(offset, sample, true)
      offset += 2
    }
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

export async function startVoiceRecording({ signal, whenPaused, onLimit, onError }: RecordingOptions): Promise<VoiceRecording> {
  if (signal.aborted) throw aborted()
  let stream: MediaStream | undefined
  let context: AudioContext | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let recorder: AudioWorkletNode | undefined
  let started = false
  let settled = false
  let cancelled = false
  let finishTimer: ReturnType<typeof setTimeout> | undefined
  const batches: Int16Array[] = []
  let frames = 0
  let resolve!: (base64: string) => void
  let reject!: (error: Error) => void
  const result = new Promise<string>((ok, fail) => { resolve = ok; reject = fail })
  // Permission or device failure can arrive before the UI calls finish().
  void result.catch(() => {})

  function release() {
    signal.removeEventListener('abort', cancel)
    clearTimeout(finishTimer)
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener('ended', deviceEnded)
      track.stop()
    }
    source?.disconnect()
    if (recorder) {
      recorder.onprocessorerror = null
      recorder.port.onmessage = null
      recorder.port.onmessageerror = null
      recorder.port.close()
      recorder.disconnect()
    }
    if (context) {
      context.removeEventListener('statechange', stateChanged)
      if (context.state !== 'closed') void context.close().catch(() => {})
    }
    batches.length = 0
  }

  function fail(error: Error, notify: boolean) {
    if (settled) return
    settled = true
    release()
    reject(error)
    if (started && notify) onError?.(error)
  }

  function cancel() {
    cancelled = true
    fail(aborted(), false)
  }

  function deviceEnded() {
    fail(new Error('麦克风已断开，录音已停止。'), true)
  }

  function stateChanged() {
    if (started && context?.state !== 'running') {
      fail(new Error('录音设备已中断，请重新录制。'), true)
    }
  }

  // Aborting a permission prompt settles our start immediately. If Chromium
  // grants the request later, the handler below still stops the arriving tracks.
  const interrupted = result.then<never>(() => { throw aborted() })
  void interrupted.catch(() => {})
  const step = <T,>(operation: Promise<T>) => Promise.race([operation, interrupted])
  signal.addEventListener('abort', cancel, { once: true })
  try {
    // Arm in the click handler's activation, then wait for the saved pause
    // before requesting a device. A failed pause never opens the microphone.
    await step(Promise.all([nativeBridge().armPodcastMicrophone(), whenPaused]))
    if (signal.aborted) throw aborted()
    await step(navigator.mediaDevices.getUserMedia({ audio: true, video: false }).then(media => {
      if (settled || signal.aborted) {
        for (const track of media.getTracks()) track.stop()
        throw aborted()
      }
      stream = media
      for (const track of media.getAudioTracks()) track.addEventListener('ended', deviceEnded)
      if (!media.getAudioTracks().some(track => track.readyState === 'live')) throw new Error('没有可用的麦克风。')
    }))
    if (signal.aborted) throw aborted()
    context = new AudioContext({ sampleRate: SAMPLE_RATE })
    context.addEventListener('statechange', stateChanged)
    // Vite copies this module from public/ to the same origin for both
    // development and notebook://app. Production script-src 'self' suffices.
    const url = new URL('./podcast-recorder-worklet.js', document.baseURI)
    await step(context.audioWorklet.addModule(url.href))
    await step(context.resume())
    if (signal.aborted) throw aborted()
    const rate = context.sampleRate
    recorder = new AudioWorkletNode(context, 'podcast-recorder', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    })
    recorder.onprocessorerror = () => fail(new Error('语音采集器已中断，请重新录制。'), true)
    recorder.port.onmessageerror = () => fail(new Error('无法读取麦克风样本。'), true)
    recorder.port.onmessage = ({ data }) => {
      if (settled) return
      if (data.type === 'samples') {
        if (!(data.samples instanceof Int16Array) || frames + data.samples.length > rate * 30) {
          fail(new Error('录音样本超出范围。'), true)
          return
        }
        batches.push(data.samples)
        frames += data.samples.length
      } else if (data.type === 'done') {
        let wav: string
        try { wav = wavBase64(batches, frames, rate) }
        catch (error) { fail(error instanceof Error ? error : new Error('无法读取录音。'), true); return }
        settled = true
        release()
        resolve(wav)
        if (data.limit) onLimit()
      }
    }
    source = context.createMediaStreamSource(stream!)
    source.connect(recorder)
    recorder.connect(context.destination)
    started = true
    return {
      async finish() {
        if (cancelled || signal.aborted) throw aborted()
        if (!settled && finishTimer === undefined) {
          finishTimer = setTimeout(() => fail(new Error('语音采集器未响应，请重新录制。'), true), 2000)
          recorder!.port.postMessage('finish')
        }
        return result
      },
      cancel,
    }
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error('无法启动麦克风。')
    fail(error, false)
    throw error
  }
}
