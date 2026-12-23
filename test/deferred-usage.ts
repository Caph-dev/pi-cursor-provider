// A tool step whose usage event shows only after its wait says 0 used,
// and the conversation's next step collects it. That step's own count is
// its usage; what it collected of an earlier step goes apart, as
// magpie_deferred: a client that reads prompt_tokens as how full the
// context is (pi) once saw an earlier step's prompt added to its own.
import assert from "node:assert/strict"
import { afterEach, before, test } from "node:test"
import { clientVersion } from "../src/client.ts"
import { pb } from "../src/codec.ts"
import { clearLedger, ledger, owed, misses, STEP_WAIT, usageKey } from "../src/ledger.ts"
import { decode } from "../src/run.ts"

const realFetch = globalThis.fetch
const wait = { ...STEP_WAIT }

// Fetch headers read the Cursor CLI version from disk on first use. Warm it
// before the timing-sensitive handback tests so this I/O is not in the race.
before(async () => {
  await clientVersion()
})
afterEach(() => {
  globalThis.fetch = realFetch
  Object.assign(STEP_WAIT, wait)
  clearLedger()
})

const update = (num: number, body: Buffer) => ({ data: pb().bytes(1, pb().bytes(num, body)).done() })
const listed = update(27, pb().varint(1, 1).done())
const call = {
  data: pb()
    .bytes(2, pb().varint(1, 7).str(15, "x1").bytes(11, pb().str(1, "pi-bash").str(3, "call_1").str(5, "bash").done()).done())
    .done(),
}
const tools = [{ name: "bash", description: "", schema: { type: "object", properties: {} } }]

async function step(book: ReturnType<typeof ledger>) {
  const out: { usage?: Record<string, unknown> }[] = []
  for await (const p of decode([listed, call], {
    send() {},
    close() {},
    blobs: new Map(),
    tools,
    estimate: 1,
    stepUsage: book.own.bind(book),
    owedUsage: book.owed.bind(book),
  })) {
    out.push(p as { usage?: Record<string, unknown> })
  }
  book.done()
  return out.at(-1)?.usage as {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    prompt_tokens_details: { cached_tokens: number; cache_write_tokens: number }
    magpie_deferred?: {
      prompt_tokens: number
      completion_tokens: number
      cached_tokens: number
      cache_write_tokens: number
    }
  }
}

const E1 = { inputTokens: 2, outputTokens: 1913, cacheReadTokens: 177533, cacheWriteTokens: 3735 }
const E2 = { inputTokens: 4, outputTokens: 2240, cacheReadTokens: 181266, cacheWriteTokens: 4400 }
const prompt = (e: typeof E1) => e.inputTokens + e.cacheReadTokens + e.cacheWriteTokens

test("a step's prompt_tokens is its own Run's; what it collected of an earlier step is magpie_deferred", async () => {
  Object.assign(STEP_WAIT, { first: 0, every: 10, until: 40, owedAt: 0, handback: 1000 })
  const conv = "8a462df8-0000-4000-8000-000000000001"
  const since = Date.now() - 30_000
  const shown: unknown[] = []
  globalThis.fetch = (async () => Response.json({ usageEventsDisplay: shown.map((e) => ({ ...(e as object) })) })) as typeof fetch

  const u1 = await step(ledger("tok", conv, since, undefined, true))
  assert.equal(u1.prompt_tokens, 0)
  assert.equal(u1.magpie_deferred, undefined)

  shown.push({ timestamp: String(since + 2000), conversationId: conv, tokenUsage: E1 })
  const since2 = Date.now()
  shown.push({ timestamp: String(since2 + 2000), conversationId: conv, tokenUsage: E2 })
  const u2 = await step(ledger("tok", conv, since2, undefined, true))

  assert.equal(u2.prompt_tokens, prompt(E2))
  assert.equal(u2.total_tokens, prompt(E2) + E2.outputTokens)
  assert.deepEqual(u2.prompt_tokens_details, { cached_tokens: E2.cacheReadTokens, cache_write_tokens: E2.cacheWriteTokens })
  assert.deepEqual(u2.magpie_deferred, {
    prompt_tokens: prompt(E1),
    completion_tokens: E1.outputTokens,
    cached_tokens: E1.cacheReadTokens,
    cache_write_tokens: E1.cacheWriteTokens,
  })
  assert.equal(u1.prompt_tokens + u2.prompt_tokens + (u2.magpie_deferred?.prompt_tokens ?? 0), prompt(E1) + prompt(E2))
})

