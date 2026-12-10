// 路线 A：整段视频交原生视频 API（video-understand 模块的原生路线同款协议），换一段「看到了什么」。
// 自包含（只用 node 内置 + 一个 fetch/ffmpeg 入口），内置 bili 与本社区模块共用同一份实现。
// 没开开关 / 没配 key / 下载失败 / 接口报错 / 视频过大，一律返回 '' 由调用方走抽帧兜底，不抛错。
// 计费按整段视频算：时长上限看 settings.maxDurationSec（秒，0 = 不限）；体积上限 60MB（和 video-understand 的 sizeOk 同标准）。

import { spawn } from 'node:child_process'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 只写看得见的东西，别脑补剧情——和抽帧描述同一条口径。 */
export const NATIVE_SEE_PROMPT = '把你在视频里看到的东西如实记下来：场景、人物、物体、动作、画面里的文字 / 字幕条 / 贴纸。不要猜剧情，不要编造没出现的内容，不要发表感想。用 3~6 句中文写。'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * 把整段视频交给原生视频 API，返回画面理解文本（拿不到返回 ''）。
 * settings 形如 video-understand 模块的配置：{ nativeEnabled, nativeBaseUrl, nativeApiKey, nativeModel, maxDurationSec }。
 * url 是视频流直链（B 站 CDN 要 Referer，用 referer 参数传）；ffmpeg 用来把流 remux 成规范 mp4。
 */
export async function nativeVideoDigest({ settings, info, url, referer = 'https://www.bilibili.com/', ffmpeg, log, fetchImpl = fetch, spawnImpl = spawn, maxBytes = 60 * 1024 * 1024 }) {
  const s = settings || {}
  if (!s.nativeEnabled || !s.nativeBaseUrl || !s.nativeApiKey) return ''
  const maxDur = Number(s.maxDurationSec) || 0
  if (maxDur > 0 && Number(info && info.duration) > maxDur) {
    log?.debug?.('原生视频跳过：超过时长上限')
    return ''
  }
  if (!url || !ffmpeg) return ''
  const tmp = join(tmpdir(), `bili-native-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`)
  try {
    await downloadRemux({ ffmpeg, url, dest: tmp, referer, timeoutMs: 120_000, maxDur, spawnImpl })
    const size = statSync(tmp).size
    if (!(size > 1024 && size <= maxBytes)) return '' // 太小多半是坏流，太大原生 API 也吃不下
    const b64 = readFileSync(tmp).toString('base64')
    const res = await fetchImpl(`${String(s.nativeBaseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.nativeApiKey}` },
      body: JSON.stringify({
        model: (() => { const p = String(s.visualDshModel || ''); return (p.includes('/') ? p.slice(p.indexOf('/') + 1) : '') || s.nativeModel || 'glm-4v-plus-0111' })(),
        messages: [{
          role: 'user',
          content: [
            { type: 'video_url', video_url: { url: `data:video/mp4;base64,${b64}` } },
            { type: 'text', text: NATIVE_SEE_PROMPT },
          ],
        }],
        max_tokens: 2560,
      }),
      signal: AbortSignal.timeout(300_000),
    })
    if (!res.ok) throw new Error(`原生 API HTTP ${res.status}`)
    const j = await res.json()
    const msg = (j && j.choices && j.choices[0] && j.choices[0].message) || {}
    // 推理模型会先吐 reasoning_content；content 为空时它就是给用户看的那段
    return String(msg.content || msg.reasoning_content || '').trim()
  } catch (error) {
    log?.debug?.('原生视频理解失败，退回抽帧：', error && error.message)
    return ''
  } finally {
    try { rmSync(tmp, { force: true }) } catch {}
  }
}

/** ffmpeg 把 CDN 流整段下载并 remux 成规范 mp4（DASH 的 m4s 也吃），带 Referer 防盗链。 */
function downloadRemux({ ffmpeg, url, dest, referer, timeoutMs = 120_000, maxDur = 0, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    let done = false
    let timer = null
    const finish = (err) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-headers', `Referer: ${referer}\r\nUser-Agent: ${UA}\r\n`,
      '-rw_timeout', String(timeoutMs * 1000),
      '-protocol_whitelist', 'http,https,tcp,tls,crypto',
    ]
    if (maxDur > 0) args.push('-t', String(maxDur)) // 时长上限顺手把下载量也砍掉
    args.push('-i', url, '-c', 'copy', '-movflags', '+faststart', '-y', dest)
    let proc = null
    try {
      proc = spawnImpl(ffmpeg, args, { windowsHide: true })
    } catch (error) {
      finish(error)
      return
    }
    timer = setTimeout(() => {
      try { proc.kill() } catch {}
      finish(new Error('视频下载超时'))
    }, timeoutMs)
    if (proc.stderr && typeof proc.stderr.on === 'function') proc.stderr.on('data', () => {})
    proc.on('error', (error) => finish(error))
    proc.on('close', (code) => finish(code === 0 ? null : new Error(`ffmpeg 退出码 ${code}`)))
  })
}
