// src\services\callTimings.ts
// Wraps an object's async methods so each call's start, duration and outcome are recorded. Used to find where a
// slow agent run spends its time (LLM steps, connectors) without changing the wrapped code.

export interface CallTiming {
    call: string;
    started_at: string;
    duration_ms: number;
    status: "ok" | "failed";
    error?: string;
}

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Returns a proxy of target whose function properties record into log. Calls still return or throw exactly as
 * before. Each call is logged once it settles, so parallel calls show as overlapping start times.
 */
export function timeAsyncMethods<T extends object>(target: T, log: CallTiming[], now: () => number = Date.now): T {
    return new Proxy(target, {
        get(obj, prop, receiver) {
            const value: unknown = Reflect.get(obj, prop, receiver);
            if (typeof value !== "function") return value;
            const call = String(prop);
            return async (...args: unknown[]): Promise<unknown> => {
                const started = now();
                const record = (status: CallTiming["status"], error?: string): void => {
                    log.push({ call, started_at: new Date(started).toISOString(), duration_ms: now() - started, status, ...(error ? { error } : {}) });
                };
                try {
                    const result: unknown = await Reflect.apply(value, obj, args);
                    record("ok");
                    return result;
                } catch (err) {
                    record("failed", errorMessage(err));
                    throw err;
                }
            };
        },
    });
}
