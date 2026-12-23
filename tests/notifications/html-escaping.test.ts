import test from 'node:test'
import assert from 'node:assert/strict'
import { buildNotificationEmail, NotificationType } from '../../server/utils/admin-notifications'
import { renderTemplate } from '../../server/utils/email-service'
import { escapeCSV } from '../../shared/utils/export/format'

const payload = '<img src=x onerror=alert(1)>'

test('feedback notification HTML escapes user-submitted fields', () => {
  const { html, text } = buildNotificationEmail(NotificationType.FEEDBACK, {
    type: 'Issue',
    description: payload,
    reporter_email: '"><script>x</script>@example.test',
    environment: 'dev<b>',
    id: 'abc"def',
    timestamp: '2026-12-01T00:00:00Z'
  })
  assert.equal(html.includes('<img'), false)
  assert.equal(html.includes('<script>'), false)
  assert.equal(html.includes('dev<b>'), false)
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'))
  // The plain-text part stays readable.
  assert.ok(text.includes(payload))
})

test('generic notification HTML escapes keys and values', () => {
  const { html } = buildNotificationEmail(NotificationType.SYSTEM_ALERT, { [payload]: payload })
  assert.equal(html.includes('<img'), false)
})

test('renderTemplate escapes values only when asked', () => {
  assert.equal(renderTemplate('<p>{{reportName}}</p>', { reportName: payload } as any, { escapeValues: true }),
    '<p>&lt;img src=x onerror=alert(1)&gt;</p>')
  assert.equal(renderTemplate('{{reportName}}', { reportName: 'A & B' } as any), 'A & B')
})

test('escapeCSV neutralizes formulas but leaves numbers alone', () => {
  assert.equal(escapeCSV('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`)
  assert.equal(escapeCSV('@SUM(A1)'), "'@SUM(A1)")
  assert.equal(escapeCSV('+cmd'), "'+cmd")
  assert.equal(escapeCSV('\t=1'), "'\t=1")
  for (const value of ['-12.5', '+3%', '-', '42']) assert.equal(escapeCSV(value), value)
  assert.equal(escapeCSV('-$1,234.56'), '"-$1,234.56"')
  assert.equal(escapeCSV(null), '')
})
