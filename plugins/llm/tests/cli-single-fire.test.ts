/**
 * Regression: main() must fire exactly once per invocation.
 *
 * The Apr 17-20 double-fire bug ($10-30 wasted billing): cli.ts had BOTH a
 * module-scope `main()` invocation AND the wrapper's `await main()`. On import
 * by tools/llm.ts the two ran concurrently, producing two outputs + two A/B
 * log lines for every `llm pro` call.
 *
 * Fix: the module-scope call is gated behind `if (import.meta.main)` (see
 * cli.ts:~547). A DELIBERATE regression — re-adding a bare `main()` call at
 * module scope — must make this test fail: it would run twice on import.
 *
 * This test drives the dual-pro path because that's where the regression
 * manifested (the A/B log made it obvious); the property "main() fires once"
 * holds for every command.
 *
 * @reach fs-walk <fixture-only: isolated temporary response cache>
 */

import { afterEach, describe, it, expect, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { listLlmTmpFiles, makeTestEnv, runCli } from "./helpers"

// Mock the `ai` package so generateText/streamText don't hit the network. One
// call returns "ok" with token usage; count invocations via the mock.
const generateTextMock = vi.fn()
const streamTextMock = vi.fn()

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>()
  return { ...actual, generateText: generateTextMock, streamText: streamTextMock }
})

// The pro-mode GPT leg routes through queryOpenAIBackground (Responses API +
// background: true) since km-infra.llm-fire-and-forget-pro; its siblings
// queryOpenAIDeepResearch, retrieveResponse, pollForCompletion don't fire in
// these tests but we mock them together so the module surface is clean.
const queryBackgroundMock = vi.fn()
vi.mock("../src/lib/openai-deep", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/openai-deep")>("../src/lib/openai-deep")
  return {
    ...actual,
    queryOpenAIBackground: queryBackgroundMock,
  }
})

function resetGenerateTextToOk() {
  generateTextMock.mockReset()
  generateTextMock.mockResolvedValue({
    text: "ok",
    finalStep: { reasoningText: undefined },
    usage: { inputTokens: 10, outputTokens: 5 },
  })
  streamTextMock.mockReset()
  streamTextMock.mockImplementation(() => ({
    textStream: (async function* () {
      yield "ok"
    })(),
    finalStep: Promise.resolve({ response: undefined }),
    usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
  }))
  queryBackgroundMock.mockReset()
  queryBackgroundMock.mockImplementation(async ({ model }: { model: { displayName: string } }) => ({
    model,
    content: "ok",
    responseId: `resp_test_${Math.random().toString(36).slice(2, 10)}`,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    durationMs: 100,
  }))
}

