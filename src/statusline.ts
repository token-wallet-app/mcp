import { captureStatusQuota } from './collectors/status-quota.js'

const brand = process.argv[2]
if (brand !== 'gemini' && brand !== 'claude') {
  console.error('Usage: node statusline.js gemini|claude')
  process.exitCode = 1
} else {
  process.stdin.setEncoding('utf8')
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const snapshot = captureStatusQuota(brand, JSON.parse(input))
  if (snapshot) console.log(snapshot.meters.map(m => m.label + ' ' + m.remaining + (m.unit ?? '')).join(' · '))
}
