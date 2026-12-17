import { expect, test } from "bun:test";

import { callRemoteDuty, remoteDutyHttp } from "../src/remote-mcp.ts";
import type { Delivery, Duty, RemoteDutyCall, RemoteDutyTools } from "../src/remote-mcp.ts";

const defaultTools: RemoteDutyTools = {
  submit: "remote_duty_submit",
  get: "remote_duty_get",
};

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
  const tools: RemoteDutyTools = { submit: "host.duty.submit", get: "host.duty.status" };
  const seen: Array<{ tool: string; args: Record<string, unknown>; signal?: AbortSignal }> = [];
  const signal = new AbortController().signal;
  let calls = 0;

  const delivery = await callRemoteDuty(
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
    tools,
    "submit",
    duty,
    signal,
  );

  expect(calls).toBe(1);
  expect(seen[0]?.tool).toBe("host.duty.submit");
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

  const delivery = await callRemoteDuty(
    async (_tool, args) => {
      sent = args;
      return { structuredContent: accepted(baseDuty) };
    },
    defaultTools,
    "submit",
    duty,
  );

  expect(sent).toEqual({ key: baseDuty.key, subject: baseDuty.subject, expected: baseDuty.expected });
  expect(delivery).toEqual(accepted(baseDuty));
});

test("get sends only the key", async () => {
  const duty: Duty = { ...baseDuty, dueAt: 42 };
  let sent: Record<string, unknown> | undefined;

  const delivery = await callRemoteDuty(
    async (tool, args) => {
      expect(tool).toBe(defaultTools.get);
      sent = args;
      return { structuredContent: accepted(duty, { status: "attention" }) };
    },
    defaultTools,
    "get",
    duty,
  );

  expect(sent).toEqual({ key: duty.key });
  expect(delivery).toEqual(accepted(duty, { status: "attention" }));
});

test("reads a JSON text result from MCP content", async () => {
  const duty: Duty = { ...baseDuty, dueAt: 99 };
  const delivery = await callRemoteDuty(
    async () => ({
      isError: false,
      content: [{ type: "text", text: JSON.stringify(accepted(duty, { status: "done", receipt: "rcpt-1" })) }],
    }),
    defaultTools,
    "submit",
    duty,
  );

  expect(delivery).toEqual(accepted(duty, { status: "done", receipt: "rcpt-1" }));
});

test("prefers structuredContent over text content and accepts direct JSON strings", async () => {
  const fromStructured = await callRemoteDuty(
    async () => ({
      content: [{ type: "text", text: "not json" }],
      structuredContent: accepted(baseDuty, { status: "pending" }),
    }),
    defaultTools,
    "submit",
    baseDuty,
  );
  expect(fromStructured.status).toBe("pending");

  const direct = await callRemoteDuty(
    async () => JSON.stringify(accepted(baseDuty, { status: "cancelled" })),
    defaultTools,
    "submit",
    baseDuty,
  );
  expect(direct.status).toBe("cancelled");
});

test("validates tool identifiers before calling", async () => {
  let calls = 0;
  const call: RemoteDutyCall = async () => {
    calls += 1;
    return { structuredContent: accepted(baseDuty) };
  };

  const badNames = ["", "   ", "a".repeat(129), "has space", "bad/slash", "café", "x\ny"];
  for (const bad of badNames) {
    const errSubmit = await errorOf(callRemoteDuty(call, { submit: bad, get: "duty_get" }, "submit", baseDuty));
    expect(errSubmit.message).toBe("remote duty tools are invalid");
    const errGet = await errorOf(callRemoteDuty(call, { submit: "duty_submit", get: bad }, "get", baseDuty));
    expect(errGet.message).toBe("remote duty tools are invalid");
  }

  const sameErr = await errorOf(callRemoteDuty(call, { submit: "duty_same", get: "duty_same" }, "submit", baseDuty));
  expect(sameErr.message).toBe("remote duty tools are invalid");
  expect(calls).toBe(0);
});

