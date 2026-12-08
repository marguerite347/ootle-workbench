import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import http from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
const require = createRequire(import.meta.url)

test('Amp Flight descriptors retain unary and streamed responses through browser and Node Connect transports', async () => {
  const { FlightService } = await import(new URL('./proto/Flight_pb.js', pathToFileURL(require.resolve('@edgeandnode/amp'))))
  const { createClient, ConnectError, Code } = await import('@connectrpc/connect')
  const { connectNodeAdapter, createConnectTransport: nodeTransport } = await import('@connectrpc/connect-node')
  const { createConnectTransport: webTransport } = await import('@connectrpc/connect-web')
  const server = http.createServer(connectNodeAdapter({ routes(router) {
    router.service(FlightService, {
      getSchema(request, context) {
        assert.equal(context.requestHeader.get('authorization'), 'Bearer local-fixture')
        return { schema: request.cmd }
      },
      async *listFlights(request) {
        if (request.expression[0] === 255) throw new ConnectError('fixture rejection', Code.InvalidArgument)
        yield { totalRecords: 1n }; yield { totalRecords: 2n }
      }
    })
  } }))
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    for (const transport of [webTransport({ baseUrl }), nodeTransport({ baseUrl, httpVersion: '1.1' })]) {
      const client = createClient(FlightService, transport)
      const schema = await client.getSchema({ cmd: Uint8Array.from([1, 2, 3]) }, { headers: { authorization: 'Bearer local-fixture' } })
      assert.deepEqual([...schema.schema], [1, 2, 3])
      const batches = []; for await (const row of client.listFlights({})) batches.push(row.totalRecords)
      assert.deepEqual(batches, [1n, 2n])
      await assert.rejects(async () => { for await (const row of client.listFlights({ expression: Uint8Array.of(255) })) void row }, error => error.code === Code.InvalidArgument)
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
})

test('S3 chat JSON remains serialized and deserialized with explicit fixture credentials and no network', async () => {
  const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3')
  const { fromIni } = require('@aws-sdk/credential-providers')
  const credentialDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ootle-credentials-'))
  const credentialFile = path.join(credentialDir, 'fixture.ini')
  await fs.writeFile(credentialFile, '[fixture]\naws_access_key_id=fixture\naws_secret_access_key=fixture-secret\n', { mode: 0o600 })
  const requests = [], body = JSON.stringify({ id: 'fixture', messages: [{ role: 'user', content: 'hello' }] })
  const client = new S3Client({ region: 'us-east-1', credentials: fromIni({ profile: 'fixture', filepath: credentialFile, configFilepath: credentialFile, ignoreCache: true }), requestHandler: { async handle(request) {
    requests.push(request)
    return { response: { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Readable.from([request.method === 'GET' ? body : '']) } }
  } } })
  try {
    await client.send(new PutObjectCommand({ Bucket: 'fixture-bucket', Key: 'chat/fixture.json', Body: body, ContentType: 'application/json' }))
    const output = await client.send(new GetObjectCommand({ Bucket: 'fixture-bucket', Key: 'chat/fixture.json' }))
    assert.deepEqual(JSON.parse(await output.Body.transformToString()), JSON.parse(body))
    assert.equal(requests[0].method, 'PUT'); assert.equal(requests[1].method, 'GET')
    assert.equal(requests[0].path, '/chat/fixture.json'); assert.match(requests[0].headers.authorization, /^AWS4-HMAC-SHA256 /)
  } finally { client.destroy(); await fs.rm(credentialDir, { recursive: true, force: true }) }
})

test('multipart upload preserves buffers and safely handles nullish fields', () => {
  const FormData = require('form-data'), form = new FormData()
  form.append('file', Buffer.from('fixture source'), { filename: 'fixture.sol', contentType: 'text/plain' })
  form.append('optional', null); form.append('missing', undefined)
  const buffer = form.getBuffer()
  assert.match(buffer.toString(), /filename="fixture.sol"/); assert.match(buffer.toString(), /fixture source/)
  assert.equal(form.getLengthSync(), buffer.length); assert.match(form.getHeaders()['content-type'], /multipart\/form-data; boundary=/)
})

test('Vyper JSON viewer renders structured values with the installed React version', async () => {
  const { JSDOM } = require('jsdom'), dom = new JSDOM('<!doctype html><html><body></body></html>')
  const previous = { window: globalThis.window, document: globalThis.document, navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator') }
  globalThis.window = dom.window; globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  try {
    const React = require('react'), { renderToStaticMarkup } = require('react-dom/server')
    const Viewer = require('@microlink/react-json-view').default
    const html = renderToStaticMarkup(React.createElement(Viewer, { src: { abi: [{ name: 'increment', inputs: [] }], bytecode: '0x6000' }, enableClipboard: false, collapsed: false }))
    assert.match(html, /increment/); assert.match(html, /0x6000/); assert.match(html, /abi/)
  } finally {
    dom.window.close(); globalThis.window = previous.window; globalThis.document = previous.document
    if (previous.navigator) Object.defineProperty(globalThis, 'navigator', previous.navigator); else delete globalThis.navigator
  }
})

test('webpack CLI validates configuration and produces an executable local fixture bundle', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ootle-webpack-'))
  try {
    await fs.writeFile(path.join(dir, 'entry.js'), 'module.exports = 42')
    const config = path.join(dir, 'webpack.config.cjs')
    await fs.writeFile(config, `module.exports={mode:'production',target:'node',entry:${JSON.stringify(path.join(dir, 'entry.js'))},output:{path:${JSON.stringify(dir)},filename:'bundle.cjs',library:{type:'commonjs2'}}}`)
    const cli = require.resolve('webpack-cli/bin/cli.js')
    for (const args of [['configtest', config], ['--config', config]]) {
      const run = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30000 })
      assert.equal(run.status, 0, run.stdout + run.stderr)
    }
    assert.equal(require(path.join(dir, 'bundle.cjs')), 42)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
