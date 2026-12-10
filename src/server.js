const https = require('https')
const http = require('http')
const fs = require('fs')
const path = require('path')
const busboy = require('busboy')
const { getConfig } = require('./config')
const { log } = require('./logger')

const PORT = 3011
// Cert-free loopback port (v1.0.6). The bundled TLS cert expires (it did on
// 19 Aug 2026 and every browser silently refused 3011 from then on, stranding
// videos in IndexedDB). http://127.0.0.1 is a secure-context exception browsers
// allow from the HTTPS hub page, and a loopback-only bind keeps it off the LAN.
const HTTP_PORT = 3012

// Certs bundled with the video agent installer — self-contained, no print agent dependency
const CERT_DIR = path.join(__dirname, '..', 'assets')

function startServer() {
  // Loopback HTTP — always started, never depends on a certificate.
  const plain = http.createServer(handleRequest)
  plain.listen(HTTP_PORT, '127.0.0.1', () => {
    log(`Local server listening on http://127.0.0.1:${HTTP_PORT}`)
  })
  plain.on('error', err => {
    log(`Local HTTP server error: ${err.message}`)
  })

  // HTTPS on 3011 kept for stations whose browser still talks to it (a valid
  // or exception-granted cert). If the cert can't load, the HTTP listener
  // above still serves everything.
  let tls
  try {
    tls = {
      cert: fs.readFileSync(path.join(CERT_DIR, 'cert.pem')),
      key: fs.readFileSync(path.join(CERT_DIR, 'key.pem'))
    }
  } catch (err) {
    log(`WARNING: Could not load TLS cert (${err.message}) — HTTP-only mode`)
    return plain
  }

  const server = https.createServer(tls, handleRequest)

  server.listen(PORT, '0.0.0.0', () => {
    log(`Local server listening on https://local.reitrn.com:${PORT}`)
  })

  server.on('error', err => {
    log(`Local server error: ${err.message}`)
  })

  return server
}

function handleRequest(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') {
    // Chrome Private Network Access preflight: a public site calling a local
    // address must be answered with this header or the request is blocked.
    res.setHeader('Access-Control-Allow-Private-Network', 'true')
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method === 'GET' && req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    return
  }

  if (req.method === 'GET' && req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, version: require('electron').app.getVersion() }))
    return
  }

  if (req.method === 'POST' && req.url === '/queue-video') {
    handleQueueVideo(req, res)
    return
  }

  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: 'Not found' }))
}

function handleQueueVideo(req, res) {
  const { watchFolder } = getConfig()
  const bb = busboy({ headers: req.headers, limits: { fileSize: 2 * 1024 * 1024 * 1024 } }) // 2GB limit

  let sidecarData = null
  let videoFilename = null
  let videoWriteStream = null
  let videoSavePath = null
  let fileError = null

  bb.on('field', (name, value) => {
    if (name === 'sidecar') {
      try {
        sidecarData = JSON.parse(value)
      } catch {
        fileError = 'Invalid sidecar JSON'
      }
    }
  })

  bb.on('file', (name, stream, info) => {
    if (name !== 'video') { stream.resume(); return }

    videoFilename = info.filename
    videoSavePath = path.join(watchFolder, videoFilename)
    videoWriteStream = fs.createWriteStream(videoSavePath)

    stream.pipe(videoWriteStream)

    stream.on('error', err => {
      fileError = err.message
    })
  })

  bb.on('finish', () => {
    if (fileError) {
      log(`queue-video error: ${fileError}`)
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: fileError }))
      return
    }

    if (!sidecarData || !videoSavePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Missing sidecar or video' }))
      return
    }

    // Write sidecar JSON alongside the video
    const sidecarFilename = videoFilename.replace(/\.webm$/, '.json')
    const sidecarPath = path.join(watchFolder, sidecarFilename)

    try {
      fs.writeFileSync(sidecarPath, JSON.stringify(sidecarData, null, 2))
    } catch (err) {
      log(`Failed to write sidecar: ${err.message}`)
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Failed to write sidecar' }))
      return
    }

    log(`Queued: ${sidecarData.inspectionId} (${videoFilename})`)

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })

  bb.on('error', err => {
    log(`Multipart parse error: ${err.message}`)
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: err.message }))
  })

  req.pipe(bb)
}

module.exports = { startServer }
