import { expect, test } from "bun:test";

import { astraHttp, callAstra } from "../src/astra-mcp.ts";
import type { AstraCall, Delivery, Duty } from "../src/astra-mcp.ts";

const baseDuty: Duty = {
  key: "duty-1.a:b_c",
  subject: "Send the weekly report",
  expected: "Report delivered to the owner",
};

function accepted(duty: Duty, overrides: Record<string, unknown> = {}): Delivery {
  return {
    key: duty.key,
    subject: duty.subject,
    expected: duty.expected,
    ...(duty.dueAt === undefined ? {} : { dueAt: duty.dueAt }),
    status: "pending",
    ...overrides,
  } as Delivery;
}

async function errorOf(promise: Promise<unknown>): Promise<Error> {
  let error: unknown;
  let threw = false;
  try {
    await promise;
  } catch (caught) {
    threw = true;
    error = caught;
  }
  expect(threw).toBe(true);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

test("submit sends only whitelisted fields and accepts structuredContent", async () => {
  const duty: Duty = { ...baseDuty, dueAt: 1_700_000_000_000 };
  const seen: Array<{ tool: string; args: Record<string, unknown>; signal?: AbortSignal }> = [];
  const signal = new AbortController().signal;
  let calls = 0;

  const delivery = await callAstra(
    async (tool, args, passedSignal) => {
      calls += 1;
      seen.push({ tool, args, ...(passedSignal === undefined ? {} : { signal: passedSignal }) });
      return {
        structuredContent: {
          key: duty.key,
          subject: duty.subject,
          expected: duty.expected,
          dueAt: duty.dueAt,
          status: "waiting",
        },
      };
    },
    "astra_duty_submit",
    duty,
    signal,
  );

  expect(calls).toBe(1);
  expect(seen[0]?.tool).toBe("astra_duty_submit");
  expect(seen[0]?.args).toEqual({
    key: duty.key,
    subject: duty.subject,
    expected: duty.expected,
    dueAt: duty.dueAt,
  });
  expect(seen[0]?.signal).toBe(signal);
  expect(delivery).toEqual({ ...duty, status: "waiting" });
});

test("submit strips unknown runtime fields and omits an absent dueAt", async () => {
  const duty = { ...baseDuty, secret: "do-not-send", status: "done" } as unknown as Duty;
  let sent: Record<string, unknown> | undefined;

  const delivery = await callAstra(
    async (_tool, args) => {
      sent = args;
      return { structuredContent: accepted(baseDuty) };
    },
    "astra_duty_submit",
    duty,
  );

  expect(sent).toEqual({ key: baseDuty.key, subject: baseDuty.subject, expected: baseDuty.expected });
  expect(delivery).toEqual(accepted(baseDuty));
});

test("get sends only the key", async () => {
  const duty: Duty = { ...baseDuty, dueAt: 42 };
  let sent: Record<string, unknown> | undefined;

  const delivery = await callAstra(
    async (tool, args) => {
      expect(tool).toBe("astra_duty_get");
      sent = args;
      return { structuredContent: accepted(duty, { status: "attention" }) };
    },
    "astra_duty_get",
    duty,
  );

  expect(sent).toEqual({ key: duty.key });
  expect(delivery).toEqual(accepted(duty, { status: "attention" }));
});

test("reads a JSON text result from MCP content", async () => {
  const duty: Duty = { ...baseDuty, dueAt: 99 };
  const delivery = await callAstra(
    async () => ({
      isError: false,
      content: [{ type: "text", text: JSON.stringify(accepted(duty, { status: "done", receipt: "rcpt-1" })) }],
    }),
    "astra_duty_submit",
    duty,
  );

  expect(delivery).toEqual(accepted(duty, { status: "done", receipt: "rcpt-1" }));
});

test("prefers structuredContent over text content and accepts direct JSON strings", async () => {
  const fromStructured = await callAstra(
    async () => ({
      content: [{ type: "text", text: "not json" }],
      structuredContent: accepted(baseDuty, { status: "pending" }),
    }),
    "astra_duty_submit",
    baseDuty,
  );
  expect(fromStructured.status).toBe("pending");

  const direct = await callAstra(
    async () => JSON.stringify(accepted(baseDuty, { status: "cancelled" })),
    "astra_duty_submit",
    baseDuty,
  );
  expect(direct.status).toBe("cancelled");
});

test("validates duty fields before calling", async () => {
  let calls = 0;
  const call: AstraCall = async () => {
    calls += 1;
    return { structuredContent: accepted(baseDuty) };
  };

  const badKeys = ["", "a".repeat(129), "has space", "bad/slash", "café", "x\ny"];
  for (const key of badKeys) {
    const error = await errorOf(callAstra(call, "astra_duty_submit", { ...baseDuty, key }));
    expect(error.message).toContain("key");
  }

  for (const subject of ["", "   ", "\t\n", "a".repeat(501)]) {
    const error = await errorOf(callAstra(call, "astra_duty_submit", { ...baseDuty, subject }));
    expect(error.message).toContain("subject");
  }

  for (const expected of ["", "   ", "a".repeat(2001)]) {
    const error = await errorOf(callAstra(call, "astra_duty_get", { ...baseDuty, expected }));
    expect(error.message).toContain("expected");
  }

  for (const dueAt of [
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "5" as unknown as number,
  ]) {
    const error = await errorOf(callAstra(call, "astra_duty_submit", { ...baseDuty, dueAt }));
    expect(error.message).toContain("dueAt");
  }

  expect(calls).toBe(0);
});

test("accepts boundary key length and text lengths", async () => {
  const duty: Duty = { key: "a".repeat(128), subject: "s".repeat(500), expected: "e".repeat(2000), dueAt: 0 };
  const delivery = await callAstra(
    async () => ({ structuredContent: accepted(duty, { status: "pending" }) }),
    "astra_duty_submit",
    duty,
  );
  expect(delivery).toEqual({ ...duty, status: "pending" });
});

test("rejects unsupported tools without calling", async () => {
  let calls = 0;
  const error = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        return { structuredContent: accepted(baseDuty) };
      },
      "astra_other" as never,
      baseDuty,
    ),
  );
  expect(error.message).toContain("tool");
  expect(calls).toBe(0);
});

