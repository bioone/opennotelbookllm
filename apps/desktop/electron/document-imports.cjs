'use strict'

const { execFile } = require('node:child_process')
const { createReadStream } = require('node:fs')
const { pipeline } = require('node:stream/promises')

const DOCUMENT_EXTENSIONS = Object.freeze(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'tsv', 'odt', 'ods', 'odp', 'epub', 'html', 'htm', 'vtt', 'srt'])
const SCAN_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg'])
const MAX_FILE_BYTES = 50 * 1024 * 1024
const RESULT_ERRORS = new Set(['empty_document', 'document', 'encoding', 'too_large', 'unreadable', 'protected_document'])
const SHA256 = /^[a-f0-9]{64}$/
const failure = code => Object.assign(new Error('本地文档无法解析。'), { extractionFailure: code })

function extractDocument(binary, filename, extension, signal) {
  if (!DOCUMENT_EXTENSIONS.includes(extension)) throw failure('document')
  return new Promise((resolve, reject) => {
    // The selected snapshot enters on stdin, never as a path or command string.
    // No ambient credentials, workspace arguments, or provider API are passed.
    const child = execFile(binary, ['--extract-document', extension], {
      env: {}, windowsHide: true, shell: false, timeout: 120_000, signal, maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        const code = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too_large'
          : error.killed && !signal.aborted ? 'timeout' : 'document'
        reject(failure(code))
        return
      }
      try {
        const value = JSON.parse(stdout)
        if (typeof value.content === 'string' && value.error === undefined) {
          if (extension === 'epub') {
            if (!Array.isArray(value.chapters) || typeof value.epub_digest !== 'string' || !SHA256.test(value.epub_digest)) {
              reject(failure('document'))
              return
            }
            resolve({ content: value.content, chapters: value.chapters, epub_digest: value.epub_digest })
          } else {
            resolve({ content: value.content, cells: Array.isArray(value.cells) ? value.cells : undefined })
          }
        } else {
          reject(failure(RESULT_ERRORS.has(value.error) ? value.error : 'document'))
        }
      } catch { reject(failure('document')) }
    })
    // end is inclusive; an extra byte lets the worker detect growth past the cap.
    pipeline(createReadStream(filename, { end: MAX_FILE_BYTES }), child.stdin).catch(error => {
      // A crashed or rejecting worker can close its input before the stream ends.
      if (['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ECONNRESET'].includes(error.code)) return
      reject(failure('unreadable'))
      child.kill()
    })
  })
}

// PDF.js and OCR run in an isolated Electron utility process. Cancellation
// before spawn must not send the file to a worker that is no longer wanted.
function readUtilityResult(child, filename, signal, timeout) {
  return new Promise((resolve, reject) => {
    let settled = false
    let spawned = false
    const stop = () => finish(signal.reason)
    function finish(error, value, exited = false) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      if (spawned && !exited) child.kill()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('文件解析超时，请拆分文件后重试。')), timeout)
    child.stdout?.resume()
    child.stderr?.resume()
    child.once('spawn', () => {
      spawned = true
      if (settled) child.kill()
      else child.postMessage({ filename })
    })
    child.once('message', result => result?.ok ? finish(null, result.data) : finish(Object.assign(
      new Error(result?.error || '文件解析失败。'), { extractionFailure: result?.extractionFailure })))
    child.once('exit', () => finish(new Error('文件解析进程意外退出。'), undefined, true))
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
}

module.exports = { DOCUMENT_EXTENSIONS, SCAN_EXTENSIONS, MAX_FILE_BYTES, extractDocument, readUtilityResult }
