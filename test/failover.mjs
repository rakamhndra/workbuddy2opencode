// Account-pool failover contract (offline, fetch mocked).
//
// A credit-exhausted (14018/429) response on the selected account must retry
// the request against the pool's next account; a generic 5xx must NOT (nothing
// is billed twice). Run: node test/failover.mjs
process.env.WORKBUDDY_TOKEN = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJ1aWQiOiJ0ZXN0LXVpZCJ9.sig";
delete process.env.WORKBUDDY_BASE_URL;
process.env.WORKBUDDY_DISABLE_MODEL_DISCOVERY = "1";

const { WorkBuddyLanguageModel } = await import("../dist/language-model.js");

function sse(text) {
  const enc = new TextEncoder();
  const frames = [
    { choices: [{ index: 0, delta: { role: "assistant" } }] },
    { choices: [{ index: 0, delta: { content: text } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const lines = frames.map((f) => enc.encode(`data: ${JSON.stringify(f)}\n\n`));
  lines.push(enc.encode("data: [DONE]\n\n"));
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: new ReadableStream({
      pull(c) {
        if (i < lines.length) c.enqueue(lines[i++]);
        else c.close();
      },
    }),
  };
}

const errorResp = (status, code, msg) => ({
  ok: false,
  status,
  headers: new Headers(),
  text: async () => JSON.stringify({ code, msg }),
});

async function drive(first, pool) {
  let calls = 0;
  globalThis.fetch = async () => (++calls === 1 ? first() : sse("done"));
  const lm = new WorkBuddyLanguageModel("hy3", { apiKey: "tok-a", pool });
  const result = await lm.doStream({
    prompt: [
      { role: "system", content: "s" },
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ],
    abortSignal: new AbortController().signal,
    messagesFormat: "messages",
    providerOptions: {},
  });
  let text = "";
  for await (const p of result.stream) {
    if (p.type === "text-delta") text += p.delta;
    if (p.type === "error") throw p.error;
  }
  return { text, calls };
}

let fail = 0;
const check = (c, m) => {
  if (!c) {
    console.log("  FAIL", m);
    fail += 1;
  } else {
    console.log("  ok  ", m);
  }
};

// 14018 credit exhaustion -> fail over to account B, which serves the request.
{
  const seen = [];
  const pool = {
    credentialID: "a",
    next: async (id, kind) => {
      seen.push([id, kind]);
      return { apiKey: "tok-b", credentialID: "b" };
    },
  };
  const { text, calls } = await drive(() => errorResp(429, 14018, "credit exhausted"), pool);
  check(
    seen.length === 1 && seen[0][0] === "a" && seen[0][1] === "credit_exhausted",
    "14018 triggers failover for the failing account",
  );
  check(text === "done" && calls === 2, "request replayed on the next account and streamed");
}

// A generic server error must NOT fail over (the request may already be billed).
{
  const seen = [];
  const pool = {
    credentialID: "a",
    next: async (id, kind) => {
      seen.push([id, kind]);
      return { apiKey: "tok-b", credentialID: "b" };
    },
  };
  let threw = false;
  try {
    await drive(() => errorResp(500, -1, "boom"), pool);
  } catch {
    threw = true;
  }
  check(seen.length === 0, "5xx does not fail over");
  check(threw, "5xx surfaces as an error");
}

// No pool handle -> the failure passes through untouched (single-account mode).
{
  let threw = false;
  try {
    await drive(() => errorResp(429, 14018, "credit exhausted"), undefined);
  } catch {
    threw = true;
  }
  check(threw, "without a pool the 14018 surfaces as an error");
}

if (fail) {
  console.log(`FAIL x${fail}`);
  process.exit(1);
}
console.log("PASS");
