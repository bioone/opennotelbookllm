import { useEffect, useMemo, useRef, useState } from 'react'
import type { VisualImageData } from './contracts'
import './visual-image.css'

function matchesFormat(bytes: Uint8Array, mime: string) {
  if (mime === 'image/png') return [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => bytes[i] === byte)
  if (mime === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  return mime === 'image/webp' && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
}

type Outcome = { input: VisualImageData; url: string; hash: string; displayWidth: number; displayHeight: number } |
  { input: VisualImageData; error: string }

export function VisualImage({ image, alt, onVerified, onError }: {
  image: VisualImageData; alt: string; onVerified?: (sha256: string) => void; onError?: (message: string) => void
}) {
  const { data_base64, mime_type, sha256, width, height } = image
  const input = useMemo(() => ({ data_base64, mime_type, sha256, width, height }), [data_base64, mime_type, sha256, width, height])
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const emitted = useRef<VisualImageData | null>(null)
  const callbacks = useRef({ onVerified, onError })
  useEffect(() => { callbacks.current = { onVerified, onError } }, [onVerified, onError])

  useEffect(() => {
    let active = true
    const probe = new Image()
    let decoder: ImageDecoder | undefined
    async function verify() {
      if (!Number.isSafeInteger(input.width) || !Number.isSafeInteger(input.height) || input.width < 1 || input.height < 1) {
        throw new Error('图像记录中的尺寸无效。')
      }
      const expected = input.sha256.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('图像缺少有效的 SHA-256 校验值。')
      let binary: string
      try { binary = atob(input.data_base64) }
      catch { throw new Error('图像数据无法解码。') }
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
      if (!matchesFormat(bytes, input.mime_type)) throw new Error('图像格式与记录不符或不受支持。')
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      if (!active) return
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      if (hash !== expected) throw new Error('图像的 SHA-256 校验失败。')
      // Electron permits data: for images. Present only a canonical data URL
      // reconstructed from the bytes that the digest actually covered.
      const url = `data:${input.mime_type};base64,${btoa(binary)}`
      let codedWidth: number, codedHeight: number, displayWidth: number, displayHeight: number
      if (typeof ImageDecoder !== 'undefined') {
        // A camera's EXIF rotation may swap the displayed axes. The core
        // records the encoded pixel grid, which the decoded frame also exposes.
        try {
          decoder = new ImageDecoder({ type: input.mime_type, data: bytes })
          const { image: frame } = await decoder.decode({ frameIndex: 0 })
          try {
            codedWidth = frame.codedWidth; codedHeight = frame.codedHeight
            displayWidth = frame.displayWidth; displayHeight = frame.displayHeight
          } finally { frame.close() }
        } catch { throw new Error('浏览器无法解码此图像。') }
        finally { decoder?.close(); decoder = undefined }
      } else {
        probe.src = url
        try { await probe.decode() } catch { throw new Error('浏览器无法解码此图像。') }
        codedWidth = displayWidth = probe.naturalWidth; codedHeight = displayHeight = probe.naturalHeight
      }
      if (!active) return
      if (codedWidth !== input.width || codedHeight !== input.height) throw new Error('图像实际尺寸与记录不符。')
      setOutcome({ input, url, hash, displayWidth, displayHeight })
    }
    void verify().catch(cause => {
      if (!active) return
      const message = cause instanceof Error ? cause.message : '图像校验失败。'
      setOutcome({ input, error: message }); callbacks.current.onError?.(message)
    })
    return () => { active = false; decoder?.close(); decoder = undefined; probe.removeAttribute('src') }
  }, [input])

  // A different payload can claim the same hash. Never display the previous
  // verified pixels while waiting for the new bytes to be checked.
  const current = outcome?.input === input ? outcome : null
  if (!current) return <p className="visual-image-status" role="status">正在核验图像…</p>
  if ('error' in current) return <p className="visual-image-error" role="alert">{current.error}</p>
  return <img className="visual-image-original" src={current.url} width={current.displayWidth} height={current.displayHeight} alt={alt}
    onLoad={() => {
      if (emitted.current === input) return
      emitted.current = input
      callbacks.current.onVerified?.(current.hash)
    }}
    onError={() => {
      const message = '浏览器无法显示已核验的图像。'
      setOutcome({ input, error: message }); callbacks.current.onError?.(message)
    }} />
}
