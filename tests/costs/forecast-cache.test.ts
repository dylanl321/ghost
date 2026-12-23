import assert from 'node:assert/strict'
import test from 'node:test'
import { CostExplorerClient, type GetCostForecastCommand } from '@aws-sdk/client-cost-explorer'
import { clearClientCache } from '../../server/lib/aws-client-factory'
import { costCache } from '../../server/utils/cache-manager'
import { getCostForecast } from '../../server/utils/cost-explorer'

const credentials: Record<string, string | undefined> = {
  AWS_COMMERCIAL_ACCESS_KEY_ID: 'test-access-key',
  AWS_COMMERCIAL_SECRET_ACCESS_KEY: 'test-secret-key',
  AWS_COMMERCIAL_REGION: 'us-east-1',
  COMMERCIAL_AWS_REGION: 'us-east-1'
}

test('getCostForecast shares one Cost Explorer call per forecast and hands out copies', async (t) => {
  const saved = Object.keys(credentials).map(name => [name, process.env[name]] as const)
  for (const [name, value] of Object.entries(credentials)) process.env[name] = value
  clearClientCache()
  await costCache.clear()
  t.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    clearClientCache()
    await costCache.clear()
  })

  const requests: GetCostForecastCommand[] = []
  t.mock.method(CostExplorerClient.prototype, 'send', async (command: GetCostForecastCommand) => {
    requests.push(command)
    return {
      Total: { Amount: '100', Unit: 'USD' },
      ForecastResultsByTime: [{ TimePeriod: { Start: '2027-01-01', End: '2027-02-01' }, MeanValue: '100' }]
    }
  })

  const [first, concurrent] = await Promise.all([
    getCostForecast('2027-01-01', '2027-02-01', 'UNBLENDED_COST', 'MONTHLY'),
    getCostForecast('2027-01-01', '2027-02-01', 'UNBLENDED_COST', 'MONTHLY')
  ])
  assert.equal(requests.length, 1)
  assert.equal(first.total?.Amount, '100')

  // A caller reshaping its copy must not change what the next caller sees
  first.forecastResultsByTime[0]!.MeanValue = '0'
  assert.equal(concurrent.forecastResultsByTime[0]!.MeanValue, '100')
  const cached = await getCostForecast('2027-01-01', '2027-02-01', 'UNBLENDED_COST', 'MONTHLY')
  assert.equal(cached.forecastResultsByTime[0]!.MeanValue, '100')
  assert.equal(requests.length, 1)

  // A different filter is a different forecast
  await getCostForecast('2027-01-01', '2027-02-01', 'UNBLENDED_COST', 'MONTHLY', {
    Dimensions: { Key: 'LINKED_ACCOUNT', Values: ['111111111111'] }
  })
  assert.equal(requests.length, 2)
})