test("validates duty fields before calling", async () => {
  let calls = 0;
  const call: RemoteDutyCall = async () => {
    calls += 1;
    return { structuredContent: accepted(baseDuty) };
  };

  const badKeys = ["", "a".repeat(129), "has space", "bad/slash", "café", "x\ny"];
  for (const key of badKeys) {
    const error = await errorOf(callRemoteDuty(call, defaultTools, "submit", { ...baseDuty, key }));
    expect(error.message).toContain("key");
  }

  for (const subject of ["", "   ", "\t\n", "a".repeat(501)]) {
    const error = await errorOf(callRemoteDuty(call, defaultTools, "submit", { ...baseDuty, subject }));
    expect(error.message).toContain("subject");
  }

  for (const expected of ["", "   ", "a".repeat(2001)]) {
    const error = await errorOf(callRemoteDuty(call, defaultTools, "get", { ...baseDuty, expected }));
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
    const error = await errorOf(callRemoteDuty(call, defaultTools, "submit", { ...baseDuty, dueAt }));
    expect(error.message).toContain("dueAt");
  }

  expect(calls).toBe(0);
});

test("accepts boundary key length and text lengths", async () => {
  const duty: Duty = { key: "a".repeat(128), subject: "s".repeat(500), expected: "e".repeat(2000), dueAt: 0 };
  const delivery = await callRemoteDuty(
    async () => ({ structuredContent: accepted(duty, { status: "pending" }) }),
    defaultTools,
    "submit",
    duty,
  );
  expect(delivery).toEqual({ ...duty, status: "pending" });
});

test("rejects unsupported operations without calling", async () => {
  let calls = 0;
  const error = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        return { structuredContent: accepted(baseDuty) };
      },
      defaultTools,
      "other" as never,
      baseDuty,
    ),
  );
  expect(error.message).toBe("remote duty operation is not supported");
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
      callRemoteDuty(
        async () => {
          calls += 1;
          return { structuredContent: payload };
        },
        defaultTools,
        "submit",
        duty,
      ),
    );
    expect(error.message).toBe("remote duty response is malformed");
    expect(calls).toBe(1);
  }
});

test("validates incoming status and done receipt", async () => {
  const badStatuses = ["", "queued", "DONE", 1, undefined];
  for (const status of badStatuses) {
    const payload = { ...accepted(baseDuty), status };
    const error = await errorOf(callRemoteDuty(async () => ({ structuredContent: payload }), defaultTools, "submit", baseDuty));
    expect(error.message).toBe("remote duty response is malformed");
  }

  for (const receipt of [undefined, "", "   ", 5]) {
    const payload: Record<string, unknown> = { ...accepted(baseDuty), status: "done" };
    if (receipt !== undefined) payload.receipt = receipt;
    const error = await errorOf(callRemoteDuty(async () => ({ structuredContent: payload }), defaultTools, "submit", baseDuty));
    expect(error.message).toBe("remote duty response is malformed");
  }

  const done = await callRemoteDuty(
    async () => ({ structuredContent: accepted(baseDuty, { status: "done", receipt: "receipt-7" }) }),
    defaultTools,
    "submit",
    baseDuty,
  );
  expect(done).toEqual(accepted(baseDuty, { status: "done", receipt: "receipt-7" }));

  const pendingWithReceipt = await callRemoteDuty(
    async () => ({ structuredContent: accepted(baseDuty, { status: "pending", receipt: "note" }) }),
    defaultTools,
    "submit",
    baseDuty,
  );
  expect(pendingWithReceipt.receipt).toBe("note");
});

test("incoming extra fields are stripped", async () => {
  const payload = { ...accepted(baseDuty), secret: "hidden", extra: { nested: true } };
  const delivery = await callRemoteDuty(async () => ({ structuredContent: payload }), defaultTools, "submit", baseDuty);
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
      callRemoteDuty(
        async () => {
          calls += 1;
          return result;
        },
        defaultTools,
        "submit",
        baseDuty,
      ),
    );
    expect(error.message).toBe("remote duty response is malformed");
    expect(error.message).not.toContain("secret-payload");
    expect(calls).toBe(1);
  }
});

test("tool errors and transport failures are sanitized and never retried", async () => {
  let calls = 0;
  const toolError = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        return {
          isError: true,
          content: [{ type: "text", text: "secret-token leaked" }],
          structuredContent: accepted(baseDuty),
        };
      },
      defaultTools,
      "submit",
      baseDuty,
    ),
  );
  expect(toolError.message).toBe("remote duty tool returned an error");
  expect(toolError.message).not.toContain("secret-token");
  expect(calls).toBe(1);

  calls = 0;
  const transportError = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        throw new Error("connect failed with secret-token");
      },
      defaultTools,
      "get",
      baseDuty,
    ),
  );
  expect(transportError.message).toBe("remote duty call failed");
  expect(transportError.message).not.toContain("secret-token");
  expect(calls).toBe(1);
});

