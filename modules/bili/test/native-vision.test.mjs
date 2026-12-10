// 原生视频理解（路线 A）的单测：假 ffmpeg + 假接口，验证配置门槛、请求体形状、失败一律返回 '' 走兜底。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { nativeVideoDigest, NATIVE_SEE_PROMPT } from '../lib/native-vision.js'

const cfg = (o = {}) => ({
  nativeEnabled: true,
  nativeBaseUrl: 'https://api.example.com/v1',
  nativeApiKey: 'sk-test',
  nativeModel: 'test-video-model',
  ...o,
})

/** 假 ffmpeg：把输出文件写出来，exit 0。 */
function fakeSpawn(bytes = 2048) {
  return (_cmd, args) => {
    writeFileSync(args[args.length - 1], Buffer.alloc(bytes, 7))
    return {
      stderr: { on() {} },
      on(ev, cb) { if (ev === 'close') setImmediate(() => cb(0)) },
      kill() {},
    }
  }
}

const okFetch = (message) => {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, json: async () => ({ choices: [{ message }] }) }
  }
  fn.calls = calls
  return fn
}

test('原生路线：没开开关 / 没配 key 直接跳过，接口都不会打', async () => {
  let called = 0
  const fetchImpl = async () => { called++; return { ok: true, json: async () => ({}) } }
  assert.equal(await nativeVideoDigest({ settings: {}, url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl, spawnImpl: fakeSpawn() }), '')
  assert.equal(await nativeVideoDigest({ settings: cfg({ nativeEnabled: false }), url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl, spawnImpl: fakeSpawn() }), '')
  assert.equal(await nativeVideoDigest({ settings: cfg({ nativeApiKey: '' }), url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl, spawnImpl: fakeSpawn() }), '')
  assert.equal(called, 0)
})

test('原生路线：超过 maxDurationSec 的不下载不调接口', async () => {
  let called = 0
  const fetchImpl = async () => { called++; return { ok: true, json: async () => ({}) } }
  const r = await nativeVideoDigest({ settings: cfg({ maxDurationSec: 600 }), info: { duration: 601 }, url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl, spawnImpl: fakeSpawn() })
  assert.equal(r, '')
  assert.equal(called, 0)
})

test('原生路线：成功返回理解文本，请求体是 video_url 块 + 提示词', async () => {
  const fetchImpl = okFetch({ content: '画面里一个人在猫咖撸猫，墙上写着「营业中」。' })
  const r = await nativeVideoDigest({ settings: cfg(), info: { duration: 30 }, url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl, spawnImpl: fakeSpawn() })
  assert.equal(r, '画面里一个人在猫咖撸猫，墙上写着「营业中」。')
  const { url, init } = fetchImpl.calls[0]
  assert.equal(url, 'https://api.example.com/v1/chat/completions')
  assert.equal(init.headers.Authorization, 'Bearer sk-test')
  const body = JSON.parse(init.body)
  assert.equal(body.model, 'test-video-model')
  assert.equal(body.messages[0].content[0].type, 'video_url')
  assert.match(body.messages[0].content[0].video_url.url, /^data:video\/mp4;base64,/)
  assert.equal(body.messages[0].content[1].text, NATIVE_SEE_PROMPT)
})

test('原生路线：content 为空时退回 reasoning_content', async () => {
  const fetchImpl = okFetch({ content: null, reasoning_content: '（推理）黑板上写着 X7K9。' })
  const r = await nativeVideoDigest({ settings: cfg(), url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl, spawnImpl: fakeSpawn() })
  assert.equal(r, '（推理）黑板上写着 X7K9。')
})

test('原生路线：接口报错 / 文件不合格都返回空串，不抛给调用方', async () => {
  const badFetch = async () => ({ ok: false, status: 500 })
  assert.equal(await nativeVideoDigest({ settings: cfg(), url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl: badFetch, spawnImpl: fakeSpawn() }), '')
  // 输出太小（坏流）
  assert.equal(await nativeVideoDigest({ settings: cfg(), url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl: okFetch({ content: 'x' }), spawnImpl: fakeSpawn(16) }), '')
  // 输出超体积上限
  assert.equal(await nativeVideoDigest({ settings: cfg(), url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl: okFetch({ content: 'x' }), spawnImpl: fakeSpawn(4096), maxBytes: 1024 }), '')
  // ffmpeg 起不来
  const boomSpawn = () => { throw new Error('spawn ENOENT') }
  assert.equal(await nativeVideoDigest({ settings: cfg(), url: 'https://cdn/x.m4s', ffmpeg: '', fetchImpl: okFetch({ content: 'x' }), spawnImpl: boomSpawn }), '')
})

test('原生路线：maxDurationSec 会带上 -t 把下载量也砍住', async () => {
  let args = null
  const spySpawn = (_cmd, a) => { args = a; return fakeSpawn()(_cmd, a) }
  await nativeVideoDigest({ settings: cfg({ maxDurationSec: 300 }), info: { duration: 280 }, url: 'https://cdn/x.m4s', ffmpeg: 'ffmpeg', fetchImpl: okFetch({ content: '好' }), spawnImpl: spySpawn })
  const i = args.indexOf('-t')
  assert.ok(i > 0 && args[i + 1] === '300')
  assert.equal(args[args.indexOf('-i') + 1], 'https://cdn/x.m4s')
  assert.match(args[args.indexOf('-headers') + 1], /Referer: https:\/\/www\.bilibili\.com\//)
})