describe("cli-single-fire", () => {
  it("shows a Bun invocation that skips local environment files", async () => {
    const { stdout } = makeTestEnv()
    expect((await runCli(["--help"])).exited).toBe(0)
    expect(stdout.join("\n")).toContain("bun --no-env-file llm pro --json")
  })

  it.each([false, true])(
    "history judging excludes stopped opinions and stopped judges (judge stopped: %s)",
    async (stoppedJudge) => {
      const env = makeTestEnv()
      vi.stubEnv("CLAUDE_PROJECT_DIR", process.cwd())
      afterEach(() => vi.unstubAllEnvs())
      resetGenerateTextToOk()
      generateTextMock.mockResolvedValueOnce({
        text: "retained partial opinion",
        finishReason: "length",
        rawFinishReason: "max_output_tokens",
        finalStep: { reasoningText: undefined },
        usage: { inputTokens: 10, outputTokens: 5 },
      })
      await runCli(["pro", "--no-challenger", "--no-judge", "-y", "partial question"])
      await runCli(["pro", "--no-challenger", "--no-judge", "-y", "completed question"])
      await runCli(["pro", "--no-challenger", "--no-judge", "-y", "completed sibling question"])
      const calls = generateTextMock.mock.calls.length
      const judgeText = JSON.stringify({
        a: { scores: { specificity: 4, actionability: 4, correctness: 4, depth: 4 }, total: 16 },
        b: { scores: { specificity: 5, actionability: 5, correctness: 5, depth: 5 }, total: 20 },
        winner: "b",
        reasoning: "completed comparison",
      })
      generateTextMock.mockImplementation(async (args) => ({
        text: judgeText,
        finalStep: { reasoningText: undefined },
        usage: { inputTokens: 10, outputTokens: 5, raw: { cost_usd: 0.3 } },
        ...(stoppedJudge && JSON.stringify(args).includes("completed question")
          ? { finishReason: "length", rawFinishReason: "max_output_tokens" }
          : {}),
      }))
      const invocation = await runCli(["--json", "pro", "--judge-history", "--apply"])
      const result = env.stdout
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line))
        .at(-1) as Record<string, unknown>
      expect(result).toMatchObject({
        eligible: 2,
        judged: stoppedJudge ? 1 : 2,
        status: stoppedJudge ? "incomplete" : "completed",
      })
      expect(invocation.exited).toBe(stoppedJudge ? 1 : undefined)
      // Stopped output cannot receive scores, but its actual call is still accounted.
      expect(result.cost_usd).toBeCloseTo(0.6)
      expect(result.list_equivalent_usd).toBeGreaterThan(0)
      expect(result).not.toHaveProperty("totalCostUsd")
      expect(generateTextMock).toHaveBeenCalledTimes(calls + 2)
      const judgeInputs = generateTextMock.mock.calls.slice(calls).map((call) => JSON.stringify(call[0]))
      expect(judgeInputs.some((input) => input.includes("completed question"))).toBe(true)
      expect(judgeInputs.some((input) => input.includes("completed sibling question"))).toBe(true)
      expect(judgeInputs.every((input) => !input.includes("partial question"))).toBe(true)
      const { readAbProLog } = await import("../src/lib/dual-pro")
      const saved = await readAbProLog()
      const completed = saved.find((entry) => entry.question === "completed question")
      expect(completed?.judgeAttempts).toHaveLength(1)
      expect(completed?.judgeAttempts?.[0]).toMatchObject({ cost_usd: 0.3 })
      if (stoppedJudge) expect(completed?.judge).toBeUndefined()
      else expect(completed?.judge).toMatchObject({ result: { winner: "b" } })
      expect(saved.find((entry) => entry.question === "completed sibling question")?.judge).toMatchObject({
        result: { winner: "b" },
      })
      if (stoppedJudge) {
        expect(env.stderr.join("\n")).toContain(judgeText)
        expect(env.stderr.join("\n")).toContain("max_output_tokens")
      }
    },
  )

  /**
   * @failure A CLI caller's smaller output budget is lost before provider dispatch.
   * @level l1
   * @consumer Callers fitting one remote opinion within an affordable reservation.
   * Count/parser coverage permits a successful call that still reserves 65,536 tokens.
   */
  it.each([{ mode: [] }, { mode: ["pro", "-y"] }])(
    "per-run output budget reaches the remote provider ($mode)",
    async ({ mode }) => {
      makeTestEnv()
      resetGenerateTextToOk()

      const result = await runCli([
        ...mode,
        "--model",
        "google/gemini-2.5-pro",
        "--max-output-tokens",
        "4096",
        "Give one short opinion",
      ])

      expect(result.error).toBeUndefined()
      expect(result.exited).toBeUndefined()
      expect(streamTextMock).toHaveBeenCalledOnce()
      expect(streamTextMock.mock.calls[0]![0].maxOutputTokens).toBe(4096)
    },
    10_000,
  )

  /** @failure Bounded cache entries bypass the caller's reservation. @level l1
   * @consumer CLI callers repeating one prompt with different output budgets. */
  it.each([false, true])(
    "separates budgets and excludes explicit token stops from the actual cache (stopped: %s)",
    async (stopped) => {
      const env = makeTestEnv()
      vi.stubEnv("XDG_CACHE_HOME", env.tmpDir)
      afterEach(() => vi.unstubAllEnvs())
      process.env.LLM_NO_CACHE = ""
      resetGenerateTextToOk()
      if (stopped) {
        streamTextMock.mockImplementation(() => ({
          textStream: (async function* () {
            yield "retained partial"
          })(),
          finalStep: Promise.resolve({ response: undefined }),
          usage: Promise.resolve({ inputTokens: 10, outputTokens: 5 }),
          finishReason: Promise.resolve("length"),
          rawFinishReason: Promise.resolve("max_output_tokens"),
        }))
      }
      const base = ["--model", "google/gemini-2.5-pro", "cache budget separation"]
      for (const budget of [[], ["--max-output-tokens", "4096"], [], ["--max-output-tokens", "4096"]]) {
        await runCli([...base, ...budget])
      }
      expect(streamTextMock).toHaveBeenCalledTimes(stopped ? 4 : 2)
      expect(streamTextMock.mock.calls.map((call) => call[0].maxOutputTokens)).toEqual(
        stopped ? [65536, 4096, 65536, 4096] : [65536, 4096],
      )
      if (!stopped) {
        const { getCacheDir } = await import("../src/lib/cache")
        const cachedFiles = readdirSync(getCacheDir())
        expect(cachedFiles).toHaveLength(2)
        for (const file of cachedFiles) {
          const path = join(getCacheDir(), file)
          const cached = JSON.parse(readFileSync(path, "utf-8")) as { envelope: Record<string, unknown> }
          cached.envelope.finishReason = "length"
          cached.envelope.rawFinishReason = "max_output_tokens"
          writeFileSync(path, JSON.stringify(cached))
        }
        // Reject the saved partial, then reuse the fresh completed replacement.
        await runCli([...base, "--max-output-tokens", "4096"])
        await runCli([...base, "--max-output-tokens", "4096"])
        expect(streamTextMock).toHaveBeenCalledTimes(3)
      }
    },
  )

  /** @failure Unsupported paid admin modes silently discard a caller's bound. @level l1
   * @consumer CLI callers enforcing a reservation ceiling. */
  it.each(["--backtest", "--judge-history", "--discover-models"])(
    "refuses %s with a budget before spend",
    async (mode) => {
      const env = makeTestEnv()
      resetGenerateTextToOk()
      await runCli(["pro", mode, "--max-output-tokens", "4096", "-y"])
      expect(env.exitCodes).toEqual([1])
      expect(env.stderr.join("\n")).toContain("4096")
      expect(generateTextMock).not.toHaveBeenCalled()
      expect(queryBackgroundMock).not.toHaveBeenCalled()
    },
  )

  /** @failure An advertised retry loses original context/images or reserves too much.
   * @level l1 @consumer CLI callers recovering one refused opinion without repeating a paid panel.
   * Shell executes the emitted argv; successful baseline calls miss incorrect quoting. */
  it("executes the emitted affordable retry with original quoted inputs", async () => {
    const env = makeTestEnv()
    resetGenerateTextToOk()
    const contextFile = join(env.tmpDir, "context's file.txt")
    const imageFile = join(env.tmpDir, "image's file.png")
    writeFileSync(contextFile, "keep this context")
    writeFileSync(imageFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    streamTextMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("You requested up to 65536 tokens, but can only afford 2048."), { statusCode: 402 })
    })
    const outputFile = join(env.tmpDir, "original report.txt")
    const question = "What is this person's image?"
    await runCli([
      "--model",
      "google/gemini-2.5-pro",
      "--context-file",
      contextFile,
      "--image",
      imageFile,
      "--output",
      outputFile,
      question,
    ])
    const envelope = env.stdout
      .filter((line) => line.trimStart().startsWith("{"))
      .map((line) => JSON.parse(line))
      .find(
        (entry): entry is { status: "failed"; error: string } =>
          typeof entry === "object" &&
          entry !== null &&
          "status" in entry &&
          entry.status === "failed" &&
          "error" in entry &&
          typeof entry.error === "string",
      )
    if (!envelope) throw new Error("CLI did not emit the expected failed envelope with a string error")
    expect(envelope.error).toContain("Run: ")
    const retry = envelope.error.split("Run: ")[1]
    // The shell resolves the runnable command; the existing mock owns provider execution.
    const argv = execFileSync("bash", ["-c", `set -- ${retry}; printf '%s\\0' "$@"`])
      .toString()
      .split("\0")
      .filter(Boolean)
    const original = readFileSync(outputFile)
    expect(argv).not.toContain("--output")
    expect(argv[1]).toBe("--no-env-file")
    expect(argv[2]).toMatch(/cli\.ts$/)
    expect(argv).toContain(question)
    expect(argv).toContain(contextFile)
    expect(argv).toContain(imageFile)
    await runCli(argv.slice(3))
    expect(streamTextMock.mock.calls.at(-1)![0].maxOutputTokens).toBe(2048)
    expect(JSON.stringify(streamTextMock.mock.calls.at(-1)![0].messages)).toContain("keep this context")
    expect(readFileSync(outputFile)).toEqual(original)
  })

  /**
   * @failure Single-model --dry-run spends money or writes a response.
   * @level l1
   * @consumer CLI callers previewing a query before dispatch.
   * Existing single-fire coverage allows one call; Pro dry-run uses another dispatcher.
   */
  it.each([
    { label: "default", mode: [] },
    { label: "explicit ask", mode: ["--ask"] },
    { label: "quick", mode: ["quick"] },
    { label: "opinion", mode: ["opinion"] },
    { label: "explicit Pro", mode: ["pro"] },
  ])(
    "$label --dry-run previews without provider calls",
    async ({ mode }) => {
      const env = makeTestEnv()
      resetGenerateTextToOk()
      const beforeTmpFiles = listLlmTmpFiles()

      const result = await runCli([...mode, "--dry-run", "--model", "google/gemini-2.5-pro", "preview this query"])

      expect(result.error).toBeUndefined()
      expect(result.exited).toBeUndefined()
      expect(generateTextMock).not.toHaveBeenCalled()
      expect(streamTextMock).not.toHaveBeenCalled()
      expect(queryBackgroundMock).not.toHaveBeenCalled()
      expect(env.stdout).toHaveLength(0)
      expect(listLlmTmpFiles()).toEqual(beforeTmpFiles)
      expect(env.stderr.join("\n")).toMatch(/Dry run.*would query/s)
      expect(env.stderr.join("\n")).toContain("google/gemini-2.5-pro")
      if (mode[0] === "pro") {
        const forecast = env.stderr.find((line) => line.includes("Estimated cost:"))!
        expect(forecast).toContain("charged unknown (forecast; no call dispatched)")
        expect(forecast).toContain("list-equivalent $")
        expect(forecast).toMatch(/date .+; model google\/gemini-2\.5-pro/)
        expect(forecast).toContain("assumed")
      }
    },
    10_000,
  )

  it("main() fires exactly once per invocation (default/ask path)", async () => {
    const env = makeTestEnv()
    resetGenerateTextToOk()

    // Import main manually with argv set, so we count the mock call precisely.
    // Fresh import each test via vi.resetModules (registered in afterEach).
    vi.resetModules()
    process.argv = ["node", "cli.ts", "say ok"]
    const mod = await import("../src/cli")
    await mod.main()

    // The ask() path routes through streamText (stream: true default). Exactly
    // one call — if cli.ts's module-scope `main()` regression returns, the
    // import above would run main twice and this would be 2.
    const totalCalls = generateTextMock.mock.calls.length + streamTextMock.mock.calls.length
    expect(totalCalls).toBe(1)

    // finalizeOutput/finishResponse writes the JSON envelope to console.log
    // exactly once. Two-fire would produce two lines.
    const jsonLines = env.stdout.filter((l) => l.trim().startsWith("{") && l.includes('"file"'))
    expect(jsonLines).toHaveLength(1)
  }, 10_000)

  /** @failure Empty Codex quota fails a healthy panel, or an echoed prompt hides a real failure.
   * @level l2 @consumer pro and deep callers with a subscription. */
  it.each(["plain", "quota", "login", "deep"])(
    "fires each requested leg once with %s",
    async (mode) => {
      const env = makeTestEnv()
      resetGenerateTextToOk()
      const deep = mode === "deep"
      const quota = "ERROR: You’ve hit your usage limit. Try again tomorrow."
      const stderrTail = mode === "login" ? `${quota}\nERROR: Invalid login` : quota
      const run = vi.fn(async () => ({ exitCode: 1, timedOut: false, ms: 4, stderrTail }))
      if (mode !== "plain") {
        const harnessLauncher = join(import.meta.dirname, "fixtures/harness-launcher.ts")
        vi.doMock(harnessLauncher, async (load) => ({
          ...(await load<typeof import("./fixtures/harness-launcher")>()),
          agCodeRunner: () => run,
        }))
        vi.stubEnv("BEARLY_LLM_MEMORY_DIR", env.tmpDir)
        afterEach(() => {
          vi.doUnmock(harnessLauncher)
          vi.unstubAllEnvs()
        })
        const harnessLegs = [{ provider: "codex", model: "astra", profile: "fixture" }]
        writeFileSync(join(env.tmpDir, "dual-pro-config.json"), JSON.stringify({ harnessLegs, harnessLauncher }))
      }
      const command = deep ? ["--deep", "--no-recover"] : ["pro", "--no-challenger", "--no-judge"]
      const result = await runCli([...command, "-y", "test"])
      expect(result.error).toBeUndefined()
      expect(result.exited).toBe(deep || mode === "login" ? 1 : undefined)
      expect(run).toHaveBeenCalledTimes(mode === "plain" ? 0 : 1)
      expect(queryBackgroundMock).toHaveBeenCalledTimes(deep ? 0 : 1)
      expect(generateTextMock).toHaveBeenCalledTimes(deep ? 0 : 1)
      const reports = env.stdout.filter((l) => l.trim().startsWith("{") && l.includes('"file"'))
      expect(reports).toHaveLength(1)
      const report = JSON.parse(reports[0]!) as {
        status?: unknown
        error?: unknown
        completion?: { returned?: unknown }
      }
      expect(report.status).toBe(deep ? "failed" : mode === "login" ? "incomplete" : "completed")
      if (deep) expect(report.error).toMatch(/fixture.*quota exhausted.*paid API/)
      if (mode === "quota") {
        expect(env.stderr.filter((line) => line.includes("fixture") && line.includes("quota exhausted"))).toHaveLength(
          1,
        )
        expect(report.completion!.returned).toEqual(["a", "b"])
      }
    },
    10_000,
  )

  it("pro --dry-run resolves the fleet without provider calls or output writes", async () => {
    const env = makeTestEnv()
    resetGenerateTextToOk()
    const beforeTmpFiles = listLlmTmpFiles()

    const result = await runCli(["pro", "--dry-run", "-y", "ping"])

    expect(result.error).toBeUndefined()
    expect(result.exited).toBeUndefined()
    expect(result.returned).toBe("pro")
    expect(queryBackgroundMock).not.toHaveBeenCalled()
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(env.stdout).toHaveLength(0)
    expect(listLlmTmpFiles()).toEqual(beforeTmpFiles)
    const stderr = env.stderr.join("\n")
    expect(stderr).toMatch(/Dry run/)
    expect(stderr).toMatch(/would query/i)
    expect(stderr).toMatch(/GPT-5\.4 Pro|gpt-5\.4-pro/)
    expect(stderr).toMatch(/Kimi K2\.6|moonshotai\/kimi-k2\.6/)
    expect(stderr).toMatch(/Config/)
    expect(stderr).toMatch(/Estimated cost/)
    expect(stderr).toContain("charged unknown (forecast; no call dispatched)")
    expect(stderr).toContain("assumed")
    expect(stderr).not.toContain("~$0 subscription")
  }, 10_000)

  /**
   * @failure A Pro dry-run estimates cost from the question alone while the dispatch sends a large context packet.
   * @level l1
   * @consumer seats choosing a panel from the dry-run forecast.
   */
  it("pro --dry-run counts both supplied context files without execution side effects", async () => {
    const env = makeTestEnv()
    vi.stubEnv("BEARLY_LLM_MEMORY_DIR", env.tmpDir)
    afterEach(() => vi.unstubAllEnvs())
    resetGenerateTextToOk()
    const contextFile = join(env.tmpDir, "packet.md")
    const context = "x".repeat(8_000)
    const secondContextFile = join(env.tmpDir, "second-packet.md")
    const secondContext = "z".repeat(4_000)
    writeFileSync(contextFile, context)
    writeFileSync(secondContextFile, secondContext)
    const counterFile = join(env.tmpDir, "challenger-counter")
    const logFile = join(env.tmpDir, "ab-pro.jsonl")
    writeFileSync(counterFile, "7")
    writeFileSync(logFile, "")
    const question = "ping"
    const beforeTmpFiles = listLlmTmpFiles()
    const beforeMemoryFiles = readdirSync(env.tmpDir).sort()

    const result = await runCli([
      "pro",
      "--dry-run",
      "-y",
      "--context-file",
      contextFile,
      "--context-file",
      secondContextFile,
      question,
    ])

    expect(result.error).toBeUndefined()
    expect(result.exited).toBeUndefined()
    expect(queryBackgroundMock).not.toHaveBeenCalled()
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(env.stdout).toHaveLength(0)
    expect(listLlmTmpFiles()).toEqual(beforeTmpFiles)
    expect(readdirSync(env.tmpDir).sort()).toEqual(beforeMemoryFiles)
    expect(readFileSync(counterFile, "utf8")).toBe("7")
    expect(readFileSync(logFile, "utf8")).toBe("")
    const stderr = env.stderr.join("\n")
    const assumed = /assumed (\d+) input/.exec(stderr)?.[1]
    expect(stderr).toMatch(/Dry run/)
    expect(Number(assumed)).toBe(3434)
  }, 10_000)

  /**
   * @failure The explicit-model Pro dry-run ignores the same context packet as the fleet dry-run.
   * @level l1
   * @consumer seats previewing one model before dispatch.
   */
  it("explicit-model pro --dry-run counts both supplied context files without execution side effects", async () => {
    const env = makeTestEnv()
    vi.stubEnv("BEARLY_LLM_MEMORY_DIR", env.tmpDir)
    afterEach(() => vi.unstubAllEnvs())
    resetGenerateTextToOk()
    const contextFile = join(env.tmpDir, "packet.md")
    const context = "y".repeat(4_000)
    const secondContextFile = join(env.tmpDir, "second-packet.md")
    const secondContext = "z".repeat(8_000)
    writeFileSync(contextFile, context)
    writeFileSync(secondContextFile, secondContext)
    const counterFile = join(env.tmpDir, "challenger-counter")
    const logFile = join(env.tmpDir, "ab-pro.jsonl")
    writeFileSync(counterFile, "7")
    writeFileSync(logFile, "")
    const question = "preview"
    const beforeTmpFiles = listLlmTmpFiles()
    const beforeMemoryFiles = readdirSync(env.tmpDir).sort()

    const result = await runCli([
      "pro",
      "--dry-run",
      "-y",
      "--model",
      "google/gemini-2.5-pro",
      "--context-file",
      contextFile,
      "--context-file",
      secondContextFile,
      question,
    ])

    expect(result.error).toBeUndefined()
    expect(result.exited).toBeUndefined()
    expect(queryBackgroundMock).not.toHaveBeenCalled()
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(env.stdout).toHaveLength(0)
    expect(listLlmTmpFiles()).toEqual(beforeTmpFiles)
    expect(readdirSync(env.tmpDir).sort()).toEqual(beforeMemoryFiles)
    expect(readFileSync(counterFile, "utf8")).toBe("7")
    expect(readFileSync(logFile, "utf8")).toBe("")
    const stderr = env.stderr.join("\n")
    const assumed = /assumed (\d+) input/.exec(stderr)?.[1]
    expect(Number(assumed)).toBe(3435)
  }, 10_000)

  /** @failure Forecast hides the smaller cap actually sent to a model. @level l1
   * @consumer Pro callers sizing a reservation; old cases asserted only chars/4 input. */
  it.each([
    { model: "deepseek/deepseek-chat", cap: 553 },
    { model: "moonshotai/kimi-k2.7-code", cap: 1000 },
  ])("forecast agrees with dispatched $cap output for $model", async ({ model, cap }) => {
    const env = makeTestEnv()
    resetGenerateTextToOk()
    const contextFile = join(env.tmpDir, "context.md")
    // Fully enriched length431728 reconstructs the recorded553-headroom case.
    writeFileSync(contextFile, "x".repeat(431717))
    const args = ["pro", "--model", model, "--max-output-tokens", "1000", "--context-file", contextFile, "-y", "ping"]
    const preview = await runCli([...args, "--dry-run"])
    expect(preview.error).toBeUndefined()
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(generateTextMock).not.toHaveBeenCalled()
    const forecast = env.stderr.join("\n")
    expect(forecast).toContain("output cap: " + cap)
    const sent = await runCli(args)
    expect(sent.error).toBeUndefined()
    expect(sent.exited).toBeUndefined()
    // Oracle: the real queryModel's mocked SDK request, never a second budget calculation.
    expect(streamTextMock).toHaveBeenCalledOnce()
    expect(streamTextMock.mock.calls[0]![0].maxOutputTokens).toBe(cap)
    expect(streamTextMock.mock.calls[0]![0].messages[0].content.length).toBe(431728)
    expect(forecast).toContain("assumed 123351 input")

    expect(forecast).toContain("output cap: " + streamTextMock.mock.calls[0]![0].maxOutputTokens)
  })

  /** @failure A metered leg hides the cap on Pro's background API path just because a codex CLI is on PATH.
   * @level l1 @consumer Explicit Pro callers; OpenRouter parity cases never select a subscription. */
  it("forecasts the background request for a metered leg while the codex CLI is on PATH", async () => {
    const env = makeTestEnv()
    resetGenerateTextToOk()
    // 37884 follow-up: a default-provider profile with no ChatGPT login is REFUSED before dispatch (37260), so the
    // metered leg this test is about must be a gateway profile — a CLI on PATH that is not the subscription.
    writeFileSync(join(env.tmpDir, "codex"), "#!/bin/sh\nexit 99\n", { mode: 0o755 })
    writeFileSync(join(env.tmpDir, "config.toml"), 'model_provider = "lunaroute"\n')
    vi.stubEnv("PATH", env.tmpDir)
    vi.stubEnv("CODEX_HOME", env.tmpDir)
    vi.stubEnv("LLM_SUBSCRIPTION_CLI", "1")
    afterEach(() => vi.unstubAllEnvs())
    const args = ["pro", "--model", "gpt-5.4-pro", "--max-output-tokens", "1000", "-y", "ping"]
    const preview = await runCli([...args, "--dry-run"])
    expect(preview.error).toBeUndefined()
    const forecast = env.stderr.join("\n")
    expect(forecast).toContain("output cap: 1000")
    const sent = await runCli(args)
    expect(sent.error).toBeUndefined()
    expect(queryBackgroundMock).toHaveBeenCalledOnce()
    const request = queryBackgroundMock.mock.calls[0]![0]
    expect(request.maxOutputTokens).toBe(1000)
    expect(forecast).toContain("output cap: " + request.maxOutputTokens)
    expect(request.topic).toBe("ping")
    expect(streamTextMock).not.toHaveBeenCalled()
  })

  /** @failure One fleet estimate hides differing caps or an oversized leg. @level l1
   * @consumer Seats choosing a mixed panel before dispatch. */
  it("forecasts each leg and retains oversized would-refuse evidence", async () => {
    const env = makeTestEnv()
    resetGenerateTextToOk()
    const config = join(env.tmpDir, "dual-pro-config.json")
    writeFileSync(
      config,
      JSON.stringify({ mainstays: ["deepseek/deepseek-chat", "moonshotai/kimi-k2.7-code"], splitTestSlots: 0 }),
    )
    vi.stubEnv("BEARLY_LLM_MEMORY_DIR", env.tmpDir)
    afterEach(() => vi.unstubAllEnvs())
    const contextFile = join(env.tmpDir, "large.md")
    writeFileSync(contextFile, "x".repeat(431717))
    const args = [
      "pro",
      "--no-challenger",
      "--no-judge",
      "--max-output-tokens",
      "1000",
      "--context-file",
      contextFile,
      "-y",
      "ping",
    ]
    const result = await runCli([...args, "--dry-run"])
    expect(result.error).toBeUndefined()
    const preview = env.stderr.join("\n")
    expect(preview).toMatch(/DeepSeek.*output cap: 553/)
    expect(preview).toMatch(/Kimi.*output cap: 1000/)
    writeFileSync(contextFile, "x".repeat(519029))
    const oversized = await runCli([...args, "--dry-run"])
    expect(oversized.error).toBeUndefined()
    expect(env.stderr.join("\n")).toMatch(/DeepSeek.*would refuse: Estimated input/)
    expect(streamTextMock).not.toHaveBeenCalled()
    expect(generateTextMock).not.toHaveBeenCalled()
  })

  /**
   * @failure A dry-run with a named context file that cannot be read prints a forecast instead of the
   *          existing named refusal, so the seat believes it previewed the run it asked for.
   * @level l1
   * @consumer Pro/Deep/Debate dry-run callers naming context files.
   */
  it("pro --dry-run refuses a missing context file by name before any forecast", async () => {
    const env = makeTestEnv()
    resetGenerateTextToOk()
    const missing = join(env.tmpDir, "not-here.md")

    const result = await runCli(["pro", "--dry-run", "-y", "--context-file", missing, "ping"])

    expect(result.exited).toBe(1)
    expect(env.stdout.join("\n")).toContain("Failed to read context file")
    expect(env.stderr.join("\n")).not.toMatch(/Estimated cost/)
  }, 10_000)
})
