import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const require = createRequire(import.meta.url)

test('HTTP client keeps JSON requests and rejects invalid URLs before sending', async () => {
  const axios = require('axios')
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ source: 'local fixture' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await axios.get(`http://127.0.0.1:${server.address().port}/source`, { params: { page: 2 }, proxy: false })
    assert.deepEqual(response.data, { source: 'local fixture' })
    await assert.rejects(axios.get(null), error => error.code === 'ERR_INVALID_URL')
    assert.deepEqual(requests, ['/source?page=2'])
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('GitHub client preserves the branch pagination contract used by the Git provider', async () => {
  const { Octokit } = await import('octokit')
  const requests = []
  const octokit = new Octokit({
    retry: { enabled: false },
    request: { fetch: async (url, options) => {
      requests.push({ url: String(url), method: options.method })
      return new Response(JSON.stringify([{ name: 'main', commit: { sha: 'a'.repeat(40) } }]), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      })
    } }
  })
  const response = await octokit.request('GET /repos/{owner}/{repo}/branches{?protected,per_page,page}', {
    owner: 'fixture', repo: 'local', per_page: 20, page: 2
  })
  assert.equal(response.data[0].name, 'main')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'GET')
  const url = new URL(requests[0].url)
  assert.equal(url.origin, 'https://api.github.com')
  assert.equal(url.pathname, '/repos/fixture/local/branches')
  assert.deepEqual(Object.fromEntries(url.searchParams), { per_page: '20', page: '2' })
})

test('WebSocket transport preserves a local text and binary round trip', { timeout: 5000 }, async () => {
  const { once } = require('node:events')
  const { WebSocket, WebSocketServer } = require('ws')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  server.on('connection', socket => socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary })))
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
  try {
    await once(client, 'open')
    for (const value of ['local-workspace-message', Buffer.from([0, 1, 254, 255])]) {
      const response = once(client, 'message')
      client.send(value)
      const [received, binary] = await response
      assert.deepEqual(received, Buffer.from(value))
      assert.equal(binary, Buffer.isBuffer(value))
    }
  } finally {
    client.terminate()
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  }
})

test('Desktop Git declaration resolves through its own lockfile', () => {
  const { parse } = require('@yarnpkg/lockfile')
  const read = relative => fs.readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8')
  const manifest = JSON.parse(read('apps/remixdesktop/package.json'))
  const desktop = parse(read('apps/remixdesktop/yarn.lock'))
  const root = parse(read('yarn.lock'))
  assert.equal(desktop.type, 'success')
  assert.equal(root.type, 'success')
  const selector = `isomorphic-git@${manifest.dependencies['isomorphic-git']}`
  assert.ok(desktop.object[selector], `Desktop lock must resolve ${selector}`)
  assert.deepEqual(desktop.object[selector], root.object[selector])
  const seen = new Set()
  const visit = key => {
    if (seen.has(key)) return
    seen.add(key)
    const entry = desktop.object[key]
    assert.ok(entry, `Desktop Git dependency is missing: ${key}`)
    for (const [name, range] of Object.entries(entry.dependencies || {})) visit(`${name}@${range}`)
  }
  visit(selector)
})

test('Git storage retains local commit, checkout and blob round trips', async () => {
  const git = require('isomorphic-git')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ootle-git-compat-'))
  try {
    await git.init({ fs, dir, defaultBranch: 'main' })
    fs.writeFileSync(path.join(dir, 'fixture.txt'), 'first revision\n')
    await git.add({ fs, dir, filepath: 'fixture.txt' })
    const oid = await git.commit({ fs, dir, message: 'Local compatibility fixture', author: { name: 'Local Test', email: 'test@example.invalid', timestamp: 0, timezoneOffset: 0 } })
    const blob = await git.readBlob({ fs, dir, oid, filepath: 'fixture.txt' })
    assert.equal(Buffer.from(blob.blob).toString(), 'first revision\n')
    fs.writeFileSync(path.join(dir, 'fixture.txt'), 'unsaved fixture\n')
    assert.equal(await git.status({ fs, dir, filepath: 'fixture.txt' }), '*modified')
    await git.checkout({ fs, dir, ref: 'main', force: true })
    assert.equal(fs.readFileSync(path.join(dir, 'fixture.txt'), 'utf8'), 'first revision\n')
    assert.equal(await git.status({ fs, dir, filepath: 'fixture.txt' }), 'unmodified')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Viem encodes application inputs and reads a local RPC without wallet calls', async () => {
  const { createPublicClient, http: rpcHttp, encodePacked, encodeAbiParameters, decodeAbiParameters, namehash, toHex } = require('viem')
  assert.equal(toHex(42), '0x2a')
  assert.equal(namehash(''), '0x' + '00'.repeat(32))
  assert.equal(encodePacked(['uint16', 'string'], [42, 'ootle']), '0x002a6f6f746c65')
  const schema = [{ type: 'uint256' }, { type: 'string' }]
  const encoded = encodeAbiParameters(schema, [42n, 'ootle'])
  assert.deepEqual(decodeAbiParameters(schema, encoded), [42n, 'ootle'])
  assert.throws(() => decodeAbiParameters(schema, encoded.slice(0, 66)))
  const methods = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    methods.push(body.method)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_chainId' ? '0x1' : '0x2a' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const client = createPublicClient({ transport: rpcHttp(`http://127.0.0.1:${server.address().port}`, { retryCount: 0 }) })
    assert.equal(await client.getChainId(), 1)
    assert.equal(await client.getBlockNumber(), 42n)
    assert.deepEqual(methods, ['eth_chainId', 'eth_blockNumber'])
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('get-uri retains FTP download and modification-time behavior with its scoped FTP patch', { timeout: 5000 }, async () => {
  const sockets = new Set()
  const commands = []
  let dataSocket
  const track = socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) }
  const dataServer = net.createServer(socket => { track(socket); dataSocket = socket })
  await new Promise(resolve => dataServer.listen(0, '127.0.0.1', resolve))
  const control = net.createServer(socket => {
    track(socket)
    socket.write('220 Local compatibility fixture\r\n')
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString()
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n')
        const command = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        commands.push(command)
        if (command.startsWith('USER ')) socket.write('230 Logged in\r\n')
        else if (command === 'FEAT') socket.write('211 End\r\n')
        else if (command.startsWith('MDTM ')) socket.write('213 20261119000000\r\n')
        else if (command === 'EPSV') socket.write(`229 Entering Extended Passive Mode (|||${dataServer.address().port}|)\r\n`)
        else if (command.startsWith('RETR ')) {
          socket.write('150 Opening data stream\r\n')
          dataSocket.end('local-download-fixture', () => socket.write('226 Transfer complete\r\n'))
        } else if (command === 'QUIT') socket.end('221 Goodbye\r\n')
        else socket.write('200 Accepted\r\n')
      }
    })
  })
  await new Promise(resolve => control.listen(0, '127.0.0.1', resolve))
  try {
    const { getUri } = require('get-uri')
    const stream = await getUri(`ftp://127.0.0.1:${control.address().port}/fixture.txt`)
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), 'local-download-fixture')
    assert.equal(stream.lastModified.toISOString(), '2026-11-19T00:00:00.000Z')
    assert.ok(commands.includes('RETR /fixture.txt'))
  } finally {
    for (const socket of sockets) socket.destroy()
    await Promise.all([new Promise(resolve => control.close(resolve)), new Promise(resolve => dataServer.close(resolve))])
  }
})

