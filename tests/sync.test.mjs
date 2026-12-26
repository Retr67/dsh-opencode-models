import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { apply, name } from '../dsh/index.js'

const marker = 'synthetic-test-value'
const target = 'opencode-go'
const route = () => ({ baseURL: 'https://models.invalid/v1', apiKeyEnv: 'FAKE', models: [] })
function mount(t, options = {}) {
  const routes = {}, writes = [], requests = []
  const section = { providers: options.providers ?? { [target]: route() } }
  const ctx = {
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', value: section, revision: 7 }],
      mutate: async (ns, ops, revision) => {
        assert.equal(revision, 7)
        assert.equal(ns, 'llm-pi-ai')
        if (options.failWrite) throw Error(marker)
        writes.push(ops)
        for (const op of ops) {
          let cursor = section
          for (const key of op.path.slice(0, -1)) cursor = cursor[key]
          cursor[op.path.at(-1)] = structuredClone(op.value)
        }
      },
    },
    credentials: { resolve: async () => options.missing ? null : { value: marker } },
    inject: (_, fn) => fn({ webServer: { register: r => { routes[r.path.split('/').pop()] = r.handler } } }),
    get: () => options.catalog ? { discoverModels: async () => options.catalog } : null,
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init })
    if (options.fetch) return options.fetch(url, init, section)
    if (url.endsWith('/models')) return Response.json(options.list ?? ['sample-1'])
    return Response.json({ choices: [{}] })
  })
  apply(ctx)
  function request(path, method = 'GET', headers = {}) {
    const req = { method, headers: { host: 'localhost:7777', 'x-dsh-plugin': name,
      ...(method === 'POST' ? { origin: 'http://localhost:7777' } : {}), ...headers } }
    const result = {}
    routes[path](req, { writeHead: code => { result.code = code }, end: text => { result.data = JSON.parse(text) } })
    return result
  }
  async function sync() {
    assert.equal(request('refresh', 'POST').code, 200)
    for (let i = 0; i < 200; i++) {
      await setImmediate()
      const state = request('status').data
      assert.ok(!JSON.stringify(state).includes(marker))
      if (['done', 'error'].includes(state.phase)) return state
    }
    assert.fail('refresh timed out')
  }
  return { request, writes, section, requests, sync }
}
test('入口限定方法与来源，重复同步只开始一次', async t => {
  const {request, sync, writes} = mount(t)
  assert.equal(request('refresh').code, 405)
  assert.equal(request('status', 'POST').code, 405)
  assert.equal(request('status', 'GET', { 'x-dsh-plugin': undefined }).code, 403)
  assert.equal(request('refresh', 'POST', { origin: 'https://localhost:7777' }).code, 403)
  assert.equal(request('refresh', 'POST', { 'sec-fetch-site': 'cross-site' }).code, 403)
  const pending = sync()
  assert.equal(request('refresh', 'POST').code, 409)
  assert.equal((await pending).phase, 'done')
  assert.equal(writes.length, 1)
})
test('重复与异常 ID 被过滤，保留自定义模型和视觉能力，无变化不写', async t => {
  const prev = { ...route(), headers: { cookie: 'fake', 'X-Demo': 'required' },
    models: [{ id: 'manual', maxTokens: 21 }, { id: 'a', name: 'A', input: ['text','image'] }] }
  const a = mount(t, {providers:{ [target]:prev }, fetch: (url,init) => {
    if (url.endsWith('/models')) return Response.json({data:['a','b','b',null,{},'bad id']})
    if (Array.isArray(JSON.parse(init.body).messages[0].content)) return new Response(marker,{status:500})
    return Response.json({choices:[{}]})
  }})
  const result = await a.sync()
  assert.equal(result.phase, 'done')
  assert.deepEqual(result.result.added, ['b'])
  assert.deepEqual(prev.models.map(m=>m.id), ['a','b','manual'])
  assert.deepEqual(prev.models[0].input, ['text','image'])
  assert.equal(prev.models[2].maxTokens,21)
  assert.ok(a.requests.every(x=>x.init.redirect==='error' && !x.init.headers.cookie && x.init.headers['X-Demo']==='required'))
  assert.equal((await a.sync()).result.written, false)
  assert.equal(a.writes.length, 1)
})
test('凭据缺失不提前创建路由',async t=>{
  const a=mount(t,{providers:{},missing:true})
  assert.equal((await a.sync()).phase,'error')
  assert.deepEqual(a.section.providers,{})
  assert.equal(a.requests.length,0)
})
test('成功后单次创建路由且不保存凭据值',async t=>{
  const a=mount(t,{providers:{}})
  assert.equal((await a.sync()).result.createdRoute,true)
  assert.equal(a.writes.length,1)
  assert.ok(!JSON.stringify(a.writes).includes(marker))
})
test('拒绝非本机明文地址', async t=>{
  const a=mount(t,{providers:{[target]:{...route(),baseURL:'http://models.invalid/v1'}}})
  assert.equal((await a.sync()).phase,'error')
  assert.equal(a.requests.length,0)
})
for (const [what, f] of Object.entries({
  '授权失败':()=>new Response(marker,{status:401}),
  '无效响应':()=>new Response(marker),
  '空列表':()=>Response.json([]),
  '超限列表':()=>Response.json(Array.from({length:129},(_,i)=>'m'+i)),
  '目录含敏感标记':()=>Response.json([marker]),
  '异常大响应':()=>new Response('a'.repeat(2097153)),
  '非模型探测响应':url=>url.endsWith('/models')?Response.json(['a']):new Response('<html>'),
  '全体探测失败':url=>url.endsWith('/models')?Response.json(['a']):new Response(marker,{status:401}),
  '配置并发更新':(url,_,s)=>{s.providers.other={};return Response.json(url.endsWith('/models')?['a']:{choices:[{}]})},
})) test(what+' 不写配置，不回传原文',async t=>{
  const a=mount(t,{fetch:f})
  assert.equal((await a.sync()).phase,'error')
  assert.equal(a.writes.length,0)
})
test('协议回退并保留既有扩展路由内容，主路由不空写',async t=>{
  const other=target+'-responses'
  const ext={...route(),api:'openai-responses',models:[{id:'local'}],custom:true}
  const a=mount(t,{catalog:[],providers:{[target]:route(),[other]:ext},fetch:url=>
    url.endsWith('/models')?Response.json(['extra']):url.endsWith('/responses')?Response.json({output:[]}):new Response('',{status:404})})
  assert.equal((await a.sync()).result.extraCount,1)
  assert.deepEqual(ext.models.map(m=>m.id),['local','extra'])
  assert.ok(ext.custom)
  assert.equal((await a.sync()).result.written,false)
})
test('扩展路由同名冲突不会覆盖',async t=>{
  const a=mount(t,{catalog:[],providers:{[target]:route(),[target+'-completions']:{api:'another'}}})
  assert.equal((await a.sync()).phase,'error')
  assert.equal(a.writes.length,0)
})
test('写入失败不会原地改动输入数据',async t=>{
  const prev={...route(),models:[{id:'sample-1',reasoningEfforts:{low:null}}]}
  const before=structuredClone(prev)
  const a=mount(t,{providers:{[target]:prev},failWrite:true})
  assert.equal((await a.sync()).phase,'error')
  assert.deepEqual(prev,before)
})