test("incoming terms must match exactly", async () => {
  const duty: Duty = { ...baseDuty, dueAt: 100 };
  const mismatches: Array<Record<string, unknown>> = [
    accepted(duty, { key: "other" }),
    accepted(duty, { subject: duty.subject + "!" }),
    accepted(duty, { expected: duty.expected + " " }),
    accepted(duty, { dueAt: 101 }),
    { status: "pending", subject: duty.subject, expected: duty.expected, dueAt: duty.dueAt },
    { status: "pending", key: duty.key, expected: duty.expected, dueAt: duty.dueAt },
    { status: "pending", key: duty.key, subject: duty.subject, dueAt: duty.dueAt },
    { status: "pending", key: duty.key, subject: duty.subject, expected: duty.expected },
  ];

  for (const payload of mismatches) {
    let calls = 0;
    const error = await errorOf(
      callAstra(
        async () => {
          calls += 1;
          return { structuredContent: payload };
        },
        "astra_duty_submit",
        duty,
      ),
    );
    expect(error.message).toBe("astra response is malformed");
    expect(calls).toBe(1);
  }
});

test("validates incoming status and done receipt", async () => {
  const badStatuses = ["", "queued", "DONE", 1, undefined];
  for (const status of badStatuses) {
    const payload = { ...accepted(baseDuty), status };
    const error = await errorOf(callAstra(async () => ({ structuredContent: payload }), "astra_duty_submit", baseDuty));
    expect(error.message).toBe("astra response is malformed");
  }

  for (const receipt of [undefined, "", "   ", 5]) {
    const payload: Record<string, unknown> = { ...accepted(baseDuty), status: "done" };
    if (receipt !== undefined) payload.receipt = receipt;
    const error = await errorOf(callAstra(async () => ({ structuredContent: payload }), "astra_duty_submit", baseDuty));
    expect(error.message).toBe("astra response is malformed");
  }

  const done = await callAstra(
    async () => ({ structuredContent: accepted(baseDuty, { status: "done", receipt: "receipt-7" }) }),
    "astra_duty_submit",
    baseDuty,
  );
  expect(done).toEqual(accepted(baseDuty, { status: "done", receipt: "receipt-7" }));

  const pendingWithReceipt = await callAstra(
    async () => ({ structuredContent: accepted(baseDuty, { status: "pending", receipt: "note" }) }),
    "astra_duty_submit",
    baseDuty,
  );
  expect(pendingWithReceipt.receipt).toBe("note");
});

test("incoming extra fields are stripped", async () => {
  const payload = { ...accepted(baseDuty), secret: "hidden", extra: { nested: true } };
  const delivery = await callAstra(async () => ({ structuredContent: payload }), "astra_duty_submit", baseDuty);
  expect(delivery).toEqual(accepted(baseDuty));
  expect(Object.keys(delivery).sort()).toEqual(["expected", "key", "status", "subject"]);
});

test("malformed MCP results are rejected with sanitized errors", async () => {
  const malformed: unknown[] = [
    null,
    undefined,
    42,
    [],
    {},
    { structuredContent: null },
    { structuredContent: [] },
    { structuredContent: "secret-payload" },
    { content: "secret-payload" },
    { content: [] },
    { content: [{ type: "image", data: "secret-payload" }] },
    { content: [{ type: "text", text: "not json secret-payload" }] },
  ];

  for (const result of malformed) {
    let calls = 0;
    const error = await errorOf(
      callAstra(
        async () => {
          calls += 1;
          return result;
        },
        "astra_duty_submit",
        baseDuty,
      ),
    );
    expect(error.message).toBe("astra response is malformed");
    expect(error.message).not.toContain("secret-payload");
    expect(calls).toBe(1);
  }
});