test("distinct same-millisecond events in one response are billed together, not again on later fetches", async () => {
  Object.assign(STEP_WAIT, { first: 0, every: 10, until: 5, owedAt: 60_000, handback: 8 })
  const tok = "same-millisecond-account"
  const conv = "same-millisecond-conversation"
  const since = Date.now() - 30_000
  let shown: unknown[] = []
  globalThis.fetch = (async () => Response.json({ usageEventsDisplay: shown })) as typeof fetch
  const first = await step(ledger(tok, conv, since, undefined, true))
  const second = await step(ledger(tok, conv, since + 1, undefined, true))
  assert.deepEqual([first.prompt_tokens, second.prompt_tokens], [0, 0])
  const timestamp = String(since + 2000)
  shown = [E1, E2].map((tokenUsage) => ({ timestamp, conversationId: conv, tokenUsage }))
  const final = ledger(tok, conv, Date.now(), undefined, true)
  const billed = await final.owed(true)
  final.done()
  assert.deepEqual(billed, {
    input: E1.inputTokens + E2.inputTokens,
    output: E1.outputTokens + E2.outputTokens,
    cacheRead: E1.cacheReadTokens + E2.cacheReadTokens,
    cacheWrite: E1.cacheWriteTokens + E2.cacheWriteTokens,
    reasoning: 0,
  })
  assert.equal(owed.has(usageKey(tok, conv)), false)
  const next = await step(ledger(tok, conv, since + 2, undefined, true))
  assert.equal(next.prompt_tokens, 0)
  assert.equal(next.magpie_deferred, undefined)
})

test("a step that owed nothing has no magpie_deferred", async () => {
  Object.assign(STEP_WAIT, { first: 0, every: 10, until: 200, owedAt: 0, handback: 1000 })
  const conv = "8a462df8-0000-4000-8000-000000000002"
  const since = Date.now()
  globalThis.fetch = (async () =>
    Response.json({
      usageEventsDisplay: [{ timestamp: String(since + 2000), conversationId: conv, tokenUsage: E1 }],
    })) as typeof fetch
  const u = await step(ledger("tok", conv, since, undefined, true))
  assert.equal(u.prompt_tokens, prompt(E1))
  assert.equal(u.magpie_deferred, undefined)
})

test("output source distinguishes dashboard usage, absent usage, and turn-ended fields", async () => {
  const options = { send() {}, blobs: new Map(), tools }
  const collect = async (frames: Parameters<typeof decode>[0], extra: Parameters<typeof decode>[1] = options) => {
    const events = []
    for await (const event of decode(frames, extra)) events.push(event)
    return events.at(-1)?.usage
  }
  const measured = await collect([listed, call], { ...options, stepUsage: async () => ({ input: 1, output: 23, cacheRead: 0, cacheWrite: 0, reasoning: 0 }) })
  assert.equal(measured?.cursor_output_source, "measured")
  assert.equal(measured?.completion_tokens, 23)
  const unavailable = await collect([listed, call], { ...options, stepUsage: async () => false })
  assert.equal(unavailable?.cursor_output_source, "unavailable")
  const content = update(1, pb().str(1, "hello").done())
  const missing = await collect([content, update(14, pb().varint(1, 9).done())])
  assert.equal(missing?.cursor_output_source, "unavailable")
  const ended = await collect([content, update(14, pb().varint(2, 13).done())])
  assert.equal(ended?.cursor_output_source, "measured")
  assert.equal(ended?.completion_tokens, 13)
  const zero = await collect([content, update(14, pb().varint(2, 0).done())])
  assert.equal(zero?.cursor_output_source, "measured")
  assert.equal(zero?.completion_tokens, 0)
})

