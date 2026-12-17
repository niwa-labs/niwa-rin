export type RemoteDutyCall = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

export type RemoteDutyTools = {
  readonly submit: string;
  readonly get: string;
};

export type RemoteDutyOp = "submit" | "get";

export type Duty = {
  key: string;
  subject: string;
  expected: string;
  dueAt?: number;
};

export type Delivery = Duty & {
  status: "pending" | "waiting" | "attention" | "done" | "cancelled";
  receipt?: string;
};

const KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;
const TOOL_PATTERN = /^[A-Za-z0-9._:-]+$/;
const STATUSES = new Set(["pending", "waiting", "attention", "done", "cancelled"]);

function invalidField(field: string): never {
  throw new Error(`remote duty ${field} is invalid`);
}

function abortError(): Error {
  const error = new Error("remote duty call cancelled");
  error.name = "AbortError";
  return error;
}

function isAbortLike(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && KEY_PATTERN.test(value);
}

function validToolName(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && TOOL_PATTERN.test(value);
}

export function validateRemoteDutyTools(tools: RemoteDutyTools): RemoteDutyTools {
  if (
    typeof tools !== "object" ||
    tools === null ||
    !validToolName(tools.submit) ||
    !validToolName(tools.get) ||
    tools.submit === tools.get
  ) {
    throw new Error("remote duty tools are invalid");
  }
  return { submit: tools.submit, get: tools.get };
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function validDueAt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateDuty(duty: Duty): void {
  if (!validKey(duty.key)) invalidField("key");
  if (!validText(duty.subject, 500)) invalidField("subject");
  if (!validText(duty.expected, 2000)) invalidField("expected");
  if (duty.dueAt !== undefined && !validDueAt(duty.dueAt)) invalidField("dueAt");
}

function outgoingArgs(op: RemoteDutyOp, duty: Duty): Record<string, unknown> {
  if (op === "get") return { key: duty.key };
  const args: Record<string, unknown> = {
    key: duty.key,
    subject: duty.subject,
    expected: duty.expected,
  };
  if (duty.dueAt !== undefined) args.dueAt = duty.dueAt;
  return args;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("remote duty response is malformed");
  }
}

function extractPayload(result: unknown): unknown {
  if (typeof result === "string") return parseJson(result);
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error("remote duty response is malformed");
  }

  const envelope = result as Record<string, unknown>;
  if (envelope.isError === true) throw new Error("remote duty tool returned an error");

  if (envelope.structuredContent !== undefined) {
    return envelope.structuredContent;
  }

  if ("content" in envelope) {
    if (!Array.isArray(envelope.content)) throw new Error("remote duty response is malformed");
    const parts: string[] = [];
    for (const block of envelope.content) {
      if (typeof block !== "object" || block === null) continue;
      const entry = block as Record<string, unknown>;
      if (entry.type === "text" && typeof entry.text === "string") parts.push(entry.text);
    }
    if (parts.length === 0) throw new Error("remote duty response is malformed");
    return parseJson(parts.join(""));
  }

  return result;
}

function validateDelivery(payload: unknown, duty: Duty): Delivery {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("remote duty response is malformed");
  }
  const record = payload as Record<string, unknown>;

  if (typeof record.status !== "string" || !STATUSES.has(record.status)) {
    throw new Error("remote duty response is malformed");
  }
  const status = record.status as Delivery["status"];

  if (record.key !== duty.key || record.subject !== duty.subject || record.expected !== duty.expected) {
    throw new Error("remote duty response is malformed");
  }
  if (record.dueAt !== duty.dueAt) {
    throw new Error("remote duty response is malformed");
  }

  let receipt: string | undefined;
  if (record.receipt !== undefined) {
    if (typeof record.receipt !== "string" || record.receipt.trim().length === 0 || record.receipt.length > 2000) {
      throw new Error("remote duty response is malformed");
    }
    receipt = record.receipt;
  }
  if (status === "done" && receipt === undefined) {
    throw new Error("remote duty response is malformed");
  }

  const delivery: Delivery = {
    key: duty.key,
    subject: duty.subject,
    expected: duty.expected,
    status,
  };
  if (duty.dueAt !== undefined) delivery.dueAt = duty.dueAt;
  if (receipt !== undefined) delivery.receipt = receipt;
  return delivery;
}

export async function callRemoteDuty(
  call: RemoteDutyCall,
  tools: RemoteDutyTools,
  op: RemoteDutyOp,
  duty: Duty,
  signal?: AbortSignal,
): Promise<Delivery> {
  if (signal?.aborted) throw abortError();
  if (op !== "submit" && op !== "get") {
    throw new Error("remote duty operation is not supported");
  }
  const validatedTools = validateRemoteDutyTools(tools);
  validateDuty(duty);

  const tool = op === "get" ? validatedTools.get : validatedTools.submit;
  const args = outgoingArgs(op, duty);

  let result: unknown;
  try {
    result = await call(tool, args, signal);
  } catch (error) {
    if (signal?.aborted || isAbortLike(error)) throw abortError();
    throw new Error("remote duty call failed");
  }
  if (signal?.aborted) throw abortError();

  const payload = extractPayload(result);
  return validateDelivery(payload, duty);
}

/** One POST per tool on a stateless remote MCP endpoint. Configuration belongs to the host. */
export function remoteDutyHttp({
  url,
  token,
  tools,
}: {
  url: string;
  token: () => string | Promise<string>;
  tools: RemoteDutyTools;
}): RemoteDutyCall {
  const allowed = validateRemoteDutyTools(tools);
  let endpoint: URL;
  try {
    endpoint = new URL(url);
  } catch {
    throw new Error("invalid remote MCP endpoint");
  }
  const local = ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (
    (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("invalid remote MCP endpoint");
  }
  return async (name, args, signal) => {
    if (signal?.aborted) throw abortError();
    if (name !== allowed.submit && name !== allowed.get) throw new Error("unsupported remote duty tool");
    const id = crypto.randomUUID();
    try {
      const bearer = await token();
      if (typeof bearer !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(bearer)) throw new Error();
      const timeout = AbortSignal.timeout(15_000);
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body.getReader();
      const bytes = new Uint8Array(64 * 1024);
      let offset = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > bytes.length) {
          await reader.cancel();
          throw new Error();
        }
        bytes.set(value, offset);
        offset += value.length;
      }
      const rpc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
      if (rpc?.jsonrpc !== "2.0" || rpc.id !== id || "error" in rpc || !rpc.result) throw new Error();
      return rpc.result;
    } catch {
      if (signal?.aborted) throw abortError();
      throw new Error("remote MCP request failed");
    }
  };
}
