import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import http2 from "node:http2"
import test, { mock } from "node:test"
import { clearLedger, STEP_WAIT } from "../src/ledger.ts"
import { resetH1, runAnswer, runState } from "../src/run.ts"

const sticky = () => runState(undefined).transport.via === "h1"

test("resetH1 clears sticky HTTP/1.1 preference", () => {
  resetH1()
  assert.equal(sticky(), false)
})

const TOKEN = "transport-token-transport"

function coded(message: string, code?: string): Error {
  return Object.assign(new Error(message), code ? { code } : {})
}

async function attempt(fail: Error | "hang", headerWaitMs = 30): Promise<{ connects: number; fetches: number }> {
  let connects = 0
  let fetches = 0
  const original = globalThis.fetch
  globalThis.fetch = (async () => {
    fetches += 1
    return new Response("no", { status: 503 })
  }) as typeof fetch
  mock.method(http2, "connect", () => {
    connects += 1
    if (fail === "hang") {
      const session = new EventEmitter() as EventEmitter & {
        request: () => EventEmitter
        destroy: () => void
        close: () => void
      }
      session.request = () => {
        const req = new EventEmitter() as EventEmitter & { close: () => void }
        req.close = () => {}
        return req
      }
      session.destroy = () => {}
      session.close = () => {}
      return session
    }
    throw fail
  })
  try {
    await runAnswer({
      tok: TOKEN,
      model: "composer-test",
      messages: [{ role: "user", content: "hi" }],
      rawModels: [],
      session: `transport-${connects}-${Math.random()}`,
      resolveAgentURL: async () => "https://agent.example/v1",
      headerWaitMs,
    })
  } finally {
    globalThis.fetch = original
    mock.restoreAll()
  }
  return { connects, fetches }
}

test("HTTP/2 sticks only when the failure is HTTP/2 itself", async () => {
  const cases: Array<{ name: string; fail: Error | "hang"; sticky: boolean }> = [
    { name: "ECONNREFUSED", fail: coded("connect ECONNREFUSED", "ECONNREFUSED"), sticky: false },
    { name: "ENOTFOUND", fail: coded("getaddrinfo ENOTFOUND", "ENOTFOUND"), sticky: false },
    { name: "ERR_HTTP2_STREAM_ERROR", fail: coded("stream closed", "ERR_HTTP2_STREAM_ERROR"), sticky: false },
    { name: "ERR_HTTP2_GOAWAY", fail: coded("goaway", "ERR_HTTP2_GOAWAY"), sticky: true },
    { name: "alpn", fail: coded("alpn negotiation failed"), sticky: true },
    { name: "nghttp2", fail: coded("nghttp2 closed the session"), sticky: true },
    { name: "protocol error", fail: coded("protocol error"), sticky: true },
    { name: "business error", fail: coded("the model is not available"), sticky: false },
    { name: "header timeout", fail: "hang", sticky: true },
  ]
  for (const item of cases) {
    resetH1()
    const first = await attempt(item.fail)
    assert.equal(sticky(), item.sticky, item.name)
    assert.equal(first.connects, 1, item.name)
    assert.ok(first.fetches > 0, item.name)
    const second = await attempt(item.fail)
    assert.equal(second.connects, item.sticky ? 0 : 1, item.name)
    resetH1()
  }
})

test("aborting a turn that fell back to HTTP/1.1 settles without another HTTP/2 connect", async () => {
  resetH1()
  const controller = new AbortController()
  let connects = 0
  const original = globalThis.fetch
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    queueMicrotask(() => controller.abort())
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
      })
    })
  }) as typeof fetch
  mock.method(http2, "connect", () => {
    connects += 1
    throw coded("getaddrinfo ENOTFOUND", "ENOTFOUND")
  })
  try {
    const pending = runAnswer({
      tok: TOKEN,
      model: "composer-test",
      messages: [{ role: "user", content: "hi" }],
      rawModels: [],
      session: "transport-abort",
      signal: controller.signal,
      resolveAgentURL: async () => "https://agent.example/v1",
      headerWaitMs: 30,
    })
    const raced = await Promise.race([
      pending.then(
        () => "settled",
        () => "settled",
      ),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
    ])
    assert.equal(raced, "settled")
    assert.equal(connects, 1)
    assert.equal(sticky(), false)
  } finally {
    globalThis.fetch = original
    mock.restoreAll()
    resetH1()
  }
})

