// B 站 CDN 流转为本地 MP4，交给 video-understand 模块的原生视频 API。
import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UA } from './api.js'

export const NATIVE_SEE_PROMPT = '把你在视频里看到的东西如实记下来：场景、人物、物体、动作、画面里的文字 / 字幕条 / 贴纸。不要猜剧情，不要编造没出现的内容，不要发表感想。用 3~6 句中文写。'
const MAX_BYTES = 60 * 1024 * 1024

export async function nativeVideoDigest({ settings = {}, info, url, ffmpeg, log, useVideoUnderstand, spawnImpl = spawn, maxBytes = MAX_BYTES }) {
  if (!settings.nativeEnabled || !settings.nativeApiKey || !url || !ffmpeg) return ''
  const limit = Number(settings.maxDurationSec ?? 7200)
  const duration = Number(info?.duration)
  if (limit > 0 && (!(duration > 0) || duration > limit)) {
    log?.debug?.('原生视频跳过：时长未知或超过上限')
    return ''
  }
  let dir
  try {
    const module = useVideoUnderstand?.()
    if (typeof module?.understand !== 'function') return ''
    dir = await mkdtemp(join(tmpdir(), 'aurabot-bili-video-'))
    const file = join(dir, 'video.mp4')
    await downloadRemux({ ffmpeg, url, file, spawnImpl, maxBytes })
    const { size } = await stat(file)
    if (size <= 1024 || size > maxBytes) return ''
    const result = await module.understand({ path: file }, {
      native: true, visual: false, preferSubtitle: false, preferAsr: false, prompt: NATIVE_SEE_PROMPT,
    })
    const transcript = result?.transcript
    return transcript?.source === 'native' ? String(transcript.text || '').trim() : ''
  } catch (error) {
    log?.debug?.('原生视频理解失败，退回抽帧：', error.message)
    return ''
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function downloadRemux({ ffmpeg, url, file, spawnImpl, maxBytes, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-headers', `Referer: https://www.bilibili.com/\r\nUser-Agent: ${UA}\r\n`,
      '-rw_timeout', String(timeoutMs * 1000), '-protocol_whitelist', 'http,https,tcp,tls,crypto',
      '-i', url, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', '-y', file,
    ]
    const proc = spawnImpl(ffmpeg, args, { windowsHide: true, stdio: 'ignore' })
    let interrupted
    const stop = (message) => {
      if (interrupted) return
      interrupted = new Error(message)
      proc.kill()
    }
    const timeout = setTimeout(() => stop('视频下载超时'), timeoutMs)
    const sizeCheck = setInterval(async () => {
      const entry = await stat(file).catch(() => null)
      if (entry?.size > maxBytes) stop('视频超过体积上限')
    }, 500)
    const finish = (error) => {
      clearTimeout(timeout)
      clearInterval(sizeCheck)
      if (error) reject(error)
      else resolve()
    }
    proc.once('error', finish)
    proc.once('close', (code) => finish(interrupted || (code === 0 ? null : new Error(`ffmpeg 退出码 ${code}`))))
  })
}
