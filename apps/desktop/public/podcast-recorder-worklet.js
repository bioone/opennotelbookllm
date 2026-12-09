// AudioWorkletGlobalScope. The node requests one input channel; Web Audio
// downmixes a multichannel microphone before this processor receives it.
class PodcastRecorder extends AudioWorkletProcessor {
  constructor() {
    super()
    this.limit = Math.round(sampleRate * 30)
    this.count = 0
    this.used = 0
    this.batch = new Int16Array(2048)
    this.done = false
    this.port.onmessage = event => {
      if (event.data === 'finish') this.finish(false)
    }
  }

  flush() {
    if (!this.used) return
    const samples = this.batch.subarray(0, this.used)
    this.port.postMessage({ type: 'samples', samples }, [samples.buffer])
    this.batch = new Int16Array(2048)
    this.used = 0
  }

  finish(limit) {
    if (this.done) return
    this.done = true
    this.flush()
    this.port.postMessage({ type: 'done', limit })
  }

  process(inputs) {
    if (this.done) return false
    const input = inputs[0]?.[0]
    if (!input) return true
    const length = Math.min(input.length, this.limit - this.count)
    for (let i = 0; i < length; i++) {
      const sample = Math.max(-1, Math.min(1, input[i]))
      this.batch[this.used++] = Math.round(sample * (sample < 0 ? 32768 : 32767))
      if (this.used === this.batch.length) this.flush()
    }
    this.count += length
    if (this.count === this.limit) this.finish(true)
    // No microphone samples are copied to the output, which stays silent.
    return !this.done
  }
}

registerProcessor('podcast-recorder', PodcastRecorder)
