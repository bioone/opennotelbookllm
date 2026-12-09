/** Mono PCM16 RIFF/WAVE with exactly `frames` playable frames. */
export function wav(frames, rate = 16_000, frequency = null) {
  const data = Buffer.alloc(frames * 2)
  if (frequency !== null) {
    for (let frame = 0; frame < frames; frame += 1) {
      const amplitude = Math.round(8_000 * Math.sin(2 * Math.PI * frequency * frame / rate))
      data.writeInt16LE(amplitude, frame * 2)
    }
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}
