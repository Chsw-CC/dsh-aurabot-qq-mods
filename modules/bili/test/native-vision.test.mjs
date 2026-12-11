import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { nativeVideoDigest, NATIVE_SEE_PROMPT } from '../lib/native-vision.js'
import { lookWithVision } from '../lib/vision.js'

const settings = { nativeEnabled: true, nativeApiKey: 'test-key', maxDurationSec: 60 }
const video = { bvid: 'BV1xx411c7mD', cid: 1, duration: 20 }
const url = 'https://cdn.example.test/stream.m4s'
const stream = { video: [{ baseUrl: url, codecs: 'avc', width: 640 }] }

function fakeSpawn(bytes = 2048) {
  return (_cmd, args) => {
    writeFileSync(args.at(-1), Buffer.alloc(bytes))
    const proc = new EventEmitter()
    queueMicrotask(() => proc.emit('close', 0))
    return proc
  }
}

function upload(overrides = {}) {
  return nativeVideoDigest({ settings, info: video, url, ffmpeg: 'ffmpeg', spawnImpl: fakeSpawn(), ...overrides })
}

test('关闭原生路线、缺少密钥、时长未知或超限时跳过下载', async () => {
  const calls = []
  const deps = { useVideoUnderstand: () => { calls.push('module'); return {} }, spawnImpl: () => calls.push('download') }
  assert.equal(await upload({ ...deps, settings: { ...settings, nativeEnabled: false } }), '')
  assert.equal(await upload({ ...deps, settings: { ...settings, nativeApiKey: '' } }), '')
  assert.equal(await upload({ ...deps, info: { ...video, duration: 61 } }), '')
  assert.equal(await upload({ ...deps, info: {} }), '')
  assert.deepEqual(calls, [])
})

test('带 CDN Referer 下载整段视频，交给视频理解模块并清理临时文件', async () => {
  let args, file
  const text = await upload({
    spawnImpl: (bin, argv) => { args = argv; return fakeSpawn()(bin, argv) },
    useVideoUnderstand: () => ({ understand: async (input, options) => {
      file = input.path
      assert.equal(statSync(file).size, 2048)
      assert.deepEqual(options, { native: true, visual: false, preferSubtitle: false, preferAsr: false, prompt: NATIVE_SEE_PROMPT })
      return { transcript: { source: 'native', text: '墙上写着「营业中」。' } }
    } }),
  })
  assert.equal(text, '墙上写着「营业中」。')
  assert.equal(args[args.indexOf('-i') + 1], url)
  assert.match(args[args.indexOf('-headers') + 1], /Referer: https:\/\/www\.bilibili\.com\/\r\n/)
  assert.ok(!args.includes('-t'))
  assert.equal(existsSync(file), false)
})

test('原生接口拒绝、模块缺失或文件超限时交还给抽帧路线', async () => {
  let file
  const useVideoUnderstand = () => ({ understand: async (input) => {
    file = input.path
    throw new Error('HTTP 429')
  } })
  assert.equal(await upload({ useVideoUnderstand }), '')
  assert.equal(existsSync(file), false)
  assert.equal(await upload({ useVideoUnderstand, maxBytes: 1024 }), '')
  assert.equal(await upload({ useVideoUnderstand: () => null }), '')
})

test('原生失败仍返回画面，抽帧不重复请求 playurl', async () => {
  let playRequests = 0
  const frame = Buffer.from('frame')
  const result = await lookWithVision({
    dsh: {}, info: video, getConfig: () => ({ bili: { vision: true, visionFrames: 1 }, ext: { 'video-understand': settings } }),
    api: { playurl: async () => { playRequests++; return stream } }, useVideoUnderstand: () => null,
    deps: { findFfmpeg: () => 'ffmpeg', assertPublicUrl: async () => {}, canSeeImages: async () => true,
      nativeVideoDigest: async () => '', grabFrame: async () => frame, describeFrames: async () => { throw new Error('不支持图像描述') } },
  })
  assert.equal(playRequests, 1)
  assert.equal(result.text, '')
  assert.deepEqual(result.frames.map((f) => f.buf), [frame])
})

test('分段 durl 走抽帧，原生成功才替换抽帧描述', async () => {
  let nativeCalls = 0
  const common = {
    dsh: {}, info: video, getConfig: () => ({ bili: { vision: true, visionFrames: 1 }, ext: { 'video-understand': settings } }),
    useVideoUnderstand: () => null,
    deps: { findFfmpeg: () => 'ffmpeg', assertPublicUrl: async () => {}, canSeeImages: async () => true,
      nativeVideoDigest: async () => { nativeCalls++; return '原生画面' }, grabFrame: async () => Buffer.from('frame'), describeFrames: async () => '抽帧画面' },
  }
  const segments = { durl: [{ url, length: 10000 }, { url: url + '?part=2', length: 10000 }] }
  assert.equal((await lookWithVision({ ...common, api: { playurl: async () => segments } })).text, '抽帧画面')
  assert.equal(nativeCalls, 0)
  assert.deepEqual(await lookWithVision({ ...common, api: { playurl: async () => stream } }), { text: '原生画面', frames: [] })
  assert.equal(nativeCalls, 1)
})