test("cancellation stops before calling and maps abort failures", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let calls = 0;
  const beforeError = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        return { structuredContent: accepted(baseDuty) };
      },
      defaultTools,
      "submit",
      baseDuty,
      preAborted.signal,
    ),
  );
  expect(beforeError.name).toBe("AbortError");
  expect(beforeError.message).toBe("remote duty call cancelled");
  expect(calls).toBe(0);

  calls = 0;
  const abortError = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        const error = new Error("host aborted");
        error.name = "AbortError";
        throw error;
      },
      defaultTools,
      "submit",
      baseDuty,
    ),
  );
  expect(abortError.name).toBe("AbortError");
  expect(abortError.message).toBe("remote duty call cancelled");
  expect(calls).toBe(1);

  const controller = new AbortController();
  calls = 0;
  const duringError = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        controller.abort();
        return { structuredContent: accepted(baseDuty) };
      },
      defaultTools,
      "submit",
      baseDuty,
      controller.signal,
    ),
  );
  expect(duringError.name).toBe("AbortError");
  expect(duringError.message).toBe("remote duty call cancelled");
  expect(calls).toBe(1);

  const rejectController = new AbortController();
  calls = 0;
  const rejectedDuring = await errorOf(
    callRemoteDuty(
      async () => {
        calls += 1;
        rejectController.abort();
        throw new Error("secret-token");
      },
      defaultTools,
      "submit",
      baseDuty,
      rejectController.signal,
    ),
  );
  expect(rejectedDuring.name).toBe("AbortError");
  expect(rejectedDuring.message).toBe("remote duty call cancelled");
  expect(calls).toBe(1);
});

test("stateless remote MCP HTTP uses host credentials, enforces tool allowlist, correlates responses and never redirects or retries", async () => {
  const calls: unknown[] = [];
  let mode = "ok";
  let redirected = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/remote/mcp") {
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
        result: rpc.params.name === "remote_duty_get"
          ? { content: [{ type: "text", text: JSON.stringify(delivery) }] }
          : { structuredContent: delivery },
      });
    },
  });
  try {
    const url = new URL("/remote/mcp", server.url).href;
    let bearer = "first";
    const token = () => bearer;
    const mutableTools = { submit: "remote_duty_submit", get: "remote_duty_get" };
    const call = remoteDutyHttp({ url, token, tools: mutableTools });
    mutableTools.submit = "mutated_tool";
    expect((await callRemoteDuty(call, defaultTools, "submit", baseDuty)).status).toBe("waiting");
    bearer = "second";
    expect((await callRemoteDuty(call, defaultTools, "get", baseDuty)).status).toBe("waiting");
    expect(calls).toEqual([
      ["Bearer first", "tools/call", { name: "remote_duty_submit", arguments: baseDuty }],
      ["Bearer second", "tools/call", { name: "remote_duty_get", arguments: { key: baseDuty.key } }],
    ]);
    for (mode of ["wrong", "redirect", "oversize"]) {
      await expect(call("remote_duty_get", { key: baseDuty.key })).rejects.toThrow("remote MCP request failed");
    }
    bearer = "bad token\r\n";
    await expect(call("remote_duty_get", { key: baseDuty.key })).rejects.toThrow("remote MCP request failed");
    bearer = "valid";
    await expect(call("mutated_tool", {})).rejects.toThrow("unsupported remote duty tool");
    await expect(call("other", {})).rejects.toThrow("unsupported remote duty tool");
    await expect(call("remote_duty_get", {}, AbortSignal.abort())).rejects.toThrow("cancelled");
    expect(calls).toHaveLength(5);
    expect(redirected).toBeFalse();
    for (const unsafe of ["http://example.org", "https://user@example.org", url + "?token=secret", url + "#frag"]) {
      expect(() => remoteDutyHttp({ url: unsafe, token, tools: defaultTools })).toThrow("invalid remote MCP endpoint");
    }
    for (const badTools of [
      { submit: "", get: "duty_get" },
      { submit: "duty_submit", get: "bad/tool" },
      { submit: "same", get: "same" },
    ]) {
      expect(() => remoteDutyHttp({ url, token, tools: badTools })).toThrow("remote duty tools are invalid");
    }
  } finally {
    server.stop(true);
  }
});
