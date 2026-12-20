import { afterEach, expect, test, vi } from 'vitest'

import config from '../config'
import { getManifest } from './manifest'

const partition = {
  name: 'boot',
  size: 4096,
  hash_raw: 'abc123',
  url: 'https://example.com/boot-abc123.img.xz',
  sparse: false,
  has_ab: true,
}

afterEach(() => vi.unstubAllGlobals())

const json = (body) => new Response(JSON.stringify(body))
const notFound = () => new Response('404: Not Found', { status: 404 })
const isAgnos = (url) => url.endsWith('/agnos.json')
// Serve each all-partitions request from `partitions` in order, and every agnos.json request with `agnos`.
function mockSources(partitions, agnos = () => json([])) {
  const queue = [...partitions]
  return vi.fn(async (url) => {
    if (isAgnos(url)) return agnos(url)
    const next = queue.shift()
    if (next instanceof Error) throw next
    return next()
  })
}
const partitionUrls = (fetchMock) => fetchMock.mock.calls.map(([url]) => url).filter((url) => !isAgnos(url))

test('loads the first available source and preserves partition metadata', async () => {
  const fetchMock = mockSources([() => json([partition])])
  vi.stubGlobal('fetch', fetchMock)

  const images = await getManifest(config.manifests.release_tizi)

  expect(partitionUrls(fetchMock)).toEqual([config.manifests.release_tizi[0]])
  expect(images[0]).toMatchObject({ name: 'boot', size: 4096, hasAB: true, archiveUrl: partition.url })
})

test.each(Object.keys(config.manifests))('%s fallback stays on the same device branch', async (branch) => {
  const sources = config.manifests[branch]
  const fetchMock = mockSources([notFound, () => json([partition])])
  vi.stubGlobal('fetch', fetchMock)

  await expect(getManifest(sources)).resolves.toHaveLength(1)

  expect(partitionUrls(fetchMock)).toEqual(sources)
  for (const url of sources) {
    expect(new URL(url).pathname.split('/')[3]).toBe(branch.replace('_', '-'))
  }
})

test.each([
  ['invalid JSON', '{'],
  ['an empty manifest', '[]'],
  ['a non-array manifest', '{}'],
])('rejects %s with source context', async (_label, body) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)))

  await expect(getManifest('https://example.com/manifest.json'))
    .rejects.toThrow('https://example.com/manifest.json')
})

test('reports HTTP status and URLs when all paths fail', async () => {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('404: Not Found', { status: 404 })))

  await expect(getManifest(config.manifests.release_tizi)).rejects.toThrow(
    new RegExp(config.manifests.release_tizi.map((url) => `${url}: HTTP 404`).join('; ')),
  )
})

test('tries the alternate path after a network failure', async () => {
  const fetchMock = mockSources([new TypeError('Failed to fetch'), () => json([partition])])
  vi.stubGlobal('fetch', fetchMock)

  await expect(getManifest(config.manifests.release_tizi)).resolves.toHaveLength(1)
  expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
})

test('prefers agnos.json entries over stale all-partitions entries', async () => {
  const system = { name: 'system', size: 8192, hash_raw: 'old', url: 'https://example.com/system-old.img.xz', sparse: true, has_ab: true }
  const newSystem = { ...system, hash_raw: 'new', url: 'https://example.com/system-new.img.xz' }
  const fetchMock = mockSources([() => json([partition, system])], () => json([newSystem]))
  vi.stubGlobal('fetch', fetchMock)

  const images = await getManifest(config.manifests.release_tizi)

  expect(fetchMock.mock.calls.map(([url]) => url)).toContain(
    config.manifests.release_tizi[0].replace('all-partitions', 'agnos'),
  )
  expect(images.map((image) => image.archiveUrl)).toEqual([partition.url, newSystem.url])
})

test('treats a missing agnos.json as a failed source', async () => {
  vi.stubGlobal('fetch', mockSources([() => json([partition]), () => json([partition])], notFound))

  await expect(getManifest(config.manifests.release_tizi)).rejects.toThrow('agnos.json: HTTP 404')
})
