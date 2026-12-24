// src\tests\marketIntelligence\timings.test.ts
// Run timings: the async-method timer and the source guard's per-call durations. Offline, with a fake clock.
import assert from "node:assert/strict";
import test from "node:test";
import { timeAsyncMethods, type CallTiming } from "../../services/callTimings";
import { SourceGuard } from "../../services/search/sourceGuard";

/** A clock that only moves when told to, so durations are exact. */
function fakeClock(start = 1_000_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
}

test("timed methods record duration and outcome, and still return or throw as before", async () => {
    const clock = fakeClock();
    const log: CallTiming[] = [];
    const steps = {
        label: "steps",
        async read(n: number) { clock.advance(1500); return `${this.label}:${n}`; },
        async fail() { clock.advance(90_000); throw new Error("market_size_figures timed out after 90s"); },
    };
    const timed = timeAsyncMethods(steps, log, clock.now);

    assert.equal(await timed.read(2), "steps:2", "arguments and this are passed through");
    await assert.rejects(timed.fail(), /timed out/);
    assert.equal(timed.label, "steps", "non-function properties are untouched");

    assert.deepEqual(log.map((c) => [c.call, c.status, c.duration_ms]), [["read", "ok", 1500], ["fail", "failed", 90_000]]);
    assert.match(log[1]!.error!, /timed out/);
    assert.equal(log[0]!.started_at, new Date(1_000_000).toISOString());
});

test("the source guard logs each call's duration, the part spent waiting, and the attempts", async () => {
    const clock = fakeClock();
    const sleep = async (ms: number) => { clock.advance(ms); };
    // 1 request per minute: the second call waits a full minute for its slot.
    const guard = new SourceGuard<"web_search">(
        { attempts: 2, backoff_base_ms: 500, breaker_failures: 3, breaker_cooldown_ms: 60_000, requests_per_minute: 1, max_calls: 10 },
        [], clock.now, sleep,
    );

    const first = await guard.call("web_search", "q1", async () => { clock.advance(2000); return ["r"]; });
    assert.deepEqual([first.log.duration_ms, first.log.waited_ms, first.log.attempts], [2000, 0, 1]);

    const second = await guard.call("web_search", "q2", async () => { clock.advance(3000); return ["r"]; });
    assert.equal(second.log.attempts, 1);
    assert.equal(second.log.duration_ms! - second.log.waited_ms!, 3000, "the source itself took 3s");
    assert.ok(second.log.waited_ms! >= 58_000, "the rest was the rate limiter");

    const failed = await guard.call("web_search", "q3", async () => { clock.advance(20_000); throw new Error("timeout"); });
    assert.equal(failed.log.status, "failed");
    assert.equal(failed.log.attempts, 2);
    assert.ok(failed.log.duration_ms! >= 40_000, "both 20s attempts are counted");
});