test('自定义地址不隐式继承默认密钥',async t=>{
  const a=mount(t,{providers:{[target]:{baseURL:'https://custom.invalid'}}})
  assert.equal((await a.sync()).phase,'error')
  assert.equal(a.requests.length,0)
})
test('不重写旧配置中的重复行',async t=>{
  const a=mount(t,{providers:{[target]:{...route(),models:[{id:'a'},{id:'a'}]}}})
  assert.equal((await a.sync()).phase,'error')
  assert.equal(a.writes.length,0)
})

test('显式指定协议时只将相容模型写入路由',async t=>{
  const a=mount(t,{providers:{[target]:{...route(),api:'openai-responses'}},
    fetch:(url,init)=> {
      if (url.endsWith('/models')) return Response.json(['works','other'])
      if (url.endsWith('/responses')) return JSON.parse(init.body).model==='works' ? Response.json({output:[]}) : new Response('',{status:404})
      return Response.json({choices:[{}]})
    }})
  const result=await a.sync()
  assert.equal(result.phase,'done')
  assert.deepEqual(result.result.added,['works'])
  assert.equal(result.result.unavailable[0].id,'other')
})

test('热停用后注销全部接口，重新启用不会重复注册', () => {
  const routes = new Set()
  const scope = {
    webServer: {
      register({ path }) {
        assert.equal(routes.has(path), false)
        routes.add(path)
        return () => routes.delete(path)
      },
    },
    effect: fn => cleanups.push(fn()),
  }
  const cleanups = []
  for (let i = 0; i < 2; i++) {
    apply({ on() {}, inject: (_, fn) => fn(scope) })
    assert.equal(routes.size, 2)
    for (const dispose of cleanups.splice(0)) dispose()
    assert.equal(routes.size, 0)
  }
})