const historical = [
  { role: "user", content: "hi" },
  {
    role: "assistant",
    content: "",
    tool_calls: [{ id: "call_cursor_ab_0_0", type: "function", function: { name: "bash", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: "call_cursor_ab_0_0", content: "ok" },
  { role: "user", content: "next" },
]

function forceH1(message = "alpn negotiation failed") {
  mock.method(http2, "connect", () => {
    throw coded(message)
  })
}

function h1Fetch(handler: (url: string, init: RequestInit | undefined, started: number) => Promise<Response> | Response) {
  const original = globalThis.fetch
  const calls: string[] = []
  const started = Date.now()
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push(String(url))
    return handler(String(url), init, started)
  }) as typeof fetch
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

test("HTTP/1.1 reports the real RunSSE status and headers, and appends before they arrive", async () => {
  resetH1()
  clearLedger()
  forceH1()
  let appended = 0
  const gate: { release?: (value: Response) => void } = {}
  const seen = h1Fetch((url) => {
    if (url.endsWith("BidiAppend")) {
      appended += 1
      gate.release?.(new Response(null, { status: 503, headers: { "x-run-test": "upstream" } }))
      return new Response(null, { status: 200 })
    }
    return new Promise<Response>((resolve) => {
      const hold = setInterval(() => {}, 1000)
      gate.release = (value) => {
        clearInterval(hold)
        resolve(value)
      }
    })
  })
  const statuses: Array<{ status: number; headers: Record<string, string> }> = []
  try {
    const ran = await runAnswer({
      tok: TOKEN,
      model: "composer-test",
      messages: historical,
      rawModels: [],
      session: "transport-real-status",
      resolveAgentURL: async () => "https://agent.example/v1",
      headerWaitMs: 30,
      firstFrameWaitMs: 1500,
      onResponse(response) {
        statuses.push(response)
      },
    })
    assert.equal(appended, 1)
    assert.deepEqual(statuses, [{ status: 503, headers: { "x-run-test": "upstream" } }])
    assert.equal(ran.error?.status, 503)
    assert.equal(statuses.length, 1)
  } finally {
    seen.restore()
    mock.restoreAll()
    resetH1()
    clearLedger()
  }
})

test("a silent HTTP/1.1 RunSSE ends on its own deadline while BidiAppend keeps answering", async () => {
  resetH1()
  clearLedger()
  const saved = { ...STEP_WAIT }
  Object.assign(STEP_WAIT, { first: 60_000, every: 60_000, until: 60_000, ask: 60_000 })
  forceH1()
  let appends = 0
  const seen = h1Fetch((url, init) => {
    if (url.endsWith("BidiAppend")) {
      appends += 1
      return new Response(null, { status: 200 })
    }
    return new Promise<Response>((_resolve, reject) => {
      const hold = setInterval(() => {}, 1000)
      init?.signal?.addEventListener("abort", () => {
        clearInterval(hold)
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
      })
    })
  })
  const controller = new AbortController()
  try {
    const pending = runAnswer({
      tok: TOKEN,
      model: "composer-test",
      messages: historical,
      rawModels: [],
      session: "transport-silent-headers",
      signal: controller.signal,
      resolveAgentURL: async () => "https://agent.example/v1",
      headerWaitMs: 50,
      firstFrameWaitMs: 1000,
    })
    const raced = await Promise.race([
      pending.then((ran) => ran.error?.message ?? "settled"),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 1500)),
    ])
    assert.match(String(raced), /no response headers in 1s/)
    assert.ok(appends > 0)
  } finally {
    controller.abort()
    Object.assign(STEP_WAIT, saved)
    seen.restore()
    mock.restoreAll()
    resetH1()
    clearLedger()
  }
})

test("HTTP/1.1 headers that stay silent end on the first-frame deadline, and abort stays a cancel", async () => {
  resetH1()
  clearLedger()
  forceH1()
  const holds = new Set<ReturnType<typeof setInterval>>()
  const silent = h1Fetch((url) => {
    if (url.endsWith("BidiAppend")) return new Response(null, { status: 200 })
    return new Response(new ReadableStream({
      start(controller) {
        const hold = setInterval(() => {}, 1000)
        holds.add(hold)
        const stop = () => {
          clearInterval(hold)
          holds.delete(hold)
        }
        controller.error = ((fail) => (error: unknown) => {
          stop()
          return fail.call(controller, error)
        })(controller.error.bind(controller))
      },
      cancel() {
        for (const hold of holds) clearInterval(hold)
        holds.clear()
      },
    }), {
      status: 200,
      headers: { "x-run-test": "open" },
    })
  })
  const statuses: number[] = []
  try {
    const ran = await runAnswer({
      tok: TOKEN,
      model: "composer-test",
      messages: historical,
      rawModels: [],
      session: "transport-silent-frame",
      resolveAgentURL: async () => "https://agent.example/v1",
      headerWaitMs: 50,
      firstFrameWaitMs: 1000,
      onResponse(response) {
        statuses.push(response.status)
      },
    })
    assert.deepEqual(statuses, [200])
    assert.equal(ran.error?.status, 504)
    assert.match(ran.error?.message ?? "", /no frame in 1s/)
  } finally {
    for (const hold of holds) clearInterval(hold)
    silent.restore()
    mock.restoreAll()
    resetH1()
    clearLedger()
  }

  resetH1()
  clearLedger()
  forceH1()
  const controller = new AbortController()
  const hanging = h1Fetch((url, init) => {
    if (url.endsWith("BidiAppend")) return new Response(null, { status: 200 })
    return new Promise<Response>((_resolve, reject) => {
      const hold = setInterval(() => {}, 1000)
      init?.signal?.addEventListener("abort", () => {
        clearInterval(hold)
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
      })
    })
  })
  try {
    const pending = runAnswer({
      tok: TOKEN,
      model: "composer-test",
      messages: historical,
      rawModels: [],
      session: "transport-h1-abort",
      signal: controller.signal,
      resolveAgentURL: async () => "https://agent.example/v1",
      headerWaitMs: 50,
      firstFrameWaitMs: 30_000,
    })
    setTimeout(() => controller.abort(), 20)
    const raced = await Promise.race([
      pending.then((ran) => ran.error?.message ?? ""),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 500)),
    ])
    assert.equal(raced, "the request was cancelled")
    assert.doesNotMatch(String(raced), /no response headers|no frame/)
  } finally {
    controller.abort()
    hanging.restore()
    mock.restoreAll()
    resetH1()
    clearLedger()
  }
})
