import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import test from 'node:test'
import {
  createApp,
  createRouter,
  defineEventHandler,
  getRouterParams,
  toPlainHandler,
  type EventHandler
} from 'h3'
import sectionHandler from '../../server/api/admin/alert-config/[section].get'

/**
 * Nitro mounts server/api files on an h3 radix router. Two sibling dynamic
 * directories with different parameter names ([id]/ and [reportId]/) share
 * one radix node, so whichever registers last makes the other's children
 * unreachable (404) or strips their params. These tests rebuild the router
 * from the real file tree and request every route.
 */

const API_ROOT = join(process.cwd(), 'server', 'api')
const METHOD = /\.(get|post|put|patch|delete|head)$/

interface FileRoute {
  file: string
  method: string
  route: string
  params: string[]
}

function listRouteFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return listRouteFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.startsWith('_') ? [path] : []
  })
}

function toRoute(file: string): FileRoute {
  let name = relative(API_ROOT, file).split(sep).join('/').replace(/\.ts$/, '')
  const method = name.match(METHOD)?.[1] ?? 'all'
  name = name.replace(METHOD, '').replace(/(^|\/)index$/, '')
  const params: string[] = []
  const route = `/api/${name}`
    .replace(/\[\.\.\.([^\]]+)\]/g, (_, param) => { params.push(param); return `**:${param}` })
    .replace(/\[([^\]]+)\]/g, (_, param) => { params.push(param); return `:${param}` })
    .replace(/\/$/, '')
  return { file: relative(process.cwd(), file), method, route, params }
}

const routes = listRouteFiles(API_ROOT).map(toRoute)

function buildRouter() {
  const router = createRouter()
  for (const route of routes) {
    const handler = defineEventHandler(event => ({ file: route.file, params: getRouterParams(event) }))
    if (route.method === 'all') router.use(route.route, handler)
    else router.use(route.route, handler, route.method as any)
  }
  return toPlainHandler(createApp().use(router))
}

test('sibling dynamic route segments use one parameter name', () => {
  const byParent = new Map<string, Set<string>>()
  for (const route of routes) {
    const segments = route.route.split('/')
    segments.forEach((segment, index) => {
      if (!segment.startsWith(':')) return
      const parent = segments.slice(0, index).join('/')
      if (!byParent.has(parent)) byParent.set(parent, new Set())
      byParent.get(parent)!.add(segment)
    })
  }
  const conflicts = [...byParent.entries()]
    .filter(([parent, names]) => names.size > 1 && routes.some(route =>
      // A leaf file beside a directory is fine; two directories with children are not.
      [...names].filter(name => routes.some(other => other.route.startsWith(`${parent}/${name}/`))).length > 1 &&
      route.route.startsWith(parent)))
    .map(([parent, names]) => `${parent}/{${[...names].join(',')}}`)
  assert.deepEqual(conflicts, [])
})

test('every route file is reachable with its own params', async () => {
  const request = buildRouter()
  const unreachable: string[] = []
  for (const route of routes) {
    const values = Object.fromEntries(route.params.map((param, index) => [param, `value${index}`]))
    const path = route.route
      .replace(/\*\*:([A-Za-z0-9_]+)/g, (_, param) => values[param])
      .replace(/:([A-Za-z0-9_]+)/g, (_, param) => values[param])
    const response = await request({ method: route.method === 'all' ? 'GET' : route.method.toUpperCase(), path })
    const body = response.status === 200 ? JSON.parse(String(response.body)) : null
    if (body?.file !== route.file) {
      // A static file with another method may win the radix lookup; h3 then
      // falls back to the dynamic route without params. Those handlers must
      // read the segment from the path (see alert-config below).
      const shadowedByStatic = body && routes.some(other => other.file === body.file && other.route === route.route)
      if (!shadowedByStatic) unreachable.push(`${route.method.toUpperCase()} ${path} -> ${body?.file ?? response.status}`)
    }
  }
  assert.deepEqual(unreachable, [])
})

test('dataset report run, test and execution routes resolve', async () => {
  const request = buildRouter()
  const expectations: Array<[string, string, string]> = [
    ['GET', '/api/dataset-reports/r1', 'server/api/dataset-reports/[id].get.ts'],
    ['POST', '/api/dataset-reports/r1/test', 'server/api/dataset-reports/[id]/test.post.ts'],
    ['POST', '/api/dataset-reports/r1/run', 'server/api/dataset-reports/[id]/run.post.ts'],
    ['GET', '/api/dataset-reports/r1/executions/e1', 'server/api/dataset-reports/[id]/executions/[executionId]/index.get.ts'],
    ['GET', '/api/dataset-reports/r1/executions/e1/download', 'server/api/dataset-reports/[id]/executions/[executionId]/download.get.ts']
  ]
  for (const [method, path, file] of expectations) {
    const response = await request({ method, path })
    assert.equal(response.status, 200, `${method} ${path}`)
    const body = JSON.parse(String(response.body))
    assert.equal(body.file, file.split('/').join(sep))
    assert.equal(body.params.id, 'r1')
  }
})

test('alert-config GET reads the section even when a PUT file shadows the route', async () => {
  const router = createRouter()
  router.use('/api/admin/alert-config/:section', sectionHandler as EventHandler, 'get')
  router.use('/api/admin/alert-config/not-a-section', defineEventHandler(() => 'put'), 'put')
  const request = toPlainHandler(createApp().use(router))
  const response = await request({ method: 'GET', path: '/api/admin/alert-config/not-a-section' })
  assert.equal(response.status, 400)
  assert.match(String(response.body), /Invalid section: not-a-section/)
})
