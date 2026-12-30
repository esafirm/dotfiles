// bun test tests/telegram-send.test.ts
// Talks to a local stand-in for api.telegram.org: a curl shim rewrites the address, real curl does the rest.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../bin/telegram-send");
const dir = mkdtempSync(join(tmpdir(), "telegram-send-"));
const token = "123:fake_TOKEN-x"; // made up, content-check: ignore
let calls: { path: string; fields: Record<string, string>; file?: string }[] = [];
let refuse = false;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const call: (typeof calls)[number] = { path: new URL(req.url).pathname, fields: {} };
    if (req.method === "POST") {
      for (const [key, value] of await req.formData()) {
        if (typeof value === "string") call.fields[key] = value;
        else call.file = `${key}:${value.name}:${value.size}`;
      }
    }
    calls.push(call);
    if (refuse) return Response.json({ ok: false, description: "chat not found" }, { status: 400 });
    if (call.path.endsWith("getMe")) return Response.json({ ok: true, result: { username: "test_bot" } });
    if (call.path.endsWith("getChat")) return Response.json({ ok: true, result: { id: -1, title: "Drive", type: "supergroup" } });
    return Response.json({ ok: true, result: { message_id: 7, chat: { id: -1, title: "Drive" } } });
  },
});
afterAll(() => server.stop(true));

writeFileSync(
  join(dir, "curl"),
  `#!/bin/bash\nprintf '%s\\n' "$@" >> '${dir}/args'\nsed 's|https://api.telegram.org|http://127.0.0.1:'"$FAKE_PORT"'|' | /usr/bin/curl "$@"\n`,
  { mode: 0o755 },
);

async function run(args: string[], env: Record<string, string> = {}, stdin = "") {
  calls = [];
  const child = Bun.spawn([script, ...args], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_PORT: String(server.port),
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_CHAT_ID: "-100",
      TELEGRAM_THREAD_ID: "16",
      ...env,
    },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

test("check only reads", async () => {
  const { out, code } = await run(["check"]);
  expect(code).toBe(0);
  expect(out).toContain("@test_bot");
  expect(out).toContain("Drive (supergroup), topic 16");
  expect(calls.map((c) => c.path.split("/").pop())).toEqual(["getMe", "getChat"]);
});

test("text is sent as written, to the topic", async () => {
  const text = "@/etc/hosts; <b>halo</b> \"kutip\" 😂\nbaris dua";
  const { out, code } = await run(["text", text]);
  expect(code).toBe(0);
  expect(out).toContain("sent message 7 to Drive");
  expect(calls[0]).toEqual({ path: `/bot${token}/sendMessage`, fields: { chat_id: "-100", message_thread_id: "16", text } });
});

test("text from stdin, General topic", async () => {
  await run(["text", "-"], { TELEGRAM_THREAD_ID: "1" }, "from a pipe\n");
  expect(calls[0].fields).toEqual({ chat_id: "-100", text: "from a pipe" });
});

test("files go out by type, odd names included", async () => {
  for (const [name, expected] of [
    ["a.MP4", "sendVideo video"],
    ["b.png", "sendPhoto photo"],
    ['c;type=x, "d".txt', "sendDocument document"],
  ]) {
    const [method, field] = expected.split(" ");
    writeFileSync(join(dir, name), "data");
    const { code } = await run(["file", join(dir, name), "@caption"]);
    expect(code).toBe(0);
    expect(calls[0].path).toEndWith(method);
    expect(calls[0].file).toStartWith(`${field}:`);
    expect(calls[0].file).toEndWith(":4");
    expect(calls[0].fields.caption).toBe("@caption");
  }
});

test("size limits", async () => {
  const photo = join(dir, "big.jpg");
  writeFileSync(photo, "");
  truncateSync(photo, 10_000_001);
  await run(["file", photo]);
  expect(calls[0].path).toEndWith("sendDocument");
  truncateSync(photo, 50_000_001);
  expect((await run(["file", photo])).err).toContain("over the 50 MB");
  expect(calls).toEqual([]);
});

test("failures are reported and never print the token", async () => {
  refuse = true;
  const refused = await run(["text", "x"]);
  refuse = false;
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("Telegram refused sendMessage: chat not found");
  const offline = await run(["text", "x"], { FAKE_PORT: "1" });
  expect(offline.code).toBe(1);
  expect(offline.err).toContain("before you retry");
  expect(refused.err + offline.err).not.toContain(token);
  expect(await Bun.file(join(dir, "args")).text()).not.toContain(token);
});

test("bad input never reaches Telegram", async () => {
  for (const args of [[], ["text"], ["text", ""], ["check", "x"], ["nope"]]) expect((await run(args)).code).toBe(2);
  for (const bad of ["", '1:a"\nurl = "http://evil']) expect((await run(["check"], { TELEGRAM_BOT_TOKEN: bad })).code).toBe(1);
  expect((await run(["file", join(dir, "missing")])).code).toBe(1);
  expect(calls).toEqual([]);
});
