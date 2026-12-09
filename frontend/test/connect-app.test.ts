import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCreateAppInput,
  createInitialConnectAppData,
  safeScanError,
  scanOutcome,
  validateConnectAppStep,
  type ConnectAppData,
  type ScanResult,
} from '../src/lib/connect-app.ts'

function validData(): ConnectAppData {
  return {
    ...createInitialConnectAppData(),
    appName: 'Production app',
    appUrl: 'https://app.example.com',
    checkTarget: 'https://app.example.com/health',
    alertChannelId: 'channel-1',
  }
}

function result(patch: Partial<ScanResult> = {}): ScanResult {
  return {
    status: 'fail',
    statusCode: null,
    latencyMs: null,
    errorType: null,
    errorDetail: null,
    checkedAt: '2026-12-09T10:00:00.000Z',
    ...patch,
  }
}

test('application details require a bounded name and a valid public URL shape', () => {
  const data = validData()
  assert.deepEqual(validateConnectAppStep('details', data), {})
  assert.equal(validateConnectAppStep('details', { ...data, appName: ' ' }).appName, 'Application name is required')
  assert.equal(validateConnectAppStep('details', { ...data, appName: 'x'.repeat(121) }).appName?.includes('120'), true)
  assert.equal(validateConnectAppStep('details', { ...data, appUrl: 'not a url' }).appUrl, 'Application URL must not contain whitespace')
})

test('HTTP application and check URLs reject non-web schemes and embedded credentials', () => {
  const data = validData()
  assert.equal(validateConnectAppStep('details', { ...data, appUrl: 'ftp://app.example.com' }).appUrl, 'Application URL must use http or https')
  assert.equal(validateConnectAppStep('details', { ...data, appUrl: 'https://user:secret@app.example.com' }).appUrl, 'Application URL must not contain embedded credentials')
  assert.equal(validateConnectAppStep('check', { ...data, checkTarget: 'https://token@app.example.com/health' }).checkTarget, 'Check target must not contain embedded credentials')
})

test('TCP validation accepts host:port and rejects URL schemes, missing ports, and paths', () => {
  const data = { ...validData(), checkType: 'tcp' as const, checkTarget: 'api.example.com:443' }
  assert.deepEqual(validateConnectAppStep('check', data), {})
  assert.equal(validateConnectAppStep('check', { ...data, checkTarget: 'tcp://api.example.com:443' }).checkTarget, 'TCP checks must use host:port without a URL scheme')
  assert.equal(validateConnectAppStep('check', { ...data, checkTarget: 'api.example.com' }).checkTarget, 'Check target must include a host and port')
  assert.equal(validateConnectAppStep('check', { ...data, checkTarget: 'api.example.com:443/health' }).checkTarget, 'TCP check targets cannot include a path')
  assert.equal(validateConnectAppStep('check', { ...data, checkTarget: 'user:password@api.example.com:443' }).checkTarget, 'Check target must not contain credentials')
})

test('check schedules are integers inside the backend bounds', () => {
  const data = validData()
  assert.equal(validateConnectAppStep('check', { ...data, checkIntervalSec: 9 }).checkIntervalSec?.includes('10'), true)
  assert.equal(validateConnectAppStep('check', { ...data, checkIntervalSec: 60.5 }).checkIntervalSec?.includes('whole number'), true)
  assert.equal(validateConnectAppStep('check', { ...data, checkTimeoutSec: 0 }).checkTimeoutSec?.includes('1'), true)
  assert.equal(validateConnectAppStep('check', { ...data, checkTimeoutSec: 31 }).checkTimeoutSec?.includes('30'), true)
})

test('keyword checks require a bounded keyword and the create payload trims protected inputs', () => {
  const data = { ...validData(), checkType: 'keyword' as const, keyword: '  healthy  ', appName: '  Production app  ' }
  assert.deepEqual(validateConnectAppStep('review', data), {})
  assert.equal(validateConnectAppStep('check', { ...data, keyword: ' ' }).keyword, 'Keyword is required for a keyword check')
  assert.equal(validateConnectAppStep('check', { ...data, keyword: 'x'.repeat(257) }).keyword?.includes('256'), true)
  const input = buildCreateAppInput(data)
  assert.equal(input.name, 'Production app')
  assert.equal(input.keyword, 'healthy')
  assert.equal(input.enabled, true)
  assert.equal(input.alertChannelId, 'channel-1')
})

test('HTTP and TCP payloads do not send a stale keyword', () => {
  const input = buildCreateAppInput({ ...validData(), keyword: 'left over' })
  assert.equal(Object.hasOwn(input, 'keyword'), false)
})

test('review validates the real alert channel instead of accepting placeholder channels', () => {
  const data = validData()
  assert.equal(validateConnectAppStep('review', { ...data, alertChannelId: '' }).alertChannelId, 'Select an alert channel')
  assert.deepEqual(validateConnectAppStep('review', data), {})
})

test('scan outcomes are derived from the backend status and unknown states never become passes', () => {
  assert.equal(scanOutcome(result({ status: 'pass' })), 'passed')
  assert.equal(scanOutcome(result({ status: 'healthy' })), 'passed')
  assert.equal(scanOutcome(result({ status: 'fail' })), 'failed')
  assert.equal(scanOutcome(result({ status: 'timeout' })), 'failed')
  assert.equal(scanOutcome(result({ status: 'not_configured' })), 'not_tested')
  assert.equal(scanOutcome(result({ status: 'not-tested' })), 'not_tested')
  assert.equal(scanOutcome(result({ status: 'unexpected-new-state' })), 'unknown')
  assert.equal(scanOutcome(result({ status: '' })), 'unknown')
})

test('safe scan errors are useful without rendering raw backend details', () => {
  const secret = 'https://user:secret@app.example.com/private?token=secret'
  const timeout = safeScanError(result({ errorType: 'timeout', errorDetail: secret }))
  assert.equal(timeout, 'The check timed out before the endpoint answered.')
  assert.equal(timeout.includes('secret'), false)
  assert.equal(safeScanError(result({ statusCode: 503, errorDetail: secret })), 'The endpoint returned HTTP 503.')
  assert.equal(safeScanError(result({ errorType: 'dns_failure', errorDetail: secret })), 'The endpoint hostname could not be resolved.')
  assert.equal(safeScanError(result({ errorType: 'blocked_target', errorDetail: secret })), 'The backend refused this target under its outbound safety policy.')
})
