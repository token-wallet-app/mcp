#!/usr/bin/env node
import { captureStatusQuota, statusBrands } from './collectors/status-quota.js'

const brand = statusBrands.find((supported) => supported === process.argv[2])
if (!brand) {
  console.error(`Usage: tokenwallet-statusline ${statusBrands.join('|')}`)
  process.exitCode = 1
} else {
  process.stdin.setEncoding('utf8')
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const snapshot = captureStatusQuota(brand, JSON.parse(input))
  if (snapshot) console.log(snapshot.meters.map(m => m.label + ' ' + m.remaining + (m.unit ?? '')).join(' · '))
}