test("tool errors and transport failures are sanitized and never retried", async () => {
  let calls = 0;
  const toolError = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        return {
          isError: true,
          content: [{ type: "text", text: "secret-token leaked" }],
          structuredContent: accepted(baseDuty),
        };
      },
      "astra_duty_submit",
      baseDuty,
    ),
  );
  expect(toolError.message).toBe("astra tool returned an error");
  expect(toolError.message).not.toContain("secret-token");
  expect(calls).toBe(1);

  calls = 0;
  const transportError = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        throw new Error("connect failed with secret-token");
      },
      "astra_duty_get",
      baseDuty,
    ),
  );
  expect(transportError.message).toBe("astra call failed");
  expect(transportError.message).not.toContain("secret-token");
  expect(calls).toBe(1);
});

test("cancellation stops before calling and maps abort failures", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let calls = 0;
  const beforeError = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        return { structuredContent: accepted(baseDuty) };
      },
      "astra_duty_submit",
      baseDuty,
      preAborted.signal,
    ),
  );
  expect(beforeError.name).toBe("AbortError");
  expect(beforeError.message).toBe("astra call cancelled");
  expect(calls).toBe(0);

  calls = 0;
  const abortError = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        const error = new Error("host aborted");
        error.name = "AbortError";
        throw error;
      },
      "astra_duty_submit",
      baseDuty,
    ),
  );
  expect(abortError.name).toBe("AbortError");
  expect(abortError.message).toBe("astra call cancelled");
  expect(calls).toBe(1);

  const controller = new AbortController();
  calls = 0;
  const duringError = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        controller.abort();
        return { structuredContent: accepted(baseDuty) };
      },
      "astra_duty_submit",
      baseDuty,
      controller.signal,
    ),
  );
  expect(duringError.name).toBe("AbortError");
  expect(duringError.message).toBe("astra call cancelled");
  expect(calls).toBe(1);

  const rejectController = new AbortController();
  calls = 0;
  const rejectedDuring = await errorOf(
    callAstra(
      async () => {
        calls += 1;
        rejectController.abort();
        throw new Error("secret-token");
      },
      "astra_duty_submit",
      baseDuty,
      rejectController.signal,
    ),
  );
  expect(rejectedDuring.name).toBe("AbortError");
  expect(rejectedDuring.message).toBe("astra call cancelled");
  expect(calls).toBe(1);
});

test("stateless Astra HTTP uses host credentials, correlates responses and never redirects or retries", async () => {
  const calls: unknown[] = [];
  let mode = "ok";
  let redirected = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/astra/mcp") {
        redirected = true;
        return new Response("unexpected");
      }
      const rpc = await request.json() as { id: string; method: string; params: { name: string; arguments: unknown } };
      calls.push([request.headers.get("authorization"), rpc.method, rpc.params]);
      if (mode === "redirect") return Response.redirect(new URL("/other", request.url), 307);
      if (mode === "oversize") return new Response("x".repeat(65537));
      const delivery = { ...baseDuty, status: "waiting" };
      return Response.json({
        jsonrpc: "2.0", id: mode === "wrong" ? "wrong" : rpc.id,
        result: rpc.params.name === "astra_duty_get"
          ? { content: [{ type: "text", text: JSON.stringify(delivery) }] }
          : { structuredContent: delivery },
      });
    },
  });
  try {
    const url = new URL("/astra/mcp", server.url).href;
    let bearer = "first";
    const token = () => bearer;
    const call = astraHttp({ url, token });
    expect((await callAstra(call, "astra_duty_submit", baseDuty)).status).toBe("waiting");
    bearer = "second";
    expect((await callAstra(call, "astra_duty_get", baseDuty)).status).toBe("waiting");
    expect(calls).toEqual([
      ["Bearer first", "tools/call", { name: "astra_duty_submit", arguments: baseDuty }],
      ["Bearer second", "tools/call", { name: "astra_duty_get", arguments: { key: baseDuty.key } }],
    ]);
    for (mode of ["wrong", "redirect", "oversize"]) {
      await expect(call("astra_duty_get", { key: baseDuty.key })).rejects.toThrow("Astra MCP request failed");
    }
    await expect(call("other", {})).rejects.toThrow("unsupported");
    await expect(call("astra_duty_get", {}, AbortSignal.abort())).rejects.toThrow("cancelled");
    expect(calls).toHaveLength(5);
    expect(redirected).toBeFalse();
    for (const unsafe of ["http://example.org", "https://user@example.org", url + "?token=secret"]) {
      expect(() => astraHttp({ url: unsafe, token })).toThrow("invalid Astra endpoint");
    }
  } finally {
    server.stop(true);
  }
});
