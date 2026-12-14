import { createRequire } from "node:module";

const require = createRequire(new URL("../../packages/executor/package.json", import.meta.url));
const { newWebSocketRpcSession } = await import(require.resolve("capnweb"));
const { default: WebSocket } = await import(require.resolve("ws"));
const url = new URL(`${process.env.PUFFLE_EXECUTOR_RUNNER_URL.replace(/\/$/, "")}/rpc`);
url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
const socket = new WebSocket(url, {
  headers: { authorization: `Bearer ${process.env.PUFFLE_EXECUTOR_RUNNER_TOKEN}` }
});
socket.on("error", () => {});
let timer;
try {
  const session = newWebSocketRpcSession(socket);
  await Promise.race([
    session.cancel(),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("runner_timeout")), 1000); })
  ]);
} catch {
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  socket.terminate();
}