test('WalletConnect curve dependencies initialize with their resolved hash utilities', () => {
  // Resolve from the actual consumer: a root-level import can pass while a stale
  // nested hash package makes the eagerly loaded application module fail.
  const walletConnectRequire = createRequire(require.resolve('@walletconnect/utils'))
  const oxRequire = createRequire(walletConnectRequire.resolve('ox'))
  const { secp256k1 } = oxRequire('@noble/curves/secp256k1')
  const fixture = new Uint8Array(32)
  fixture[31] = 1
  assert.equal(Buffer.from(secp256k1.getPublicKey(fixture)).toString('hex'),
    '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
})

test('Bee upload/download retain their wire contract with repaired Axios', async () => {
  const { Bee } = require('@ethersphere/bee-js')
  const requests = []
  const server = http.createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    requests.push({ method: req.method, url: req.url, body: Buffer.concat(body).toString(), stamp: req.headers['swarm-postage-batch-id'] })
    if (req.method === 'POST') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ reference: '1'.repeat(64) })) }
    else { res.setHeader('Content-Type', 'application/octet-stream'); res.end('security-fixture') }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const bee = new Bee(`http://127.0.0.1:${server.address().port}`)
    const uploaded = await bee.uploadData('0'.repeat(64), 'security-fixture')
    assert.equal(uploaded.reference, '1'.repeat(64))
    const downloaded = await bee.downloadData(uploaded.reference)
    assert.equal(downloaded.text(), 'security-fixture')
    assert.deepEqual(requests.map(r => [r.method, r.url]), [['POST', '/bytes'], ['GET', '/bytes/' + '1'.repeat(64)]])
    assert.equal(requests[0].body, 'security-fixture')
    assert.equal(requests[0].stamp, '0'.repeat(64))
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('IPFS retains duration parsing and rejects unbounded parser input', () => {
  const ipfsRequire = createRequire(require.resolve('ipfs-http-client'))
  const duration = ipfsRequire('parse-duration').default
  assert.equal(duration('1 minute'), 60_000)
  assert.equal(duration('500ms'), 500)
  assert.equal(duration('x'.repeat(100_000)), null)
  const client = require('ipfs-http-client')({ url: 'http://127.0.0.1:1', timeout: '1 minute' })
  assert.equal(typeof client.add, 'function')
})

test('GitHub pagination accepts normal links and bounds oversized headers', () => {
  const gistRequire = createRequire(require.resolve('github-base'))
  const parse = gistRequire('parse-link-header')
  assert.equal(parse('<https://api.github.com/gists?page=2>; rel="next"').next.url, 'https://api.github.com/gists?page=2')
  assert.equal(parse('x'.repeat(10_000)), null)
})

test('removed Jayson RPC dependency cannot reintroduce its legacy UUID path', () => {
  const lock = fs.readFileSync(new URL('../../yarn.lock', import.meta.url), 'utf8')
  assert.doesNotMatch(lock, /^"?jayson@/m)
})

test('agent providers and checkpointing share the same LangChain Core module', () => {
  const core = require.resolve('@langchain/core/runnables')
  for (const adapter of ['@langchain/aws', '@langchain/ollama', '@langchain/openrouter', '@langchain/langgraph', '@langchain/langgraph-checkpoint', 'langchain', 'deepagents']) {
    const adapterRequire = createRequire(require.resolve(adapter))
    assert.equal(adapterRequire.resolve('@langchain/core/runnables'), core, `${adapter} resolves a second Core copy; model and checkpoint types become incompatible`)
  }
})
