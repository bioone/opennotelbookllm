import { useEffect, useRef, useState } from 'react'
import { errorMessage, request } from './api'

type PublishedVideo = { filename: string; video_base64: string; revision?: number; clip_id?: string }
type VerifiedVideo = { filename: string; blob: Blob }

async function verify(file: PublishedVideo, sha256: string, revision?: number, clipId?: string): Promise<VerifiedVideo> {
  if (revision != null && file.revision != null && file.revision !== revision) throw new Error('成片版本已变化，请重新打开当前版本。')
  if (clipId != null && file.clip_id != null && file.clip_id !== clipId) throw new Error('镜头素材已变化，请重新打开当前素材。')
  const label = clipId ? '镜头素材' : '成片'
  const hash = sha256.trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`${label}缺少有效的 SHA-256 校验值。`)
  let binary: string
  try { binary = atob(file.video_base64) }
  catch { throw new Error(`无法读取${label}数据。`) }
  if (!binary.length) throw new Error(`${label}内容为空。`)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  if (actual !== hash) throw new Error(`${label}的 SHA-256 校验失败，请重新读取或重新渲染。`)
  const name = file.filename.trim().replace(/[<>:"/\\|?*\p{Cc}]/gu, '_') || (clipId ? '镜头素材' : '短视频')
  return { filename: /\.mp4$/i.test(name) ? name : name + '.mp4', blob: new Blob([bytes], { type: 'video/mp4' }) }
}

// Mount a player for one immutable asset; its bytes, decoded media events and
// download all refer to the same verified Blob.
export function useVerifiedVideo(path: string, sha256: string, revision?: number, clipId?: string) {
  const player = useRef<HTMLVideoElement>(null)
  const url = useRef<string | null>(null)
  const [file, setFile] = useState<VerifiedVideo | null>(null)
  const [error, setError] = useState('')
  const [readCount, setReadCount] = useState(0)
  useEffect(() => {
    const video = player.current
    if (!video) return
    let live = true
    setFile(null); setError('')
    async function load() {
      const response = await request<PublishedVideo>('GET', path)
      if (!live) return
      const media = await verify(response, sha256, revision, clipId)
      if (!live || !video) return
      url.current = URL.createObjectURL(media.blob)
      video.src = url.current
      setFile(media)
    }
    void load().catch(cause => { if (live) setError(errorMessage(cause)) })
    return () => {
      live = false
      if (url.current) {
        const previous = url.current
        url.current = null
        video.pause(); video.removeAttribute('src'); video.load()
        URL.revokeObjectURL(previous)
      }
    }
  }, [path, sha256, revision, clipId, readCount])

  function isCurrent(video: HTMLVideoElement) {
    return !!url.current && video === player.current && video.currentSrc === url.current
  }
  function download() {
    if (!file) return
    const href = URL.createObjectURL(file.blob)
    const anchor = document.createElement('a')
    anchor.href = href; anchor.download = file.filename
    try { anchor.click() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setTimeout(() => URL.revokeObjectURL(href), 1000) }
  }
  return { player, verified: !!file, error, setError, retry: () => setReadCount(n => n + 1), isCurrent, download }
}