test("clearLedger empties owed and misses", () => {
  owed.set("x", { since: Date.now(), n: 1, ready: Date.now(), carry: null })
  misses.set("y", 2)
  clearLedger()
  assert.equal(owed.size, 0)
  assert.equal(misses.size, 0)
})

test("a kept stateless tool batch returns while its usage read is still pending", async () => {
  Object.assign(STEP_WAIT, { first: 1500, every: 50, until: 20, owedAt: 0, ask: 5000 })
  const conv = "kept-stateless-background-read"
  const since = Date.now()
  let release: (value: Response) => void = () => {}
  let reads = 0
  globalThis.fetch = (async () => {
    reads += 1
    return new Promise<Response>((resolve) => {
      release = resolve
    })
  }) as typeof fetch
  const book = ledger("tok", conv, since, undefined, true)
  const started = Date.now()
  const usage = await step(book)
  assert.ok(Date.now() - started < 100, "the tool batch waited for the dashboard")
  assert.equal(reads, 1)
  assert.equal(usage.prompt_tokens, 0)
  assert.equal(usage.magpie_deferred, undefined)
  release(Response.json({
    usageEventsDisplay: [{ timestamp: String(since + 10), conversationId: conv, tokenUsage: E1 }],
  }))
  await new Promise((resolve) => setImmediate(resolve))
  const final = ledger("tok", conv, since + 1, undefined, true)
  const billed = await final.owed(true)
  final.done()
  assert.deepEqual(billed, {
    input: E1.inputTokens,
    output: E1.outputTokens,
    cacheRead: E1.cacheReadTokens,
    cacheWrite: E1.cacheWriteTokens,
    reasoning: 0,
  })
  const again = await step(ledger("tok", conv, since + 2, undefined, true))
  assert.equal(again.prompt_tokens, 0)
  assert.equal(again.magpie_deferred, undefined)
})

test("usage that arrives after the ledger closes is carried once, and a final settlement claims it once", async () => {
  Object.assign(STEP_WAIT, { first: 0, every: 10, until: 20, owedAt: 0, ask: 5000, handback: 0 })
  const conv = "kept-stateless-close-before-read"
  const since = Date.now()
  const holds = new Set<ReturnType<typeof setInterval>>()
  let release: (value: Response) => void = () => {}
  globalThis.fetch = (async () => new Promise<Response>((resolve) => {
    const hold = setInterval(() => {}, 500)
    holds.add(hold)
    release = (value) => {
      clearInterval(hold)
      holds.delete(hold)
      resolve(value)
    }
  })) as typeof fetch
  try {
    const book = ledger("tok", conv, since, undefined, true)
    const usage = await step(book)
    assert.equal(usage.prompt_tokens, 0)
    const final = ledger("tok", conv, since + 1, undefined, true)
    const settling = final.owed(true)
    release(Response.json({
      usageEventsDisplay: [{ timestamp: String(since + 10), conversationId: conv, tokenUsage: E1 }],
    }))
    const billed = await settling
    final.done()
    assert.deepEqual(billed, {
      input: E1.inputTokens,
      output: E1.outputTokens,
      cacheRead: E1.cacheReadTokens,
      cacheWrite: E1.cacheWriteTokens,
      reasoning: 0,
    })
    assert.equal(owed.has(usageKey("tok", conv)), false)
    const again = await step(ledger("tok", conv, since + 2, undefined, true))
    assert.equal(again.prompt_tokens, 0)
    assert.equal(again.magpie_deferred, undefined)
  } finally {
    for (const hold of holds) clearInterval(hold)
  }
})
